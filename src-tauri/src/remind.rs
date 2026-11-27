//! 提醒系统（参考 BUG Clicker remind 的功能形态重写）：
//! 闹钟 / 吃药（打卡）/ 喝水 / 待办 四类。
//! 调度 = 主进程低频轮询（15s tick）+ 本模块 due 纯函数判定，
//! 触发 = 向目标桌宠窗口 emit `pet-remind` 事件；
//! 台词（出现时/确认后）由皮肤包 manifest.remindLines 提供，本模块只发结构化事件。
//!
//! 去重核心是「槽位（slot）」：每个可触发时刻有一个稳定 key
//! （如 `alarm:<id>:<日期>`、`water:<日期>:<轮次>`），
//! fired 表记录已发槽位，槽位不重复触发——tick 间隔抖动/挂起恢复都天然安全。

use chrono::{Datelike, Timelike};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const KIND_ALARM: &str = "alarm";
pub const KIND_PILL: &str = "pill";
pub const KIND_WATER: &str = "water";
pub const KIND_TODO: &str = "todo";

pub const MAX_ALARMS: usize = 20;
pub const MAX_PILL_TIMES: usize = 8;
pub const MAX_TODO_ITEMS: usize = 50;

fn clamp_min(v: u32, min: u32, max: u32) -> u32 {
    v.max(min).min(max)
}

