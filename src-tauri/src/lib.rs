mod agent;
mod atomic_file;
mod asr_local;
mod chat;
mod chat_run;
mod llm;
mod notice;
mod overlay;
mod petpack;
mod protected_data;
mod remind;
mod remind_inbox;
mod remind_store;
mod task_result;
mod tools;
mod music_loop;
#[cfg(windows)]
mod typing;

use petpack::{Pet, Settings};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

/// 同时显示的桌宠上限（每只桌宠 = 一个 WebView + 独立渲染器）
const MAX_PETS: usize = 6;
/// 重置位置时的默认落点（物理像素）
const RESET_POS: (i32, i32) = (120, 120);

/// 一次 IPC 返回点击穿透检测所需的全部信息，避免前端多次往返
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HitContext {
    cursor_x: f64,
    cursor_y: f64,
    win_x: i32,
    win_y: i32,
    win_w: u32,
    win_h: u32,
    scale: f64,
}

#[tauri::command]
fn hit_context(window: WebviewWindow) -> Result<HitContext, String> {
    let cursor = window.cursor_position().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    Ok(HitContext {
        cursor_x: cursor.x,
        cursor_y: cursor.y,
        win_x: pos.x,
        win_y: pos.y,
        win_w: size.width,
        win_h: size.height,
        scale,
    })
}

// ---------- 多桌宠窗口管理 ----------

fn show_all_pets(app: &AppHandle) {
    for pet in petpack::load_settings(app).pets {
        if let Some(w) = app.get_webview_window(&pet.id) {
            let _ = w.show();
        }
    }
    // 设置页的在线绿点改为事件驱动，不再 5s 轮询 pet_visibility
    let _ = app.emit("pet-visibility-changed", ());
    // 环回只发给可见桌宠：显示后重算目标（show 是异步派发的，内部会延迟复核可见性）
    sync_music_loopback(app);
}

fn hide_all_pets(app: &AppHandle) {
    for pet in petpack::load_settings(app).pets {
        if let Some(w) = app.get_webview_window(&pet.id) {
            let _ = w.hide();
        }
    }
    if let Some(b) = app.get_webview_window("bubble") {
        let _ = b.hide();
    }
    if let Some(state) = app.try_state::<BubbleOwner>()
        && let Ok(mut g) = state.0.lock()
    {
        *g = None;
    }
    let _ = app.emit("pet-visibility-changed", ());
    // 全部隐藏后不必继续抓系统音频（hide 是异步派发的，内部会延迟复核可见性）
    sync_music_loopback(app);
}

fn create_pet_window(app: &AppHandle, pet: &Pet, always_on_top: bool) -> tauri::Result<WebviewWindow> {
    let win = WebviewWindowBuilder::new(app, &pet.id, WebviewUrl::default())
        .title("Pet")
        .inner_size(420.0, 540.0)
        .transparent(true)
        .decorations(false)
        .always_on_top(always_on_top)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .focused(false)
        .build()?;
    let _ = win.set_ignore_cursor_events(true);
    Ok(win)
}

/// 必须是 async：同步命令在主线程上执行，而 run_on_main_thread 在主线程上
/// 是内联立即执行（不走事件队列）——在 IPC 处理器里同步建窗会重入消息循环，
/// Windows 上直接卡死整个应用。async 命令跑在运行时线程，建窗任务才会真正
/// 排队到事件循环回调里执行（与 setup 启动路径一致）。
fn create_pet_window_later(app: &AppHandle, pet: Pet, always_on_top: bool) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(e) = create_pet_window(&app2, &pet, always_on_top) {
            eprintln!("创建桌宠窗口失败: {e}");
        }
    });
}

/// 新桌宠的默认落点：主屏右下角，按序号错开
fn default_pet_pos(app: &AppHandle, index: usize) -> (i32, i32) {
    if let Ok(Some(m)) = app.primary_monitor() {
        let area = m.work_area();
        let p = &area.position;
        let s = &area.size;
        let stagger = (index as i32 % 3) * 36;
        let x = p.x + s.width as i32 - 470 - stagger;
        let y = p.y + s.height as i32 - 590 - stagger;
        (x.max(p.x), y.max(p.y))
    } else {
        (RESET_POS.0 + index as i32 * 36, RESET_POS.1 + index as i32 * 36)
    }
}

/// 追加一条桌宠记录（不建窗口）；source 有值时复制其偏好
fn add_pet_record(
    app: &AppHandle,
    petpack: Option<String>,
    source: Option<&Pet>,
) -> Result<Pet, String> {
    let pet = petpack::with_settings(app, |s| {
        if s.pets.len() >= MAX_PETS {
            return Err(format!("最多同时显示 {MAX_PETS} 只桌宠"));
        }
        if let Some(pack) = &petpack
            && !petpack::valid_id(pack)
        {
            return Err("非法皮肤包 id".into());
        }
        let id = petpack::next_pet_id(s);
        let mut pet = Pet::new(id);
        if let Some(src) = source {
            pet.petpack = src.petpack.clone();
            pet.scale = src.scale;
            pet.lock_position = src.lock_position;
            pet.roam_enabled = src.roam_enabled;
            pet.sound_enabled = src.sound_enabled;
            pet.bubble_enabled = src.bubble_enabled;
            pet.ambient_enabled = src.ambient_enabled;
            pet.fling_enabled = src.fling_enabled;
            pet.gaze_enabled = src.gaze_enabled;
            pet.typing_enabled = src.typing_enabled;
            pet.music_enabled = src.music_enabled;
            pet.beat_action = src.beat_action.clone();
            pet.beat_style = src.beat_style.clone();
            pet.anchor = src.anchor.clone();
            pet.follow_enabled = src.follow_enabled;
            pet.ground_enabled = src.ground_enabled;
            pet.chat_enabled = src.chat_enabled;
            pet.persona_preset = src.persona_preset.clone();
            pet.outfit_index = src.outfit_index;
            pet.always_on_top = src.always_on_top;
            pet.walk_freq = src.walk_freq.clone();
            pet.walk_speed = src.walk_speed;
            pet.x = Some(src.x.unwrap_or(RESET_POS.0) + 48);
            pet.y = Some(src.y.unwrap_or(RESET_POS.1) + 48);
        } else {
            pet.petpack = petpack;
            let (x, y) = default_pet_pos(app, s.pets.len());
            pet.x = Some(x);
            pet.y = Some(y);
        }
        s.pets.push(pet.clone());
        Ok(pet)
    })?;
    let _ = app.emit("pets-changed", ());
    Ok(pet)
}

/// 前端启动时读设置：保留错误（不静默回退默认值），让窗口能提示"读失败"而不是
/// 把默认位置/缩放当成用户的真实配置。
#[tauri::command]
fn get_settings(app: AppHandle) -> Result<Settings, String> {
    let mut settings = petpack::try_load_settings(&app)?;
    if let Ok(reminders) = remind_store::preferences(&app) {
        settings.reminders = reminders;
    }
    Ok(settings)
}

/// 当前实际可见的桌宠窗口 id 集合（设置页宠物卡片的"在线"小绿点用）
#[tauri::command]
fn pet_visibility(app: AppHandle) -> Vec<String> {
    petpack::load_settings(&app)
        .pets
        .iter()
        .filter(|p| {
            app.get_webview_window(&p.id)
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false)
        })
        .map(|p| p.id.clone())
        .collect()
}

/// 必须是 async：同步命令在主线程执行，经 create_pet_window_later 建窗会死锁
/// （见 create_pet_window_later 的注释）。
#[tauri::command]
async fn add_pet(app: AppHandle, petpack: Option<String>) -> Result<Pet, String> {
    let pet = add_pet_record(&app, petpack, None)?;
    let on_top = petpack::load_settings(&app).always_on_top;
    create_pet_window_later(&app, pet.clone(), on_top);
    sync_typing_hook(&app);
    sync_music_loopback(&app);
    Ok(pet)
}

/// 必须是 async：同 add_pet（设置页「复制」按钮会触发建窗）。
#[tauri::command]
async fn duplicate_pet(app: AppHandle, id: String) -> Result<Pet, String> {
    let src = petpack::load_settings(&app)
        .pets
        .into_iter()
        .find(|p| p.id == id)
        .ok_or("桌宠不存在")?;
    let pet = add_pet_record(&app, None, Some(&src))?;
    let on_top = petpack::load_settings(&app).always_on_top;
    create_pet_window_later(&app, pet.clone(), on_top);
    // 复制会继承源桌宠的打字反应/音乐节拍开关，钩子与环回转发名单都要跟着变
    sync_typing_hook(&app);
    sync_music_loopback(&app);
    Ok(pet)
}

