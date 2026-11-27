//! Reminder preferences, delivery and completion share one atomic on-disk snapshot.
use crate::{atomic_file, petpack, remind, remind_inbox};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const SNOOZE_MS: i64 = 5 * 60 * 1000;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    #[serde(flatten)]
    pub event: remind::RemindEvent,
    date: String,
    pub created_at: i64,
    pub ready_at: i64,
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub quick: bool,
}

impl Entry {
    pub fn new(id: String, event: remind::RemindEvent, now: &remind::NowInfo, quick: bool) -> Self {
        Self {
            id,
            event,
            date: now.date_key.clone(),
            created_at: now.epoch_ms,
            ready_at: now.epoch_ms,
            completed_at: None,
            quick,
        }
    }

    pub fn preview(event: remind::RemindEvent, now: &remind::NowInfo) -> Self {
        Self::new(format!("preview:{}", now.epoch_ms), event, now, false)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickTimer {
    started_at: i64,
    deadline_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Data {
    revision: u64,
    reminders: remind::Reminders,
    fired: HashMap<String, i64>,
    entries: Vec<Entry>,
    quick_timer: Option<QuickTimer>,
}

pub struct Store(Mutex<Result<Data, String>>);

impl Default for Store {
    fn default() -> Self {
        Self(Mutex::new(Err("提醒尚未初始化".into())))
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    revision: u64,
    pub reminders: remind::Reminders,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Today {
    entries: Vec<Entry>,
    quick_timer: Option<QuickTimer>,
}

#[derive(Serialize)]
pub struct SaveReply {
    accepted: bool,
    snapshot: Snapshot,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Complete,
    Dismiss,
    Snooze,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::read(path) {
        Ok(content) => serde_json::from_slice(&content)
            .map(Some)
            .map_err(|e| format!("{} 格式错误：{e}", path.display())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取 {} 失败：{e}", path.display())),
    }
}

fn save(path: &Path, data: &Data) -> Result<(), String> {
    let bytes = serde_json::to_vec(data).map_err(|e| e.to_string())?;
    atomic_file::replace(path, &bytes).map_err(|e| format!("保存提醒失败：{e}"))
}

fn load(
    dir: &Path,
    legacy: impl FnOnce() -> Result<remind::Reminders, String>,
) -> Result<Data, String> {
    let path = dir.join("reminders.json");
    if let Some(existing) = read_json(&path)? {
        return Ok(existing);
    }
    let data = Data {
        reminders: legacy()?,
        fired: read_json(&dir.join("remind-state.json"))?.unwrap_or_default(),
        entries: read_json(&dir.join("reminder-inbox.json"))?.unwrap_or_default(),
        ..Data::default()
    };
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    save(&path, &data)?;
    Ok(data)
}

pub fn init(app: &AppHandle) {
    let loaded = data_dir(app).and_then(|dir| {
        load(&dir, || {
            petpack::try_load_settings(app).map(|settings| settings.reminders)
        })
    });
    if let Err(error) = &loaded {
        eprintln!("[reminder] {error}");
    }
    *app.state::<Store>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = loaded;
}

impl Data {
    fn snapshot(&self) -> Snapshot {
        Snapshot {
            revision: self.revision,
            reminders: self.reminders.clone(),
        }
    }

    fn today(&self, now: i64) -> Today {
        Today {
            entries: self
                .entries
                .iter()
                .filter(|entry| entry.created_at >= now - RETENTION_MS)
                .cloned()
                .collect(),
            quick_timer: self.quick_timer.clone(),
        }
    }

    fn commit(&mut self, path: &Path, mut updated: Self) -> Result<(bool, bool), String> {
        let prefs_changed = updated.reminders != self.reminders;
        let today_changed =
            updated.entries != self.entries || updated.quick_timer != self.quick_timer;
        if prefs_changed {
            updated.revision += 1;
        }
        if updated != *self {
            save(path, &updated)?;
            *self = updated;
        }
        Ok((prefs_changed, today_changed))
    }

    fn set_prefs(&mut self, incoming: remind::Reminders, now: &remind::NowInfo) {
        let mut updated = remind::norm(&incoming);
        for alarm in &mut updated.alarms {
            if alarm.mode == "after" && alarm.on && alarm.started_at <= 0 {
                alarm.started_at = now.epoch_ms;
            }
        }
        let prefire = remind::prefire_keys(&self.reminders, &updated, now);
        remind::mark_prefire(&mut self.fired, prefire, now.epoch_ms);
        remind::merge_runtime_fields(&mut updated, &self.reminders);
        self.entries.retain_mut(|entry| {
            let Some(todo_id) = entry
                .event
                .todo_id
                .as_ref()
                .filter(|_| entry.completed_at.is_none())
            else {
                return true;
            };
            let Some(todo) = updated.todo.items.iter().find(|item| &item.id == todo_id) else {
                return false;
            };
            if todo.done {
                entry.completed_at = Some(now.epoch_ms);
            }
            true
        });
        self.reminders = updated;
    }

    fn tick(&mut self, now: &remind::NowInfo, regular: bool) {
        if let Some(timer) = &self.quick_timer
            && timer.deadline_at <= now.epoch_ms
        {
            let id = format!("quick:{}", timer.started_at);
            self.entries.push(Entry::new(
                id.clone(),
                remind::RemindEvent {
                    kind: remind::KIND_ALARM.into(),
                    memo: "快速倒计时已结束".into(),
                    time: remind::format_hhmm(now.minutes),
                    slot: id,
                    text: String::new(),
                    todo_id: None,
                    target: "all".into(),
                },
                now,
                true,
            ));
            self.quick_timer = None;
        }
        if !regular {
            return;
        }
        let events = remind::due_events(&self.reminders, now, &mut self.fired);
        for event in events {
            if event.kind == remind::KIND_ALARM
                && let Some((id, start)) = event.slot.rsplit_once(':')
                && let Some(alarm) = self.reminders.alarms.iter_mut().find(|alarm| {
                    alarm.id == id
                        && alarm.mode == "after"
                        && start.parse::<i64>().ok() == Some(alarm.started_at)
                })
            {
                if alarm.repeat {
                    alarm.started_at = now.epoch_ms;
                } else {
                    alarm.on = false;
                }
            }
            let id = format!("{}:{}:{}", now.date_key, event.kind, event.slot);
            let duplicate = self.entries.iter().any(|entry| {
                entry.id == id
                    || (entry.completed_at.is_none()
                        && entry.event.kind == event.kind
                        && matches!(event.kind.as_str(), remind::KIND_WATER | remind::KIND_TODO)
                        && entry.event.todo_id == event.todo_id)
            });
            if !duplicate {
                self.entries.push(Entry::new(id, event, now, false));
            }
        }
        let cutoff = now.epoch_ms - RETENTION_MS;
        self.entries.retain(|entry| entry.created_at >= cutoff);
        self.fired.retain(|_, at| *at >= cutoff);
    }

    fn resolve(&mut self, id: &str, action: Action, now: &remind::NowInfo) -> Result<(), String> {
        let index = self
            .entries
            .iter()
            .position(|entry| entry.id == id && entry.completed_at.is_none())
            .ok_or("这条提醒已处理")?;
        let entry = &mut self.entries[index];
        match action {
            Action::Snooze => entry.ready_at = now.epoch_ms + SNOOZE_MS,
            Action::Dismiss => {
                self.entries.remove(index);
            }
            Action::Complete => {
                if entry.event.kind == remind::KIND_PILL
                    && entry.date == now.date_key
                    && self.reminders.pill.track
                    && self.reminders.pill.times.contains(&entry.event.slot)
                {
                    remind::mark_taken(&mut self.reminders.pill, &entry.event.slot, &entry.date);
                }
                if let Some(item) = self
                    .reminders
                    .todo
                    .items
                    .iter_mut()
                    .find(|item| Some(&item.id) == entry.event.todo_id.as_ref() && !item.done)
                {
                    item.done = true;
                    item.done_at = now.epoch_ms.max(item.done_at.saturating_add(1));
                }
                entry.completed_at = Some(now.epoch_ms);
            }
        }
        Ok(())
    }
}

fn read<T>(app: &AppHandle, query: impl FnOnce(&Data) -> T) -> Result<T, String> {
    let memory = app.state::<Store>();
    let active = memory.0.lock().unwrap_or_else(|e| e.into_inner());
    active.as_ref().map(query).map_err(Clone::clone)
}

fn edit<T>(
    app: &AppHandle,
    change: impl FnOnce(&mut Data) -> Result<T, String>,
) -> Result<(Snapshot, T), String> {
    let path = data_dir(app)?.join("reminders.json");
    let memory = app.state::<Store>();
    let mut active = memory.0.lock().unwrap_or_else(|e| e.into_inner());
    let data = active.as_mut().map_err(|e| e.clone())?;
    let mut updated = data.clone();
    let value = change(&mut updated)?;
    let (prefs_changed, today_changed) = data.commit(&path, updated)?;
    let snapshot = data.snapshot();
    drop(active);
    if prefs_changed {
        let _ = app.emit("reminders-changed", &snapshot);
    }
    if today_changed {
        let _ = app.emit_to("settings", "reminder-inbox-changed", ());
    }
    if prefs_changed || today_changed {
        remind_inbox::request_present(app);
    }
    Ok((snapshot, value))
}

pub fn preferences(app: &AppHandle) -> Result<remind::Reminders, String> {
    read(app, |data| data.reminders.clone())
}

pub fn update_prefs<T>(
    app: &AppHandle,
    change: impl FnOnce(&mut remind::Reminders) -> Result<T, String>,
) -> Result<(remind::Reminders, T), String> {
    edit(app, |data| {
        let mut edited = data.reminders.clone();
        let value = change(&mut edited)?;
        data.set_prefs(edited, &remind::now_info());
        Ok(value)
    })
    .map(|(snapshot, value)| (snapshot.reminders, value))
}

pub fn tick(app: &AppHandle, regular: bool) -> Result<(), String> {
    let now = remind::now_info();
    if regular
        || read(app, |data| {
            data.quick_timer
                .as_ref()
                .is_some_and(|timer| timer.deadline_at <= now.epoch_ms)
        })?
    {
        edit(app, |data| {
            data.tick(&now, regular);
            Ok(())
        })?;
    }
    if regular {
        remind_inbox::request_present(app);
    }
    Ok(())
}

pub fn candidates(app: &AppHandle, quiet: &petpack::QuietMode) -> Result<Vec<Entry>, String> {
    let now = chrono::Utc::now().timestamp_millis();
    let muted = quiet.active();
    read(app, |data| {
        data.entries
            .iter()
            .filter(|entry| {
                (data.reminders.enabled || entry.quick)
                    && (!muted || (quiet.keep_alarms && entry.event.kind == remind::KIND_ALARM))
                    && entry.completed_at.is_none()
                    && entry.ready_at <= now
                    && entry.created_at >= now - RETENTION_MS
            })
            .cloned()
            .collect()
    })
}

pub fn entry(app: &AppHandle, id: &str) -> Result<Option<Entry>, String> {
    read(app, |data| {
        data.entries.iter().find(|entry| entry.id == id).cloned()
    })
}

pub fn resolve(app: &AppHandle, id: &str, action: Action) -> Result<(), String> {
    edit(app, |data| data.resolve(id, action, &remind::now_info())).map(|_| ())
}

#[tauri::command]
pub fn get_reminders(window: WebviewWindow, app: AppHandle) -> Result<Snapshot, String> {
    petpack::ensure_settings_caller(&window)?;
    read(&app, Data::snapshot)
}

#[tauri::command]
pub fn set_reminders(
    window: WebviewWindow,
    app: AppHandle,
    reminders: remind::Reminders,
    expected_revision: u64,
) -> Result<SaveReply, String> {
    petpack::ensure_settings_caller(&window)?;
    let (snapshot, accepted) = edit(&app, |data| {
        if data.revision != expected_revision {
            return Ok(false);
        }
        data.set_prefs(reminders, &remind::now_info());
        Ok(true)
    })?;
    Ok(SaveReply { accepted, snapshot })
}

#[tauri::command]
pub fn get_today_reminders(window: WebviewWindow, app: AppHandle) -> Result<Today, String> {
    petpack::ensure_settings_caller(&window)?;
    read(&app, |data| {
        data.today(chrono::Utc::now().timestamp_millis())
    })
}

#[tauri::command]
pub fn set_quick_timer(
    window: WebviewWindow,
    app: AppHandle,
    minutes: Option<u32>,
) -> Result<(), String> {
    petpack::ensure_settings_caller(&window)?;
    edit(&app, |data| {
        let now = chrono::Utc::now().timestamp_millis();
        data.quick_timer = match minutes {
            None => None,
            Some(minutes @ 1..=120) if data.quick_timer.is_none() => Some(QuickTimer {
                started_at: now,
                deadline_at: now + i64::from(minutes) * 60_000,
            }),
            Some(1..=120) => return Err("已有一个倒计时在运行".into()),
            _ => return Err("倒计时范围为 1 到 120 分钟".into()),
        };
        Ok(())
    })
    .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pet-reminders-{}-{tag}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        dir
    }

    fn now(epoch_ms: i64) -> remind::NowInfo {
        remind::NowInfo {
            weekday: 2,
            minutes: 600,
            date_key: "2026-11-24".into(),
            epoch_ms,
        }
    }

    #[test]
    fn migration_keeps_delivery_and_pending_entries_and_only_runs_once() {
        let dir = test_dir("migration");
        let mut legacy = remind::Reminders {
            enabled: true,
            ..Default::default()
        };
        legacy.alarms.push(remind::Alarm {
            id: "morning".into(),
            ..Default::default()
        });
        let at = now(120_000);
        let mut fired = HashMap::new();
        let event = remind::due_events(&legacy, &at, &mut fired).pop().unwrap();
        let entries = vec![Entry::new("pending".into(), event, &at, false)];
        fs::write(
            dir.join("remind-state.json"),
            serde_json::to_vec(&fired).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("reminder-inbox.json"),
            serde_json::to_vec(&entries).unwrap(),
        )
        .unwrap();

        let mut loaded = load(&dir, || Ok(legacy.clone())).unwrap();
        assert_eq!(loaded.reminders, legacy);
        assert_eq!(loaded.fired, fired);
        assert_eq!(loaded.entries, entries);
        loaded.tick(&at, true);
        assert_eq!(loaded.entries, entries);
        fs::write(dir.join("reminder-inbox.json"), b"invalid legacy data").unwrap();
        assert_eq!(
            load(&dir, || panic!("legacy settings already migrated")).unwrap(),
            loaded
        );

        fs::write(dir.join("reminders.json"), b"invalid active data").unwrap();
        assert!(load(&dir, || panic!("active data must never be re-migrated")).is_err());
        assert_eq!(
            fs::read(dir.join("reminders.json")).unwrap(),
            b"invalid active data"
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn quick_timer_survives_reload_and_expires_once_with_alarm_slots_full() {
        let dir = test_dir("quick");
        let path = dir.join("reminders.json");
        let mut data = Data::default();
        data.reminders.enabled = false;
        data.reminders.alarms = (0..remind::MAX_ALARMS)
            .map(|index| remind::Alarm {
                id: index.to_string(),
                ..Default::default()
            })
            .collect();
        data.quick_timer = Some(QuickTimer {
            started_at: 120_000,
            deadline_at: 180_000,
        });
        save(&path, &data).unwrap();

        let mut data = load(&dir, || panic!("quick timer stored")).unwrap();
        let alarms = data.reminders.alarms.clone();
        data.tick(&now(179_999), true);
        assert!(data.entries.is_empty());
        let mut due = data.clone();
        due.tick(&now(180_000), false);
        assert_eq!(data.commit(&path, due), Ok((false, true)));
        let mut data = load(&dir, || panic!("expiration stored")).unwrap();
        data.tick(&now(195_000), true);
        assert!(data.quick_timer.is_none());
        assert_eq!(data.entries.len(), 1);
        assert!(data.entries[0].quick);
        assert_eq!(data.reminders.alarms, alarms);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_completion_commit_keeps_todo_and_inbox_open() {
        let dir = test_dir("commit");
        let path = dir.join("reminders.json");
        let mut data = Data::default();
        data.reminders.enabled = true;
        data.reminders.todo.on = true;
        data.reminders.todo.items.push(remind::TodoItem {
            id: "todo".into(),
            text: "Test".into(),
            ..Default::default()
        });
        data.tick(&now(180_000), true);
        save(&path, &data).unwrap();
        let id = data.entries[0].id.clone();
        let mut completed = data.clone();
        completed
            .resolve(&id, Action::Complete, &now(195_000))
            .unwrap();

        let blocker = path.with_extension("tmp");
        fs::create_dir(&blocker).unwrap();
        assert!(data.commit(&path, completed.clone()).is_err());
        assert!(!data.reminders.todo.items[0].done);
        assert_eq!(data.entries[0].completed_at, None);
        assert_eq!(load(&dir, || panic!("original data stored")).unwrap(), data);

        fs::remove_dir(blocker).unwrap();
        assert_eq!(data.commit(&path, completed), Ok((true, true)));
        let reopened = load(&dir, || panic!("completion stored")).unwrap();
        assert!(reopened.reminders.todo.items[0].done);
        assert_eq!(reopened.entries[0].completed_at, Some(195_000));
        assert_eq!(reopened.revision, 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
