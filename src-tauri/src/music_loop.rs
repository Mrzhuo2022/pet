//! 系统音频环回（WASAPI loopback）：抓默认渲染设备的输出流（桌面一切声音，
//! Wallpaper Engine 式的「听见系统在放什么」），降混单声道 + 降采样 16k
//! → Int16 base64 分片广播 `music-pcm` 事件。
//! 前端把分片链式排进**同一个 AnalyserNode**（与麦克风路径同一字节尺度），
//! beat.ts 的节拍阈值零重调；麦克风降级为回退源（musicListener.ts）。
//!
//! 生命周期（与 typing.rs 同模式）：任一桌宠开着音乐节拍 → 确保在跑；
//! 全部关闭 → 停。capture 线程独立、轮询取包（无事件句柄依赖）。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::petpack;

/// 目标采样率：节拍只用 ≤6kHz 频段，16k 单声道足够（IPC 体积也比 48k 小 3 倍）
pub const TARGET_SR: u32 = 16_000;
/// 每个分片的样本数（50ms @16k）——约 20 事件/秒
const CHUNK_SAMPLES: usize = 800;
/// 取包轮询间隔
const POLL_MS: u32 = 25;

pub struct MusicLoopState {
    inner: Mutex<Option<LoopHandle>>,
    /// 开着音乐节拍的桌宠 id（music-pcm 的 emit 目标；由 sync 维护）
    pets: Arc<Mutex<Vec<String>>>,
}

impl Default for MusicLoopState {
    fn default() -> Self {
        Self { inner: Mutex::new(None), pets: Arc::new(Mutex::new(Vec::new())) }
    }
}

struct LoopHandle {
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MusicPcm {
    /// Int16LE 单声道 base64
    pcm: String,
    sr: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LoopStatus {
    running: bool,
}

/// 确保环回捕获在跑（幂等；多桌宠重复调用安全）
pub fn loop_start(app: &AppHandle, state: &State<'_, MusicLoopState>) -> Result<(), String> {
    loop_start_inner(app, state)
}

fn loop_start_inner(app: &AppHandle, state: &MusicLoopState) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut g = state.inner.lock().map_err(|_| "锁中毒".to_string())?;
        if let Some(h) = &*g
            && h.running.load(Ordering::SeqCst)
        {
            return Ok(());
        }
        // 上一次线程已死（设备错误等）：清理后重试
        let stop = Arc::new(AtomicBool::new(false));
        // 占位同步置位：若等线程自己置 true，启动窗口内的第二次调用
        // 会看到 false 再开一条捕获线程（旧线程 stop 永远收不到，双份 emit）
        let running = Arc::new(AtomicBool::new(true));
        let app2 = app.clone();
        let stop2 = stop.clone();
        let running2 = running.clone();
        let pets2 = state.pets.clone();
        std::thread::Builder::new()
            .name("music-loopback".into())
            .spawn(move || capture_thread(app2, stop2, running2, pets2))
            .map_err(|e| format!("环回线程启动失败：{e}"))?;
        *g = Some(LoopHandle { stop, running });
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, state);
        Err("仅支持 Windows".into())
    }
}

/// 停止环回捕获（幂等）
pub fn loop_stop(state: &State<'_, MusicLoopState>) {
    loop_stop_inner(state);
}

