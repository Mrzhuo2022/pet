//! 阶段 4 Agent 协作网关：
//! - 入站：本地 127.0.0.1 HTTP 服务 —— `POST /notify`（curl / hooks 快速通道）
//!   与 `POST /mcp`（MCP Streamable HTTP，无状态单响应，Claude Code / Codex / Gemini CLI 等
//!   MCP 兼容 agent 零脚本接入），Bearer token 鉴权。
//! - 出站：agent 任务派发 —— 桌宠把任务交给配置的 CLI agent 子进程（tokio::process），
//!   流式回传输出，退出码映射 done / failed 播报。
//!
//! 事件协议（Rust 唯一事实源，全广播前端按 petId 过滤）：
//! - `agent-notify` {petId, status, text}
//! - `agent-task-start` {petId, taskId, agentId, agentName, prompt, cwd}
//! - `agent-task-output` {petId, taskId, chunk}（≥500ms 节流）
//! - `agent-task-done` {petId, taskId, ok, cancelled, output, durationMs}
//! - `agent-prefs-changed`（通知配置变更） / `agents-changed`（agent 命令配置变更）

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
// axum 与 tauri 都有 State：命令签名用 TauriState
use tauri::State as TauriState;
use tokio_util::sync::CancellationToken;

use crate::chat::{now_ms, ChatDb, TaskRunRow, TASK_RUNS_KEEP_PER_PET};
use crate::petpack::{self, AgentProfile};

/// 最终回传的任务输出上限（字符，保留尾部——结论在最后）
const MAX_TASK_OUTPUT: usize = 100_000;
/// 运行期缓冲上限：任务可能输出几十 MB，不能等结束才 clamp
const MAX_TASK_BUFFER: usize = MAX_TASK_OUTPUT * 2;
/// 任务输出事件节流间隔
const OUTPUT_EMIT_INTERVAL: Duration = Duration::from_millis(500);
/// 单任务提示词上限（与 chat_send 对齐）
const MAX_PROMPT_CHARS: usize = 16_000;

// ---------- 网关令牌（系统凭据管理器） ----------
//
// settings.json 只存开关与端口；令牌存 Windows 凭据管理器（与 llm.rs 的 API key 同套方案），
// 凭据管理器不可用时降级 appData/agent-token.txt，再不行只用进程内会话令牌（重启失效）。

const KEYRING_ACCOUNT: &str = "agent-notify-token";

/// 凭据管理器与降级文件都不可用时的会话级兜底
static SESSION_TOKEN: Mutex<Option<String>> = Mutex::new(None);

fn fallback_token_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("agent-token.txt"))
}

fn set_session_token(v: Option<&str>) {
    if let Ok(mut g) = SESSION_TOKEN.lock() {
        *g = v.map(str::to_string);
    }
}

fn session_token() -> Option<String> {
    SESSION_TOKEN
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .filter(|s| !s.is_empty())
}