/// 必须是 async：关闭窗口属窗口生命周期操作，与建窗同理由（避免主线程内联派发）。
#[tauri::command]
async fn remove_pet(app: AppHandle, id: String) -> Result<(), String> {
    petpack::with_settings(&app, |s| {
        if s.pets.len() <= 1 {
            return Err("至少保留一只桌宠".into());
        }
        if !s.pets.iter().any(|p| p.id == id) {
            return Err("桌宠不存在".into());
        }
        s.pets.retain(|p| p.id != id);
        Ok(())
    })?;
    if let Some(w) = app.get_webview_window(&id) {
        let _ = w.close();
    }
    // 被移除的桌宠可能正是唯一开着打字反应/音乐节拍的那只：转发名单要跟着变
    sync_typing_hook(&app);
    sync_music_loopback(&app);
    // 被移除的桌宠如果正占着共享气泡，立即收起
    let owns_bubble = app
        .state::<BubbleOwner>()
        .0
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .as_deref()
        == Some(id.as_str());
    if owns_bubble {
        if let Some(b) = app.get_webview_window("bubble") {
            let _ = b.hide();
        }
        if let Ok(mut g) = app.state::<BubbleOwner>().0.lock() {
            *g = None;
        }
    }
    let _ = app.emit("pets-changed", ());
    Ok(())
}

/// 每宠设置补丁：只更新传入的字段（数值做范围收敛）
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PetPatch {
    pub petpack: Option<String>,
    pub display_name: Option<String>,
    pub scale: Option<f64>,
    pub lock_position: Option<bool>,
    pub roam_enabled: Option<bool>,
    pub sound_enabled: Option<bool>,
    pub bubble_enabled: Option<bool>,
    pub ambient_enabled: Option<bool>,
    pub fling_enabled: Option<bool>,
    pub gaze_enabled: Option<bool>,
    pub typing_enabled: Option<bool>,
    pub music_enabled: Option<bool>,
    pub beat_action: Option<String>,
    pub beat_style: Option<String>,
    pub follow_enabled: Option<bool>,
    pub ground_enabled: Option<bool>,
    pub chat_enabled: Option<bool>,
    pub persona_preset: Option<Option<String>>,
    pub always_on_top: Option<bool>,
    pub walk_freq: Option<String>,
    pub walk_speed: Option<f64>,
    pub outfit_index: Option<u32>,
}

/// 轻量查询某只桌宠当前服装序号（前端兜底轮询用，避免整份设置往返；
/// 正常路径是 update_pet 广播的 pet-changed 事件）
#[tauri::command]
fn get_pet_outfit(app: AppHandle, id: String) -> u32 {
    petpack::load_settings(&app)
        .pets
        .iter()
        .find(|p| p.id == id)
        .map(|p| p.outfit_index)
        .unwrap_or(0)
}

#[tauri::command]
fn update_pet(app: AppHandle, id: String, patch: PetPatch) -> Result<Pet, String> {
    let top = patch.always_on_top;
    let pet = petpack::with_settings(&app, |s| {
        let pet = s
            .pets
            .iter_mut()
            .find(|p| p.id == id)
            .ok_or("桌宠不存在")?;
        if let Some(v) = patch.petpack {
            if !petpack::valid_id(&v) {
                return Err("非法皮肤包 id".into());
            }
            // 服装选择跟着皮肤走：换包后旧序号可能指到新包别的衣服（或越界），回默认装
            if pet.petpack.as_deref() != Some(v.as_str()) {
                pet.outfit_index = 0;
            }
            pet.petpack = Some(v);
        }
        if let Some(v) = patch.display_name {
            let trimmed = v.trim().to_string();
            if trimmed.chars().count() > 64 {
                return Err("名称过长（最多 64 字符）".into());
            }
            // 空串 = 清除自定义名，回退「皮肤名 · 序号」
            pet.display_name = if trimmed.is_empty() { None } else { Some(trimmed) };
        }
        if let Some(v) = patch.scale {
            pet.scale = Some(v.clamp(0.2, 3.0));
        }
        if let Some(v) = patch.lock_position {
            pet.lock_position = v;
        }
        if let Some(v) = patch.roam_enabled {
            pet.roam_enabled = v;
        }
        if let Some(v) = patch.sound_enabled {
            pet.sound_enabled = v;
        }
        if let Some(v) = patch.bubble_enabled {
            pet.bubble_enabled = v;
        }
        if let Some(v) = patch.ambient_enabled {
            pet.ambient_enabled = v;
        }
        if let Some(v) = patch.fling_enabled {
            pet.fling_enabled = v;
        }
        if let Some(v) = patch.gaze_enabled {
            pet.gaze_enabled = v;
        }
        if let Some(v) = patch.typing_enabled {
            pet.typing_enabled = v;
        }
        if let Some(v) = patch.music_enabled {
            pet.music_enabled = v;
        }
        if let Some(v) = patch.beat_action {
            let v = v.trim().to_string();
            // 动作键由皮肤 animations 决定，这里只做长度/空值收敛
            if v.is_empty() || v.chars().count() > 64 {
                return Err("节拍动作名不合法（1–64 字符）".into());
            }
            pet.beat_action = v;
        }
        if let Some(v) = patch.beat_style {
            if !matches!(v.as_str(), "auto" | "head" | "body") {
                return Err(format!("不支持的节拍律动部位: {v}"));
            }
            pet.beat_style = v;
        }
        if let Some(v) = patch.follow_enabled {
            pet.follow_enabled = v;
        }
        if let Some(v) = patch.ground_enabled {
            pet.ground_enabled = v;
        }
        if let Some(v) = patch.chat_enabled {
            pet.chat_enabled = v;
        }
        if let Some(v) = patch.persona_preset {
            // 双层 Option：None 外层 = 不改；Some(None) = 清除（回皮肤人设）
            pet.persona_preset = v.filter(|s| !s.trim().is_empty());
        }
        if let Some(v) = patch.always_on_top {
            pet.always_on_top = v;
        }
        if let Some(v) = patch.walk_freq {
            if !matches!(v.as_str(), "quiet" | "normal" | "lively") {
                return Err(format!("不支持的走动频率: {v}"));
            }
            pet.walk_freq = v;
        }
        if let Some(v) = patch.walk_speed {
            pet.walk_speed = v.clamp(20.0, 200.0);
        }
        if let Some(v) = patch.outfit_index {
            pet.outfit_index = v;
        }
        Ok(pet.clone())
    })?;
    if let Some(on) = top
        && let Some(w) = app.get_webview_window(&id)
    {
        let _ = w.set_always_on_top(on);
    }
    sync_typing_hook(&app);
    sync_music_loopback(&app);
    let _ = app.emit("pet-changed", &pet);
    Ok(pet)
}

/// 全局设置补丁：只更新传入的字段（数值做范围收敛）
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GlobalPrefsPatch {
    pub volume: Option<f64>,
    pub sfx_enabled: Option<bool>,
    pub bubble_ms: Option<u64>,
    pub always_on_top: Option<bool>,
    pub gravity: Option<f64>,
    pub bounce_restitution: Option<f64>,
    pub fling_min_speed: Option<f64>,
    pub ambient_interval_sec: Option<u64>,
    pub asr_engine: Option<String>,
    pub react_sense: Option<u32>,
    pub ui_theme: Option<String>,
}

#[tauri::command]
fn update_global_prefs(
    window: WebviewWindow,
    app: AppHandle,
    patch: GlobalPrefsPatch,
) -> Result<Settings, String> {
    petpack::ensure_settings_caller(&window)?;
    let s = petpack::with_settings(&app, |s| {
        if let Some(v) = patch.volume {
            s.volume = v.clamp(0.0, 1.0);
        }
        if let Some(v) = patch.sfx_enabled {
            s.sfx_enabled = v;
        }
        if let Some(v) = patch.bubble_ms {
            s.bubble_ms = v.clamp(500, 10_000);
        }
        if let Some(v) = patch.always_on_top {
            s.always_on_top = v;
        }
        if let Some(v) = patch.gravity {
            s.gravity = v.clamp(1000.0, 8000.0);
        }
        if let Some(v) = patch.bounce_restitution {
            s.bounce_restitution = v.clamp(0.0, 0.8);
        }
        if let Some(v) = patch.fling_min_speed {
            s.fling_min_speed = v.clamp(100.0, 500.0);
        }
        if let Some(v) = patch.ambient_interval_sec {
            s.ambient_interval_sec = v.clamp(15, 360);
        }
        if let Some(v) = patch.asr_engine
            && (v == "cloud" || v == "local")
        {
            s.asr_engine = v;
        }
        if let Some(v) = patch.react_sense {
            s.react_sense = v.clamp(1, 10);
        }
        if let Some(v) = patch.ui_theme
            && (v == "system" || v == "light" || v == "dark")
        {
            s.ui_theme = v;
        }
        Ok(s.clone())
    })?;
    if let Some(on) = patch.always_on_top {
        for pet in &s.pets {
            if let Some(w) = app.get_webview_window(&pet.id) {
                let _ = w.set_always_on_top(on);
            }
        }
    }
    let _ = app.emit(
        "global-prefs-changed",
        serde_json::json!({
            "volume": s.volume,
            "sfxEnabled": s.sfx_enabled,
            "bubbleMs": s.bubble_ms,
            "alwaysOnTop": s.always_on_top,
            "gravity": s.gravity,
            "bounceRestitution": s.bounce_restitution,
            "flingMinSpeed": s.fling_min_speed,
            "ambientIntervalSec": s.ambient_interval_sec,
            "asrEngine": s.asr_engine,
            "reactSense": s.react_sense,
            "uiTheme": s.ui_theme
        }),
    );
    Ok(s)
}