fn loop_stop_inner(state: &MusicLoopState) {
    #[cfg(windows)]
    {
        if let Ok(mut g) = state.inner.lock()
            && let Some(h) = g.take()
        {
            h.stop.store(true, Ordering::SeqCst);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = state;
    }
}

/// 可见性复核延迟：Rust 侧 show/hide 经事件循环异步派发，紧接着读 is_visible 可能是旧值。
/// 按旧值停掉环回后，前端不一定会再把它拉起来（外部 show 不触发监听重建），
/// 所以「不可见就停」必须延迟一拍复核后再执行
const VISIBILITY_RECHECK_MS: u64 = 500;

/// 复核代次：期间再有 sync 调用就作废旧的复核任务（只保留最后一次）
static SYNC_GEN: AtomicU64 = AtomicU64::new(0);

/// 窗口是否可见（窗口还没建出来 = 启动早期，按可见算，别把环回挡在启动阶段）
fn window_visible(app: &AppHandle, pet_id: &str) -> bool {
    match app.get_webview_window(pet_id) {
        Some(w) => w.is_visible().unwrap_or(true),
        None => true,
    }
}

/// 任一可见桌宠开着音乐节拍 → 确保在跑并刷新事件目标列表；全部关闭或隐藏 → 停（typing 同款）
pub fn sync(app: &AppHandle, state: &State<'_, MusicLoopState>) {
    sync_inner(app, state, true);
}

/// allow_recheck = true：本拍结论可能是 show/hide 的过期快照，安排一次延迟复核做最终决定；
/// 复核自身不再递归排程
fn sync_inner(app: &AppHandle, state: &MusicLoopState, allow_recheck: bool) {
    let on: Vec<String> = petpack::load_settings(app)
        .pets
        .into_iter()
        .filter(|p| p.music_enabled)
        .map(|p| p.id)
        .collect();
    if on.is_empty() {
        // 全部关掉音乐节拍是确定状态，不需要复核
        if let Ok(mut list) = state.pets.lock() {
            list.clear();
        }
        loop_stop_inner(state);
        return;
    }
    let visible: Vec<String> = on
        .iter()
        .filter(|id| window_visible(app, id))
        .cloned()
        .collect();
    if !visible.is_empty() {
        // 可见立即跟上（显示要即时），复核只用于确认「是不是已经全隐藏了」
        if let Ok(mut list) = state.pets.lock() {
            *list = visible;
        }
        if let Err(e) = loop_start_inner(app, state) {
            eprintln!("[music] loopback start fail: {e}");
        }
    } else if !allow_recheck {
        // 复核后仍全隐藏：停采集，不在后台空转
        if let Ok(mut list) = state.pets.lock() {
            list.clear();
        }
        loop_stop_inner(state);
    }
    if allow_recheck {
        let recheck_gen = SYNC_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let app2 = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(VISIBILITY_RECHECK_MS)).await;
            if SYNC_GEN.load(Ordering::SeqCst) != recheck_gen {
                return; // 期间已有更新的 sync，交给它
            }
            let st = app2.state::<MusicLoopState>();
            sync_inner(&app2, &st, false);
        });
    }
}

#[tauri::command]
pub fn music_loop_status(state: State<'_, MusicLoopState>) -> bool {
    #[cfg(windows)]
    {
        state
            .inner
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|h| h.running.load(Ordering::SeqCst)))
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = state;
        false
    }
}

#[tauri::command]
pub fn music_loop_start(app: AppHandle, state: State<'_, MusicLoopState>) -> Result<(), String> {
    loop_start(&app, &state)
}

#[tauri::command]
pub fn music_loop_stop(state: State<'_, MusicLoopState>) -> Result<(), String> {
    loop_stop(&state);
    Ok(())
}

/// 桌宠窗口显示/隐藏后调用：延迟复核后按「可见且开启」启停环回
#[tauri::command]
pub fn music_loop_sync(app: AppHandle, state: State<'_, MusicLoopState>) {
    sync(&app, &state);
}

// ---------------- Windows WASAPI 环回实现 ----------------

/// 线性重采样（sample-and-hold + 累计步进防漂移）：beat 检测对重采样保真度不敏感，
/// 高频混叠折叠区（5.3–8k）不在节拍关注的底鼓频段内。
/// 注意方向：step = 输入率 / 输出率，每喂一个输入样本累加 1，凑满 step 才吐一个输出
/// （48k→16k 即 3 个输入吐 1 个）；反了会把音频拉长 step² 倍，节拍彻底消失。
#[cfg(windows)]
struct Resampler {
    step: f64,
    acc: f64,
}