/// 读取网关 token：会话兜底 → 凭据管理器 → 降级文件；都没有返回空串
pub fn load_token(app: &AppHandle) -> String {
    if let Some(t) = session_token() {
        return t;
    }
    if let Ok(entry) = keyring::Entry::new(&app.config().identifier, KEYRING_ACCOUNT)
        && let Ok(k) = entry.get_password()
        && !k.is_empty()
    {
        return k;
    }
    fallback_token_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// 写 token：凭据管理器优先，失败降级文件，再失败存进程内（不阻断设置流程）
fn store_token(app: &AppHandle, token: &str) -> Result<(), String> {
    let keyring_ok = keyring::Entry::new(&app.config().identifier, KEYRING_ACCOUNT)
        .and_then(|e| e.set_password(token))
        .is_ok();
    if keyring_ok {
        if let Ok(p) = fallback_token_path(app) {
            let _ = std::fs::remove_file(p);
        }
        set_session_token(None);
        return Ok(());
    }
    let path = fallback_token_path(app)?;
    match std::fs::write(&path, token) {
        Ok(()) => {
            set_session_token(None);
            Ok(())
        }
        Err(e) => {
            eprintln!("[agent] 令牌持久化失败，仅本次运行有效: {e}");
            set_session_token(Some(token));
            Ok(())
        }
    }
}

/// 旧版本把 token 明文存在 settings.json：首次启动迁入凭据管理器并清除明文
fn migrate_legacy_token(app: &AppHandle) {
    let legacy = petpack::load_settings(app).agent_notify.token;
    if legacy.is_empty() {
        return;
    }
    let _ = store_token(app, &legacy);
    let _ = petpack::with_settings(app, |s| {
        s.agent_notify.token.clear();
        Ok(())
    });
    eprintln!("[agent] 网关令牌已从 settings.json 迁入系统凭据管理器");
}

/// 确保有令牌（启用服务前调用；没有就生成）
fn ensure_token(app: &AppHandle) -> String {
    let t = load_token(app);
    if !t.is_empty() {
        return t;
    }
    let t = gen_token();
    let _ = store_token(app, &t);
    t
}

// ---------- 通知核心 ----------

/// 单条播报文本上限（字符）
const MAX_NOTIFY_CHARS: usize = 500;

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NotifyReq {
    /// done | failed | info（其余归为 info）
    pub status: String,
    pub text: String,
    /// 目标桌宠；缺省取第一只
    pub pet_id: Option<String>,
}

impl NotifyReq {
    pub fn normalized(mut self) -> Self {
        self.status = match self.status.as_str() {
            "done" | "failed" => self.status,
            _ => "info".to_string(),
        };
        self
    }
}

/// 解析目标桌宠：显式 petId 优先，缺省取第一只
fn resolve_pet(app: &AppHandle, pet_id: Option<&str>) -> Result<String, String> {
    let settings = petpack::load_settings(app);
    if let Some(id) = pet_id {
        if settings.pets.iter().any(|p| p.id == id) {
            return Ok(id.to_string());
        }
        return Err(format!("桌宠 {id} 不存在"));
    }
    settings
        .pets
        .first()
        .map(|p| p.id.clone())
        .ok_or_else(|| "还没有桌宠".to_string())
}

fn notify_core(app: &AppHandle, req: NotifyReq) -> Result<String, String> {
    let req = req.normalized();
    if req.text.trim().is_empty() {
        return Err("text 不能为空".into());
    }
    // 文本会进气泡和语音：请求体上限 2MB，没有这道闸一条播报能念几分钟
    if req.text.chars().count() > MAX_NOTIFY_CHARS {
        return Err(format!("text 过长（上限 {MAX_NOTIFY_CHARS} 字，建议一句话）"));
    }
    let pet_id = resolve_pet(app, req.pet_id.as_deref())?;
    let _ = app.emit(
        "agent-notify",
        json!({"petId": pet_id, "status": req.status, "text": req.text.trim()}),
    );
    Ok(pet_id)
}

// ---------- HTTP 服务 ----------

/// 服务运行句柄（重启 = 取消旧 + 起新）
pub struct AgentServer(Mutex<Option<ServerHandle>>);

/// 最近一次网关启动失败的原因（None = 正常运行 / 未启用）。
/// 设置窗往往比失败事件晚打开：要能主动查到，不能只靠 agent-gateway-status 广播
static GATEWAY_ERROR: Mutex<Option<String>> = Mutex::new(None);

fn set_gateway_error(err: Option<String>) {
    if let Ok(mut g) = GATEWAY_ERROR.lock() {
        *g = err;
    }
}

/// 设置窗初始化时读取网关状态（补上监听器挂载之前的空白期）
#[tauri::command]
pub fn agent_gateway_status() -> Option<String> {
    GATEWAY_ERROR.lock().ok().and_then(|g| g.clone())
}

pub struct ServerHandle {
    cancel: CancellationToken,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl Default for AgentServer {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

/// 启动时调用（setup 派发到异步运行时）：读配置，按需确保 token 并拉起服务
pub async fn startup(app: &AppHandle) {
    // 上次会话崩溃时残留的 running 任务记录：启动即标成失败，任务历史不再显示「运行中」
    if let Err(e) = app.state::<ChatDb>().with_conn(app, |c| {
        crate::chat::fail_stale_task_runs(c).map(|_| ())
    }) {
        eprintln!("[agent] 清理残留任务记录失败: {e}");
    }
    migrate_legacy_token(app);
    if !petpack::load_settings(app).agent_notify.enabled {
        return;
    }
    // 首次启用还没有 token：生成并存入凭据管理器
    ensure_token(app);
    apply_server(app, app.state::<AgentServer>()).await;
}

/// 按当前配置重启/停止服务（update_agent_notify 调用）
pub async fn apply_server(app: &AppHandle, server: TauriState<'_, AgentServer>) {
    // 停旧：取消 + 短暂等待释放端口
    let old = server.0.lock().ok().and_then(|mut g| g.take());
    if let Some(h) = old {
        h.cancel.cancel();
        // 优雅关闭会等在途请求结束；超时说明还有请求挂着、旧 listener 没放开端口。
        // 只丢掉 JoinHandle 不会停掉它，新服务 bind 同一端口必然失败——必须 abort
        let mut task = h.task;
        let drained = tokio::time::timeout(Duration::from_millis(800), std::future::poll_fn(|cx| {
            std::future::Future::poll(std::pin::Pin::new(&mut task), cx).map(|_| ())
        }))
        .await
        .is_ok();
        if !drained {
            task.abort();
        }
    }
    let prefs = petpack::load_settings(app).agent_notify;
    if !prefs.enabled {
        eprintln!("[agent] 通知网关已停止");
        set_gateway_error(None);
        return;
    }
    let cancel = CancellationToken::new();
    let app2 = app.clone();
    let cancel2 = cancel.clone();
    let task = tauri::async_runtime::spawn(async move {
        let app_status = app2.clone();
        if let Err(e) = serve(app2, cancel2).await {
            eprintln!("[agent] 通知网关启动失败: {e}");
            set_gateway_error(Some(e.clone()));
            // 以前只写 stderr：端口被占用时设置页仍显示「已开启」，全部不通却无从排查
            let _ = app_status.emit("agent-gateway-status", json!({"running": false, "error": e}));
        }
    });
    if let Ok(mut g) = server.0.lock() {
        *g = Some(ServerHandle { cancel, task });
    }
}

async fn serve(app: AppHandle, cancel: CancellationToken) -> Result<(), String> {
    let port = petpack::load_settings(&app).agent_notify.port;
    let router = Router::new()
        .route("/notify", post(notify_handler))
        .route("/mcp", post(mcp_handler))
        .with_state(app.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("绑定 127.0.0.1:{port} 失败: {e}"))?;
    eprintln!("[agent] 通知网关已启动 http://127.0.0.1:{port}");
    set_gateway_error(None);
    // 设置页据此显示网关真实状态（绑定失败会走另一条分支发 running:false + 原因）
    let _ = app.emit("agent-gateway-status", json!({"running": true, "error": null}));
    axum::serve(listener, router)
        .with_graceful_shutdown(async move { cancel.cancelled().await })
        .await
        .map_err(|e| e.to_string())
}

/// Bearer token 校验（token 在凭据管理器，逐请求读取保证改完即生效）
fn check_auth(headers: &HeaderMap, token: &str) -> Result<(), (&'static str, &'static str)> {
    if token.is_empty() {
        return Err(("token 未生成（启用一次通知服务即可）", "no-token"));
    }
    let got = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    if !constant_time_eq(got, token) {
        return Err(("token 不匹配", "bad-token"));
    }
    Ok(())
}

/// 逐字节比较，不因首个不同字节的位置提前返回（令牌校验不泄露前缀匹配长度）
fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes().zip(b.bytes()).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

async fn notify_handler(
    State(app): State<AppHandle>,
    headers: HeaderMap,
    body: String,
) -> impl IntoResponse {
    let token = load_token(&app);
    if let Err((msg, code)) = check_auth(&headers, &token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"ok": false, "error": code, "message": msg})),
        );
    }
    let req: NotifyReq = match serde_json::from_str(&body) {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"ok": false, "error": "bad-request", "message": e.to_string()})),
            )
        }
    };
    match notify_core(&app, req) {
        Ok(pet) => (
            StatusCode::OK,
            Json(json!({"ok": true, "petId": pet})),
        ),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "no-target", "message": e})),
        ),
    }
}