// ---------- 提醒系统（闹钟/吃药/喝水/待办） ----------

/// 设置页「试一下」：立即向目标桌宠发一条指定类型的提醒（不落已发表）
#[tauri::command]
fn remind_test(window: WebviewWindow, app: AppHandle, kind: String) -> Result<(), String> {
    petpack::ensure_settings_caller(&window)?;
    let kind = match kind.as_str() {
        remind::KIND_ALARM => remind::KIND_ALARM,
        remind::KIND_PILL => remind::KIND_PILL,
        remind::KIND_WATER => remind::KIND_WATER,
        remind::KIND_TODO => remind::KIND_TODO,
        _ => return Err("未知提醒类型".into()),
    };
    let s = petpack::load_settings(&app);
    let text = remind_store::preferences(&app)?
        .todo
        .items
        .iter()
        .find(|it| !it.done)
        .map(|it| it.text.clone())
        .unwrap_or_default();
    let ev = remind::RemindEvent {
        kind: kind.into(),
        memo: String::new(),
        time: String::new(),
        slot: "test".into(),
        text,
        todo_id: None,
        target: "all".into(),
    };
    remind_inbox::preview(&app, &s, ev)
}

// ---------- 打字反应（全局键盘监听，仅计数不记录内容） ----------

/// 开启打字反应的桌宠 id（内存态）。
/// 转发任务每 50ms 要判断「还有谁开着、该发给谁」——不能每拍读一次 settings.json
/// （20 次/秒磁盘读，还要和所有窗口的保存抢同一把设置锁）。设置变更时由
/// sync_typing_hook 重新算一次写进来。
#[cfg(windows)]
static TYPING_PETS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// 读当前开启打字反应的桌宠 id（内存态，不碰磁盘）
#[cfg(windows)]
fn typing_pet_ids() -> Vec<String> {
    TYPING_PETS
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|e| e.into_inner().clone())
}

/// 任一桌宠开启了打字反应 → 确保钩子在跑；全部关闭 → 卸载。
/// update_pet / 增删桌宠 / 启动时调用；非 Windows 平台为空操作。
#[cfg(windows)]
fn sync_typing_hook(app: &AppHandle) {
    let enabled: Vec<String> = petpack::load_settings(app)
        .pets
        .iter()
        .filter(|p| p.typing_enabled)
        .map(|p| p.id.clone())
        .collect();
    let any_on = !enabled.is_empty();
    // 锁中毒时沿用内部值（与 settings 锁的处理一致），不做静默清空
    *TYPING_PETS.lock().unwrap_or_else(|e| e.into_inner()) = enabled;
    if any_on {
        if typing::enable() == typing::STATUS_ERROR {
            return; // 安装失败：状态由设置页展示，下一轮 toggle 会重试
        }
        // 转发任务：50ms 轮询增量 → 60ms 节流 → 广播给开启的桌宠（幂等 spawn 由 flag 防重）
        static FORWARDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if FORWARDING.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut last_emit = tokio::time::Instant::now() - std::time::Duration::from_secs(1);
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                // 全部关闭或钩子已死 → 结束转发（读内存态缓存，不再每拍解析 settings.json）
                let pets_on = typing_pet_ids();
                if pets_on.is_empty() || typing::status() != typing::STATUS_RUNNING {
                    // 先清标志再复核名单：sync_typing_hook 看到 FORWARDING 仍为 true 会直接
                    // 返回不起新循环。若它恰好在本行之前读到了空名单又写入了新名单，
                    // 这里清掉标志后的复核能接住——名单非空就按最新设置重新拉起
                    FORWARDING.store(false, std::sync::atomic::Ordering::SeqCst);
                    if !typing_pet_ids().is_empty() {
                        sync_typing_hook(&handle);
                    } else {
                        typing::disable();
                    }
                    return;
                }
                let delta = typing::take_delta();
                if delta == 0 {
                    continue;
                }
                if last_emit.elapsed() < std::time::Duration::from_millis(typing::MIN_INTERVAL_MS) {
                    continue;
                }
                last_emit = tokio::time::Instant::now();
                for id in &pets_on {
                    if let Some(w) = handle.get_webview_window(id) {
                        let _ = w.emit("pet-typing", ());
                    }
                }
            }
        });
    } else {
        typing::disable();
    }
}

#[cfg(not(windows))]
fn sync_typing_hook(_app: &AppHandle) {}

/// 音乐节拍环回：任一桌宠开着 → 确保系统音频捕获在跑（Wallpaper Engine 式内环回）；
/// 全部关闭 → 停。musicEnabled 变更走 update_pet，与 typing 同链路。
fn sync_music_loopback(app: &AppHandle) {
    use tauri::Manager;
    music_loop::sync(app, &app.state::<music_loop::MusicLoopState>());
}

static NOTICE_CACHE: std::sync::Mutex<Option<notice::Notice>> = std::sync::Mutex::new(None);

