//! 本地语音识别（阶段 4 扩展）：SenseVoiceSmall int8 离线推理（sherpa-onnx 官方绑定）。
//! - 模型按需下载（HuggingFace 单文件 int8 ≈ 239MB + tokens，失败自动切 hf-mirror）
//! - 识别器懒加载常驻，3 分钟未使用自动卸载（int8 推理内存可观）
//! - 输入：前端 MediaRecorder 录的 WAV（16k 优先）→ 解码重采样 → f32 推理
//! - 下载进度经 `asr-download-progress` 事件广播（received/total 字节）

use base64::Engine as _;
use hound::SampleFormat;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const MODEL_DIR: &str = "models/asr";
const MODEL_FILE: &str = "model.int8.onnx";
const TOKENS_FILE: &str = "tokens.txt";
const MODEL_URL: &str =
    "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main";
const MODEL_MIRROR: &str =
    "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main";
/// 识别器闲置多久后卸载（int8 模型常驻内存可观）
const IDLE_UNLOAD_MS: u64 = 3 * 60 * 1000;
/// 采样率（sherpa 特征提取按 16k 设计；浏览器录音约束 16k，兜底线性重采样）
const TARGET_SR: u32 = 16_000;

fn model_dir(app: &AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(MODEL_DIR))
}

fn model_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(model_dir(app)?.join(MODEL_FILE))
}

fn tokens_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(model_dir(app)?.join(TOKENS_FILE))
}

fn is_installed(app: &AppHandle) -> bool {
    matches!((model_path(app), tokens_path(app)), (Ok(m), Ok(t)) if m.is_file() && t.is_file())
}

// ---------------- 全局状态：识别器懒加载 + 下载互斥 ----------------

#[derive(Default)]
pub struct AsrLocalState {
    /// 懒加载的识别器（int8 模型，线程安全单对象）
    recognizer: Mutex<Option<sherpa_onnx::OfflineRecognizer>>,
    last_used: Mutex<Option<Instant>>,
    /// 下载进行中标记（防并发重复下载）
    downloading: Mutex<bool>,
}

/// 按住说话的流式识别会话：边录音边把 PCM 喂进来，随时取部分结果
#[derive(Default)]
pub struct AsrSessions(Mutex<HashMap<u32, SessionBuf>>);

struct SessionBuf {
    samples: Vec<f32>,
    created: Instant,
}

/// 会话缓冲上限：5 分钟 @16k（约 19MB），防异常前端无限喂入
const MAX_SESSION_SAMPLES: usize = TARGET_SR as usize * 300;
/// 会话 TTL：超过 10 分钟没 finish/cancel 视为遗弃（前端崩溃/窗口丢失）
const SESSION_TTL_MS: u64 = 10 * 60 * 1000;

impl AsrSessions {
    /// 哨兵节拍：回收遗弃会话，避免缓冲永久驻留
    pub fn tick_idle(&self) {
        if let Ok(mut g) = self.0.lock() {
            g.retain(|_, b| b.created.elapsed() < Duration::from_millis(SESSION_TTL_MS));
        }
    }
}

fn next_session_id() -> u32 {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

impl AsrLocalState {
    /// 哨兵节拍：识别器闲置超过阈值时释放内存（下次使用现场重建 1-2s）
    pub fn tick_idle(&self) {
        let idle_exceeded = match self.last_used.lock() {
            Ok(g) => match *g {
                Some(t) => t.elapsed() >= Duration::from_millis(IDLE_UNLOAD_MS),
                None => false,
            },
            Err(_) => return,
        };
        if idle_exceeded
            && let Ok(mut g) = self.recognizer.lock()
            && g.is_some()
        {
            eprintln!("[asr] 本地识别器闲置卸载");
            *g = None;
        }
    }
}

type Recognizer = sherpa_onnx::OfflineRecognizer;

fn create_recognizer(app: &AppHandle) -> Option<Recognizer> {
    let model = model_path(app).ok()?;
    let tokens = tokens_path(app).ok()?;
    let mut config = sherpa_onnx::OfflineRecognizerConfig::default();
    config.model_config.sense_voice = sherpa_onnx::OfflineSenseVoiceModelConfig {
        model: Some(model.to_string_lossy().to_string()),
        language: Some("auto".into()),
        use_itn: true,
    };
    config.model_config.tokens = Some(tokens.to_string_lossy().to_string());
    sherpa_onnx::OfflineRecognizer::create(&config)
}

/// 取识别器：已加载直接复用；未加载则现场创建（1-2s，之后常驻）
fn with_recognizer<T>(
    app: &AppHandle,
    state: &AsrLocalState,
    f: impl FnOnce(&Recognizer) -> T,
) -> Result<T, String> {
    let mut guard = state.recognizer.lock().map_err(|_| "锁中毒".to_string())?;
    if guard.is_none() {
        let r = create_recognizer(app).ok_or("本地识别模型加载失败（文件损坏？请删除后重新下载）")?;
        *guard = Some(r);
    }
    *state.last_used.lock().map_err(|_| "锁中毒".to_string())? = Some(Instant::now());
    let r = guard.as_ref().expect("just initialized");
    Ok(f(r))
}

// ---------------- 状态查询 / 下载 / 删除 ----------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsrLocalStatus {
    pub installed: bool,
    pub downloading: bool,
    pub model_bytes: u64,
    /// 已下载字节数（下载中给进度条用）
    pub received: u64,
    pub total: u64,
}

