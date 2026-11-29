//! 聊天记忆（阶段 3）：SQLite 会话与消息，按桌宠隔离。
//! 库文件 appData/chat.db（WAL），首次访问懒初始化。
//! schema 与 CRUD 全部是 Connection 自由函数（内存库可直接单测），
//! 命令层只做 ChatDb 托管状态的接线。

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatSession {
    pub id: i64,
    pub pet_id: String,
    pub title: String,
    pub updated_at: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: i64,
    pub session_id: i64,
    /// user | assistant | system（system = 任务转述 / 通知落档）
    pub role: String,
    pub content: String,
    pub ts: i64,
}

// ---------------- schema / CRUD（自由函数，可测） ----------------

/// chat.db 的结构版本（存在 SQLite 自带的 `PRAGMA user_version` 里，不另建元数据表）。
///
/// 改表结构时 +1，并在 `init_schema` 的 match 里补一段「从旧版本迁移到新版本」的语句。
/// 只靠 `CREATE TABLE IF NOT EXISTS` 是不够的：老用户的表已经存在，
/// IF NOT EXISTS 会直接跳过，新加的列永远补不上，写入时才报错。
const SCHEMA_VERSION: i64 = 1;

fn schema_version(conn: &Connection) -> Result<i64, String> {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

/// v0（首次创建，或没有版本号的旧库）→ v1：建立初始表结构。
/// 语句全是 IF NOT EXISTS，旧库已有表时不会报错，只补齐缺的表与索引。
fn migrate_v0_to_v1(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pet_id TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
            content TEXT NOT NULL,
            ts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
        CREATE INDEX IF NOT EXISTS idx_sessions_pet ON sessions(pet_id, id);
        CREATE TABLE IF NOT EXISTS task_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pet_id TEXT NOT NULL,
            task_id TEXT NOT NULL UNIQUE,
            agent_id TEXT NOT NULL DEFAULT '',
            agent_name TEXT NOT NULL DEFAULT '',
            cwd TEXT NOT NULL DEFAULT '',
            prompt TEXT NOT NULL,
            output TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','ok','failed','cancelled')),
            exit_code INTEGER,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_runs_pet ON task_runs(pet_id, id);",
    )
    .map_err(|e| e.to_string())
}