/// 当前生效的公告（设置页打开时读缓存；未拉到/已过期 = None）
#[tauri::command]
fn get_notice() -> Option<notice::Notice> {
    NOTICE_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
fn typing_status() -> u8 {
    #[cfg(windows)]
    {
        typing::status()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// 记录最近交互的桌宠（语音快捷键的定向目标）。
/// 只由用户交互（点击/右键/聊天）调用；窗口自动保存状态不应改变它。
#[tauri::command]
fn note_pet_active(app: AppHandle, id: String) {
    if let Ok(mut g) = app.state::<LastActivePet>().0.lock() {
        *g = Some(id);
    }
}

/// 保存某只桌宠的窗口状态（位置物理像素 + 缩放）；窗口 label 即 pet id
#[tauri::command]
fn save_pet_state(
    app: AppHandle,
    id: String,
    x: Option<i32>,
    y: Option<i32>,
    scale: Option<f64>,
    anchor: Option<petpack::PetAnchor>,
) -> Result<(), String> {
    petpack::with_settings(&app, |s| {
        let Some(pet) = s.pets.iter_mut().find(|p| p.id == id) else {
            return Ok(());
        };
        if let Some(v) = x {
            pet.x = Some(v);
        }
        if let Some(v) = y {
            pet.y = Some(v);
        }
        if let Some(v) = scale {
            pet.scale = Some(v.clamp(0.2, 3.0));
        }
        if anchor.is_some() {
            pet.anchor = anchor;
        }
        Ok(())
    })
}

#[tauri::command]
fn reset_pet_position(app: AppHandle, id: String) -> Result<(), String> {
    let (x, y) = app
        .get_webview_window(&id)
        .and_then(|w| w.current_monitor().ok().flatten())
        .or(app.primary_monitor().ok().flatten())
        .map(|m| {
            let area = m.work_area();
            (area.position.x + 32, area.position.y + 32)
        })
        .unwrap_or(RESET_POS);
    petpack::with_settings(&app, |s| {
        let Some(pet) = s.pets.iter_mut().find(|p| p.id == id) else {
            return Err("桌宠不存在".into());
        };
        pet.x = Some(x);
        pet.y = Some(y);
        Ok(())
    })?;
    let _ = app.emit(
        "pet-moved",
        serde_json::json!({ "id": id, "x": x, "y": y }),
    );
    Ok(())
}

// ---------- 菜单 ----------

/// 设置窗口的“聚焦某只桌宠”暂存（窗口尚未创建时由其启动后取走）
#[derive(Default)]
struct SettingsFocus(Mutex<Option<String>>);

#[derive(Default)]
struct PetInputFocus(Mutex<Option<String>>);

/// 最近交互过的桌宠 id（点击/拖拽松手、发消息都会更新）：
/// 全局快捷键（按住说话）定向到它；没有记录时回退第一只可见的
#[derive(Default)]
struct LastActivePet(Mutex<Option<String>>);

/// 气泡当前归属的桌宠：多只桌宠先后弹气泡时，旧桌宠的定时隐藏不会误关新气泡
#[derive(Default)]
struct BubbleOwner(Mutex<Option<String>>);

#[tauri::command]
fn take_settings_focus(window: WebviewWindow, state: tauri::State<SettingsFocus>) -> Option<String> {
    if window.label() != "settings" { return None }
    state.0.lock().ok().and_then(|mut g| g.take())
}

/// 托盘菜单：作用于全部桌宠
// ---------- 托盘菜单（HTML 渲染，与桌宠右键菜单共用 ctxmenu 窗口） ----------

#[derive(Clone, Serialize)]
struct TrayPet {
    id: String,
    name: String,
    visible: bool,
}

#[derive(Clone, Serialize)]
struct TrayMenuData {
    pets: Vec<TrayPet>,
    quiet_active: bool,
}

struct PendingTrayMenu(Mutex<Option<TrayMenuData>>);

fn build_tray_menu_data(app: &AppHandle) -> TrayMenuData {
    // 桌宠名回退语义与右键菜单一致：自定义名 → 皮肤名 · 序号 → id
    let settings = petpack::load_settings(app);
    let mut all = petpack::builtin_packs();
    let users = petpack::list_user_petpacks(app.clone()).unwrap_or_default();
    all.retain(|(pid, _)| !users.iter().any(|u| &u.id == pid));
    all.extend(users.into_iter().map(|u| (u.id, u.name)));
    let mut counter: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let pets = settings
        .pets
        .iter()
        .map(|p| {
            let visible = app
                .get_webview_window(&p.id)
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            let name = match &p.display_name {
                Some(n) => n.clone(),
                None => {
                    let pack = all
                        .iter()
                        .find(|(pid, _)| Some(pid) == p.petpack.as_ref())
                        .map(|(_, n)| n.clone())
                        .unwrap_or_else(|| p.id.clone());
                    let seq = counter.entry(pack.clone()).or_insert(0);
                    *seq += 1;
                    format!("{pack} · {}", *seq)
                }
            };
            TrayPet { id: p.id.clone(), name, visible }
        })
        .collect();
    TrayMenuData { pets, quiet_active: settings.quiet_mode.active() }
}

/// 在托盘点击位置展开 HTML 菜单（向上收拢，防出屏）。事件循环上下文直接调。
fn show_tray_menu_at(app: &AppHandle, x: i32, y: i32) {
    let data = build_tray_menu_data(app);
    if let Some(state) = app.try_state::<PendingTrayMenu>()
        && let Ok(mut g) = state.0.lock()
    {
        *g = Some(data.clone());
    }
    let _ = app.emit_to("ctxmenu", "tray-menu-data", &data);
    let Some(win) = app.get_webview_window("ctxmenu") else {
        return;
    };
    let sf = win.scale_factor().unwrap_or(1.0);
    // 行数 = 桌宠行 + 固定 5 行（显示全部/隐藏全部/聊天/设置/退出）+ 头部
    let rows = data.pets.len() as f64 + 7.0;
    let h = ((70.0 + rows * 30.0).min(560.0) * sf) as i32;
    let w = (MENU_W * sf) as i32;
    let gap = (10.0 * sf) as i32;
    // 托盘在屏幕右下：菜单向左上展开（右缘对齐光标、底缘贴光标上方）
    let mut px = x - w - gap;
    let mut py = y - h - gap;
    if let Ok(Some(m)) = win.current_monitor() {
        let area = m.work_area();
        let (ax, ay) = (area.position.x, area.position.y);
        let (aw, ah) = (area.size.width as i32, area.size.height as i32);
        px = px.max(ax);
        py = py.max(ay);
        if px + w > ax + aw {
            px = ax + aw - w;
        }
        if py + h > ay + ah {
            py = ay + ah - h;
        }
    }
    let _ = win.set_position(PhysicalPosition::new(px, py));
    let _ = win.show();
    let _ = win.set_focus();
    spawn_menu_focus_guard(app.clone(), "ctxmenu");
}

// ---------- 桌宠右键菜单（HTML 菜单窗口渲染，动作复用 handle_menu） ----------

/// 菜单里的一个可点条目；action 串与原生命令时代一致（scale/skin/toggle/reset/hide/dup/settings/show_all/quit）
#[derive(Clone, Serialize)]
struct MenuEntry {
    label: String,
    action: String,
    checked: bool,
    danger: bool,
}

#[derive(Clone, Serialize)]
struct PetMenuData {
    /// 标题（桌宠名）
    name: String,
    /// 当前缩放百分比
    scale: i32,
    scales: Vec<MenuEntry>,
    /// 换装选项（皮肤包无 outfits 时为空；首项固定「默认」）
    outfits: Vec<MenuEntry>,
    toggles: Vec<MenuEntry>,
    actions: Vec<MenuEntry>,
    footer: Vec<MenuEntry>,
}

fn entry(label: impl Into<String>, action: impl Into<String>, checked: bool) -> MenuEntry {
    MenuEntry {
        label: label.into(),
        action: action.into(),
        checked,
        danger: false,
    }
}

/// 组装某只桌宠的菜单数据；action 串格式与 handle_menu 的解析一一对应
fn build_pet_menu_data(app: &AppHandle, id: &str) -> PetMenuData {
    let current = petpack::load_settings(app);
    let Some(pet) = current.pets.iter().find(|p| p.id == id) else {
        return PetMenuData {
            name: format!("桌宠 {id}"),
            scale: 100,
            scales: vec![],
            outfits: vec![],
            toggles: vec![],
            actions: vec![],
            footer: vec![
                entry("更多设置…", "settings", false),
                entry("退出", "quit", false),
            ],
        };
    };
    let pet = pet.clone();
    let pct = (pet.scale.unwrap_or(1.0) * 100.0).round() as i32;

    let scales = [25, 50, 75, 100, 125, 150, 200]
        .into_iter()
        .map(|p| entry(format!("{p}%"), format!("scale:{id}:{p}"), (pct - p).abs() <= 1))
        .collect();


    // 皮肤名只用于标题（换皮肤走设置页，菜单不列皮肤）
    let mut all = petpack::builtin_packs();
    let users = petpack::list_user_petpacks(app.clone()).unwrap_or_default();
    all.retain(|(pid, _)| !users.iter().any(|u| &u.id == pid));
    all.extend(users.into_iter().map(|u| (u.id, u.name)));
    let effective = pet
        .petpack
        .clone()
        .or_else(|| all.first().map(|(pid, _)| pid.clone()));
    let pack_name = all
        .iter()
        .find(|(pid, _)| effective.as_deref() == Some(pid.as_str()))
        .map(|(_, n)| n.clone());


    // 换装：读当前皮肤包 manifest 的 outfits 名单（outfit_index 0 = 默认）
    let mut outfits = vec![entry("默认", format!("outfit:{id}:0"), pet.outfit_index == 0)];
    if let Some(pack_id) = effective.as_deref() {
        for (i, name) in petpack::pack_outfit_names(app, pack_id).into_iter().enumerate() {
            let idx = (i + 1) as u32;
            outfits.push(entry(name, format!("outfit:{id}:{idx}"), pet.outfit_index == idx));
        }
    }
    // 只留常切换的桌面行为模式；音效/气泡/抛掷/视角属于低频偏好，去设置页调
    let toggles = vec![
        entry("锁定位置", format!("toggle:{id}:lock"), pet.lock_position),
        entry("自动走动", format!("toggle:{id}:roam"), pet.roam_enabled),
        entry("跟随鼠标", format!("toggle:{id}:follow"), pet.follow_enabled),
        entry("任务栏模式", format!("toggle:{id}:ground"), pet.ground_enabled),
    ];

    let actions = vec![
        entry("和它聊天", format!("chat:{id}"), false),
        entry("查看任务记录", format!("task_history:{id}"), false),
        entry("重置位置", format!("reset:{id}"), false),
        entry("隐藏这只", format!("hide:{id}"), false),
        entry("复制这只桌宠", format!("dup:{id}"), false),
        entry("显示全部", "show_all", false),
    ];

    let footer = vec![
        entry("更多设置…", format!("settings:{id}"), false),
        MenuEntry {
            label: "退出".into(),
            action: "quit".into(),
            checked: false,
            danger: true,
        },
    ];

    PetMenuData {
        name: pet
            .display_name
            .clone()
            .or(pack_name)
            .unwrap_or_else(|| format!("桌宠 {id}")),
        scale: pct,
        scales,
        outfits,
        toggles,
        actions,
        footer,
    }
}

/// 菜单窗口待展示数据（show_pet_menu 存入；webview 未就绪时由 take_pet_menu 兜底取走）
#[derive(Default)]
struct PendingPetMenu(Mutex<Option<PetMenuData>>);

/// 全局快捷键（Alt+Q 按住说话）的按住状态：防键盘重复触发
#[derive(Default)]
struct VoiceHotkeyPressed(std::sync::atomic::AtomicBool);

/// 按住说话热键的加速器串
const VOICE_HOTKEY: &str = "alt+q";

/// 热键注册失败原因（None = 正常）。全局热键是独占资源，可能被别的软件占用；
/// 注册失败只应让这一项功能不可用，不能让整个应用起不来。
static VOICE_HOTKEY_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// 按住说话热键回调：定向到最近交互过的可见桌宠，广播 voice-hotkey start/stop。
fn on_voice_hotkey(app: &AppHandle, event: tauri_plugin_global_shortcut::ShortcutEvent) {
    let pressed = event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed;
    let st = app.state::<VoiceHotkeyPressed>();
    let prev = st.0.swap(pressed, std::sync::atomic::Ordering::SeqCst);
    if prev == pressed {
        return; // 键盘重复/同相重复：忽略
    }
    // 定向：最近交互过的桌宠优先（不可见则回退第一只可见的）
    let last_active = app
        .state::<LastActivePet>()
        .0
        .lock()
        .ok()
        .and_then(|g| g.clone());
    let visible_pets: Vec<String> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, w)| label.starts_with("pet-") && w.is_visible().unwrap_or(false))
        .map(|(label, _)| label)
        .collect();
    let target = last_active
        .filter(|id| visible_pets.iter().any(|v| v == id))
        .or_else(|| visible_pets.first().cloned());
    if let Some(label) = target {
        let _ = app.emit_to(
            &label,
            "voice-hotkey",
            serde_json::json!({ "phase": if pressed { "start" } else { "stop" } }),
        );
    }
}

/// 热键是否可用：None = 正常，Some(原因) = 不可用（设置页展示，不阻塞启动）
#[tauri::command]
fn voice_hotkey_status() -> Option<String> {
    VOICE_HOTKEY_ERROR.lock().ok().and_then(|g| g.clone())
}

/// 焦点自动隐藏守护（右键菜单 / 对话钮共用）：每个窗口一个代次计数（每次 show 递增）。
/// 后台守护任务按代次轮询：从未聚焦→重试 set_focus（Windows 前台锁偶尔会静默
/// 拒绝第一次请求，窗口拿不到焦点就永远不会触发前端 blur）；
/// 曾聚焦→失焦连续两拍→原生兜底隐藏（不依赖 WebView 事件监听存活）。
#[derive(Default)]
struct FocusAutohideGens(Mutex<std::collections::HashMap<String, u64>>);

/// 菜单窗口逻辑尺寸（内容不足时下部透明；超出内部滚动）
const MENU_W: f64 = 256.0;
const MENU_H: f64 = 448.0;

fn handle_menu(app: &AppHandle, id: &str) {
    match id {
        "show_all" => show_all_pets(app),
        "hide_all" => hide_all_pets(app),
        "today" => { let _ = open_settings(app, Some("today".into())); }
        "quiet_on" => { let _ = apply_quiet_mode(app, 30, None); }
        "quiet_off" => { let _ = apply_quiet_mode(app, 0, None); }
        "settings" => {
            if let Err(e) = open_settings(app, None) {
                eprintln!("打开设置窗口失败: {e}");
            }
        }
        "chat" => {
            if let Err(e) = show_chat_window(app, None, false, None) {
                eprintln!("打开聊天窗口失败: {e}");
            }
        }
        "quit" => app.exit(0),
        _ => {
            if let Some(pet) = id.strip_prefix("settings:") {
                if let Err(e) = open_settings(app, Some(pet.to_string())) {
                    eprintln!("打开设置窗口失败: {e}");
                }
            } else if let Some(rest) = id.strip_prefix("scale:") {
                let mut it = rest.splitn(2, ':');
                if let (Some(pet), Some(pct)) =
                    (it.next(), it.next().and_then(|v| v.parse::<f64>().ok()))
                {
                    let _ = update_pet(
                        app.clone(),
                        pet.to_string(),
                        PetPatch {
                            scale: Some(pct / 100.0),
                            ..Default::default()
                        },
                    );
                }
            } else if let Some(rest) = id.strip_prefix("outfit:") {
                let mut it = rest.splitn(2, ':');
                if let (Some(pet), Some(idx)) =
                    (it.next(), it.next().and_then(|v| v.parse::<u32>().ok()))
                {
                    let _ = update_pet(
                        app.clone(),
                        pet.to_string(),
                        PetPatch {
                            outfit_index: Some(idx),
                            ..Default::default()
                        },
                    );
                }
            } else if let Some(rest) = id.strip_prefix("toggle:") {
                let mut it = rest.splitn(2, ':');
                if let (Some(pet_id), Some(field)) = (it.next(), it.next()) {
                    let s = petpack::load_settings(app);
                    if let Some(pet) = s.pets.iter().find(|p| p.id == pet_id) {
                        let patch = match field {
                            "lock" => PetPatch {
                                lock_position: Some(!pet.lock_position),
                                ..Default::default()
                            },
                            "roam" => PetPatch {
                                roam_enabled: Some(!pet.roam_enabled),
                                ..Default::default()
                            },
                            "sound" => PetPatch {
                                sound_enabled: Some(!pet.sound_enabled),
                                ..Default::default()
                            },
                            "bubble" => PetPatch {
                                bubble_enabled: Some(!pet.bubble_enabled),
                                ..Default::default()
                            },
                            "fling" => PetPatch {
                                fling_enabled: Some(!pet.fling_enabled),
                                ..Default::default()
                            },
                            "gaze" => PetPatch {
                                gaze_enabled: Some(!pet.gaze_enabled),
                                ..Default::default()
                            },
                            "follow" => PetPatch {
                                follow_enabled: Some(!pet.follow_enabled),
                                ..Default::default()
                            },
                            "ground" => PetPatch {
                                ground_enabled: Some(!pet.ground_enabled),
                                ..Default::default()
                            },
                            _ => return,
                        };
                        let _ = update_pet(app.clone(), pet_id.to_string(), patch);
                    }
                }
            } else if let Some(pet) = id.strip_prefix("reset:") {
                let app2 = app.clone();
                let pet = pet.to_string();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = reset_pet_position(app2, pet) {
                        eprintln!("重置位置失败: {e}");
                    }
                });
            } else if let Some(src) = id.strip_prefix("dup:") {
                if let Err(e) = duplicate_pet_record(app, src) {
                    eprintln!("复制桌宠失败: {e}");
                }
            } else if let Some(pet) = id.strip_prefix("task_history:") {
                if let Err(e) = show_chat_window(app, Some(pet.to_string()), true, None) {
                    eprintln!("打开任务记录失败: {e}");
                }
            } else if let Some(pet) = id.strip_prefix("chat:") {
                if let Err(e) = show_chat_window(app, Some(pet.to_string()), false, None) {
                    eprintln!("打开聊天窗口失败: {e}");
                }
            } else if let Some(label) = id.strip_prefix("hide:") {
                let _ = app.emit_to(label, "pet-hidden", label.to_string());
            } else if let Some(id) = id.strip_prefix("visible:") {
                // 托盘菜单的单宠显示开关：切换后刷新菜单数据（菜单保持打开）
                if let Some(w) = app.get_webview_window(id) {
                    let visible = w.is_visible().unwrap_or(false);
                    if visible {
                        let _ = app.emit_to(id, "pet-hidden", id.to_string());
                    } else {
                        let _ = w.show();
                    }
                }
                sync_music_loopback(app);
                let _ = app.emit("pet-visibility-changed", ());
                let data = build_tray_menu_data(app);
                if let Some(state) = app.try_state::<PendingTrayMenu>()
                    && let Ok(mut g) = state.0.lock()
                {
                    *g = Some(data.clone());
                }
                let _ = app.emit_to("ctxmenu", "tray-menu-data", &data);
            }
        }
    }
}