fn build_status(app: &AppHandle, downloading: bool) -> AsrLocalStatus {
    let installed = is_installed(app);
    let model_bytes = model_path(app)
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(0);
    AsrLocalStatus { installed, downloading, model_bytes, received: 0, total: 0 }
}

#[tauri::command]
pub fn asr_local_status(app: AppHandle, state: State<'_, AsrLocalState>) -> AsrLocalStatus {
    let downloading = state.downloading.lock().map(|g| *g).unwrap_or(false);
    build_status(&app, downloading)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    received: u64,
    total: u64,
}

/// 下载本地识别模型（int8 单文件 + tokens；失败自动切 hf-mirror 镜像）。
/// 进度经 `asr-download-progress` 事件广播（≥1% 或 512KB 节流）
#[tauri::command]
pub async fn asr_local_download(app: AppHandle, state: State<'_, AsrLocalState>) -> Result<(), String> {
    {
        let mut g = state.downloading.lock().map_err(|_| "锁中毒".to_string())?;
        if *g {
            return Err("已有下载在进行".into());
        }
        *g = true;
    }
    let result = download_impl(&app).await;
    *state.downloading.lock().map_err(|_| "锁中毒".to_string())? = false;
    result
}

async fn download_impl(app: &AppHandle) -> Result<(), String> {
    let dir = model_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60 * 30))
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;

    // tokens 很小，先下（失败即切镜像重试一次）
    let tokens_to = dir.join(TOKENS_FILE);
    if fetch_to_file(app, &client, &format!("{MODEL_URL}/{TOKENS_FILE}"), &tokens_to)
        .await
        .is_err()
    {
        fetch_to_file(app, &client, &format!("{MODEL_MIRROR}/{TOKENS_FILE}"), &tokens_to).await?;
    }

    // 主模型：流式写临时文件 + 进度事件
    let model_tmp = dir.join(format!("{MODEL_FILE}.part"));
    let emit = |received: u64, total: u64| {
        let _ = app.emit("asr-download-progress", Progress { received, total });
    };
    if download_with_progress(app, &client, &format!("{MODEL_URL}/{MODEL_FILE}"), &model_tmp, &emit)
        .await
        .is_err()
    {
        eprintln!("[asr] 主源失败，切镜像重试");
        // 断点文件不能留着：下一次失败会继续占几百 MB，且容易误判为"已下载一半"
        let _ = std::fs::remove_file(&model_tmp);
        if let Err(e) =
            download_with_progress(app, &client, &format!("{MODEL_MIRROR}/{MODEL_FILE}"), &model_tmp, &emit)
                .await
        {
            let _ = std::fs::remove_file(&model_tmp);
            return Err(e);
        }
    }
    let final_to = dir.join(MODEL_FILE);
    std::fs::rename(&model_tmp, &final_to).map_err(|e| e.to_string())?;
    emit(1, 1);
    // 广播状态：其他窗口的麦克风即时可用
    let _ = app.emit("asr-local-changed", &build_status(app, false));
    Ok(())
}

async fn fetch_to_file(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &str,
    to: &std::path::Path,
) -> Result<(), String> {
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    std::fs::write(to, &bytes).map_err(|e| e.to_string())?;
    let _ = app;
    Ok(())
}