async fn mcp_handler(
    State(app): State<AppHandle>,
    headers: HeaderMap,
    body: String,
) -> axum::response::Response {
    let token = load_token(&app);
    if let Err((msg, code)) = check_auth(&headers, &token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32000, "message": msg, "data": code}})),
        )
            .into_response();
    }
    let outcome = handle_mcp_request(&body);
    // 业务动作在纯函数之外执行（可测性：handle_mcp_request 不碰 IO）
    let mut response = outcome.response;
    if let Some(action) = outcome.action {
        let exec = match action {
            GatewayAction::Notify(req) => notify_core(&app, req).map(|_| Value::Null),
            GatewayAction::PetTool { name, pet_id, args } => match resolve_pet(&app, pet_id.as_deref())
            {
                Ok(pet) => crate::tools::run_tool(&app, &pet, &name, &args, None)
                    .await
                    .map(|text| {
                        // 用真实执行结果替换占位响应（tools/call 的 content 就是工具返回文本）
                        rpc_ok(
                            &outcome.id,
                            json!({"content": [{"type": "text", "text": text}], "isError": false}),
                        )
                    }),
                Err(e) => Err(e),
            },
        };
        match exec {
            // 工具执行失败按 MCP 规范在带内报告（HTTP 200 + isError），不走 JSON-RPC 错误：
            // 严格的客户端遇到 400 只会抛通用错误，模型拿不到具体原因
            Err(e) => {
                response = Some(rpc_ok(
                    &outcome.id,
                    json!({"content": [{"type": "text", "text": format!("工具执行失败：{e}")}], "isError": true}),
                ));
            }
            // Notify 成功：Value::Null 占位，保留原响应文本
            Ok(v) if v.is_null() => {}
            Ok(v) => response = Some(v),
        }
    }
    let status = StatusCode::from_u16(outcome.status).unwrap_or(StatusCode::OK);
    match response {
        Some(v) => (status, Json(v)).into_response(),
        // 通知类请求（notifications/*）：202 Accepted，无响应体（规范要求不带 body）
        None => status.into_response(),
    }
}

// ---------- MCP 协议（纯函数，可单测） ----------

pub enum GatewayAction {
    Notify(NotifyReq),
    /// 桌宠控制工具（play_motion/set_outfit/add_todo/create_alarm/list_reminders），
    /// 执行体在 tools::run_tool —— MCP tools/call 与聊天工具共用同一实现
    PetTool {
        name: String,
        pet_id: Option<String>,
        args: Value,
    },
}

pub struct McpOutcome {
    /// HTTP 状态码
    pub status: u16,
    /// JSON-RPC 响应；None = 通知类请求（202 无响应体）
    pub response: Option<Value>,
    /// 需要在 IO 层执行的业务动作
    pub action: Option<GatewayAction>,
    /// 原始请求 id（业务动作执行失败时回错误响应要用）
    pub id: Value,
}

fn rpc_ok(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn rpc_err(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

const NOTIFY_TOOL: &str = "notify_user";

fn notify_tool_def() -> Value {
    json!({
        "name": NOTIFY_TOOL,
        "description": "让桌面上的桌宠播报一条消息（动作+气泡+语音）。任务完成用 status=done，失败用 failed，普通提醒用 info。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "status": {"type": "string", "enum": ["done", "failed", "info"], "description": "播报类型"},
                "text": {"type": "string", "description": "要播报的内容（建议一句话，简洁）"},
                "petId": {"type": "string", "description": "目标桌宠 id；省略则播给默认桌宠"}
            },
            "required": ["status", "text"]
        }
    })
}

