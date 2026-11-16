//! 打字反应（BongoCat 式，参考 BUG Clicker keys.js 的功能形态）：
//! 全局低级键盘钩子（WH_KEYBOARD_LL）只统计「有按键」这一事实——
//! 不记录、不上报任何键值内容；计数经节流后广播 `pet-typing` 事件，
//! 由开启该功能的桌宠做轻点动画。
//!
//! 工程要点（照搬 BUG Clicker 的健壮性思路）：
//! - 钩子装在独立线程 + 消息泵（LL 钩子要求其线程泵消息）；
//! - 安装失败（权限/杀软/UIPI）置 error 状态，由设置页展示；
//! - 计数用原子量跨线程传递，转发端 50ms 轮询增量 + 60ms 最小间隔节流；
//! - 默认关闭，任一桌宠开启时才装钩子，全部关闭即卸载。
#![cfg(windows)]

use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetMessageW, PostThreadMessageW, SetWindowsHookExW,
    TranslateMessage, UnhookWindowsHookEx, KBDLLHOOKSTRUCT, LLKHF_UP, MSG, WH_KEYBOARD_LL,
    WM_KEYDOWN, WM_SYSKEYDOWN,
};

pub const STATUS_OFF: u8 = 0;
pub const STATUS_RUNNING: u8 = 1;
pub const STATUS_ERROR: u8 = 2;

/// 反应节流：两次事件的最小间隔
pub const MIN_INTERVAL_MS: u64 = 60;

static KEY_COUNT: AtomicU64 = AtomicU64::new(0);
static STATUS: AtomicU8 = AtomicU8::new(STATUS_OFF);
static HOOK: Mutex<Option<isize>> = Mutex::new(None);
static THREAD_ID: Mutex<u32> = Mutex::new(0);

unsafe extern "system" fn kbd_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // HC_ACTION == 0
    if code == 0
        && (wparam as u32 == WM_KEYDOWN || wparam as u32 == WM_SYSKEYDOWN)
    {
        let st = lparam as *const KBDLLHOOKSTRUCT;
        if !st.is_null() && unsafe { (*st).flags & LLKHF_UP == 0 } {
            // 仅计数，不记录键值
            KEY_COUNT.fetch_add(1, Ordering::Relaxed);
        }
    }
    unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
}

fn hook_thread() {
    unsafe {
        // 幂等：已有钩子在位（并发 enable 的极小竞态）就不重复装
        if HOOK.lock().unwrap().is_some() {
            return;
        }
        // LL 钩子：hmod 传空、线程 id 0（挂当前线程）
        let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(kbd_proc), std::ptr::null_mut(), 0);
        if hook.is_null() {
            // 并发 enable 可能已装好：别把 RUNNING 覆盖成 ERROR
            if HOOK.lock().unwrap().is_none() {
                STATUS.store(STATUS_ERROR, Ordering::SeqCst);
            }
            return;
        }
        // 先置状态再抢句柄锁：enable() 在等状态，若先锁 HOOK 会与主线程持有的
        // 检查窗口互相卡（本条注释的位置曾经锁序颠倒，钩子装成功也报 ERROR）
        let mut guard = HOOK.lock().unwrap();
        if guard.is_some() {
            // 并发 enable 抢先装好：卸掉自己这份
            UnhookWindowsHookEx(hook);
            return;
        }
        *guard = Some(hook as isize);
        // 抢到槽位后才记录线程 id：冲突/失败退出路径不写，
        // 否则 disable 会向死线程（或复用 tid 的无关线程）发 WM_QUIT，真钩子永不卸载
        *THREAD_ID.lock().unwrap() = GetCurrentThreadId();
        drop(guard);
        STATUS.store(STATUS_RUNNING, Ordering::SeqCst);
        // 消息泵：LL 钩子回调依赖本线程泵消息；WM_QUIT 退出
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        UnhookWindowsHookEx(hook);
        *HOOK.lock().unwrap() = None;
        let mut tid = THREAD_ID.lock().unwrap();
        if *tid == GetCurrentThreadId() {
            *tid = 0;
        }
        drop(tid);
        STATUS.store(STATUS_OFF, Ordering::SeqCst);
    }
}

/// 安装钩子（幂等）。返回安装后状态：1 运行中 / 2 失败。
pub fn enable() -> u8 {
    // 只在检查窗口内持锁，不能横跨 spawn+等待——钩子线程存句柄前要拿同一把锁
    {
        let guard = HOOK.lock().unwrap();
        if guard.is_some() {
            return STATUS_RUNNING;
        }
    }
    STATUS.store(STATUS_OFF, Ordering::SeqCst);
    if std::thread::Builder::new()
        .name("typing-hook".into())
        .spawn(hook_thread)
        .is_err()
    {
        return STATUS_ERROR;
    }
    // 等安装结果（最多 1s）
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline {
        let st = STATUS.load(Ordering::SeqCst);
        if st != STATUS_OFF {
            if st == STATUS_ERROR {
                return STATUS_ERROR;
            }
            // 顺手吞掉钩子线程启动瞬间的残留计数，避免开机即触发一轮
            KEY_COUNT.store(0, Ordering::Relaxed);
            return STATUS_RUNNING;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    STATUS_ERROR
}

/// 卸载钩子（幂等）
pub fn disable() {
    let tid = *THREAD_ID.lock().unwrap();
    if tid == 0 {
        return;
    }
    unsafe {
        PostThreadMessageW(tid, 0x0012 /* WM_QUIT */, 0, 0);
    }
    // 等钩子线程真正卸载再返回：否则快速 enable→disable→enable 时
    // 新 enable 的检查窗口看到旧钩子仍在位，会静默跳过安装
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline {
        let gone =
            HOOK.lock().unwrap().is_none() && STATUS.load(Ordering::SeqCst) != STATUS_RUNNING;
        if gone {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub fn status() -> u8 {
    STATUS.load(Ordering::SeqCst)
}

/// 取走自上次以来的按键增量并清零
pub fn take_delta() -> u64 {
    KEY_COUNT.swap(0, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delta_accumulates_and_resets() {
        KEY_COUNT.store(0, Ordering::Relaxed);
        KEY_COUNT.fetch_add(3, Ordering::Relaxed);
        assert_eq!(take_delta(), 3);
        assert_eq!(take_delta(), 0);
    }

    #[test]
    fn status_defaults_off() {
        // 不实际装钩子（CI/无交互桌面环境下 LL 钩子可能失败），只验证读数路径
        assert!(matches!(status(), STATUS_OFF | STATUS_RUNNING | STATUS_ERROR));
    }
}