type EmitFn<'a> = &'a (dyn Fn(u64, u64) + Send + Sync);

async fn download_with_progress(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &str,
    to: &std::path::Path,
    emit: EmitFn<'_>,
) -> Result<(), String> {
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut file = std::fs::File::create(to).map_err(|e| e.to_string())?;
    use std::io::Write as _;
    let mut received: u64 = 0;
    let mut next_emit = Instant::now();
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        received += chunk.len() as u64;
        // 进度节流：500ms 或每 2MB
        if next_emit.elapsed() >= Duration::from_millis(500) || received % (2 * 1024 * 1024) < chunk.len() as u64 {
            emit(received, total);
            next_emit = Instant::now();
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    let _ = app;
    if total > 0 && received != total {
        return Err(format!("下载不完整：{received}/{total}"));
    }
    Ok(())
}

#[tauri::command]
pub async fn asr_local_delete(app: AppHandle) -> Result<(), String> {
    // 卸载识别器要抢识别器锁（可能正有一次解码在跑），加上删文件：都不能占着主线程
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AsrLocalState>();
        *state.recognizer.lock().map_err(|_| "锁中毒".to_string())? = None; // 卸载识别器
        for f in [MODEL_FILE, TOKENS_FILE] {
            let p = model_dir(&app)?.join(f);
            if p.is_file() {
                std::fs::remove_file(p).map_err(|e| e.to_string())?;
            }
        }
        // 下载中断留下的 .part 也一并清掉，避免白占磁盘
        let part = model_dir(&app)?.join(format!("{MODEL_FILE}.part"));
        if part.is_file() {
            let _ = std::fs::remove_file(part);
        }
        // 广播状态：其他窗口的麦克风即时隐藏
        let _ = app.emit("asr-local-changed", &build_status(&app, false));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------- 本地转写 ----------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAsrResult {
    pub text: String,
}

/// 本地识别：WAV（base64）→ f32 → SenseVoice int8。
/// 录音由前端约束 16k；其他采样率线性重采样兜底
#[tauri::command]
pub async fn asr_local_transcribe(app: AppHandle, audio_base64: String) -> Result<LocalAsrResult, String> {
    if !is_installed(&app) {
        return Err("本地识别模型还没下载（设置 → AI 对话 → 本地语音识别）".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(audio_base64.trim())
        .map_err(|e| format!("音频解码失败：{e}"))?;
    // 解码放阻塞线程（文件 IO + CPU）
    let samples = tokio::task::spawn_blocking(move || decode_wav_16k(&bytes))
        .await
        .map_err(|e| e.to_string())??;
    if samples.is_empty() {
        return Err("音频为空".into());
    }
    let app2 = app.clone();
    let text = tokio::task::spawn_blocking(move || {
        let state_ref = app2.state::<AsrLocalState>();
        with_recognizer(&app2, &state_ref, |rec| {
            let stream = rec.create_stream();
            stream.accept_waveform(TARGET_SR as i32, &samples);
            rec.decode(&stream);
            stream.get_result().map(|r| r.text).unwrap_or_default()
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("没有识别到语音内容".into());
    }
    Ok(LocalAsrResult { text })
}

/// WAV → 16k f32 单声道（-1..1）。非 16k 线性重采样；多声道取平均
fn decode_wav_16k(bytes: &[u8]) -> Result<Vec<f32>, String> {
    let cursor = std::io::Cursor::new(bytes);
    let mut reader = hound::WavReader::new(cursor).map_err(|e| format!("WAV 解析失败：{e}"))?;
    let spec = reader.spec();
    let channels = spec.channels as usize;
    let sr = spec.sample_rate;
    let raw: Vec<i16> = match spec.sample_format {
        SampleFormat::Int => reader.samples::<i16>().collect::<Result<_, _>>().map_err(|e| e.to_string())?,
        SampleFormat::Float => {
            let f: Vec<f32> = reader.samples::<f32>().collect::<Result<_, _>>().map_err(|e| e.to_string())?;
            f.iter().map(|v| (v.clamp(-1.0, 1.0) * 32767.0) as i16).collect()
        }
    };
    // 多声道 → 平均单声道
    let mono: Vec<f32> = if channels > 1 {
        raw.chunks(channels)
            .map(|ch| ch.iter().map(|&s| s as f32 / 32768.0).sum::<f32>() / channels as f32)
            .collect()
    } else {
        raw.iter().map(|&s| s as f32 / 32768.0).collect()
    };
    // 重采样到 16k（线性插值兜底；浏览器已按 16k 采样时零成本）
    if sr == TARGET_SR {
        return Ok(mono);
    }
    let ratio = sr as f64 / TARGET_SR as f64;
    let out_len = (mono.len() as f64 / ratio).ceil() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src = i as f64 * ratio;
        let i0 = src.floor() as usize;
        let i1 = (i0 + 1).min(mono.len() - 1);
        let frac = (src - i0 as f64) as f32;
        let v = mono[i0] * (1.0 - frac) + mono[i1] * frac;
        out.push(v);
    }
    Ok(out)
}

// ---------------- 按住说话的流式会话 ----------------

/// 启动会话（要求模型已下载）。识别器的预热放到阻塞线程后台跑：
/// 这里原来是同步命令——模型闲置卸载后重新加载要 1–2s，期间主线程被占，
/// 所有窗口的 IPC 全部卡住，而且前端要等这个命令返回才开始拾音，开头的话直接丢
#[tauri::command]
pub async fn asr_local_session_start(
    app: AppHandle,
    sessions: State<'_, AsrSessions>,
) -> Result<u32, String> {
    if !is_installed(&app) {
        return Err("本地识别模型还没下载".into());
    }
    let id = next_session_id();
    sessions
        .0
        .lock()
        .map_err(|_| "锁中毒".to_string())?
        .insert(id, SessionBuf { samples: Vec::new(), created: Instant::now() });
    // 预热：不等它——部分识别/结束识别自己会等识别器锁
    tokio::task::spawn_blocking(move || {
        let asr = app.state::<AsrLocalState>();
        let _ = with_recognizer(&app, &asr, |_| {});
    });
    Ok(id)
}

/// 追加一段 16k 单声道 PCM（Int16LE base64）
#[tauri::command]
pub fn asr_local_session_feed(
    sessions: State<'_, AsrSessions>,
    session_id: u32,
    pcm_base64: String,
) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(pcm_base64.trim())
        .map_err(|e| format!("PCM 解码失败：{e}"))?;
    let mut g = sessions.0.lock().map_err(|_| "锁中毒".to_string())?;
    let buf = g
        .get_mut(&session_id)
        .ok_or_else(|| "会话不存在（已结束？）".to_string())?;
    let add = bytes.len() / 2;
    if buf.samples.len() + add > MAX_SESSION_SAMPLES {
        return Err("录音过长（超过 5 分钟），请结束本次说话".into());
    }
    buf.samples.reserve(add);
    for c in bytes.as_chunks::<2>().0 {
        buf.samples.push(i16::from_le_bytes(*c) as f32 / 32768.0);
    }
    Ok(())
}

/// 部分识别的在途标志：前端每 900ms 发一次、不等上一次，这里不在途合并的话，
/// 说话久了每次都要在锁内整段克隆缓冲再排队抢同一把识别器锁，
/// 松手后的 finish 排在队尾——最终文字迟迟不出
static PARTIAL_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct PartialGuard;

impl Drop for PartialGuard {
    fn drop(&mut self) {
        PARTIAL_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 当前已积累音频的部分识别（识别在阻塞线程跑，int8 对短音频很快）。
/// 同一时刻只跑一次：上一次还没回来就直接跳过这一拍（前端沿用上一拍文字）
#[tauri::command]
pub async fn asr_local_session_partial(
    app: AppHandle,
    sessions: State<'_, AsrSessions>,
    session_id: u32,
) -> Result<Option<String>, String> {
    if PARTIAL_IN_FLIGHT.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Ok(None);
    }
    let _guard = PartialGuard;
    let samples = {
        let g = sessions.0.lock().map_err(|_| "锁中毒".to_string())?;
        g.get(&session_id).map(|b| b.samples.clone()).unwrap_or_default()
    };
    if samples.len() < 3_200 {
        return Ok(None); // <0.2s 不值得识别
    }
    let text = tokio::task::spawn_blocking(move || {
        let asr = app.state::<AsrLocalState>();
        with_recognizer(&app, &asr, |rec| {
            let stream = rec.create_stream();
            stream.accept_waveform(TARGET_SR as i32, &samples);
            rec.decode(&stream);
            stream.get_result().map(|r| r.text).unwrap_or_default()
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let text = text.trim().to_string();
    Ok(if text.is_empty() { None } else { Some(text) })
}

/// 结束会话：最终识别并丢弃缓冲
#[tauri::command]
pub async fn asr_local_session_finish(
    app: AppHandle,
    sessions: State<'_, AsrSessions>,
    session_id: u32,
) -> Result<Option<String>, String> {
    let samples = sessions
        .0
        .lock()
        .map_err(|_| "锁中毒".to_string())?
        .remove(&session_id)
        .map(|b| b.samples)
        .unwrap_or_default();
    if samples.len() < 3_200 {
        return Ok(None); // 太短：当没说
    }
    let text = tokio::task::spawn_blocking(move || {
        let asr = app.state::<AsrLocalState>();
        with_recognizer(&app, &asr, |rec| {
            let stream = rec.create_stream();
            stream.accept_waveform(TARGET_SR as i32, &samples);
            rec.decode(&stream);
            stream.get_result().map(|r| r.text).unwrap_or_default()
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let text = text.trim().to_string();
    Ok(if text.is_empty() { None } else { Some(text) })
}

/// 取消会话
#[tauri::command]
pub fn asr_local_session_cancel(
    sessions: State<'_, AsrSessions>,
    session_id: u32,
) -> Result<(), String> {
    sessions
        .0
        .lock()
        .map_err(|_| "锁中毒".to_string())?
        .remove(&session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 写一个 16k 单声道 wav（0.1s 的 440Hz 正弦）→ 解码回相同长度/幅度范围
    #[test]
    fn decode_wav_16k_roundtrip() {
        let sr = 16_000u32;
        let n = 1_600usize;
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: sr,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = hound::WavWriter::new(&mut buf, spec).unwrap();
            for i in 0..n {
                let v = ((i as f32 / sr as f32 * 440.0 * 2.0 * std::f32::consts::PI).sin() * 12000.0) as i16;
                w.write_sample(v).unwrap();
            }
            w.finalize().unwrap();
        }
        let samples = decode_wav_16k(&buf.into_inner()).unwrap();
        assert_eq!(samples.len(), n);
        let max = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(max > 0.2 && max < 0.5, "max={max}");
    }

    /// 采样率为 0 的畸形 WAV 必须返回错误而不是 panic（release 下 panic = 整个应用退出；
    /// 0 采样率会让下面的 ratio = 0、输出长度算出 inf）。目前由 hound 在解析阶段拒绝
    /// （inconsistent fmt chunk），这条测试钉住该保证：hound 升级后若放宽校验会立刻暴露。
    /// hound 的写入端不接受 0 采样率，这里手工拼 WAV 头
    #[test]
    fn decode_wav_zero_sample_rate_is_rejected() {
        let data: Vec<u8> = (0..100i16).flat_map(|s| s.to_le_bytes()).collect();
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&((36 + data.len()) as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // 单声道
        wav.extend_from_slice(&0u32.to_le_bytes()); // 采样率 0
        wav.extend_from_slice(&32_000u32.to_le_bytes()); // 字节率
        wav.extend_from_slice(&2u16.to_le_bytes()); // 块对齐
        wav.extend_from_slice(&16u16.to_le_bytes()); // 位深
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data.len() as u32).to_le_bytes());
        wav.extend_from_slice(&data);
        // 同样手工拼一个合法头的做对照：保证上面的字节布局本身是对的
        let mut ok = wav.clone();
        ok[24..28].copy_from_slice(&16_000u32.to_le_bytes());
        assert_eq!(decode_wav_16k(&ok).unwrap().len(), 100);
        assert!(decode_wav_16k(&wav).is_err());
    }

    /// 非 16k（8k）→ 线性重采样到约 16k
    #[test]
    fn decode_wav_resamples_to_16k() {
        let sr = 8_000u32;
        let n = 800usize;
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: sr,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = hound::WavWriter::new(&mut buf, spec).unwrap();
            for i in 0..n {
                w.write_sample(if i % 2 == 0 { 8000i16 } else { -8000i16 }).unwrap();
            }
            w.finalize().unwrap();
        }
        let samples = decode_wav_16k(&buf.into_inner()).unwrap();
        assert!((samples.len() as i32 - 1_600).abs() <= 2, "len={}", samples.len());
    }
}