/// 无状态 MCP Streamable HTTP：每个 POST 独立处理，直接回 JSON 响应
/// （MCP 规范允许服务器返回 application/json；本服务不主动推送，不支持 GET SSE）
pub fn handle_mcp_request(body: &str) -> McpOutcome {
    let v: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => {
            return McpOutcome {
                status: 400,
                response: Some(rpc_err(&Value::Null, -32700, "Parse error")),
                action: None,
                id: Value::Null,
            }
        }
    };
    let method = v["method"].as_str().unwrap_or_default();
    let id = v["id"].clone();

    // 通知类请求：202 无响应体
    if id.is_null() {
        return McpOutcome { status: 202, response: None, action: None, id };
    }

    match method {
        "initialize" => {
            // 回显客户端协议版本（互操作最稳），没有就给最新已知版
            let pv = v["params"]["protocolVersion"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(Value::from)
                .unwrap_or_else(|| Value::from("2025-06-18"));
            McpOutcome {
                status: 200,
                response: Some(rpc_ok(
                    &id,
                    json!({
                        "protocolVersion": pv,
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "pet-desktop", "version": env!("CARGO_PKG_VERSION")}
                    }),
                )),
                action: None,
                id,
            }
        }
        "tools/list" => {
            let mut tools = vec![notify_tool_def()];
            tools.extend(crate::tools::mcp_tool_defs());
            McpOutcome {
                status: 200,
                response: Some(rpc_ok(&id, json!({"tools": tools}))),
                action: None,
                id,
            }
        }
        "tools/call" => {
            let name = v["params"]["name"].as_str().unwrap_or_default();
            if name == NOTIFY_TOOL {
                let args = &v["params"]["arguments"];
                let req = NotifyReq {
                    status: args["status"].as_str().unwrap_or("info").to_string(),
                    text: args["text"].as_str().unwrap_or_default().to_string(),
                    pet_id: args["petId"].as_str().map(|s| s.to_string()),
                };
                if req.text.trim().is_empty() {
                    return McpOutcome {
                        status: 200,
                        response: Some(rpc_err(&id, -32602, "text 不能为空")),
                        action: None,
                        id,
                    };
                }
                McpOutcome {
                    status: 200,
                    response: Some(rpc_ok(
                        &id,
                        json!({"content": [{"type": "text", "text": "好的，这就转告桌宠。"}], "isError": false}),
                    )),
                    action: Some(GatewayAction::Notify(req)),
                    id,
                }
            } else if crate::tools::MCP_PET_TOOLS.contains(&name) {
                // 桌宠控制工具：执行期失败由 IO 层回 isError
                let args = &v["params"]["arguments"];
                // arguments 不是对象（字符串/数组）时不能当空参数执行——
                // 缺省会落到各工具的默认值上（比如把服装重置成默认）
                if !args.is_null() && !args.is_object() {
                    return McpOutcome {
                        status: 200,
                        response: Some(rpc_err(&id, -32602, "arguments 必须是对象")),
                        action: None,
                        id,
                    };
                }
                McpOutcome {
                    status: 200,
                    response: Some(rpc_ok(
                        &id,
                        json!({"content": [{"type": "text", "text": "已执行"}], "isError": false}),
                    )),
                    action: Some(GatewayAction::PetTool {
                        name: name.to_string(),
                        pet_id: args["petId"].as_str().map(|s| s.to_string()),
                        args: args.clone(),
                    }),
                    id,
                }
            } else {
                McpOutcome {
                    status: 200,
                    response: Some(rpc_err(&id, -32602, &format!("未知工具: {name}"))),
                    action: None,
                    id,
                }
            }
        }
        "ping" => McpOutcome {
            status: 200,
            response: Some(rpc_ok(&id, json!({}))),
            action: None,
            id,
        },
        other => McpOutcome {
            status: 200,
            response: Some(rpc_err(&id, -32601, &format!("未知方法: {other}"))),
            action: None,
            id,
        },
    }
}

// ---------- 出站任务派发 ----------

#[derive(Default)]
pub struct AgentTasks(Mutex<HashMap<String, TaskSlot>>);

/// 任务槽位带 task_id：收尾按 id 匹配删除，
/// 否则"停 A 立刻派 B"时 A 的收尾会误删 B 的令牌（B 无法停止、busy 检查失效）
struct TaskSlot {
    token: CancellationToken,
    task_id: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TaskSendArgs {
    pub pet_id: String,
    pub agent_id: String,
    /// 子进程工作目录
    pub cwd: String,
    pub prompt: String,
}

/// {prompt} 占位符展开
fn expand_args(args: &[String], prompt: &str) -> Vec<String> {
    args.iter()
        .map(|a| a.replace("{prompt}", prompt))
        .collect()
}

/// 派发成功的返回（聊天 dispatch_task 工具要转述给模型）
pub struct SpawnedTask {
    pub task_id: String,
    pub agent_name: String,
}

/// 派发一个 agent 任务（task_send 命令与聊天 dispatch_task 工具共用）：
/// 校验 → 落库 → 占用同宠槽位 → spawn run_task（start/output/done 事件由 run_task 发）。
/// agent_id/cwd 缺省：第一个配置的 agent / 用户主目录。
pub async fn spawn_task(
    app: &AppHandle,
    db: &ChatDb,
    tasks: &AgentTasks,
    pet_id: &str,
    agent_id: Option<&str>,
    cwd: Option<&str>,
    prompt: &str,
) -> Result<SpawnedTask, String> {
    let prompt = prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("任务内容不能为空".into());
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err(format!("任务过长（上限 {MAX_PROMPT_CHARS} 字符）"));
    }
    // 读失败必须报错：load_settings 会把瞬时 IO 错误吞成默认配置，
    // 那就把任务派给了用户没配置的内置 agent
    let settings = petpack::try_load_settings(app)?;
    let agent = match agent_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => settings
            .agents
            .iter()
            .find(|a| a.id == id)
            .ok_or_else(|| format!("找不到 agent 配置 {id}（设置 → 全局设置 → Agent 协作）"))?
            .clone(),
        None => settings
            .agents
            .first()
            .cloned()
            .ok_or_else(|| "还没有配置任何 agent（设置 → 全局设置 → Agent 协作）".to_string())?,
    };
    if agent.command.trim().is_empty() {
        return Err("agent 命令未配置".into());
    }
    let cwd = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => c.to_string(),
        None => std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into()),
    };
    validate_task_directory(&cwd)?;
    let task_id = format!(
        "t{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    // 同宠单任务：清掉已取消残留 → 检查 → 占用，一次临界区完成
    // （分两次加锁时并发派发可能同时通过检查，两只任务抢同一个槽位）
    let token = CancellationToken::new();
    {
        let mut guard = tasks.0.lock().map_err(|_| "锁中毒".to_string())?;
        guard.retain(|_, t| !t.token.is_cancelled());
        if guard.contains_key(pet_id) {
            return Err("这只桌宠还有任务在跑".into());
        }
        guard.insert(pet_id.to_string(), TaskSlot { token: token.clone(), task_id: task_id.clone() });
    }
    // 落库（含残留 running 清理与裁剪）；失败仅降级为内存态，不阻断派发
    let record = TaskRunRow {
        id: 0,
        pet_id: pet_id.to_string(),
        task_id: task_id.clone(),
        agent_id: agent.id.clone(),
        agent_name: agent.name.clone(),
        cwd: cwd.clone(),
        prompt: prompt.clone(),
        output: String::new(),
        status: "running".into(),
        exit_code: None,
        duration_ms: 0,
        created_at: now_ms(),
    };
    if let Err(e) = db.with_conn(app, |c| {
        crate::chat::insert_task_run(c, &record, TASK_RUNS_KEEP_PER_PET).map(|_| ())
    }) {
        eprintln!("[agent] 任务记录落库失败（继续以内存态运行）: {e}");
    }

    let app2 = app.clone();
    let pet_id2 = pet_id.to_string();
    let task_id2 = task_id.clone();
    let agent_name = agent.name.clone();
    tauri::async_runtime::spawn(async move {
        run_task(app2, pet_id2, task_id2, agent, cwd, prompt, token).await;
    });
    Ok(SpawnedTask { task_id, agent_name })
}