/// 右键菜单在主线程执行，可以直接创建复制出来的桌宠窗口。
fn duplicate_pet_record(app: &AppHandle, id: &str) -> Result<Pet, String> {
    let src = petpack::load_settings(app)
        .pets
        .into_iter()
        .find(|p| p.id == id)
        .ok_or("桌宠不存在")?;
    let pet = add_pet_record(app, None, Some(&src))?;
    let on_top = petpack::load_settings(app).always_on_top;
    // 派发建窗：事件循环上下文里内联执行（与直接建窗等价），
    // 从 async 命令（菜单动作）调用时正确排队，两种上下文都安全
    create_pet_window_later(app, pet.clone(), on_top);
    // 复制会继承源桌宠的打字反应开关，钩子转发名单要跟着变（与 duplicate_pet 命令一致）
    sync_typing_hook(app);
    // 音乐节拍同理：节拍事件只发给 sync 维护的名单，不补的话副本要等下次改设置或重启才有节拍
    sync_music_loopback(app);
    Ok(pet)
}

// ---------- 气泡窗口 ----------

/// 无边框窗口（桌宠/气泡）在跨显示器 DPI 变化、频繁移动/改尺寸时偶发
/// 标题栏/边框回归（Windows WM_NCCALCSIZE 竞态）。周期性自检，发现装饰
/// 回归立即重新去掉。返回 true 表示本次修复了装饰回归。
#[tauri::command]
async fn ensure_undecorated(window: WebviewWindow) -> Result<bool, String> {
    match window.is_decorated() {
        Ok(true) => window.set_decorations(false).map_err(|e| e.to_string())?,
        Ok(false) => return Ok(false),
        Err(e) => return Err(e.to_string()),
    }
    Ok(true)
}

/// 显示气泡窗口（启动时已创建、隐藏），定位到请求的桌宠上方。
/// 必须是 async：窗口操作走主线程事件循环，同步命令在 Windows 上会死锁。
#[tauri::command]
async fn show_bubble(app: AppHandle, x: i32, y: i32, owner: String) -> Result<(), String> {
    let state = app.state::<BubbleOwner>();
    if let Ok(mut g) = state.0.lock() {
        *g = Some(owner);
    }
    let Some(bubble) = app.get_webview_window("bubble") else {
        return Err("气泡窗口未初始化".into());
    };
    // 气泡随桌宠跨屏定位，同样可能装饰回归：显示前顺手自愈
    if matches!(bubble.is_decorated(), Ok(true)) {
        let _ = bubble.set_decorations(false);
    }
    bubble
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    let _ = bubble.show();
    let _ = bubble.set_always_on_top(true);
    Ok(())
}

