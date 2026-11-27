//! Transient presentation of persisted reminders and previews.
use crate::{
    overlay, petpack, remind,
    remind_store::{self, Action, Entry},
};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Default)]
pub struct Inbox(Mutex<State>);

#[derive(Default)]
struct State {
    preview: Option<Entry>,
    presented: Option<(String, String)>,
}

fn anchor(app: &AppHandle, settings: &petpack::Settings, target: &str) -> Option<WebviewWindow> {
    settings
        .pets
        .iter()
        .filter(|pet| target == "all" || pet.id == target)
        .filter_map(|pet| app.get_webview_window(&pet.id))
        .find(|win| win.is_visible().unwrap_or(false))
}

/// 原生窗口查询会等待事件循环。只在主线程更新显示，且查询时不持提醒锁。
pub fn request_present(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(settings) = petpack::try_load_settings(&handle) {
            present(&handle, &settings);
        }
    });
}

fn present(app: &AppHandle, settings: &petpack::Settings) {
    let Some(window) = app.get_webview_window("reminder") else {
        return;
    };
    let inbox = app.state::<Inbox>();
    let preview = inbox
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .preview
        .clone();
    let reminders = remind_store::candidates(app, &settings.quiet_mode).unwrap_or_default();
    let candidate = preview.into_iter().chain(reminders).find_map(|entry| {
        let owner = anchor(app, settings, &entry.event.target)?;
        Some((entry, owner))
    });
    let next = candidate
        .as_ref()
        .map(|(entry, owner)| (entry.id.clone(), owner.label().to_string()));
    {
        let mut state = inbox.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.presented == next {
            return;
        }
        state.presented = next;
    }
    let Some((entry, owner)) = candidate else {
        let _ = window.hide();
        let _ = app.emit_to(
            "reminder",
            "reminder-overlay-changed",
            Option::<Entry>::None,
        );
        return;
    };
    overlay::place_near(&window, &owner, true);
    let _ = app.emit_to("reminder", "reminder-overlay-changed", Some(entry.clone()));
    let _ = window.show();
    let _ = app.emit_to(owner.label(), "pet-remind", entry.event);
}

pub fn preview(
    app: &AppHandle,
    settings: &petpack::Settings,
    event: remind::RemindEvent,
) -> Result<(), String> {
    if anchor(app, settings, &event.target).is_none() {
        return Err("请先显示一只桌宠".into());
    }
    let now = remind::now_info();
    app.state::<Inbox>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .preview = Some(Entry::preview(event, &now));
    request_present(app);
    Ok(())
}

#[tauri::command]
pub fn get_reminder_overlay(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Option<Entry>, String> {
    if window.label() != "reminder" {
        return Err("提醒窗口无权读取当前提醒".into());
    }
    let inbox = app.state::<Inbox>();
    let state = inbox.0.lock().unwrap_or_else(|e| e.into_inner());
    let Some((id, _)) = &state.presented else {
        return Ok(None);
    };
    if let Some(preview) = &state.preview
        && preview.id == *id
    {
        return Ok(Some(preview.clone()));
    }
    let id = id.clone();
    drop(state);
    remind_store::entry(&app, &id)
}

#[tauri::command]
pub fn resolve_reminder(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
    action: Action,
) -> Result<(), String> {
    if !matches!(window.label(), "settings" | "reminder") {
        return Err("此窗口不能操作提醒".into());
    }
    let inbox = app.state::<Inbox>();
    let mut state = inbox.0.lock().unwrap_or_else(|e| e.into_inner());
    if window.label() == "reminder"
        && state
            .presented
            .as_ref()
            .is_none_or(|(current, _)| current != &id)
    {
        return Err("这条提醒已切换".into());
    }
    let preview = state
        .preview
        .as_ref()
        .is_some_and(|preview| preview.id == id);
    if preview {
        state.preview = None;
    }
    drop(state);
    if preview {
        request_present(&app);
        Ok(())
    } else {
        remind_store::resolve(&app, &id, action)
    }
}