fn validate_task_directory(cwd: &str) -> Result<(), String> {
    use std::path::{Component, Path, Prefix};
    let path = Path::new(cwd);
    let local = matches!(path.components().next(), Some(Component::Prefix(prefix))
        if matches!(prefix.kind(), Prefix::Disk(_)));
    if !local || !path.is_absolute() {
        return Err("工作目录必须是 Windows 本地磁盘的绝对路径".into());
    }
    if !path.is_dir() {
        return Err(format!("工作目录不存在: {cwd}"));
    }
    Ok(())
}

#[tauri::command]
pub async fn choose_task_directory(window: WebviewWindow) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if window.label() != "chat" {
        return Err("请在聊天窗口选择工作目录".into());
    }
    let directory = tauri::async_runtime::spawn_blocking(move || {
        window.dialog().file().set_parent(&window).blocking_pick_folder()
    }).await.map_err(|e| e.to_string())?;
    let Some(directory) = directory else { return Ok(None) };
    let path = directory.into_path().map_err(|e| e.to_string())?;
    let cwd = path.to_str().ok_or("工作目录含不可用的字符")?;
    validate_task_directory(cwd)?;
    Ok(Some(cwd.to_string()))
}

#[tauri::command]
pub async fn task_send(
    window: WebviewWindow,
    app: AppHandle,
    tasks: TauriState<'_, AgentTasks>,
    db: TauriState<'_, ChatDb>,
    args: TaskSendArgs,
) -> Result<(), String> {
    if window.label() != "chat" {
        return Err("请在聊天窗口派发任务".into());
    }
    spawn_task(&app, &db, &tasks, &args.pet_id, Some(&args.agent_id), Some(&args.cwd), &args.prompt)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn task_stop(window: WebviewWindow, tasks: TauriState<'_, AgentTasks>, pet_id: String) -> Result<(), String> {
    if window.label() != "chat" {
        return Err("请在聊天窗口停止任务".into());
    }
    let token = tasks
        .0
        .lock()
        .map_err(|_| "锁中毒".to_string())?
        .get(&pet_id)
        .map(|t| t.token.clone());
    if let Some(t) = token {
        t.cancel();
    }
    Ok(())
}

/// 任务历史（时间升序，最近 limit 条；崩溃残留的 running 行在下次派发时清理）
#[tauri::command]
pub fn task_list(
    window: WebviewWindow,
    app: AppHandle,
    db: TauriState<'_, ChatDb>,
    tasks: TauriState<'_, AgentTasks>,
    pet_id: String,
) -> Result<Vec<TaskRunRow>, String> {
    if window.label() != "chat" {
        return Err("请在聊天窗口查看任务".into());
    }
    let active = tasks.0.lock().map_err(|_| "锁中毒".to_string())?;
    let mut rows = db.with_conn(&app, |c| crate::chat::list_task_runs(c, &pet_id, 20))?;
    for row in &mut rows {
        if row.status == "running" && active.get(&pet_id).is_none_or(|task| task.task_id != row.task_id) {
            row.status = "failed".into();
            row.output.push_str("\n（任务已中断）");
        }
    }
    Ok(rows)
}

/// 任务输出缓冲 + 节流推送
struct TaskLog {
    buf: String,
    emitted: usize,
    last_emit: Instant,
}

impl TaskLog {
    fn new() -> Self {
        Self { buf: String::new(), emitted: 0, last_emit: Instant::now() }
    }
}

fn push_task_output(app: &AppHandle, pet_id: &str, task_id: &str, log: &Mutex<TaskLog>, line: &str) {
    let chunk = {
        let g = &mut match log.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        g.buf.push_str(line);
        g.buf.push('\n');
        trim_task_buffer(g);
        if g.last_emit.elapsed() < OUTPUT_EMIT_INTERVAL {
            return;
        }
        let chunk = g.buf[g.emitted..].to_string();
        g.emitted = g.buf.len();
        g.last_emit = Instant::now();
        chunk
    };
    if !chunk.is_empty() {
        let _ = app.emit(
            "agent-task-output",
            json!({"petId": pet_id, "taskId": task_id, "chunk": chunk}),
        );
    }
}

/// agent 进程退出后等待管道读尽的时限；超时说明有后台进程还持有管道写端
const READER_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);

/// Windows 取消任务要杀整棵进程树：agent 命令常是 .cmd 包装（经 cmd.exe 转发）
/// 或自身派生子进程，只杀直接子进程时孙进程仍持有 stdout/stderr 管道写端，
/// readers 永不 EOF → run_task 永久挂起、DB 行卡 running
async fn kill_process_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        // 用系统目录的绝对路径：按裸名查找会先搜当前目录，任务目录里被人放一个同名 exe 就会被执行
        let taskkill = std::env::var("SystemRoot")
            .map(|root| format!(r"{root}\System32\taskkill.exe"))
            .unwrap_or_else(|_| "taskkill".into());
        let _ = tokio::process::Command::new(taskkill)
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await;
    }
    let _ = child.kill().await;
}