#[cfg(windows)]
impl Resampler {
    fn new(from: u32, to: u32) -> Self {
        Self { step: from as f64 / to.max(1) as f64, acc: 0.0 }
    }
    /// 喂一个混音后的单声道样本，按需产出 i16
    fn push(&mut self, s: f32, out: &mut Vec<i16>) {
        self.acc += 1.0;
        while self.acc >= self.step {
            self.acc -= self.step;
            out.push((s.clamp(-1.0, 1.0) * 32000.0) as i16);
        }
    }
}

/// 重连退避：首次 300ms，逐次翻倍到 5s；连续失败到上限才放弃（线程报状态，前端回退麦克风）
const RECONNECT_MIN_MS: u64 = 300;
const RECONNECT_MAX_MS: u64 = 5_000;
const MAX_RECONNECT_ATTEMPTS: u32 = 8;
/// 一次捕获稳定跑满这个时长后再出错，视为「设备切换」而非连环失败，重连计数清零
const STABLE_CAPTURE_RESET: Duration = Duration::from_secs(5);

#[cfg(windows)]
fn capture_thread(
    app: AppHandle,
    stop: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    pets: Arc<Mutex<Vec<String>>>,
) {
    use windows::Win32::System::Threading::Sleep;
    // 设备切换/拔出/默认设备暂时不可用：按退避自动重连，让环回跟上新的默认输出设备；
    // 以前任何错误都直接退出，切一次耳机节拍就静默失效到重启
    let mut backoff_ms: u64 = RECONNECT_MIN_MS;
    let mut attempts: u32 = 0;
    let result = loop {
        let started = Instant::now();
        match unsafe { capture_loop(&app, &stop, &pets) } {
            Ok(()) => break Ok(()),
            Err(e) => {
                if stop.load(Ordering::SeqCst) {
                    break Ok(());
                }
                // 计数只增不减的话，每切一次输出设备就消耗一格重连额度，切几次就永久放弃
                if started.elapsed() >= STABLE_CAPTURE_RESET {
                    attempts = 0;
                    backoff_ms = RECONNECT_MIN_MS;
                }
                attempts += 1;
                if attempts > MAX_RECONNECT_ATTEMPTS {
                    break Err(e);
                }
                eprintln!(
                    "[music] loopback capture error, reconnect {attempts}/{MAX_RECONNECT_ATTEMPTS} in {backoff_ms}ms: {e}"
                );
                // 分段睡：用户关功能时能及时退出
                let mut waited: u64 = 0;
                while waited < backoff_ms && !stop.load(Ordering::SeqCst) {
                    unsafe { Sleep(100) };
                    waited += 100;
                }
                backoff_ms = (backoff_ms * 2).min(RECONNECT_MAX_MS);
            }
        }
    };
    if let Err(e) = result {
        eprintln!("[music] loopback capture failed, giving up: {e}");
    }
    running.store(false, Ordering::SeqCst);
    let _ = app.emit("music-loop-status", LoopStatus { running: false });
}

/// WASAPI 主循环。错误直接返回（线程报状态，前端自动回退麦克风）。
#[cfg(windows)]
unsafe fn capture_loop(
    app: &AppHandle,
    stop: &Arc<AtomicBool>,
    pets: &Arc<Mutex<Vec<String>>>,
) -> Result<(), String> {
    unsafe {
        capture_loop_inner(app, stop, pets)
    }
}

/// 设备 id 字符串（GetId 分配的内存由 CoTaskMemFree 释放）；取不到返回 None
#[cfg(windows)]
unsafe fn device_id(dev: &windows::Win32::Media::Audio::IMMDevice) -> Option<String> {
    unsafe {
        let pw = dev.GetId().ok()?;
        let s = pw.to_string().ok();
        windows::Win32::System::Com::CoTaskMemFree(Some(pw.0.cast()));
        s
    }
}