/// 桌宠快捷对话：双击显示打字、语音和打开聊天窗。
/// 点打字展开输入条。先重置按钮态尺寸、广播目标桌宠再显窗聚焦
#[tauri::command]
async fn show_pet_input(app: AppHandle, x: i32, y: i32, owner: String) -> Result<(), String> {
    if let Ok(mut focus) = app.state::<PetInputFocus>().0.lock() {
        *focus = Some(owner.clone());
    }
    let _ = app.emit_to("petinput", "pet-input-show", serde_json::json!({ "petId": owner }));
    let Some(w) = app.get_webview_window("petinput") else {
        return Err("输入条窗口未初始化".into());
    };
    if matches!(w.is_decorated(), Ok(true)) {
        let _ = w.set_decorations(false);
    }
    // 每次 show 重置按钮态尺寸（上次可能停在展开态）
    let _ = w.set_size(tauri::LogicalSize::new(INPUT_BUTTONS_W, INPUT_H));
    w.set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    let _ = w.show();
    let _ = w.set_always_on_top(true);
    let _ = w.set_focus();
    // 与右键菜单同款焦点守护：失焦/前台变化自动收起（用户点去别的软件也能收）
    spawn_menu_focus_guard(app, "petinput");
    Ok(())
}

#[tauri::command]
fn current_pet_input(window: WebviewWindow, focus: tauri::State<PetInputFocus>) -> Option<String> {
    if window.label() != "petinput" { return None }
    focus.0.lock().ok().and_then(|value| value.clone())
}

/// 对话钮窗口的逻辑尺寸：按钮态贴身，展开态完整输入条。
const INPUT_BUTTONS_W: f64 = 152.0;
const INPUT_W: f64 = 340.0;
const INPUT_H: f64 = 54.0;

/// 输入条模式切换：按钮态 ↔ 展开态（窗口 resize + 展开时右侧出屏左移修正）
#[tauri::command]
async fn set_pet_input_mode(app: AppHandle, mode: String) -> Result<(), String> {
    let Some(w) = app.get_webview_window("petinput") else {
        return Ok(());
    };
    let expand = mode == "input";
    let wl = if expand { INPUT_W } else { INPUT_BUTTONS_W };
    let _ = w.set_size(tauri::LogicalSize::new(wl, INPUT_H));
    // 展开：右缘出屏则整体左移（左缘不动，向右扩展）；收起保持左缘（仍贴角色）
    if expand
        && let Ok(Some(m)) = w.current_monitor()
        && let Ok(pos) = w.outer_position()
    {
        let sf = w.scale_factor().unwrap_or(1.0);
        let new_w = (wl * sf) as i32;
        let right_edge = m.work_area().position.x + m.work_area().size.width as i32;
        if pos.x + new_w > right_edge {
            let _ = w.set_position(PhysicalPosition::new(right_edge - new_w, pos.y));
        }
    }
    let _ = w.set_focus();
    Ok(())
}

#[tauri::command]
async fn hide_bubble(app: AppHandle, owner: Option<String>) -> Result<(), String> {
    let state = app.state::<BubbleOwner>();
    if let Some(owner) = &owner
        && let Ok(g) = state.0.lock()
        && let Some(current) = g.as_ref()
        && current != owner
    {
        return Ok(()); // 已被其他桌宠接管
    }
    if let Some(b) = app.get_webview_window("bubble") {
        let _ = b.hide();
    }
    if let Ok(mut g) = state.0.lock() {
        *g = None;
    }
    Ok(())
}

// ---------- 聊天窗口（阶段 3） ----------

/// 聊天窗初次定位的桌宠（webview 挂载后 take，与 SettingsFocus 同模式的竞态兜底）
#[derive(Default)]
struct ChatFocus(Mutex<Option<ChatTarget>>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatTarget {
    pet_id: Option<String>,
    task: bool,
    task_id: Option<String>,
}

fn show_chat_window(
    app: &AppHandle,
    pet_id: Option<String>,
    task: bool,
    task_id: Option<String>,
) -> tauri::Result<()> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(error) = present_chat_window(&handle, ChatTarget { pet_id, task, task_id }) {
            eprintln!("打开聊天窗口失败: {error}");
        }
    })
}

/// Must run on the main thread, including the focus handoff for an existing window.
fn present_chat_window(app: &AppHandle, target: ChatTarget) -> tauri::Result<()> {
    let state = app.state::<ChatFocus>();
    *state.0.lock().unwrap_or_else(|error| error.into_inner()) = Some(target);
    if let Some(w) = app.get_webview_window("chat") {
        w.unminimize()?;
        w.show()?;
        w.set_focus()?;
        return app.emit_to("chat", "chat-focus-changed", ());
    }
    let minimum = (360.0, 480.0);
    let window = WebviewWindowBuilder::new(app, "chat", WebviewUrl::default())
        .title("聊天")
        .inner_size(420.0, 560.0)
        .min_inner_size(minimum.0, minimum.1)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .visible(false)
        .build()?;
    overlay::fit_to_work_area(&window, minimum);
    window.show()?;
    window.set_focus()
}

/// 命令入口：前端（右键菜单/将来热键）直接调用；必须 async（建窗派发）
#[tauri::command]
async fn open_chat(app: AppHandle, pet_id: Option<String>) -> Result<(), String> {
    show_chat_window(&app, pet_id, false, None).map_err(|e| e.to_string())
}

#[tauri::command]
fn take_chat_focus(window: WebviewWindow, app: AppHandle) -> Option<ChatTarget> {
    if window.label() != "chat" { return None }
    app.state::<ChatFocus>().0.lock().ok().and_then(|mut g| g.take())
}

// ---------- 设置窗口 ----------

/// 打开（或聚焦）设置窗口；可指定聚焦某只桌宠
fn open_settings(app: &tauri::AppHandle, focus: Option<String>) -> tauri::Result<()> {
    let state = app.state::<SettingsFocus>();
    if let Ok(mut g) = state.0.lock() {
        *g = focus.clone();
    }
    // 恢复上次的设置窗大小（首次启动用默认 880x700）。
    // 位置不恢复：保存的 x/y 可能来自最小化时的 -32000，恢复反而把窗口丢到屏幕外。
    let settings_geo = {
        let sw = petpack::load_settings(app).settings_window;
        match sw {
            // 只恢复大小；位置合法性由系统决定（不恢复 x/y，见上方注释）
            Some(g) if g.width >= 400 && g.height >= 400 => (g.width as f64, g.height as f64),
            _ => (880.0, 700.0),
        }
    };
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        if let Some(id) = focus {
            let _ = app.emit_to("settings", "settings-focus", id);
        }
        return Ok(());
    }
    // 建窗必须发生在事件循环线程；调用方可能是菜单动作（async 命令 =
    // 运行时线程），统一派发。事件循环上下文里 run_on_main_thread 内联
    // 执行，与原先直接建窗等价。
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        let minimum = (620.0, 540.0);
        if let Err(e) = WebviewWindowBuilder::new(&app2, "settings", WebviewUrl::default())
            .title("设置")
            // 双栏布局（左栏桌宠列表 + 右栏内容）：内容多，默认更大并恢复上次大小
            .inner_size(settings_geo.0, settings_geo.1)
            .min_inner_size(minimum.0, minimum.1)
            .resizable(true)
            // 无边框 + 自绘标题栏；resizable 时运行时自动挂无边框缩放边缘处理器
            .decorations(false)
            .shadow(true)
            .visible(false)
            .build()
            .and_then(|window| {
                overlay::fit_to_work_area(&window, minimum);
                window.show()?;
                window.set_focus()
            })
        {
            eprintln!("创建设置窗口失败: {e}");
        }
    })?;
    Ok(())
}

