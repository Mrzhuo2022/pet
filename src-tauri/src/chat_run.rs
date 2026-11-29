//! The live portion of a conversation. Persisted history remains in SQLite.
use crate::chat::{self, ChatDb, ChatMessage};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Progress {
    Delta {
        delta: String,
    },
    ToolStart {
        idx: usize,
        name: String,
        args: String,
    },
    Tool {
        idx: usize,
        name: String,
        args: String,
        result: String,
        ok: bool,
    },
}

#[derive(Clone, Serialize)]
struct Update {
    seq: u64,
    #[serde(flatten)]
    progress: Progress,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Replay {
    run_id: u64,
    updates: Vec<Update>,
}

impl Replay {
    fn append(&mut self, progress: &Progress) -> u64 {
        let next = self.updates.last().map_or(1, |update| update.seq + 1);
        // A late subscriber needs the accumulated text, not one allocation per token.
        if let (
            Some(Update {
                seq,
                progress: Progress::Delta { delta: text },
            }),
            Progress::Delta { delta },
        ) = (self.updates.last_mut(), progress)
        {
            text.push_str(delta);
            *seq = next;
        } else {
            self.updates.push(Update {
                seq: next,
                progress: progress.clone(),
            });
        }
        next
    }
}

struct Running {
    session_id: i64,
    user_message_id: i64,
    token: CancellationToken,
    replay: Replay,
}

#[derive(Default)]
pub struct ChatStreams {
    active: Mutex<HashMap<String, Running>>,
    generation: AtomicU64,
}

pub struct ChatRun {
    pub id: u64,
    pub session_id: i64,
    pub token: CancellationToken,
}

impl ChatStreams {
    pub fn begin<T>(
        &self,
        pet_id: &str,
        initialize: impl FnOnce() -> Result<(ChatMessage, T), String>,
    ) -> Result<(ChatRun, T), String> {
        let mut active = self.active.lock().map_err(|e| e.to_string())?;
        if active.contains_key(pet_id) {
            return Err("这只桌宠还在回复上一条消息".into());
        }
        // The view reads the transcript under the same lock. It sees either the
        // previous state or the user message and its run together.
        let (message, value) = initialize()?;
        let id = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        let token = CancellationToken::new();
        active.insert(
            pet_id.to_string(),
            Running {
                session_id: message.session_id,
                user_message_id: message.id,
                token: token.clone(),
                replay: Replay {
                    run_id: id,
                    updates: Vec::new(),
                },
            },
        );
        Ok((
            ChatRun {
                id,
                session_id: message.session_id,
                token,
            },
            value,
        ))
    }

    pub fn finish(&self, pet_id: &str, id: u64) {
        if let Ok(mut active) = self.active.lock()
            && active
                .get(pet_id)
                .is_some_and(|current| current.replay.run_id == id)
        {
            active.remove(pet_id);
        }
    }

    pub fn edit_history<T>(
        &self,
        pet_id: Option<&str>,
        session_id: Option<i64>,
        edit: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let active = self.active.lock().map_err(|e| e.to_string())?;
        let is_active = active.iter().any(|(pet, entry)| {
            pet_id.is_none_or(|id| id == pet) && session_id.is_none_or(|id| id == entry.session_id)
        });
        if is_active {
            return Err("请先停止正在生成的回复，再删除对话记录".into());
        }
        edit()
    }