/// WASAPI 主循环实现（unsafe 块内调用）
#[cfg(windows)]
unsafe fn capture_loop_inner(
    app: &AppHandle,
    stop: &Arc<AtomicBool>,
    pets: &Arc<Mutex<Vec<String>>>,
) -> Result<(), String> {
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioClient, IAudioCaptureClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_SHAREMODE_SHARED,
        WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::Sleep;

    // IEEE float 子格式 GUID（KSDATAFORMAT_SUBTYPE_IEEE_FLOAT）
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: windows::core::GUID =
        windows::core::GUID::from_u128(0x0000_0003_0000_0010_8000_00aa_0038_9b71);

    unsafe {
    // COM 初始化（MTA）；已初始化（S_FALSE）也继续
    CoInitializeEx(None, COINIT_MULTITHREADED).ok().map_err(|e| format!("CoInitializeEx: {e}"))?;
    // RAII：任何错误提前返回都要 CoUninitialize；先声明保证 COM 对象
    // （后声明）先于它 Drop，Release 不会发生在卸载之后
    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
    let _com = ComGuard;

    let enumr: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
        .map_err(|e| format!("CoCreateInstance: {e}"))?;
    let dev = enumr
        .GetDefaultAudioEndpoint(eRender, eConsole)
        .map_err(|e| format!("GetDefaultAudioEndpoint: {e}"))?;
    let client: IAudioClient = dev
        .Activate(CLSCTX_ALL, None)
        .map_err(|e| format!("IAudioClient Activate: {e}"))?;

    let wfx: *mut WAVEFORMATEX = client.GetMixFormat().map_err(|e| format!("GetMixFormat: {e}"))?;
    // GetMixFormat 的格式块由 COM 分配：RAII 归还，错误路径不再泄漏
    struct MixFormatGuard(*mut WAVEFORMATEX);
    impl Drop for MixFormatGuard {
        fn drop(&mut self) {
            unsafe {
                windows::Win32::System::Com::CoTaskMemFree(Some(self.0.cast::<std::ffi::c_void>()));
            }
        }
    }
    let _wfx_guard = MixFormatGuard(wfx);
    // WAVEFORMATEX 是 packed 结构：字段一律 unaligned 读
    let channels = std::ptr::addr_of!((*wfx).nChannels).read_unaligned() as usize;
    let rate = std::ptr::addr_of!((*wfx).nSamplesPerSec).read_unaligned();
    let tag = std::ptr::addr_of!((*wfx).wFormatTag).read_unaligned();
    let bits = std::ptr::addr_of!((*wfx).wBitsPerSample).read_unaligned();
    // 共享模式混合格式实际恒为 32-bit IEEE float；16-bit PCM 作兜底
    let is_float = tag == 3
        || (tag == 0xFFFE
            && std::ptr::addr_of!((*wfx.cast::<WAVEFORMATEXTENSIBLE>()).SubFormat).read_unaligned()
                == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT);
    let is_i16 = tag == 1 && bits == 16;
    if channels == 0 || !(is_float || is_i16) {
        return Err(format!("不支持的设备混合格式（tag={tag} bits={bits} ch={channels}）"));
    }

    client
        .Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 0, 0, wfx, None)
        .map_err(|e| format!("Initialize(loopback): {e}"))?;
    let cap: IAudioCaptureClient = client.GetService().map_err(|e| format!("GetService: {e}"))?;
    client.Start().map_err(|e| format!("Start: {e}"))?;
    let _ = app.emit("music-loop-status", LoopStatus { running: true });
    eprintln!("[music] loopback capture: {rate}Hz {channels}ch float={is_float}");

    let mut resampler = Resampler::new(rate, TARGET_SR);
    let mut acc: Vec<i16> = Vec::with_capacity(CHUNK_SAMPLES * 2);
    let mut result: Result<(), String> = Ok(());
    // 启动时的默认输出设备：循环里每秒比对一次，切换耳机/音箱后旧端点还在但已经静音，
    // 必须换到新端点（返回错误 → 线程按退避重连）
    let dev_id = device_id(&dev);
    let poll_ticks = 1000 / POLL_MS;
    let mut ticks: u32 = 0;

    while !stop.load(Ordering::SeqCst) {
        Sleep(POLL_MS);
        ticks = ticks.wrapping_add(1);
        if ticks.is_multiple_of(poll_ticks)
            && let Some(cur) = enumr.GetDefaultAudioEndpoint(eRender, eConsole).ok()
            && let (Some(old), Some(new)) = (dev_id.as_deref(), device_id(&cur))
            && old != new
        {
            result = Err("默认输出设备已切换".into());
            break;
        }
        loop {
            let pk = match cap.GetNextPacketSize() {
                Ok(v) => v,
                Err(e) => {
                    result = Err(format!("GetNextPacketSize: {e}"));
                    break;
                }
            };
            if pk == 0 {
                break;
            }
            let mut data: *mut u8 = std::ptr::null_mut();
            let mut frames: u32 = 0;
            let mut flags: u32 = 0;
            let mut dev_pos: u64 = 0;
            let mut qpc: u64 = 0;
            if let Err(e) = cap.GetBuffer(&mut data, &mut frames, &mut flags, Some(&mut dev_pos), Some(&mut qpc)) {
                result = Err(format!("GetBuffer: {e}"));
                break;
            }
            if frames > 0 {
                if flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 {
                    for _ in 0..frames {
                        resampler.push(0.0, &mut acc);
                    }
                } else if is_float {
                    let s = std::slice::from_raw_parts(data as *const f32, frames as usize * channels);
                    for fr in 0..frames as usize {
                        let mut m = 0f64;
                        for ch in 0..channels {
                            m += s[fr * channels + ch] as f64;
                        }
                        resampler.push((m / channels as f64) as f32, &mut acc);
                    }
                } else {
                    let s = std::slice::from_raw_parts(data as *const i16, frames as usize * channels);
                    for fr in 0..frames as usize {
                        let mut m = 0f64;
                        for ch in 0..channels {
                            m += s[fr * channels + ch] as f64;
                        }
                        resampler.push((m / channels as f64 / 32768.0) as f32, &mut acc);
                    }
                }
            }
            let _ = cap.ReleaseBuffer(frames);

            // 分片广播（emit 目标 = 开着节拍的桌宠窗口）
            while acc.len() >= CHUNK_SAMPLES {
                let chunk: Vec<i16> = acc.drain(..CHUNK_SAMPLES).collect();
                let mut bytes = Vec::with_capacity(chunk.len() * 2);
                for v in &chunk {
                    bytes.extend_from_slice(&v.to_le_bytes());
                }
                let payload = MusicPcm { pcm: B64.encode(&bytes), sr: TARGET_SR };
                let targets = pets.lock().map(|g| g.clone()).unwrap_or_default();
                for label in &targets {
                    let _ = app.emit_to(label, "music-pcm", payload.clone());
                }
            }
        }
        if result.is_err() {
            break;
        }
    }

    let _ = client.Stop();
    // COM 对象与格式块、CoUninitialize 均由 RAII 按声明逆序清理
    result
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn resampler_keeps_duration_for_common_rates() {
        for rate in [48_000, 44_100] {
            let mut r = Resampler::new(rate, TARGET_SR);
            let mut out = Vec::new();
            for _ in 0..rate {
                r.push(0.2, &mut out);
            }
            // 1 秒输入必须约 1 秒输出（16k）；反了会变成 2.7–3 倍
            assert!(
                (15_990..=16_010).contains(&out.len()),
                "{rate}Hz→16kHz 期望约 16000 个输出，实际 {}",
                out.len()
            );
        }
    }
}