fn clamp_text(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// 星期几（0 = 周日 … 6 = 周六），空列表 = 每天
pub fn norm_days(days: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = days
        .iter()
        .copied()
        .filter(|d| *d <= 6)
        .collect();
    out.sort_unstable();
    out.dedup();
    if out.len() == 7 {
        Vec::new() // 全选等价于每天，归一为空
    } else {
        out
    }
}

fn days_match(days: &[u8], weekday: u8) -> bool {
    days.is_empty() || days.contains(&weekday)
}

/// "HH:MM" → 当天分钟数；非法回 None
pub fn parse_hhmm(s: &str) -> Option<u32> {
    let (h, m) = s.split_once(':')?;
    let h: u32 = h.trim().parse().ok()?;
    let m: u32 = m.trim().parse().ok()?;
    if h < 24 && m < 60 {
        Some(h * 60 + m)
    } else {
        None
    }
}

/// 合法的 "HH:MM" → 规范写法 "09:05"（两位补零）；非法回 None。
/// 前端只认两位补零的写法：Rust 接受 "7:00" 并原样落库的话，
/// 设置页下次保存就会把它判成非法并改写成默认时间
pub fn normalize_hhmm(s: &str) -> Option<String> {
    parse_hhmm(s).map(format_hhmm)
}

fn default_hhmm() -> String {
    "09:00".into()
}

// ---------- 数据模型 ----------

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Alarm {
    pub id: String,
    pub on: bool,
    /// weekly = 每周几的 HH:MM；after = 起点后 N 分钟（可循环）
    pub mode: String,
    pub days: Vec<u8>,
    pub time: String,
    pub after_min: u32,
    pub repeat: bool,
    /// after 模式起点（epoch ms）；0 = 未启动（set_reminders 时补当前时间）
    pub started_at: i64,
    pub memo: String,
    /// "all" | 桌宠 id
    pub target: String,
}

impl Default for Alarm {
    fn default() -> Self {
        Self {
            id: String::new(),
            on: true,
            mode: "weekly".into(),
            days: Vec::new(),
            time: "09:00".into(),
            after_min: 30,
            repeat: false,
            started_at: 0,
            memo: String::new(),
            target: "all".into(),
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Taken {
    /// "YYYY-MM-DD"
    pub date: String,
    /// 当天已打卡的 HH:MM 列表
    pub times: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Pill {
    pub on: bool,
    pub days: Vec<u8>,
    pub times: Vec<String>,
    pub memo: String,
    /// 点击桌宠确认后记录当天打卡
    pub track: bool,
    pub taken: Option<Taken>,
}

impl Default for Pill {
    fn default() -> Self {
        Self { on: false, days: Vec::new(), times: Vec::new(), memo: String::new(), track: true, taken: None }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Water {
    pub on: bool,
    pub every_min: u32,
    #[serde(default = "default_hhmm")]
    pub from: String,
    #[serde(default = "default_water_to")]
    pub to: String,
    pub days: Vec<u8>,
}

fn default_water_to() -> String {
    "22:00".into()
}

impl Default for Water {
    fn default() -> Self {
        Self { on: false, every_min: 60, from: default_hhmm(), to: default_water_to(), days: Vec::new() }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
pub struct TodoItem {
    pub id: String,
    pub text: String,
    pub done: bool,
    pub done_at: i64,
}


#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Todo {
    pub on: bool,
    pub items: Vec<TodoItem>,
    pub every_min: u32,
    #[serde(default = "default_hhmm")]
    pub from: String,
    #[serde(default = "default_water_to")]
    pub to: String,
    pub days: Vec<u8>,
}

impl Default for Todo {
    fn default() -> Self {
        Self { on: false, items: Vec::new(), every_min: 60, from: default_hhmm(), to: default_water_to(), days: Vec::new() }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Reminders {
    pub enabled: bool,
    pub alarms: Vec<Alarm>,
    pub pill: Pill,
    pub water: Water,
    pub todo: Todo,
}

impl Default for Reminders {
    fn default() -> Self {
        Self { enabled: true, alarms: Vec::new(), pill: Pill::default(), water: Water::default(), todo: Todo::default() }
    }
}

/// 一次性倒计时到期后的补发窗口：超过这个时长才开应用就不再补发
pub const ONCE_AFTER_GRACE_MS: i64 = 24 * 3600 * 1000;

/// 设置页等调用方拿到的是某一时刻的整份副本，保存时整份回写。
/// 运行期由后端自己推进的字段不能被旧副本盖回去：
/// - `alarms[].started_at`：调度 tick 触发循环倒计时后会把起点前移。回传的起点更旧 = 旧副本，
///   保留已存值（回传 0 = 要求重新计时，调用方已在应用前补成当前时刻；回传更新 = 接受）
/// - `pill.taken`：只由打卡命令写入，一律保留已存值
pub fn merge_runtime_fields(incoming: &mut Reminders, stored: &Reminders) {
    for a in &mut incoming.alarms {
        if a.mode != "after" {
            continue;
        }
        if let Some(old) = stored.alarms.iter().find(|o| o.id == a.id && o.mode == "after")
            && old.started_at > a.started_at
        {
            a.started_at = old.started_at;
        }
    }
    incoming.pill.taken = stored.pill.taken.clone();
}

/// 全量归一化：数量上限、字段收敛、非法条目剔除
pub fn norm(r: &Reminders) -> Reminders {
    let alarms = r
        .alarms
        .iter()
        .take(MAX_ALARMS)
        .map(|a| {
            let mut a = a.clone();
            a.id = clamp_text(a.id.trim(), 40);
            if a.id.is_empty() {
                a.id = format!("a{}", chrono::Utc::now().timestamp_millis());
            }
            a.mode = if a.mode == "after" { "after".into() } else { "weekly".into() };
            a.days = norm_days(&a.days);
            a.time = normalize_hhmm(&a.time).unwrap_or_else(default_hhmm);
            a.after_min = clamp_min(a.after_min, 1, 1440);
            a.memo = clamp_text(&a.memo, 40);
            a.target = clamp_text(a.target.trim(), 40);
            a
        })
        .collect();
    let mut pill = r.pill.clone();
    pill.memo = clamp_text(&pill.memo, 40);
    pill.days = norm_days(&pill.days);
    let mut seen_times = std::collections::BTreeSet::new();
    pill.times = pill
        .times
        .iter()
        .take(MAX_PILL_TIMES)
        // 按规范写法去重："7:00" 与 "07:00" 是同一时段
        .filter_map(|t| normalize_hhmm(t.trim()).filter(|t| seen_times.insert(t.clone())))
        .collect();
    if let Some(taken) = &mut pill.taken {
        taken.times = taken
            .times
            .iter()
            .filter_map(|t| normalize_hhmm(t.trim()))
            .take(MAX_PILL_TIMES)
            .collect();
        if taken.times.is_empty() && taken.date.is_empty() {
            pill.taken = None;
        }
    }
    let mut water = r.water.clone();
    water.every_min = clamp_min(water.every_min, 10, 720);
    water.days = norm_days(&water.days);
    water.from = normalize_hhmm(&water.from).unwrap_or_else(default_hhmm);
    water.to = normalize_hhmm(&water.to).unwrap_or_else(default_water_to);
    let mut todo = r.todo.clone();
    todo.every_min = clamp_min(todo.every_min, 10, 720);
    todo.days = norm_days(&todo.days);
    todo.from = normalize_hhmm(&todo.from).unwrap_or_else(default_hhmm);
    todo.to = normalize_hhmm(&todo.to).unwrap_or_else(default_water_to);
    let mut seen_ids = std::collections::BTreeSet::new();
    todo.items = todo
        .items
        .iter()
        .take(MAX_TODO_ITEMS)
        .map(|it| {
            let mut it = it.clone();
            it.id = clamp_text(it.id.trim(), 40);
            if it.id.is_empty() || seen_ids.contains(&it.id) {
                it.id = format!("t{}", chrono::Utc::now().timestamp_millis() * 100 + seen_ids.len() as i64);
            }
            seen_ids.insert(it.id.clone());
            it.text = clamp_text(&it.text, 60);
            it
        })
        .collect();
    Reminders { enabled: r.enabled, alarms, pill, water, todo }
}

// ---------- due 判定（纯函数，单测覆盖） ----------

/// 当前时间快照（由 chrono 提取；测试可手工构造）
#[derive(Clone, Debug)]
pub struct NowInfo {
    /// 0 = 周日 … 6 = 周六
    pub weekday: u8,
    /// 当天分钟数
    pub minutes: u32,
    /// "YYYY-MM-DD"
    pub date_key: String,
    pub epoch_ms: i64,
}

pub fn now_info() -> NowInfo {
    let local = chrono::Local::now();
    NowInfo {
        weekday: local.weekday().num_days_from_sunday() as u8,
        minutes: local.hour() * 60 + local.minute(),
        date_key: local.format("%Y-%m-%d").to_string(),
        epoch_ms: local.timestamp_millis(),
    }
}

/// 触发事件（emit 给目标桌宠窗口；前端再取皮肤台词）
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemindEvent {
    pub kind: String,
    pub memo: String,
    /// 触发时刻 "HH:MM"（显示用）
    pub time: String,
    /// 去重槽位（pill 打卡回传用）
    pub slot: String,
    /// 待办提醒的第一条未完成文本（kind=todo 时有值）
    pub text: String,
    /// "all" | 桌宠 id（alarm 可定向；其余全局）
    pub target: String,
}

fn fired_key(kind: &str, id: &str, slot: &str) -> String {
    format!("{kind}:{id}:{slot}")
}

/// 新建（或改了时间/星期、重新打开）的每周闹钟，当日设定时刻已经过去时，
/// 不应在下一个调度拍上被「补发」一次。返回要预先写进 fired 表的当日槽位 key，
/// 判定口径与 `due_events` 的 weekly 分支一致（当日、星期匹配、时刻已到）。
pub fn prefire_keys(stored: &Reminders, incoming: &Reminders, now: &NowInfo) -> Vec<String> {
    incoming
        .alarms
        .iter()
        // 提醒总开关关着时调度根本不会跑，不必预标记——否则之后打开总开关，
        // 这条当日已过的闹钟会被永久跳过（原本会按补发语义响一次）
        .filter(|a| incoming.enabled && a.on && a.mode == "weekly")
        .filter(|a| {
            let fresh = match stored.alarms.iter().find(|o| o.id == a.id) {
                None => true,
                Some(o) => !o.on || o.mode != a.mode || o.time != a.time || o.days != a.days,
            };
            fresh
                && days_match(&a.days, now.weekday)
                && parse_hhmm(&a.time).is_some_and(|m| now.minutes >= m)
        })
        .map(|a| fired_key(KIND_ALARM, &a.id, &now.date_key))
        .collect()
}

/// 把预标记 key 写进 fired 表，返回真正新增的 key。
/// 已存在的 key 不重复记——落盘失败回滚时只能撤销本次新增的，删掉旧记录会让当天重响
pub fn mark_prefire(
    last: &mut HashMap<String, i64>,
    keys: Vec<String>,
    now_ms: i64,
) -> Vec<String> {
    let mut inserted = Vec::new();
    for key in keys {
        if !last.contains_key(&key) {
            last.insert(key.clone(), now_ms);
            inserted.push(key);
        }
    }
    inserted
}

/// 撤销预标记（只删当初真正新增的那些）
pub fn unmark_prefire(last: &mut HashMap<String, i64>, keys: &[String]) {
    for k in keys {
        last.remove(k);
    }
}

/// 时间窗内（支持跨午夜：from > to）
fn in_window(minutes: u32, from: &str, to: &str) -> bool {
    let (Some(f), Some(t)) = (parse_hhmm(from), parse_hhmm(to)) else {
        return false;
    };
    if f <= t {
        minutes >= f && minutes < t
    } else {
        minutes >= f || minutes < t
    }
}

/// 计算当前到期的提醒事件，并把已触发槽位写进 last。
/// last 的 value 记录触发时刻（epoch ms），供未来展示/调试；判定只看 key 是否存在。
pub fn due_events(r: &Reminders, now: &NowInfo, last: &mut HashMap<String, i64>) -> Vec<RemindEvent> {
    let mut out = Vec::new();
    if !r.enabled {
        return out;
    }
    for a in &r.alarms {
        if !a.on {
            continue;
        }
        if a.mode == "after" {
            if a.started_at <= 0 {
                continue;
            }
            let due_at = a.started_at + (a.after_min as i64) * 60_000;
            if now.epoch_ms < due_at {
                continue;
            }
            // 一次性倒计时的补发窗口：到期太久（期间应用没开）就不再补发。
            // 「已触发」只靠 fired 表的 key，而 key 7 天后会被裁掉——没有这道闸，
            // 触发过的一次性闹钟会在 7 天后凭空再响一次
            if !a.repeat && now.epoch_ms > due_at + ONCE_AFTER_GRACE_MS {
                continue;
            }
            let slot = a.started_at.to_string();
            let key = fired_key(KIND_ALARM, &a.id, &slot);
            if last.contains_key(&key) {
                continue;
            }
            last.insert(key, now.epoch_ms);
            out.push(RemindEvent {
                kind: KIND_ALARM.into(),
                memo: a.memo.clone(),
                time: format_hhmm(now.minutes),
                slot: format!("{}:{slot}", a.id),
                text: String::new(),
                target: a.target.clone(),
            });
        } else {
            // 当日设定时刻已过且今日槽位未触发即命中（补发）：
            // 精确分钟相等会让睡眠/休眠跨过该分钟的闹钟当天永久错过
            let Some(m) = parse_hhmm(&a.time) else { continue };
            if !days_match(&a.days, now.weekday) || now.minutes < m {
                continue;
            }
            let key = fired_key(KIND_ALARM, &a.id, &now.date_key);
            if last.contains_key(&key) {
                continue;
            }
            last.insert(key, now.epoch_ms);
            out.push(RemindEvent {
                kind: KIND_ALARM.into(),
                memo: a.memo.clone(),
                time: a.time.clone(),
                slot: format!("{}:{}", a.id, now.date_key),
                text: String::new(),
                target: a.target.clone(),
            });
        }
    }
    if r.pill.on && days_match(&r.pill.days, now.weekday) {
        // 同闹钟：当日已过且未打卡的时段逐个补发（睡眠可能一次跨过多个时段）
        for t in &r.pill.times {
            let Some(m) = parse_hhmm(t) else { continue };
            if now.minutes < m {
                continue;
            }
            let key = fired_key(KIND_PILL, "pill", &format!("{}:{t}", now.date_key));
            if let std::collections::hash_map::Entry::Vacant(e) = last.entry(key) {
                e.insert(now.epoch_ms);
                out.push(RemindEvent {
                    kind: KIND_PILL.into(),
                    memo: r.pill.memo.clone(),
                    time: t.clone(),
                    slot: t.to_string(),
                    text: String::new(),
                    target: "all".into(),
                });
            }
        }
    }
    if r.water.on && days_match(&r.water.days, now.weekday) && in_window(now.minutes, &r.water.from, &r.water.to) {
        let from_min = parse_hhmm(&r.water.from).unwrap_or(0);
        let round = ((now.minutes + 1440 - from_min % 1440) % 1440) / r.water.every_min.max(1);
        let key = fired_key(KIND_WATER, "water", &format!("{}:{round}", now.date_key));
        if let std::collections::hash_map::Entry::Vacant(e) = last.entry(key) {
            e.insert(now.epoch_ms);
            out.push(RemindEvent {
                kind: KIND_WATER.into(),
                memo: String::new(),
                time: format_hhmm(now.minutes),
                slot: format!("{round}"),
                text: String::new(),
                target: "all".into(),
            });
        }
    }
    if r.todo.on && days_match(&r.todo.days, now.weekday) && in_window(now.minutes, &r.todo.from, &r.todo.to)
        && let Some(item) = r.todo.items.iter().find(|it| !it.done) {
            let from_min = parse_hhmm(&r.todo.from).unwrap_or(0);
            let round = ((now.minutes + 1440 - from_min % 1440) % 1440) / r.todo.every_min.max(1);
            let key = fired_key(KIND_TODO, "todo", &format!("{}:{round}", now.date_key));
            if let std::collections::hash_map::Entry::Vacant(e) = last.entry(key) {
                e.insert(now.epoch_ms);
                out.push(RemindEvent {
                    kind: KIND_TODO.into(),
                    memo: String::new(),
                    time: format_hhmm(now.minutes),
                    slot: format!("{round}"),
                    text: item.text.clone(),
                    target: "all".into(),
                });
            }
        }
    out
}

pub fn format_hhmm(minutes: u32) -> String {
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

/// 吃药打卡：写入当天已服 slot（去重）；返回是否新增
pub fn mark_taken(pill: &mut Pill, slot: &str, date_key: &str) -> bool {
    let slot = clamp_text(slot.trim(), 5);
    if parse_hhmm(&slot).is_none() {
        return false;
    }
    let taken = pill.taken.get_or_insert_with(|| Taken { date: date_key.into(), times: Vec::new() });
    if taken.date != date_key {
        taken.date = date_key.into();
        taken.times.clear();
    }
    if taken.times.contains(&slot) {
        return false;
    }
    taken.times.push(slot);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now(weekday: u8, hhmm: &str, date: &str) -> NowInfo {
        NowInfo {
            weekday,
            minutes: parse_hhmm(hhmm).unwrap(),
            date_key: date.into(),
            epoch_ms: 1_700_000_000_000,
        }
    }

    fn weekly(id: &str, on: bool, days: &[u8], time: &str) -> Alarm {
        Alarm { id: id.into(), on, mode: "weekly".into(), days: days.to_vec(), time: time.into(), ..Default::default() }
    }

    #[test]
    fn weekly_alarm_same_minute_fires_once() {
        let mut r = Reminders::default();
        r.alarms.push(weekly("a1", true, &[1], "08:30"));
        let mut last = HashMap::new();
        let n = now(1, "08:30", "2026-11-09"); // 周一
        let evs = due_events(&r, &n, &mut last);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].kind, KIND_ALARM);
        // 同一分钟内再 tick：槽位去重
        assert!(due_events(&r, &n, &mut last).is_empty());
        // 次日同时刻：新槽位
        let evs2 = due_events(&r, &now(1, "08:30", "2026-11-16"), &mut last);
        assert_eq!(evs2.len(), 1);
    }

    #[test]
    fn new_weekly_alarm_in_the_past_does_not_ring_immediately() {
        let stored = Reminders::default();
        // 周一 15:00 新建一个 09:00 的闹钟：当日时刻已过，不能在下一拍补响
        let mut r = Reminders::default();
        r.alarms.push(weekly("a1", true, &[1], "09:00"));
        let keys = prefire_keys(&stored, &r, &now(1, "15:00", "2026-11-09"));
        assert_eq!(keys.len(), 1);
        // 预标记后 due 判定不再产出这条
        let mut last: HashMap<String, i64> = keys.into_iter().map(|k| (k, 1)).collect();
        assert!(due_events(&r, &now(1, "15:00", "2026-11-09"), &mut last).is_empty());
        // 次日照常响
        assert_eq!(due_events(&r, &now(1, "15:00", "2026-11-10"), &mut last).len(), 1);
    }

    #[test]
    fn prefire_only_for_fresh_or_rescheduled_alarms() {
        // 时刻还没到 / 星期不符 / 已存在的同配置闹钟：都不预标记
        let mut r = Reminders::default();
        r.alarms.push(weekly("future", true, &[], "18:00"));
        r.alarms.push(weekly("offday", true, &[2], "08:00"));
        r.alarms.push(weekly("same", true, &[], "07:00"));
        let n = now(1, "15:00", "2026-11-09"); // 周一
        let keys = prefire_keys(&Reminders::default(), &r, &n);
        assert_eq!(keys, vec![fired_key(KIND_ALARM, "same", "2026-11-09")]);
        // 已存有同配置的闹钟：不是新建，不预标记
        let stored = r.clone();
        assert!(prefire_keys(&stored, &r, &n).is_empty());
        // 提醒总开关关着：不预标记（之后打开总开关仍按补发语义处理）
        let mut off = r.clone();
        off.enabled = false;
        assert!(prefire_keys(&Reminders::default(), &off, &n).is_empty());
        // 改了时间（改成已过去的时刻）：按新建处理
        r.alarms[2].time = "12:00".into();
        assert_eq!(prefire_keys(&stored, &r, &n).len(), 1);
        // 重新打开一个时刻已过的闹钟：同样不立刻响
        let mut closed = stored.clone();
        closed.alarms[2].on = false;
        assert_eq!(prefire_keys(&closed, &stored, &n).len(), 1);
    }

    #[test]
    fn prefire_mark_and_rollback_only_touch_new_keys() {
        let mut last: HashMap<String, i64> = HashMap::new();
        last.insert("alarm:old:2026-11-09".into(), 1);
        let inserted = mark_prefire(
            &mut last,
            vec!["alarm:old:2026-11-09".into(), "alarm:new:2026-11-09".into()],
            99,
        );
        // 旧的槽位不算新增，回滚不能删它
        assert_eq!(inserted, vec!["alarm:new:2026-11-09".to_string()]);
        assert_eq!(last.get("alarm:old:2026-11-09"), Some(&1));
        assert_eq!(last.get("alarm:new:2026-11-09"), Some(&99));
        unmark_prefire(&mut last, &inserted);
        assert!(last.contains_key("alarm:old:2026-11-09"));
        assert!(!last.contains_key("alarm:new:2026-11-09"));
    }

    #[test]
    fn norm_writes_canonical_hhmm() {
        let mut r = Reminders::default();
        r.alarms.push(weekly("a1", true, &[], "7:5"));
        r.pill.times = vec!["7:00".into(), "07:00".into(), " 8:30 ".into(), "25:00".into()];
        r.water.from = "9:15".into();
        r.todo.to = "23:0".into();
        let n = norm(&r);
        assert_eq!(n.alarms[0].time, "07:05");
        // "7:00" 与 "07:00" 是同一时段，只留一条规范写法
        assert_eq!(n.pill.times, vec!["07:00".to_string(), "08:30".to_string()]);
        assert_eq!(n.water.from, "09:15");
        assert_eq!(n.todo.to, "23:00");
        assert_eq!(normalize_hhmm("24:00"), None);
    }

    #[test]
    fn weekly_alarm_day_and_time_gate() {
        let mut r = Reminders::default();
        r.alarms.push(weekly("a1", true, &[1], "08:30"));
        let mut last = HashMap::new();
        // 周二不触发
        assert!(due_events(&r, &now(2, "08:30", "2026-11-10"), &mut last).is_empty());
        // 周一但时刻未到不触发
        assert!(due_events(&r, &now(1, "08:29", "2026-11-09"), &mut last).is_empty());
        // 睡眠跨过设定分钟：当日补发一次，不重复
        assert_eq!(due_events(&r, &now(1, "08:31", "2026-11-09"), &mut last).len(), 1);
        assert!(due_events(&r, &now(1, "08:32", "2026-11-09"), &mut last).is_empty());
        // 关闭的闹钟不触发
        r.alarms[0].on = false;
        assert!(due_events(&r, &now(1, "08:30", "2026-11-10"), &mut last).is_empty());
    }

    #[test]
    fn after_alarm_fires_once_then_off_or_repeat() {
        let mut r = Reminders::default();
        let mut a = Alarm {
            id: "a2".into(),
            mode: "after".into(),
            after_min: 5,
            repeat: false,
            started_at: 1_699_999_700_000, // 起点后 5 分钟 = now
            ..Default::default()
        };
        r.alarms.push(a.clone());
        let mut last = HashMap::new();
        let n = now(1, "08:30", "2026-11-09");
        assert_eq!(due_events(&r, &n, &mut last).len(), 1);
        assert!(due_events(&r, &n, &mut last).is_empty(), "同起点不重复");
        // 未满 after_min 不触发
        a.started_at = n.epoch_ms - 4 * 60_000;
        r.alarms[0] = a.clone();
        let mut last2 = HashMap::new();
        assert!(due_events(&r, &n, &mut last2).is_empty());
        // repeat 语义：触发方（lib 层）重置 started_at 即获得新槽位
        a.started_at = n.epoch_ms - 5 * 60_000;
        r.alarms[0] = a;
        assert_eq!(due_events(&r, &now(1, "08:35", "2026-11-09"), &mut last2).len(), 1);
    }

    #[test]
    fn one_shot_after_alarm_not_caught_up_after_grace() {
        let mut r = Reminders::default();
        let mut a = Alarm {
            id: "a9".into(),
            mode: "after".into(),
            after_min: 10,
            repeat: false,
            started_at: 1_699_999_700_000,
            ..Default::default()
        };
        r.alarms.push(a.clone());
        // 测试用 now() 的时间戳固定，这里按到期时刻显式偏移
        let due_at = a.started_at + 10 * 60_000;
        let at = |offset_ms: i64| NowInfo {
            weekday: 1,
            minutes: 8 * 60 + 30,
            date_key: "2026-11-10".into(),
            epoch_ms: due_at + offset_ms,
        };
        let hour = 3_600_000;
        // 到期 23 小时后（应用一直没开）：仍补发
        assert_eq!(due_events(&r, &at(23 * hour), &mut HashMap::new()).len(), 1);
        // 到期 25 小时后：不再补发
        assert!(due_events(&r, &at(25 * hour), &mut HashMap::new()).is_empty());
        // 循环倒计时不设补发窗口：随时开应用都能接上
        a.repeat = true;
        r.alarms[0] = a;
        assert_eq!(due_events(&r, &at(25 * hour), &mut HashMap::new()).len(), 1);
    }

    #[test]
    fn merge_runtime_fields_keeps_backend_owned_state() {
        let mut stored = Reminders::default();
        stored.alarms.push(Alarm {
            id: "loop".into(),
            mode: "after".into(),
            started_at: 2_000,
            ..Default::default()
        });
        stored.pill.taken = Some(Taken { date: "2026-11-24".into(), times: vec!["09:00".into()] });

        // 设置页旧副本：起点还是 1_000，打卡记录是空的
        let mut incoming = Reminders::default();
        incoming.alarms.push(Alarm {
            id: "loop".into(),
            mode: "after".into(),
            started_at: 1_000,
            ..Default::default()
        });
        merge_runtime_fields(&mut incoming, &stored);
        assert_eq!(incoming.alarms[0].started_at, 2_000, "旧副本不能把起点写回去");
        assert_eq!(incoming.pill.taken, stored.pill.taken, "打卡记录保留后端值");

        // 调用方把起点前移（重新计时后保存）：接受
        incoming.alarms[0].started_at = 3_000;
        merge_runtime_fields(&mut incoming, &stored);
        assert_eq!(incoming.alarms[0].started_at, 3_000);

        // 每周闹钟与后端没有的 id：不动
        incoming.alarms.push(Alarm { id: "weekly".into(), started_at: 7, ..Default::default() });
        incoming.alarms.push(Alarm { id: "new".into(), mode: "after".into(), started_at: 5, ..Default::default() });
        merge_runtime_fields(&mut incoming, &stored);
        assert_eq!(incoming.alarms[1].started_at, 7);
        assert_eq!(incoming.alarms[2].started_at, 5);
    }

    #[test]
    fn pill_fires_per_slot_and_dedupes() {
        let mut r = Reminders::default();
        r.pill.on = true;
        r.pill.times = vec!["09:00".into(), "21:00".into()];
        r.pill.memo = "维C".into();
        let mut last = HashMap::new();
        let evs = due_events(&r, &now(1, "09:01", "2026-11-09"), &mut last);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].memo, "维C");
        assert_eq!(evs[0].time, "09:00");
        assert!(due_events(&r, &now(1, "09:01", "2026-11-09"), &mut last).is_empty());
        // 21:00 的 slot 独立
        assert_eq!(due_events(&r, &now(1, "21:01", "2026-11-09"), &mut last).len(), 1);
        // 打卡窗口外不触发
        assert!(due_events(&r, &now(1, "12:00", "2026-11-09"), &mut last).is_empty());
    }

    #[test]
    fn water_every_interval_in_window() {
        let mut r = Reminders::default();
        r.water.on = true;
        r.water.every_min = 30;
        r.water.from = "09:00".into();
        r.water.to = "11:00".into();
        let mut last = HashMap::new();
        // 09:00-09:29 是第 0 轮
        assert_eq!(due_events(&r, &now(1, "09:10", "2026-11-09"), &mut last).len(), 1);
        assert!(due_events(&r, &now(1, "09:20", "2026-11-09"), &mut last).is_empty());
        // 09:30 第 1 轮
        assert_eq!(due_events(&r, &now(1, "09:31", "2026-11-09"), &mut last).len(), 1);
        // 窗口外
        assert!(due_events(&r, &now(1, "11:01", "2026-11-09"), &mut last).is_empty());
        // 跨午夜窗（22:00-02:00）
        r.water.from = "22:00".into();
        r.water.to = "02:00".into();
        let mut last2 = HashMap::new();
        assert_eq!(due_events(&r, &now(1, "23:00", "2026-11-09"), &mut last2).len(), 1);
        assert_eq!(due_events(&r, &now(2, "01:00", "2026-11-10"), &mut last2).len(), 1);
        assert!(due_events(&r, &now(2, "03:00", "2026-11-10"), &mut last2).is_empty());
    }

    #[test]
    fn todo_first_undone_item() {
        let mut r = Reminders::default();
        r.todo.on = true;
        r.todo.every_min = 60;
        r.todo.items = vec![
            TodoItem { id: "t1".into(), text: "提交 PR".into(), done: true, done_at: 1 },
            TodoItem { id: "t2".into(), text: "回复邮件".into(), done: false, done_at: 0 },
        ];
        let mut last = HashMap::new();
        let evs = due_events(&r, &now(1, "10:00", "2026-11-09"), &mut last);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].text, "回复邮件");
        // 全部完成不再提醒
        r.todo.items[1].done = true;
        let mut last2 = HashMap::new();
        assert!(due_events(&r, &now(1, "10:00", "2026-11-09"), &mut last2).is_empty());
    }

    #[test]
    fn disabled_master_switch_mutes_all() {
        let mut r = Reminders {
            enabled: false,
            ..Default::default()
        };
        r.alarms.push(weekly("a1", true, &[], "08:30"));
        r.pill.on = true;
        r.pill.times = vec!["08:30".into()];
        r.water.on = true;
        r.todo.on = true;
        r.todo.items.push(TodoItem { id: "t1".into(), text: "x".into(), ..Default::default() });
        let mut last = HashMap::new();
        assert!(due_events(&r, &now(1, "08:30", "2026-11-09"), &mut last).is_empty());
    }

    #[test]
    fn norm_clamps_and_cleans() {
        let mut r = Reminders::default();
        for i in 0..30 {
            r.alarms.push(weekly(&format!("a{i}"), true, &[9, 3, 3, 255], "25:99"));
        }
        r.pill.times = vec!["09:00".into(), "bad".into(), "09:00".into()];
        r.water.every_min = 5;
        r.todo.items.push(TodoItem { id: "".into(), text: "很长".repeat(100), ..Default::default() });
        let n = norm(&r);
        assert_eq!(n.alarms.len(), MAX_ALARMS);
        assert_eq!(n.alarms[0].time, "09:00", "非法时间回默认");
        assert!(n.alarms[0].days.len() <= 6, "越界星期剔除");
        assert_eq!(n.pill.times, vec!["09:00".to_string()]);
        assert_eq!(n.water.every_min, 10);
        assert!(n.todo.items[0].text.chars().count() <= 60);
        assert!(!n.todo.items[0].id.is_empty());
    }

    #[test]
    fn mark_taken_records_once_per_day() {
        let mut pill = Pill::default();
        assert!(mark_taken(&mut pill, "09:00", "2026-11-09"));
        assert!(!mark_taken(&mut pill, "09:00", "2026-11-09"), "同日同 slot 去重");
        assert!(mark_taken(&mut pill, "21:00", "2026-11-09"));
        assert!(mark_taken(&mut pill, "09:00", "2026-11-10"), "跨天重置");
        assert_eq!(pill.taken.as_ref().unwrap().times, vec!["09:00".to_string()]);
        assert!(!mark_taken(&mut pill, "bogus", "2026-11-10"));
    }
}