#[tauri::command]
async fn open_settings_section(window: WebviewWindow, app: AppHandle, section: String) -> Result<(), String> {
    if !matches!(window.label(), "chat" | "petinput" | "settings") {
        return Err("此窗口不能打开设置页面".into());
    }
    let focus = match section.as_str() {
        "ai" => "g-ai",
        "reminders" => "g-remind",
        "agent" => "g-agent",
        "today" => "today",
        _ => return Err("未知设置页面".into()),
    };
    open_settings(&app, Some(focus.to_string())).map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_chat_history(
    window: WebviewWindow, app: AppHandle, db: tauri::State<'_, chat::ChatDb>, session_id: i64,
) -> Result<(), String> {
    if window.label() != "chat" {
        return Err("请从聊天窗口打开会话记录".into());
    }
    let pet = db.with_conn(&app, |conn| chat::session_owner(conn, session_id))?
        .ok_or("会话已删除")?;
    open_settings(&app, Some(format!("history:{pet}:{session_id}"))).map_err(|e| e.to_string())
}

fn apply_quiet_mode(app: &AppHandle, minutes: u32, keep_alarms: Option<bool>) -> Result<petpack::QuietMode, String> {
    let settings = petpack::with_settings(app, |settings| {
        settings.quiet_mode.until = if minutes == 0 { 0 } else {
            chrono::Utc::now().timestamp_millis() + i64::from(minutes.clamp(1, 120)) * 60_000
        };
        if let Some(keep) = keep_alarms {
            settings.quiet_mode.keep_alarms = keep;
        }
        Ok(settings.clone())
    })?;
    let _ = app.emit("quiet-mode-changed", &settings.quiet_mode);
    remind_inbox::request_present(app);
    Ok(settings.quiet_mode)
}

#[tauri::command]
fn set_quiet_mode(window: WebviewWindow, app: AppHandle, minutes: u32, keep_alarms: bool) -> Result<petpack::QuietMode, String> {
    petpack::ensure_settings_caller(&window)?;
    apply_quiet_mode(&app, minutes, Some(keep_alarms))
}

#[tauri::command]
async fn open_pet_interaction(window: WebviewWindow, app: AppHandle, pet_id: String) -> Result<(), String> {
    if !matches!(window.label(), "chat" | "petinput" | "settings") {
        return Err("此窗口不能打开互动设置".into());
    }
    if !petpack::try_load_settings(&app)?.pets.iter().any(|pet| pet.id == pet_id) {
        return Err("桌宠不存在".into());
    }
    open_settings(&app, Some(format!("p-inter:{pet_id}"))).map_err(|e| e.to_string())
}

/// 在光标处显示桌宠右键菜单（HTML 菜单窗口渲染）。
/// 必须是 async：窗口定位/显示走主线程，同步命令在 Windows 上会死锁。
#[tauri::command]
async fn show_pet_menu(app: AppHandle, id: String, x: i32, y: i32) -> Result<(), String> {
    let data = build_pet_menu_data(&app, &id);
    if let Some(state) = app.try_state::<PendingPetMenu>()
        && let Ok(mut g) = state.0.lock()
    {
        *g = Some(data.clone());
    }
    app.emit_to("ctxmenu", "pet-menu-data", &data).map_err(|e| e.to_string())?;
    let win = app.get_webview_window("ctxmenu").ok_or("菜单窗口未初始化")?;
    // 默认锚在光标右下，按菜单尺寸 + 所在显示器工作区翻转收拢，防出屏
    let sf = win.scale_factor().map_err(|e| e.to_string())?;
    let (w, h, gap) = ((MENU_W * sf) as i32, (MENU_H * sf) as i32, (10.0 * sf) as i32);
    let (mut px, mut py) = (x + gap, y + gap);
    if let Ok(Some(m)) = win.current_monitor() {
        let area = m.work_area();
        let (ax, ay) = (area.position.x, area.position.y);
        let (aw, ah) = (area.size.width as i32, area.size.height as i32);
        if px + w > ax + aw {
            px = x - w - gap;
        }
        if py + h > ay + ah {
            py = y - h - gap;
        }
        px = px.max(ax);
        py = py.max(ay);
    }
    win.set_position(PhysicalPosition::new(px, py)).map_err(|e| e.to_string())?;
    win.show().map_err(|e| e.to_string())?;
    // 聚焦菜单窗口：失焦（点击菜单外）即收起，右键菜单的通行约定。
    // set_focus 会被 Windows 前台锁间歇性静默拒绝（菜单从未获得焦点 → 前端
    // blur 永不触发 = "失焦不消失"的根因），失败由守护任务兜底（重试 +
    // 前台变化检测），不走 AttachThreadInput（会制造"顶层有焦点但 webview
    // 没有文档焦点"的僵尸态并阻塞后续焦点切换，实测否决）
    let _ = win.set_focus();
    spawn_menu_focus_guard(app.clone(), "ctxmenu");
    Ok(())
}

/// 菜单焦点守护：每 300ms 一拍。
/// - 曾聚焦 → 连续两拍失焦：直接隐藏（即使 webview 的事件监听已失效也兜得住）
/// - 从未聚焦：重试 set_focus（最多 3 次，前台锁间歇性拒绝第一次很常见）；
///   仍失败则转"前台变化即隐藏"兜底（菜单没焦点时前端 blur 永不触发，
///   用户点去别处前台必然变化）——点菜单本体不算变化
/// - 代次不匹配（重新 show 过）→ 本任务退出，由新 show 的守护接管
fn spawn_menu_focus_guard(app: AppHandle, label: &'static str) {
    let guard_gen = app
        .try_state::<FocusAutohideGens>()
        .map(|s| {
            s.0.lock()
                .map(|mut g| {
                    let e = g.entry(label.to_string()).or_insert(0);
                    *e += 1;
                    *e
                })
                .unwrap_or(0)
        })
        .unwrap_or(0);
    tauri::async_runtime::spawn(async move {
        let mut retries = 0u32;
        let mut misses = 0u32;
        let mut ever_focused = false;
        let mut base_fg: Option<isize> = None;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            let Some(win) = app.get_webview_window(label) else { break };
            if matches!(win.is_visible(), Ok(false) | Err(_)) {
                break; // 已被前端路径隐藏（点项/Esc/卡外点击）
            }
            if let Some(state) = app.try_state::<FocusAutohideGens>()
                && let Ok(g) = state.0.lock()
                && g.get(label).copied().unwrap_or(0) != guard_gen
            {
                break; // 已有新一轮 show 的守护接管
            }
            let fg = current_foreground_hwnd();
            let win_hwnd = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
            // 焦点判据 = 前台窗口是否是本窗口。
            // 不用 win.is_focused()：实测某些失焦路径下它（tao 内部状态）与
            // GetForegroundWindow 脱节（外部前台已变、内部仍报 true），导致
            // "曾聚焦→失焦"分支永不触发 = 窗口挂着不消失
            let focused = fg == win_hwnd;
            if base_fg.is_none() {
                base_fg = Some(fg);
            }
            if focused {
                ever_focused = true;
                misses = 0;
                continue;
            }
            if ever_focused {
                misses += 1;
                if misses >= 2 {
                    let _ = win.hide();
                    break;
                }
                continue;
            }
            // 从未聚焦：记录基线前台（show 时刻的前台），再重试普通聚焦
            if retries < 3 {
                if base_fg.is_none() {
                    base_fg = Some(fg);
                }
                retries += 1;
                let _ = win.set_focus();
                continue;
            }
            // 重试耗尽：前台一变就收（点本窗口不算变化）
            if fg != base_fg.unwrap_or(0) && fg != win_hwnd {
                let _ = win.hide();
                break;
            }
        }
    });
}

/// 当前前台窗口句柄（非 Windows 恒 0，前台变化兜底自然不生效）
#[cfg(windows)]
fn current_foreground_hwnd() -> isize {
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as isize }
}

#[cfg(not(windows))]
fn current_foreground_hwnd() -> isize {
    0
}

#[tauri::command]
async fn hide_pet_menu(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("ctxmenu") {
        let _ = w.hide();
    }
    Ok(())
}

