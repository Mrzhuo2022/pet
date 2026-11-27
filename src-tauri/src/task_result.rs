use crate::{ChatTarget, overlay, petpack, present_chat_window};
use serde::Serialize;
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL: &str = "task-result";
const EVENT: &str = "task-result-changed";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub task_id: String,
    pub pet_id: String,
    pub agent_name: String,
    pub status: &'static str,
}

#[derive(Default)]
pub struct Notifications(Mutex<Option<Notification>>);

pub fn show(app: &AppHandle, notice: Notification) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(owner) = handle.get_webview_window(&notice.pet_id) else {
            return;
        };
        if !owner.is_visible().unwrap_or(false)
            || !petpack::load_settings(&handle)
                .pets
                .iter()
                .any(|pet| pet.id == notice.pet_id && pet.bubble_enabled)
        {
            return;
        }
        let window = match handle.get_webview_window(LABEL) {
            Some(window) => window,
            None => match WebviewWindowBuilder::new(&handle, LABEL, WebviewUrl::default())
                .title("任务结果")
                .inner_size(304.0, 110.0)
                .transparent(true)
                .decorations(false)
                .resizable(false)
                .visible(false)
                .focused(false)
                .shadow(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .build()
            {
                Ok(window) => window,
                Err(error) => {
                    eprintln!("[agent] 任务结果窗口创建失败：{error}");
                    return;
                }
            },
        };
        let state = handle.state::<Notifications>();
        *state.0.lock().unwrap_or_else(|error| error.into_inner()) = Some(notice.clone());
        overlay::place_near(&window, &owner, false);
        let _ = handle.emit_to(LABEL, EVENT, Some(&notice));
        let _ = window.show();
        let expiry_handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(12)).await;
            let main_handle = expiry_handle.clone();
            let _ = expiry_handle.run_on_main_thread(move || {
                clear(&main_handle, &notice.task_id);
            });
        });
    });
}

fn clear(app: &AppHandle, id: &str) {
    let state = app.state::<Notifications>();
    let mut current = state.0.lock().unwrap_or_else(|error| error.into_inner());
    if current.as_ref().is_none_or(|notice| notice.task_id != id) {
        return;
    }
    current.take();
    drop(current);
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
    let _ = app.emit_to(LABEL, EVENT, Option::<Notification>::None);
}

fn check_caller(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == LABEL {
        Ok(())
    } else {
        Err("此窗口不能操作任务播报".into())
    }
}

#[tauri::command]
pub fn get_task_notification(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Option<Notification>, String> {
    check_caller(&window)?;
    let state = app.state::<Notifications>();
    Ok(state
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone())
}

#[tauri::command]
pub fn dismiss_task_notification(
    window: WebviewWindow,
    app: AppHandle,
    task_id: String,
) -> Result<(), String> {
    check_caller(&window)?;
    clear(&app, &task_id);
    Ok(())
}

#[tauri::command]
pub async fn open_task_result(
    window: WebviewWindow,
    app: AppHandle,
    task_id: String,
) -> Result<(), String> {
    let notice = get_task_notification(window, app.clone())?
        .filter(|notice| notice.task_id == task_id)
        .ok_or("这条任务播报已切换")?;
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = present_chat_window(
            &handle,
            ChatTarget {
                pet_id: Some(notice.pet_id),
                task: true,
                task_id: Some(notice.task_id.clone()),
            },
        );
        if result.is_ok() {
            clear(&handle, &notice.task_id);
        }
        let _ = send.send(result);
    })
    .map_err(|error| error.to_string())?;
    receive
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}