/// 建表并按版本逐级迁移（幂等，每次打开库都会走）
pub fn init_schema(conn: &Connection) -> Result<(), String> {
    let mut version = schema_version(conn)?;
    if version > SCHEMA_VERSION {
        // 用户先跑过新版又降级：不要在旧代码下动结构，明确报错而不是拆库
        return Err(format!(
            "chat.db 结构版本 {version} 高于当前应用支持的 {SCHEMA_VERSION}，请更新到新版应用"
        ));
    }
    while version < SCHEMA_VERSION {
        match version {
            0 => migrate_v0_to_v1(conn)?,
            v => return Err(format!("缺少 chat.db 从版本 {v} 开始的迁移")),
        }
        version += 1;
        conn.pragma_update(None, "user_version", version)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 新建会话；title 通常取首条用户消息前若干字
pub fn create_session(conn: &Connection, pet_id: &str, title: &str) -> Result<i64, String> {
    let now = now_ms();
    conn.execute(
        "INSERT INTO sessions (pet_id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        rusqlite::params![pet_id, title, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

/// 会话标题过长截断（前端展示用，字符数而非字节数）
pub fn session_title_from(text: &str) -> String {
    let t = text.trim();
    let mut out: String = t.chars().take(24).collect();
    if t.chars().count() > 24 {
        out.push('…');
    }
    out
}

pub fn list_sessions(conn: &Connection, pet_id: &str, limit: u32) -> Result<Vec<ChatSession>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, pet_id, title, updated_at FROM sessions
             WHERE pet_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT ?2",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![pet_id, limit], |r| {
            Ok(ChatSession {
                id: r.get(0)?,
                pet_id: r.get(1)?,
                title: r.get(2)?,
                updated_at: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn latest_session_id(conn: &Connection, pet_id: &str) -> Result<Option<i64>, String> {
    Ok(list_sessions(conn, pet_id, 1)?.first().map(|session| session.id))
}

pub fn session_for_send(
    conn: &Connection, pet_id: &str, session_id: Option<i64>, continue_latest: bool, text: &str,
) -> Result<i64, String> {
    if let Some(id) = session_id
        && let Some(owner) = session_owner(conn, id)?
    {
        return if owner == pet_id { Ok(id) } else { Err("会话不属于这只桌宠".into()) };
    }
    if continue_latest && let Some(id) = latest_session_id(conn, pet_id)? {
        return Ok(id);
    }
    create_session(conn, pet_id, &session_title_from(text))
}

/// 取会话消息（按 id 升序）；只返回最近 limit 条（旧消息丢弃）
pub fn load_messages(conn: &Connection, session_id: i64, limit: u32) -> Result<Vec<ChatMessage>, String> {
    load_messages_through(conn, session_id, limit, None)
}

pub fn load_messages_through(
    conn: &Connection, session_id: i64, limit: u32, through_id: Option<i64>,
) -> Result<Vec<ChatMessage>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, session_id, role, content, ts FROM messages
             WHERE session_id = ?1 AND id <= ?3 ORDER BY id DESC LIMIT ?2",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map(rusqlite::params![session_id, limit, through_id.unwrap_or(i64::MAX)], |r| {
            Ok(ChatMessage {
                id: r.get(0)?,
                session_id: r.get(1)?,
                role: r.get(2)?,
                content: r.get(3)?,
                ts: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    rows.reverse();
    Ok(rows)
}

/// 查询会话归属；会话不存在返回 None（chat_send 校验 sessionId 属于当前桌宠）
pub fn session_owner(conn: &Connection, session_id: i64) -> Result<Option<String>, String> {
    use rusqlite::OptionalExtension;
    conn.query_row("SELECT pet_id FROM sessions WHERE id = ?1", [session_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

/// 追加消息并刷新会话 updated_at
pub fn append_message(
    conn: &Connection,
    session_id: i64,
    role: &str,
    content: &str,
) -> Result<ChatMessage, String> {
    let now = now_ms();
    conn.execute(
        "INSERT INTO messages (session_id, role, content, ts) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![session_id, role, content, now],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    conn.execute(
        "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(ChatMessage {
        id,
        session_id,
        role: role.to_string(),
        content: content.to_string(),
        ts: now,
    })
}

pub fn rename_session(conn: &Connection, session_id: i64, title: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE sessions SET title = ?1 WHERE id = ?2",
        rusqlite::params![title, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 删除会话（消息靠外键级联；连接必须开 PRAGMA foreign_keys）
pub fn delete_session(conn: &Connection, session_id: i64) -> Result<(), String> {
    conn.execute("DELETE FROM sessions WHERE id = ?1", rusqlite::params![session_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 清空聊天记录：Some(pet_id) 只清该桌宠，None 清全部
pub fn clear_history(conn: &Connection, pet_id: Option<&str>) -> Result<(), String> {
    match pet_id {
        Some(pid) => {
            conn.execute("DELETE FROM sessions WHERE pet_id = ?1", rusqlite::params![pid])
                .map_err(|e| e.to_string())?;
        }
        None => {
            conn.execute_batch("DELETE FROM messages; DELETE FROM sessions;")
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 取最近 N 轮历史给 LLM（按时间升序；不够就全给）。
/// 边界按「第 N 新的 user 消息」计——一轮工具日志（system 行）与一条消息里的
/// 多个工具结果不会挤占对话轮数（harness：完整 tool-call 转录随历史回喂）。
/// 调用方（llm.rs）在本轮 user 消息落库**之前**调用，取到的即完整历史。
pub fn recent_for_llm(
    conn: &Connection,
    session_id: i64,
    rounds: u32,
) -> Result<Vec<(String, String)>, String> {
    let offset = rounds.saturating_sub(1) as i64;
    // 第 rounds 新的 user 消息 id；user 消息不足 rounds 条时取全量
    let boundary: Option<i64> = conn
        .query_row(
            "SELECT id FROM messages WHERE session_id = ?1 AND role = 'user'
             ORDER BY id DESC LIMIT 1 OFFSET ?2",
            rusqlite::params![session_id, offset],
            |r| r.get(0),
        )
        .ok();
    let mut stmt = conn
        .prepare(if boundary.is_some() {
            "SELECT role, content FROM messages WHERE session_id = ?1 AND id >= ?2 ORDER BY id ASC"
        } else {
            "SELECT role, content FROM messages WHERE session_id = ?1 ORDER BY id ASC"
        })
        .map_err(|e| e.to_string())?;
    let map_row = |r: &rusqlite::Row| -> Result<(String, String), rusqlite::Error> {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    };
    let rows = match boundary {
        Some(b) => stmt
            .query_map(rusqlite::params![session_id, b], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?,
        None => stmt
            .query_map(rusqlite::params![session_id], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?,
    };
    Ok(fit_history_budget(rows, MAX_HISTORY_CHARS))
}

/// 回喂历史的字符预算。只按轮数截取时，几轮抓网页（单条工具结果上限 4000 字）
/// 就能把单次请求撑到数百 KB，直到模型报上下文超限、同一会话每条消息都失败
pub const MAX_HISTORY_CHARS: usize = 32_000;

/// 超出预算时从最旧一轮开始丢（一轮 = 一条 user 消息到下一条 user 消息之前），
/// 保证回喂的历史仍以 user 消息开头；只剩最后一轮时不再丢（宁可超限也不发半轮）
pub fn fit_history_budget(
    mut rows: Vec<(String, String)>,
    max_chars: usize,
) -> Vec<(String, String)> {
    let mut total: usize = rows.iter().map(|(_, c)| c.chars().count()).sum();
    if total <= max_chars {
        return rows;
    }
    let mut start = 0;
    while let Some(next) = (start + 1..rows.len()).find(|&i| rows[i].0 == "user") {
        total -= rows[start..next].iter().map(|(_, c)| c.chars().count()).sum::<usize>();
        start = next;
        if total <= max_chars {
            break;
        }
    }
    rows.split_off(start)
}

// ---------------- 任务派发记录（阶段 4 落库，agent.rs 调用） ----------------

/// 每只桌宠保留的任务记录上限（超出裁掉最旧的）
pub const TASK_RUNS_KEEP_PER_PET: u32 = 100;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRunRow {
    pub id: i64,
    pub pet_id: String,
    pub task_id: String,
    pub agent_id: String,
    pub agent_name: String,
    pub cwd: String,
    pub prompt: String,
    pub output: String,
    /// running | ok | failed | cancelled
    pub status: String,
    pub exit_code: Option<i64>,
    pub duration_ms: i64,
    pub created_at: i64,
}

/// 落一条任务记录；同时把该桌宠残留的 running（上次会话崩溃）标成 failed，
/// 并裁剪到每宠保留上限。返回行 id。
pub fn insert_task_run(
    conn: &Connection,
    row: &TaskRunRow,
    keep_per_pet: u32,
) -> Result<i64, String> {
    conn.execute(
        "UPDATE task_runs SET status = 'failed',
            output = output || char(10) || '（应用重启，任务中断）'
         WHERE pet_id = ?1 AND status = 'running'",
        rusqlite::params![row.pet_id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO task_runs
            (pet_id, task_id, agent_id, agent_name, cwd, prompt, output, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'running', ?8)",
        rusqlite::params![
            row.pet_id,
            row.task_id,
            row.agent_id,
            row.agent_name,
            row.cwd,
            row.prompt,
            row.output,
            row.created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    conn.execute(
        "DELETE FROM task_runs WHERE pet_id = ?1 AND id NOT IN
            (SELECT id FROM task_runs WHERE pet_id = ?1 ORDER BY id DESC LIMIT ?2)",
        rusqlite::params![row.pet_id, keep_per_pet],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

/// 上次会话崩溃时卡在 running 的任务记录：应用启动即统一标成失败。
/// （insert_task_run 只在该桌宠下次派发时才清理，在那之前任务历史一直显示「运行中」）
pub fn fail_stale_task_runs(conn: &Connection) -> Result<usize, String> {
    conn.execute(
        "UPDATE task_runs SET status = 'failed',
            output = output || char(10) || '（应用重启，任务中断）'
         WHERE status = 'running'",
        [],
    )
    .map_err(|e| e.to_string())
}

/// 任务结束（完成/失败/取消）回写
pub fn finish_task_run(
    conn: &Connection,
    task_id: &str,
    status: &str,
    output: &str,
    exit_code: Option<i64>,
    duration_ms: i64,
) -> Result<(), String> {
    let updated = conn.execute(
        "UPDATE task_runs SET status = ?2, output = ?3, exit_code = ?4, duration_ms = ?5
         WHERE task_id = ?1",
        rusqlite::params![task_id, status, output, exit_code, duration_ms],
    )
    .map_err(|e| e.to_string())?;
    if updated == 0 {
        Err("任务历史记录不存在".into())
    } else {
        Ok(())
    }
}

/// 某桌宠的任务历史（时间升序，取最近 limit 条）
pub fn list_task_runs(
    conn: &Connection,
    pet_id: &str,
    limit: u32,
) -> Result<Vec<TaskRunRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, pet_id, task_id, agent_id, agent_name, cwd, prompt, output,
                    status, exit_code, duration_ms, created_at
             FROM task_runs WHERE pet_id = ?1 ORDER BY id DESC LIMIT ?2",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map(rusqlite::params![pet_id, limit], |r| {
            Ok(TaskRunRow {
                id: r.get(0)?,
                pet_id: r.get(1)?,
                task_id: r.get(2)?,
                agent_id: r.get(3)?,
                agent_name: r.get(4)?,
                cwd: r.get(5)?,
                prompt: r.get(6)?,
                output: r.get(7)?,
                status: r.get(8)?,
                exit_code: r.get(9)?,
                duration_ms: r.get(10)?,
                created_at: r.get(11)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    rows.reverse();
    Ok(rows)
}

// ---------------- 托管状态与命令 ----------------

/// 懒初始化的 SQLite 连接（进程内唯一；std::sync::Mutex，禁止跨 await 持有）
pub struct ChatDb {
    conn: Mutex<Option<Connection>>,
}

impl ChatDb {
    pub fn new() -> Self {
        Self {
            conn: Mutex::new(None),
        }
    }

    pub fn with_conn<T>(
        &self,
        app: &AppHandle,
        f: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.conn.lock().map_err(|_| "chat.db 锁中毒".to_string())?;
        if guard.is_none() {
            let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let conn = Connection::open(dir.join("chat.db")).map_err(|e| e.to_string())?;
            conn.pragma_update(None, "journal_mode", "WAL")
                .map_err(|e| e.to_string())?;
            conn.execute_batch("PRAGMA foreign_keys = ON;")
                .map_err(|e| e.to_string())?;
            init_schema(&conn)?;
            *guard = Some(conn);
        }
        f(guard.as_ref().expect("connection just initialized"))
    }
}

impl Default for ChatDb {
    fn default() -> Self {
        Self::new()
    }
}

#[tauri::command]
pub fn chat_list_sessions(
    app: AppHandle,
    db: State<'_, ChatDb>,
    pet_id: String,
) -> Result<Vec<ChatSession>, String> {
    db.with_conn(&app, |c| list_sessions(c, &pet_id, 50))
}

#[tauri::command]
pub fn chat_load_session(
    app: AppHandle,
    db: State<'_, ChatDb>,
    session_id: i64,
) -> Result<Vec<ChatMessage>, String> {
    db.with_conn(&app, |c| load_messages(c, session_id, 200))
}

#[tauri::command]
pub fn chat_rename_session(
    app: AppHandle,
    db: State<'_, ChatDb>,
    session_id: i64,
    title: String,
) -> Result<(), String> {
    let t = title.trim().chars().take(64).collect::<String>();
    db.with_conn(&app, |c| rename_session(c, session_id, &t))
}

#[tauri::command]
pub fn chat_delete_session(
    window: WebviewWindow,
    app: AppHandle,
    db: State<'_, ChatDb>,
    streams: State<'_, crate::chat_run::ChatStreams>,
    session_id: i64,
) -> Result<(), String> {
    if !matches!(window.label(), "chat" | "settings") {
        return Err("此窗口不能删除对话".into());
    }
    let owner = streams.edit_history(None, Some(session_id), || {
        db.with_conn(&app, |conn| {
            let owner = session_owner(conn, session_id)?;
            delete_session(conn, session_id)?;
            Ok(owner)
        })
    })?;
    let _ = app.emit("chat-history-changed", serde_json::json!({ "petId": owner, "sessionId": session_id }));
    Ok(())
}

#[tauri::command]
pub fn chat_clear_history(
    window: WebviewWindow,
    app: AppHandle,
    db: State<'_, ChatDb>,
    streams: State<'_, crate::chat_run::ChatStreams>,
    pet_id: Option<String>,
) -> Result<(), String> {
    // 清空全部对话记录不可恢复，只允许从设置页发起
    crate::petpack::ensure_settings_caller(&window)?;
    streams.edit_history(pet_id.as_deref(), None, || {
        db.with_conn(&app, |c| clear_history(c, pet_id.as_deref()))
    })?;
    let _ = app.emit("chat-history-changed", serde_json::json!({ "petId": pet_id, "sessionId": null }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        init_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn schema_version_stamped_and_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        append_message(&conn, sid, "user", "hi").unwrap();
        // 每次打开库都会走 init_schema：第二次不能改结构、不能丢数据
        init_schema(&conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        assert_eq!(load_messages(&conn, sid, 10).unwrap().len(), 1);
    }

    #[test]
    fn session_owner_returns_pet_and_none_for_missing() {
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        assert_eq!(session_owner(&conn, sid).unwrap().as_deref(), Some("pet-1"));
        assert_eq!(session_owner(&conn, 9999).unwrap(), None);
    }

    #[test]
    fn shortcut_continues_latest_session_while_explicit_new_chat_creates_one() {
        let conn = mem_db();
        let first = session_for_send(&conn, "pet-1", None, true, "第一轮").unwrap();
        let second = session_for_send(&conn, "pet-1", None, false, "新对话").unwrap();
        assert_ne!(first, second);
        assert_eq!(session_for_send(&conn, "pet-1", None, true, "续聊"), Ok(second));
        assert_eq!(session_for_send(&conn, "pet-1", Some(first), false, "继续旧会话"), Ok(first));
        assert!(session_for_send(&conn, "pet-2", Some(second), false, "串宠").is_err());
        delete_session(&conn, second).unwrap();
        assert_eq!(session_for_send(&conn, "pet-1", None, true, "续聊"), Ok(first));
    }

    #[test]
    fn legacy_db_without_version_is_migrated() {
        // 模拟旧版本建的库：只有 sessions/messages，user_version 还是 0，也没有 task_runs
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pet_id TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
                content TEXT NOT NULL,
                ts INTEGER NOT NULL
            );
            INSERT INTO sessions (pet_id, title, created_at, updated_at) VALUES ('pet-1','旧会话',1,1);
            INSERT INTO messages (session_id, role, content, ts) VALUES (1,'user','旧消息',1);",
        )
        .unwrap();
        assert_eq!(schema_version(&conn).unwrap(), 0);

        init_schema(&conn).unwrap();

        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        // 旧数据保留，缺的表补齐
        assert_eq!(load_messages(&conn, 1, 10).unwrap()[0].content, "旧消息");
        let n: i64 = conn
            .query_row("SELECT count(*) FROM task_runs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn newer_db_version_is_rejected() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .unwrap();
        let err = init_schema(&conn).unwrap_err();
        assert!(err.contains("高于当前应用支持"), "unexpected: {err}");
    }

    #[test]
    fn session_message_roundtrip() {
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "你好").unwrap();
        append_message(&conn, sid, "user", "早上好").unwrap();
        let m2 = append_message(&conn, sid, "assistant", "早上好呀！").unwrap();
        assert_eq!(m2.role, "assistant");

        let msgs = load_messages(&conn, sid, 200).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].content, "早上好");
        assert!(msgs[0].ts <= msgs[1].ts);

        // limit 只保留最新
        let limited = load_messages(&conn, sid, 1).unwrap();
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].content, "早上好呀！");
    }

    #[test]
    fn title_truncation() {
        assert_eq!(session_title_from("你好，今天天气怎么样呀？"), "你好，今天天气怎么样呀？");
        let long = "一".repeat(30);
        let t = session_title_from(&long);
        assert_eq!(t.chars().count(), 25);
        assert!(t.ends_with('…'));
    }

    #[test]
    fn list_sessions_orders_by_updated() {
        let conn = mem_db();
        let a = create_session(&conn, "pet-1", "a").unwrap();
        // 时间戳毫秒级：隔开操作避免同毫秒导致排序 tiebreak 到 id
        std::thread::sleep(std::time::Duration::from_millis(2));
        let b = create_session(&conn, "pet-1", "b").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let _c = create_session(&conn, "pet-2", "其他宠").unwrap();
        // 更新 a，让 a 排到 b 前
        append_message(&conn, a, "user", "x").unwrap();
        let list = list_sessions(&conn, "pet-1", 50).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, a);
        assert_eq!(list[1].id, b);
    }

    #[test]
    fn delete_session_cascades() {
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        append_message(&conn, sid, "user", "x").unwrap();
        delete_session(&conn, sid).unwrap();
        assert!(load_messages(&conn, sid, 200).unwrap().is_empty());
        // 重复删不报错
        delete_session(&conn, sid).unwrap();
    }

    #[test]
    fn clear_history_scopes_by_pet() {
        let conn = mem_db();
        let a = create_session(&conn, "pet-1", "a").unwrap();
        let b = create_session(&conn, "pet-2", "b").unwrap();
        append_message(&conn, a, "user", "x").unwrap();
        append_message(&conn, b, "user", "y").unwrap();
        clear_history(&conn, Some("pet-1")).unwrap();
        assert!(list_sessions(&conn, "pet-1", 50).unwrap().is_empty());
        assert_eq!(list_sessions(&conn, "pet-2", 50).unwrap().len(), 1);
        clear_history(&conn, None).unwrap();
        assert!(list_sessions(&conn, "pet-2", 50).unwrap().is_empty());
    }

    #[test]
    fn recent_for_llm_returns_chronological_tail() {
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        for i in 0..6 {
            append_message(&conn, sid, if i % 2 == 0 { "user" } else { "assistant" }, &format!("m{i}"))
                .unwrap();
        }
        let hist = recent_for_llm(&conn, sid, 2).unwrap();
        assert_eq!(hist.len(), 4); // 2 轮 = 4 条
        assert_eq!(hist[0].1, "m2");
        assert_eq!(hist[3].1, "m5");
    }

    #[test]
    fn recent_for_llm_tool_logs_do_not_squeeze_rounds() {
        // 一轮对话里夹 3 条工具日志（system 行）后，rounds 边界仍按 user 消息计
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        append_message(&conn, sid, "user", "u0").unwrap();
        append_message(&conn, sid, "assistant", "a0").unwrap();
        append_message(&conn, sid, "system", r#"{"type":"tools","calls":[{"id":"c1","name":"web_fetch","args":"{}","result":"页面内容","ok":true}]}"#).unwrap();
        append_message(&conn, sid, "assistant", "a1").unwrap();
        append_message(&conn, sid, "user", "u1").unwrap();
        append_message(&conn, sid, "assistant", "a2").unwrap();
        // rounds=1：边界 = 最新 user 消息（u1）→ 只有 u1、a2
        let hist = recent_for_llm(&conn, sid, 1).unwrap();
        let contents: Vec<&str> = hist.iter().map(|(_, c)| c.as_str()).collect();
        assert_eq!(contents, vec!["u1", "a2"]);
        // rounds=2：边界 = u0（工具日志不挤占轮数，整轮全量返回）
        let hist = recent_for_llm(&conn, sid, 2).unwrap();
        let contents: Vec<&str> = hist.iter().map(|(_, c)| c.as_str()).collect();
        assert_eq!(contents.first(), Some(&"u0"));
        assert_eq!(contents.len(), 6);
        assert!(contents.iter().any(|c| c.contains("web_fetch")));
        // user 消息不足时全量返回
        let hist = recent_for_llm(&conn, sid, 64).unwrap();
        assert_eq!(hist.len(), 6);
        assert_eq!(hist[0].1, "u0");
    }

    #[test]
    fn history_drops_oldest_whole_turns_over_budget() {
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        // 5 轮，每轮 user(2 字) + assistant(9000 字)；中间夹一条工具日志
        let big = "x".repeat(9000);
        for i in 0..5 {
            append_message(&conn, sid, "user", &format!("u{i}")).unwrap();
            if i == 2 {
                append_message(&conn, sid, "system", r#"{"type":"tools","calls":[]}"#).unwrap();
            }
            append_message(&conn, sid, "assistant", &big).unwrap();
        }
        let hist = recent_for_llm(&conn, sid, 64).unwrap();
        let total: usize = hist.iter().map(|(_, c)| c.chars().count()).sum();
        assert!(total <= MAX_HISTORY_CHARS, "total {total}");
        // 从最旧一轮开始丢，留下的历史仍以 user 消息开头
        assert_eq!(hist[0].1, "u2");
        assert_eq!(hist.iter().filter(|(r, _)| r == "user").count(), 3);
        // 工具日志跟着所属的那一轮一起留下
        assert!(hist.iter().any(|(r, _)| r == "system"));

        // 单轮就超预算：不丢（不发半轮），交给模型侧报错
        let sid2 = create_session(&conn, "pet-1", "t").unwrap();
        append_message(&conn, sid2, "user", "hi").unwrap();
        append_message(&conn, sid2, "assistant", &"y".repeat(MAX_HISTORY_CHARS + 10)).unwrap();
        assert_eq!(recent_for_llm(&conn, sid2, 64).unwrap().len(), 2);
    }

    #[test]
    fn role_check_rejects_invalid() {
        let conn = mem_db();
        let sid = create_session(&conn, "pet-1", "t").unwrap();
        assert!(append_message(&conn, sid, "bogus", "x").is_err());
    }

    fn task_row(pet: &str, task: &str) -> TaskRunRow {
        TaskRunRow {
            id: 0,
            pet_id: pet.into(),
            task_id: task.into(),
            agent_id: "claude".into(),
            agent_name: "Claude Code".into(),
            cwd: "/tmp".into(),
            prompt: "跑一下测试".into(),
            output: String::new(),
            status: "running".into(),
            exit_code: None,
            duration_ms: 0,
            created_at: now_ms(),
        }
    }

    #[test]
    fn task_run_persist_and_finish() {
        let conn = mem_db();
        assert!(finish_task_run(&conn, "missing", "ok", "", Some(0), 1).is_err());
        insert_task_run(&conn, &task_row("pet-1", "t1"), 100).unwrap();
        insert_task_run(&conn, &task_row("pet-1", "t2"), 100).unwrap();
        finish_task_run(&conn, "t1", "ok", "全过", Some(0), 1200).unwrap();
        finish_task_run(&conn, "t2", "cancelled", "", None, 300).unwrap();

        let rows = list_task_runs(&conn, "pet-1", 10).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].task_id, "t1"); // 升序
        assert_eq!(rows[0].status, "ok");
        assert_eq!(rows[0].exit_code, Some(0));
        assert_eq!(rows[1].status, "cancelled");
        // task_id 唯一
        assert!(insert_task_run(&conn, &task_row("pet-1", "t1"), 100).is_err());
    }

    #[test]
    fn task_run_stale_running_marked_failed_on_next_insert() {
        let conn = mem_db();
        insert_task_run(&conn, &task_row("pet-1", "stale"), 100).unwrap();
        insert_task_run(&conn, &task_row("pet-1", "fresh"), 100).unwrap();
        let rows = list_task_runs(&conn, "pet-1", 10).unwrap();
        let stale = rows.iter().find(|r| r.task_id == "stale").unwrap();
        assert_eq!(stale.status, "failed");
        assert!(stale.output.contains("任务中断"));
    }

    #[test]
    fn stale_running_rows_are_failed_on_startup() {
        let conn = mem_db();
        insert_task_run(&conn, &task_row("pet-1", "old"), 100).unwrap();
        insert_task_run(&conn, &task_row("pet-2", "other-pet"), 100).unwrap();
        finish_task_run(&conn, "old", "ok", "", Some(0), 1).unwrap();
        // 两只桌宠各有一条 running：启动清理不分桌宠，已结束的不动
        insert_task_run(&conn, &task_row("pet-1", "r1"), 100).unwrap();
        insert_task_run(&conn, &task_row("pet-2", "r2"), 100).unwrap();
        assert_eq!(fail_stale_task_runs(&conn).unwrap(), 2);
        let stale = |pet: &str, id: &str| {
            list_task_runs(&conn, pet, 10)
                .unwrap()
                .into_iter()
                .find(|r| r.task_id == id)
                .unwrap()
        };
        assert_eq!(stale("pet-1", "r1").status, "failed");
        assert_eq!(stale("pet-2", "r2").status, "failed");
        assert_eq!(stale("pet-1", "old").status, "ok");
        // 幂等
        assert_eq!(fail_stale_task_runs(&conn).unwrap(), 0);
    }

    #[test]
    fn task_run_pruned_per_pet() {
        let conn = mem_db();
        for i in 0..5 {
            insert_task_run(&conn, &task_row("pet-1", &format!("t{i}")), 3).unwrap();
        }
        insert_task_run(&conn, &task_row("pet-2", "other"), 3).unwrap();
        let rows = list_task_runs(&conn, "pet-1", 50).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].task_id, "t2"); // 只留最新 3 条
        assert_eq!(list_task_runs(&conn, "pet-2", 50).unwrap().len(), 1);
    }
}