    fn cancel(&self, pet_id: &str, id: u64) -> Result<(), String> {
        let active = self.active.lock().map_err(|e| e.to_string())?;
        if let Some(entry) = active.get(pet_id).filter(|entry| entry.replay.run_id == id) {
            entry.token.cancel();
        }
        Ok(())
    }
}

impl ChatRun {
    pub fn publish(
        &self,
        app: &AppHandle,
        streams: &ChatStreams,
        pet_id: &str,
        progress: Progress,
    ) {
        let seq = {
            let Ok(mut active) = streams.active.lock() else {
                return;
            };
            let Some(current) = active
                .get_mut(pet_id)
                .filter(|entry| entry.replay.run_id == self.id)
            else {
                return;
            };
            current.replay.append(&progress)
        };
        let event = match progress {
            Progress::Delta { .. } => "chat-delta",
            Progress::ToolStart { .. } => "chat-tool-start",
            Progress::Tool { .. } => "chat-tool",
        };
        #[derive(Clone, Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Notice<'a> {
            pet_id: &'a str,
            session_id: i64,
            run_id: u64,
            seq: u64,
            #[serde(flatten)]
            progress: Progress,
        }
        let _ = app.emit(
            event,
            Notice {
                pet_id,
                session_id: self.session_id,
                run_id: self.id,
                seq,
                progress,
            },
        );
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatView {
    session_id: Option<i64>,
    messages: Vec<ChatMessage>,
    run: Option<Replay>,
}

#[tauri::command]
pub fn chat_view(
    window: WebviewWindow,
    app: AppHandle,
    db: State<'_, ChatDb>,
    streams: State<'_, ChatStreams>,
    pet_id: String,
    session_id: Option<i64>,
) -> Result<ChatView, String> {
    if !matches!(window.label(), "chat" | "settings") {
        return Err("此窗口不能读取对话".into());
    }
    let active = streams.active.lock().map_err(|e| e.to_string())?;
    db.with_conn(&app, |conn| {
        read_view(conn, &pet_id, session_id, active.get(&pet_id))
    })
}

fn read_view(
    conn: &rusqlite::Connection,
    pet_id: &str,
    session_id: Option<i64>,
    current: Option<&Running>,
) -> Result<ChatView, String> {
    let session_id = match session_id {
        Some(id) if chat::session_owner(conn, id)?.as_deref() == Some(pet_id) => Some(id),
        Some(_) => return Err("会话已删除或不属于这只桌宠".into()),
        None => match current {
            Some(entry) if chat::session_owner(conn, entry.session_id)?.is_some() => {
                Some(entry.session_id)
            }
            _ => chat::latest_session_id(conn, pet_id)?,
        },
    };
    let Some(id) = session_id else {
        return Ok(ChatView {
            session_id: None,
            messages: Vec::new(),
            run: None,
        });
    };
    let current = current.filter(|entry| entry.session_id == id);
    let messages =
        chat::load_messages_through(conn, id, 200, current.map(|entry| entry.user_message_id))?;
    // The user row may have been removed by clearing history while the provider was replying.
    let run = current
        .filter(|entry| {
            messages
                .last()
                .is_some_and(|msg| msg.id == entry.user_message_id)
        })
        .map(|entry| entry.replay.clone());
    Ok(ChatView {
        session_id,
        messages,
        run,
    })
}

#[tauri::command]
pub fn chat_stop(
    window: WebviewWindow,
    streams: State<'_, ChatStreams>,
    pet_id: String,
    run_id: u64,
) -> Result<(), String> {
    if !matches!(window.label(), "chat" | "settings") {
        return Err("此窗口不能停止对话".into());
    }
    streams.cancel(&pet_id, run_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (rusqlite::Connection, i64) {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        chat::init_schema(&conn).unwrap();
        let id = chat::create_session(&conn, "pet-1", "会话").unwrap();
        (conn, id)
    }

    #[test]
    fn joining_mid_turn_gets_one_copy_of_history_and_the_live_tool_round() {
        let (conn, id) = fixture();
        chat::append_message(&conn, id, "assistant", "上一轮").unwrap();
        let streams = ChatStreams::default();
        let (run, ()) = streams
            .begin("pet-1", || {
                Ok((chat::append_message(&conn, id, "user", "这轮")?, ()))
            })
            .unwrap();
        {
            let mut active = streams.active.lock().unwrap();
            let replay = &mut active.get_mut("pet-1").unwrap().replay;
            replay.append(&Progress::Delta {
                delta: "已经".into(),
            });
            replay.append(&Progress::Delta {
                delta: "生成".into(),
            });
            replay.append(&Progress::ToolStart {
                idx: 0,
                name: "list_reminders".into(),
                args: "{}".into(),
            });
            replay.append(&Progress::Tool {
                idx: 0,
                name: "list_reminders".into(),
                args: "{}".into(),
                result: "完成".into(),
                ok: true,
            });
        }
        chat::append_message(&conn, id, "assistant", "已经生成").unwrap();
        chat::append_message(&conn, id, "system", "已存的工具结果").unwrap();
        let active = streams.active.lock().unwrap();
        let view = read_view(&conn, "pet-1", None, active.get("pet-1")).unwrap();
        drop(active);
        assert_eq!(view.session_id, Some(id));
        assert_eq!(
            view.messages
                .iter()
                .map(|msg| msg.content.as_str())
                .collect::<Vec<_>>(),
            ["上一轮", "这轮"]
        );
        let replay = view.run.unwrap();
        assert_eq!(replay.updates.len(), 3);
        assert!(
            matches!(&replay.updates[0], Update { seq: 2, progress: Progress::Delta { delta } } if delta == "已经生成")
        );
        assert_eq!(replay.updates[2].seq, 4);
        assert!(read_view(&conn, "pet-2", Some(id), None).is_err());

        streams.finish("pet-1", run.id);
        let ended = read_view(&conn, "pet-1", Some(id), None).unwrap();
        assert_eq!(ended.messages.len(), 4);
        assert!(ended.run.is_none());
    }

    #[test]
    fn stale_stop_does_not_cancel_a_new_run() {
        let (conn, id) = fixture();
        let streams = ChatStreams::default();
        let begin = || {
            streams.begin("pet-1", || {
                Ok((chat::append_message(&conn, id, "user", "你好")?, ()))
            })
        };
        let (first, ()) = begin().unwrap();
        streams.cancel("pet-1", first.id).unwrap();
        assert!(first.token.is_cancelled());
        // The cancelled run flushes its final text before allowing another turn.
        assert!(begin().is_err());
        assert!(streams.edit_history(None, Some(id), || Ok(())).is_err());
        assert!(streams.edit_history(Some("pet-2"), None, || Ok(())).is_ok());
        streams.finish("pet-1", first.id);
        let (second, ()) = begin().unwrap();
        streams.finish("pet-1", first.id);
        streams.cancel("pet-1", first.id).unwrap();
        assert!(!second.token.is_cancelled());
        assert!(begin().is_err());
    }
}