/// 子进程输出解码：优先 UTF-8，失败按 GBK（Windows 控制台程序常见）再解一次。
/// 之前的 `lines()` 遇到非法 UTF-8 会直接结束读取，日志从第一行中文开始全丢。
fn decode_output_line(bytes: &[u8]) -> String {
    let mut line = bytes;
    if line.last() == Some(&b'\n') {
        line = &line[..line.len() - 1];
    }
    if line.last() == Some(&b'\r') {
        line = &line[..line.len() - 1];
    }
    match std::str::from_utf8(line) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::GBK.decode(line).0.into_owned(),
    }
}

/// 运行期裁掉缓冲前部，只保留尾部 MAX_TASK_OUTPUT 字节；
/// 同时把已发射位置前移，避免下一段 chunk 从被裁掉的区间切起。
fn trim_task_buffer(g: &mut TaskLog) {
    if g.buf.len() <= MAX_TASK_BUFFER {
        return;
    }
    let mut cut = g.buf.len() - MAX_TASK_OUTPUT;
    while cut < g.buf.len() && !g.buf.is_char_boundary(cut) {
        cut += 1;
    }
    g.buf.drain(..cut);
    g.emitted = g.emitted.saturating_sub(cut);
}

async fn run_task(
    app: AppHandle,
    pet_id: String,
    task_id: String,
    agent: AgentProfile,
    cwd: String,
    prompt: String,
    token: CancellationToken,
) {
    let started = Instant::now();
    let _ = app.emit(
        "agent-task-start",
        json!({"petId": pet_id, "taskId": task_id, "agentId": agent.id, "agentName": agent.name, "prompt": prompt, "cwd": cwd}),
    );

    let argv = expand_args(&agent.args, &prompt);
    // .cmd/.bat 包装要经 cmd.exe 转发，多行参数会被它截断：先折成单行（语义不变，只是换了空白）
    let shim = {
        let c = agent.command.trim().to_ascii_lowercase();
        c.ends_with(".cmd") || c.ends_with(".bat")
    };
    let argv: Vec<String> = if shim {
        argv.into_iter().map(|a| a.replace(['\r', '\n'], " ")).collect()
    } else {
        argv
    };
    let mut cmd = tokio::process::Command::new(&agent.command);
    cmd.args(&argv)
        .current_dir(&cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // 不闪控制台黑窗
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let output = match cmd.spawn() {
        Ok(mut child) => {
            let log = std::sync::Arc::new(Mutex::new(TaskLog::new()));
            let mut readers = Vec::new();
            // stdout/stderr 是不同类型，统一装箱成 AsyncRead
            let mut pipes: Vec<Box<dyn tokio::io::AsyncRead + Unpin + Send>> = Vec::new();
            if let Some(s) = child.stdout.take() {
                pipes.push(Box::new(s));
            }
            if let Some(s) = child.stderr.take() {
                pipes.push(Box::new(s));
            }
            for pipe in pipes {
                let log2 = log.clone();
                let app2 = app.clone();
                let pet2 = pet_id.clone();
                let task2 = task_id.clone();
                readers.push(tauri::async_runtime::spawn(async move {
                    use tokio::io::AsyncReadExt;
                    let mut reader = pipe;
                    let mut chunk = [0u8; 8192];
                    let mut pending: Vec<u8> = Vec::new();
                    loop {
                        match reader.read(&mut chunk).await {
                            Ok(0) => break,
                            Ok(n) => {
                                pending.extend_from_slice(&chunk[..n]);
                                while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
                                    let line: Vec<u8> = pending.drain(..=pos).collect();
                                    let text = decode_output_line(&line);
                                    push_task_output(&app2, &pet2, &task2, &log2, &text);
                                }
                                // 无换行的巨流（进度条刷屏/二进制输出）：
                                // 单行缓冲也要有上限，不能只裁聚合后的 log
                                if pending.len() > MAX_TASK_BUFFER {
                                    let text = decode_output_line(&pending);
                                    push_task_output(&app2, &pet2, &task2, &log2, &text);
                                    pending.clear();
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    if !pending.is_empty() {
                        let text = decode_output_line(&pending);
                        push_task_output(&app2, &pet2, &task2, &log2, &text);
                    }
                }));
            }

            // 等退出或取消（取消 = 杀整棵进程树）
            let cancelled = token.is_cancelled();
            let status = tokio::select! {
                s = child.wait() => s,
                _ = token.cancelled() => {
                    kill_process_tree(&mut child).await;
                    child.wait().await
                }
            };
            // 管道随进程退出关闭，收尾读完整输出。但 agent 留下的后台进程（dev server、
            // watcher）会继承管道写端，EOF 永不到来——必须加超时，否则任务永不结束、
            // 槽位不释放、「停止」也无效，只能重启应用
            let drained = tokio::time::timeout(READER_DRAIN_TIMEOUT, async {
                for r in &mut readers {
                    let _ = r.await;
                }
            })
            .await;
            if drained.is_err() {
                // 还有后台进程攥着管道：不再等 EOF，停掉读取任务（已发出的输出保留）
                for r in readers {
                    r.abort();
                }
            }
            let exit_code: Option<i64> = status.as_ref().ok().and_then(|s| s.code()).map(i64::from);
            // 流式期间节流推送过，收尾读全量（done 事件里前端整体替换）
            let full_output = {
                match log.lock() {
                    Ok(g) => clamp_output(&g.buf),
                    Err(_) => String::new(),
                }
            };
            (exit_code, cancelled || token.is_cancelled(), full_output)
        }
        Err(e) => {
            // spawn 失败（命令不存在等）
            (None, false, format!("启动 agent 失败: {e}"))
        }
    };

    let (exit_code, cancelled, output) = output;
    let ok = !cancelled && exit_code == Some(0);
    let duration_ms = started.elapsed().as_millis() as i64;
    let status_str = if cancelled {
        "cancelled"
    } else if ok {
        "ok"
    } else {
        "failed"
    };
    // 结束态回写（失败仅打日志，不影响前端已收到的 done 事件）
    let persisted = app.state::<ChatDb>().with_conn(&app, |c| {
        crate::chat::finish_task_run(c, &task_id, status_str, &output, exit_code, duration_ms)
    });
    if let Err(e) = &persisted {
        eprintln!("[agent] 任务结束回写失败: {e}");
    }
    if let Ok(mut g) = app.state::<AgentTasks>().0.lock() {
        // 只删自己的槽位：取消后立刻派的新任务可能已占用同一 pet_id
        if g.get(&pet_id).is_some_and(|t| t.task_id == task_id) {
            g.remove(&pet_id);
        }
    }
    let _ = app.emit(
        "agent-task-done",
        json!({
            "petId": pet_id, "taskId": task_id, "ok": ok, "cancelled": cancelled,
            "exitCode": exit_code, "output": output, "durationMs": duration_ms,
            "resultAvailable": persisted.is_ok(),
        }),
    );
    if persisted.is_ok() {
        crate::task_result::show(&app, crate::task_result::Notification {
            task_id, pet_id, agent_name: agent.name, status: status_str,
        });
    }
}

/// 输出超长时保留尾部（结论一般在最后）
fn clamp_output(s: &str) -> String {
    let total = s.chars().count();
    if total <= MAX_TASK_OUTPUT {
        return s.to_string();
    }
    let skip = total - MAX_TASK_OUTPUT;
    let tail: String = s.chars().skip(skip).collect();
    format!("…（前 {skip} 字符已省略）…\n{tail}")
}

// ---------- 配置命令 ----------

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentNotifyPatch {
    pub enabled: Option<bool>,
    pub port: Option<u16>,
    pub regenerate_token: Option<bool>,
}

/// 设置页展示用（含 token，但 token 不落 settings.json）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentNotifyView {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPrefsView {
    pub notify: AgentNotifyView,
}

#[tauri::command]
pub async fn update_agent_notify(
    window: WebviewWindow,
    app: AppHandle,
    server: TauriState<'_, AgentServer>,
    patch: AgentNotifyPatch,
) -> Result<AgentPrefsView, String> {
    // 网关配置只在设置页改：改端口/重置令牌能把通知服务重启到别的端口上
    petpack::ensure_settings_caller(&window)?;
    petpack::with_settings(&app, |s| {
        if let Some(v) = patch.enabled {
            s.agent_notify.enabled = v;
        }
        if let Some(v) = patch.port {
            s.agent_notify.port = v; // 非法端口在启动时报错，这里只收范围
        }
        Ok(())
    })?;
    let prefs = petpack::load_settings(&app).agent_notify;
    // 首次启用或手动重置：生成新 token 存凭据管理器
    let need_token = patch.regenerate_token == Some(true)
        || (prefs.enabled && load_token(&app).is_empty());
    if need_token {
        store_token(&app, &gen_token())?;
    }
    apply_server(&app, server).await;
    let view = AgentPrefsView {
        notify: AgentNotifyView {
            enabled: prefs.enabled,
            port: prefs.port,
            token: load_token(&app),
        },
    };
    let _ = app.emit("agent-prefs-changed", &view);
    Ok(view)
}

/// 读取网关令牌（凭据管理器/降级文件；设置页展示与复制用）
#[tauri::command]
pub fn agent_notify_token(window: WebviewWindow, app: AppHandle) -> Result<String, String> {
    // 网关令牌只给设置页展示/复制
    petpack::ensure_settings_caller(&window)?;
    Ok(load_token(&app))
}

#[tauri::command]
pub fn update_agents(
    window: WebviewWindow,
    app: AppHandle,
    agents: Vec<AgentProfile>,
) -> Result<Vec<AgentProfile>, String> {
    // agent 命令配置决定子进程执行什么，只能在设置页改
    petpack::ensure_settings_caller(&window)?;
    // 清洗：去空项、去重 id
    let mut seen = std::collections::HashSet::new();
    let cleaned: Vec<AgentProfile> = agents
        .into_iter()
        .filter(|a| !a.id.trim().is_empty() && !a.command.trim().is_empty())
        .map(|mut a| {
            a.id = a.id.trim().to_string();
            a.name = if a.name.trim().is_empty() { a.id.clone() } else { a.name.trim().to_string() };
            a.command = a.command.trim().to_string();
            a.args.retain(|s| !s.is_empty());
            a
        })
        .filter(|a| seen.insert(a.id.clone()))
        .collect();
    petpack::with_settings(&app, |s| {
        s.agents = cleaned.clone();
        Ok(())
    })?;
    let _ = app.emit("agents-changed", &cleaned);
    Ok(cleaned)
}

/// 32 位小写十六进制 token
fn gen_token() -> String {
    let mut b = [0u8; 16];
    rand::rng().fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

// ---------- 测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_is_32_hex() {
        let t = gen_token();
        assert_eq!(t.len(), 32);
        assert!(t.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(gen_token(), t);
    }

    #[test]
    fn expand_prompt_placeholder() {
        let argv = expand_args(&["-p".into(), "{prompt}".into(), "--x={prompt}".into()], "hi there");
        assert_eq!(argv, vec!["-p", "hi there", "--x=hi there"]);
    }

    #[test]
    fn clamp_keeps_tail() {
        let long: String = "x".repeat(MAX_TASK_OUTPUT + 10);
        let clamped = clamp_output(&long);
        assert!(clamped.chars().count() <= MAX_TASK_OUTPUT + 20);
        assert!(clamped.starts_with("…"));
    }

    #[test]
    fn task_buffer_caps_during_streaming() {
        let mut log = TaskLog::new();
        for _ in 0..1000 {
            log.buf.push_str(&"x".repeat(1000));
            log.buf.push('\n');
            trim_task_buffer(&mut log);
        }
        assert!(log.buf.len() <= MAX_TASK_BUFFER);
        assert!(log.buf.len() >= MAX_TASK_OUTPUT);
        // 已发射位置必须仍然落在缓冲内且是字符边界
        log.emitted = log.buf.len();
        trim_task_buffer(&mut log);
        assert!(log.emitted <= log.buf.len());
        assert!(log.buf.is_char_boundary(log.emitted));
    }

    #[test]
    fn decode_output_line_handles_utf8_and_gbk() {
        assert_eq!(decode_output_line("构建成功\n".as_bytes()), "构建成功");
        // “你好”的 GBK 字节：C4 E3 BA C3
        assert_eq!(decode_output_line(&[0xC4, 0xE3, 0xBA, 0xC3, b'\n']), "你好");
        assert_eq!(decode_output_line(b"plain\r\n"), "plain");
    }

    fn call(body: &str) -> McpOutcome {
        handle_mcp_request(body)
    }

    #[test]
    fn mcp_parse_error() {
        let o = call("not json");
        assert_eq!(o.status, 400);
        assert_eq!(o.response.unwrap()["error"]["code"], -32700);
    }

    #[test]
    fn mcp_notification_202() {
        let o = call(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!(o.status, 202);
        assert!(o.response.is_none());
    }

    #[test]
    fn mcp_initialize_echoes_protocol_version() {
        let o = call(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#);
        let r = o.response.unwrap();
        assert_eq!(o.status, 200);
        assert_eq!(r["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(r["result"]["serverInfo"]["name"], "pet-desktop");
    }

    #[test]
    fn mcp_initialize_defaults_protocol_version() {
        let o = call(r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#);
        assert_eq!(o.response.unwrap()["result"]["protocolVersion"], "2025-06-18");
    }

    #[test]
    fn mcp_tools_list_has_notify_user_and_pet_tools() {
        let o = call(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let resp = o.response.unwrap();
        let tools = resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1 + crate::tools::MCP_PET_TOOLS.len());
        assert_eq!(tools[0]["name"], "notify_user");
        assert_eq!(tools[0]["inputSchema"]["required"][0], "status");
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&crate::tools::TOOL_PLAY_MOTION));
        assert!(names.contains(&crate::tools::TOOL_ADD_TODO));
    }

    #[test]
    fn mcp_tools_call_pet_tool_yields_action() {
        let o = call(
            r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"play_motion","arguments":{"action":"done","petId":"pet-1"}}}"#,
        );
        assert_eq!(o.status, 200);
        match o.action {
            Some(GatewayAction::PetTool { name, pet_id, args }) => {
                assert_eq!(name, "play_motion");
                assert_eq!(pet_id.as_deref(), Some("pet-1"));
                assert_eq!(args["action"], "done");
            }
            _ => panic!("expected pet tool action"),
        }
    }

    #[test]
    fn mcp_tools_call_pet_tool_without_pet_id() {
        let o = call(
            r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"add_todo","arguments":{"text":"买牛奶"}}}"#,
        );
        match o.action {
            Some(GatewayAction::PetTool { pet_id, args, .. }) => {
                assert_eq!(pet_id, None);
                assert_eq!(args["text"], "买牛奶");
            }
            _ => panic!("expected pet tool action"),
        }
    }

    #[test]
    fn mcp_tools_call_yields_action() {
        let o = call(
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"notify_user","arguments":{"status":"done","text":"搞定"}}}"#,
        );
        assert_eq!(o.status, 200);
        let resp = o.response.unwrap();
        assert_eq!(resp["result"]["isError"], false);
        match o.action {
            Some(GatewayAction::Notify(req)) => {
                assert_eq!(req.status, "done");
                assert_eq!(req.text, "搞定");
                assert_eq!(req.pet_id, None);
            }
            _ => panic!("expected notify action"),
        }
    }

    #[test]
    fn mcp_tools_call_empty_text_rejected() {
        let o = call(
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"notify_user","arguments":{"status":"done","text":"  "}}}"#,
        );
        assert_eq!(o.response.unwrap()["error"]["code"], -32602);
        assert!(o.action.is_none());
    }

    #[test]
    fn mcp_unknown_tool_and_method() {
        let o = call(r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"nope"}}"#);
        assert_eq!(o.response.unwrap()["error"]["code"], -32602);
        let o = call(r#"{"jsonrpc":"2.0","id":6,"method":"bogus/method"}"#);
        assert_eq!(o.response.unwrap()["error"]["code"], -32601);
    }

    #[test]
    fn mcp_ping() {
        let o = call(r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#);
        assert_eq!(o.status, 200);
        assert_eq!(o.response.unwrap()["result"], json!({}));
    }

    #[test]
    fn notify_status_normalized() {
        let req = NotifyReq { status: "weird".into(), text: "hi".into(), pet_id: None }.normalized();
        assert_eq!(req.status, "info");
        let req = NotifyReq { status: "done".into(), text: "hi".into(), pet_id: None }.normalized();
        assert_eq!(req.status, "done");
    }

    #[test]
    fn auth_bearer_matching() {
        use axum::http::{HeaderMap, HeaderValue};
        let mut h = HeaderMap::new();
        assert!(check_auth(&h, "tok").is_err()); // 无鉴权头
        assert!(check_auth(&h, "").is_err()); // 服务端未生成 token
        h.insert("authorization", HeaderValue::from_static("Bearer tok"));
        assert!(check_auth(&h, "tok").is_ok());
        assert!(check_auth(&h, "other").is_err());
    }

    #[test]
    fn mcp_error_response_carries_request_id() {
        let o = call(
            r#"{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"notify_user","arguments":{"status":"done","text":"  "}}}"#,
        );
        assert_eq!(o.response.unwrap()["id"], 42);
        assert_eq!(o.id, 42);
    }
}