/// 托盘菜单 webview 挂载后拉取待展示数据（同 take_pet_menu 的竞态兜底）
#[tauri::command]
fn take_tray_menu(app: AppHandle) -> Option<TrayMenuData> {
    let state = app.state::<PendingTrayMenu>();
    state.0.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// 菜单 webview 挂载后拉取待展示数据（事件早于监听就绪的竞态兜底）
#[tauri::command]
fn take_pet_menu(app: AppHandle) -> Option<PetMenuData> {
    let state = app.state::<PendingPetMenu>();
    state.0.lock().ok().and_then(|mut g| g.take())
}

/// 执行菜单动作串：与原生菜单共用 handle_menu 的解析。
/// 必须是 async：dup/settings 分支可能建窗（见 create_pet_window_later 说明）。
#[tauri::command]
async fn run_pet_menu_action(window: WebviewWindow, app: AppHandle, action: String) -> Result<(), String> {
    if window.label() != "ctxmenu" && !(window.label() == "chat" && action == "settings") {
        return Err("此窗口不能执行桌宠菜单操作".into());
    }
    handle_menu(&app, &action);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例必须是第一个插件：再次启动时把已有实例的设置窗拉到前台，
        // 而不是起第二套桌宠窗口并并发写 settings.json
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = open_settings(app, None);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(SettingsFocus::default())
        .manage(PetInputFocus::default())
        .manage(remind_inbox::Inbox::default())
        .manage(remind_store::Store::default())
        .manage(task_result::Notifications::default())
        .manage(ChatFocus::default())
        .manage(BubbleOwner::default())
        .manage(PendingPetMenu::default())
        .manage(PendingTrayMenu(Mutex::new(None)))
        .manage(FocusAutohideGens::default())
        .manage(chat::ChatDb::new())
        .manage(chat_run::ChatStreams::default())
        .manage(agent::AgentServer::default())
        .manage(agent::AgentTasks::default())
        .manage(asr_local::AsrLocalState::default())
        .manage(asr_local::AsrSessions::default())
        .manage(VoiceHotkeyPressed::default())
        .manage(LastActivePet::default())
        .manage(music_loop::MusicLoopState::default())
        .plugin(
            // 只挂处理器，不在插件构建期注册热键：with_shortcuts 的注册失败会在
            // 插件 setup 里冒泡成初始化错误，最终让 .run() 的 expect 直接 panic
            // ——用户装了占用 Alt+Q 的软件，应用就整个起不来。改为 setup 里运行时注册。
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| on_voice_hotkey(app, event))
                .build(),
        )
        // 语音输入（长按桌宠 / 对话钮 / 聊天窗的麦克风）：WebView2 的权限请求需要宿主显式应答，
        // 不处理会永久挂起（getUserMedia 不 resolve 也不 reject）。
        // 只对真正用麦克风的窗口放行——气泡、右键菜单、设置页没有理由拿麦克风
        .on_permission_request(|webview, kind| {
            use tauri::webview::{PermissionKind, PermissionResponse};
            let mic_window = {
                let label = webview.label();
                label.starts_with("pet-") || matches!(label, "petinput" | "chat")
            };
            match kind {
                PermissionKind::Microphone if mic_window => PermissionResponse::Allow,
                _ => PermissionResponse::Deny,
            }
        })
        .invoke_handler(tauri::generate_handler![
            hit_context,
            ensure_undecorated,
            show_bubble,
            hide_bubble,
            show_pet_input,
            current_pet_input,
            set_pet_input_mode,
            show_pet_menu,
            hide_pet_menu,
            take_pet_menu,
            take_tray_menu,
            run_pet_menu_action,
            get_settings,
            remind_store::get_reminders,
            remind_store::get_today_reminders,
            remind_store::set_quick_timer,
            get_notice,
            typing_status,
            music_loop::music_loop_start,
            music_loop::music_loop_stop,
            music_loop::music_loop_status,
            music_loop::music_loop_sync,
            remind_store::set_reminders,
            remind_test,
            remind_inbox::get_reminder_overlay,
            remind_inbox::resolve_reminder,
            task_result::get_task_notification,
            task_result::dismiss_task_notification,
            task_result::open_task_result,
            pet_visibility,
            add_pet,
            duplicate_pet,
            remove_pet,
            update_pet,
            get_pet_outfit,
            update_global_prefs,
            save_pet_state,
            note_pet_active,
            reset_pet_position,
            voice_hotkey_status,
            take_settings_focus,
            open_settings_section,
            open_chat_history,
            set_quiet_mode,
            open_pet_interaction,
            open_chat,
            take_chat_focus,
            petpack::list_user_petpacks,
            petpack::import_petpack,
            petpack::import_model_folder,
            petpack::create_sprite_pack,
            petpack::write_pack_manifest,
            petpack::add_pack_sound,
            petpack::read_file_base64,
            petpack::write_export_text,
            petpack::export_petpack,
            petpack::delete_petpack,
            petpack::pack_cover_path,
            petpack::write_pack_cover,
            petpack::rename_petpack,
            petpack::update_ai_presets,
            petpack::update_llm_profiles,
            petpack::save_settings_window,
            llm::get_llm_prefs,
            llm::update_llm_prefs,
            llm::set_llm_api_key,
            llm::migrate_llm_api_key,
            llm::llm_test,
            llm::tts_speak,
            llm::asr_transcribe,
            llm::llm_list_models,
            llm::ambient_line,
            asr_local::asr_local_status,
            asr_local::asr_local_download,
            asr_local::asr_local_delete,
            asr_local::asr_local_transcribe,
            asr_local::asr_local_session_start,
            asr_local::asr_local_session_feed,
            asr_local::asr_local_session_partial,
            asr_local::asr_local_session_finish,
            asr_local::asr_local_session_cancel,
            llm::chat_send,
            chat_run::chat_view,
            chat_run::chat_stop,
            chat::chat_list_sessions,
            chat::chat_load_session,
            chat::chat_rename_session,
            chat::chat_delete_session,
            chat::chat_clear_history,
            agent::task_send,
            agent::task_stop,
            agent::task_list,
            agent::choose_task_directory,
            agent::update_agent_notify,
            agent::agent_notify_token,
            agent::agent_gateway_status,
            agent::update_agents
        ])
        .on_menu_event(|app, event| handle_menu(app, event.id.as_ref()))
        .setup(|app| {
            // 按住说话热键：独占资源，可能被其他软件占用。注册失败只降级该功能
            // （记录原因供设置页展示），不影响启动与其他功能。
            // 这里在主线程上调用，run_on_main_thread 会内联执行，注册结果是同步的。
            use tauri_plugin_global_shortcut::GlobalShortcutExt;
            if let Err(e) = app.global_shortcut().register(VOICE_HOTKEY) {
                let reason = format!("Alt+Q 注册失败（可能已被其他程序占用）：{e}");
                eprintln!("[pet] {reason}");
                if let Ok(mut g) = VOICE_HOTKEY_ERROR.lock() {
                    *g = Some(reason);
                }
            }

            // 恢复全部桌宠（首次启动/旧版升级时补一只）。
            // 建窗逐个派发到主线程事件循环：setup 立即返回、托盘先就绪，
            // 多宠启动不被串行建窗卡住（WebView2 建窗仍须主线程，无法真并行）
            remind_store::init(app.handle());
            let settings = petpack::init_settings(app.handle());
            let handle = app.handle().clone();
            for pet in &settings.pets {
                create_pet_window_later(&handle, pet.clone(), settings.always_on_top);
            }

            // 气泡窗口：启动时在主线程一次性创建（隐藏、穿透），
            // 避免运行时在命令里创建窗口导致 Windows 死锁
            let _ = WebviewWindowBuilder::new(app, "bubble", WebviewUrl::default())
                .title("bubble")
                .inner_size(320.0, 120.0)
                .transparent(true)
                .decorations(false)
                .resizable(false)
                .visible(false)
                .focused(false)
                .shadow(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .build();
            if let Some(b) = app.get_webview_window("bubble") {
                let _ = b.set_ignore_cursor_events(true);
            }

            let _ = WebviewWindowBuilder::new(app, "reminder", WebviewUrl::default())
                .title("桌宠提醒")
                .inner_size(304.0, 124.0)
                .transparent(true)
                .decorations(false)
                .resizable(false)
                .visible(false)
                .focused(false)
                .shadow(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .build();

            // 右键菜单窗口：启动时创建（隐藏），右键桌宠时定位显示。
            // 可聚焦（失焦即收起），不设穿透（要接鼠标点击）。
            let _ = WebviewWindowBuilder::new(app, "ctxmenu", WebviewUrl::default())
                .title("ctxmenu")
                .inner_size(MENU_W, MENU_H)
                .transparent(true)
                .decorations(false)
                .resizable(false)
                .visible(false)
                .focused(false)
                .shadow(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .build();

            // 桌宠对话钮窗口（主对话入口，双击桌宠弹出）：可聚焦（失焦收起），
            // 不穿透（要打字/点按钮），单例多宠共用（pet-input-show 事件指明目标）
            let _ = WebviewWindowBuilder::new(app, "petinput", WebviewUrl::default())
                .title("petinput")
                .inner_size(104.0, 54.0)
                .transparent(true)
                .decorations(false)
                .resizable(false)
                .visible(false)
                .focused(false)
                .shadow(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .build();

            // Agent 协作网关（阶段 4）：按配置拉起 127.0.0.1 通知服务（异步派发，不阻塞 setup）
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    agent::startup(&handle).await;
                });
            }

            // 本地识别器闲置卸载哨兵：3 分钟未用释放 int8 模型内存；顺带回收遗弃的流式会话
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                        let state = handle.state::<asr_local::AsrLocalState>();
                        state.tick_idle();
                        handle.state::<asr_local::AsrSessions>().tick_idle();
                    }
                });
            }

            // 打字反应：有桌宠开启时拉起键盘钩子（仅计数不记录内容）
            sync_typing_hook(app.handle());

            // 音乐节拍：有桌宠开启时拉起系统音频环回捕获
            sync_music_loopback(app.handle());

            // 公告订阅：启动 20s 后首拉，此后每 6h（设置页「关于」展示）
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                    loop {
                        if let Some(n) = notice::fetch_notice(env!("CARGO_PKG_VERSION")).await {
                            if let Ok(mut g) = NOTICE_CACHE.lock() {
                                *g = Some(n.clone());
                            }
                            let _ = handle.emit("notice-updated", &n);
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
                    }
                });
            }

            // 快速倒计时每秒检查；常规闹钟和浮窗可见性沿用 15 秒节拍。
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let mut ticks = 0_u8;
                    let mut reported = None;
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                        let result = remind_store::tick(&handle, ticks == 0);
                        ticks = (ticks + 1) % 15;
                        if let Err(error) = result {
                            if reported.as_ref() != Some(&error) {
                                eprintln!("[reminder] {error}");
                                reported = Some(error);
                            }
                        } else {
                            reported = None;
                        }
                    }
                });
            }
            TrayIconBuilder::with_id("pet-tray")
                // 粉色史莱姆托盘图标（与设置窗口标题栏同款设计，gen-tray-icon.mjs 生成）
                .icon(
                    tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))
                        .expect("invalid tray icon")
                        .clone(),
                )
                .tooltip("Pet 桌宠")
                // 托盘菜单走 HTML 渲染（ctxmenu 窗口，同右键菜单的 sakura 风格）：
                // 左键/右键在光标处弹出，再点一次托盘收起
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    // Windows 上按下/松开各发一次 Click（button_state Down/Up）：
                    // 只响应松开，否则 toggle 一次开一次关 = 菜单闪现即逝
                    if let tauri::tray::TrayIconEvent::Click {
                        position,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("ctxmenu")
                            && w.is_visible().unwrap_or(false)
                        {
                            let _ = w.hide();
                            return;
                        }
                        show_tray_menu_at(app, position.x as i32, position.y as i32);
                    }
                })
                .build(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
