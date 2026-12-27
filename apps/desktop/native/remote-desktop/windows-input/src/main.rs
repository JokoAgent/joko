use serde_json::Value;
use std::{
    collections::HashSet,
    io::{self, BufRead, Read, Write},
    sync::mpsc,
    time::Duration,
};
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*};

mod desktop;
mod worker_desktop;
mod selection;
mod privacy;

static FAILED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn reply(mut writer: impl Write, line: &str) -> bool {
    // A disconnected controller must leave the input loop through release(),
    // even in release builds where a stdout panic aborts the process.
    writeln!(writer, "{line}").and_then(|_| writer.flush()).is_ok()
}

fn write_line(line: &str) -> bool {
    reply(io::stdout().lock(), line)
}

fn input_batch(line: &[u8], desktop_changed: bool, input_held: bool) -> Option<Vec<Value>> {
    let events: Vec<Value> = serde_json::from_slice(line).ok()?;
    if events.len() > 64 || (desktop_changed && (input_held || !events.is_empty())) {
        return None;
    }
    Some(events)
}

fn send(input: INPUT) -> bool {
    let ok = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) == 1 };
    if !ok {
        let status = unsafe { GetLastError() };
        if !FAILED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            write_line(&format!("error send_input {status}"));
        }
    }
    ok
}

fn keyboard_input(code: u16, down: bool, unicode: bool) -> INPUT {
    let extended = matches!(code, 0x21..=0x28 | 0x2d | 0x2e | 0x5b | 0x5c | 0xa3 | 0xa5);
    let scan = if unicode { code } else {
        unsafe { (MapVirtualKeyW(code as u32, MAPVK_VK_TO_VSC) & 0xff) as u16 }
    };
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: if unicode { 0 } else { code },
                wScan: scan,
                dwFlags: (if down { 0 } else { KEYEVENTF_KEYUP })
                    | (if unicode { KEYEVENTF_UNICODE } else if extended { KEYEVENTF_EXTENDEDKEY } else { 0 }),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key(code: u16, down: bool, unicode: bool) -> bool {
    send(keyboard_input(code, down, unicode))
}

fn mouse(flags: u32, dx: i32, dy: i32, data: u32) -> bool {
    send(INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT { dx, dy, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 },
        },
    })
}

fn button(value: u64, down: bool) -> bool {
    mouse(match (value, down) {
        (0, true) => MOUSEEVENTF_LEFTDOWN,
        (0, false) => MOUSEEVENTF_LEFTUP,
        (1, true) => MOUSEEVENTF_MIDDLEDOWN,
        (1, false) => MOUSEEVENTF_MIDDLEUP,
        (2, true) => MOUSEEVENTF_RIGHTDOWN,
        _ => MOUSEEVENTF_RIGHTUP,
    }, 0, 0, 0)
}

fn code(value: &str) -> Option<u16> {
    if value.len() == 4 && value.starts_with("Key") && value.as_bytes()[3].is_ascii_uppercase() {
        return Some(value.as_bytes()[3] as u16);
    }
    if value.len() == 6 && value.starts_with("Digit") && value.as_bytes()[5].is_ascii_digit() {
        return Some(value.as_bytes()[5] as u16);
    }
    if let Some(number) = value.strip_prefix('F').and_then(|suffix| suffix.parse::<u16>().ok()) {
        if (1..=12).contains(&number) { return Some(0x6f + number); }
    }
    Some(match value {
        "Enter" => 13, "Escape" => 27, "Tab" => 9, "Space" => 32, "Backspace" => 8,
        "Delete" => 46, "Insert" => 45, "Home" => 36, "End" => 35, "PageUp" => 33,
        "PageDown" => 34, "ArrowUp" => 38, "ArrowDown" => 40, "ArrowLeft" => 37,
        "ArrowRight" => 39, "ShiftLeft" => 0xa0, "ControlLeft" => 0xa2,
        "ShiftRight" => 0xa1, "ControlRight" => 0xa3, "AltRight" => 0xa5,
        "MetaRight" => 0x5c, "CapsLock" => 0x14,
        "AltLeft" => 0xa4, "MetaLeft" => 0x5b, "Minus" => 0xbd, "Equal" => 0xbb,
        "BracketLeft" => 0xdb, "BracketRight" => 0xdd, "Backslash" => 0xdc,
        "Semicolon" => 0xba, "Quote" => 0xde, "Backquote" => 0xc0, "Comma" => 0xbc,
        "Period" => 0xbe, "Slash" => 0xbf,
        _ => return None,
    })
}

fn lock_chord(keys: &HashSet<u16>, value: u16, down: bool) -> bool {
    down && value == b'L' as u16 && (keys.contains(&0x5b) || keys.contains(&0x5c))
        && !(0xa0..=0xa5).any(|modifier| keys.contains(&modifier))
}

fn lock_reply(keys: &HashSet<u16>, buttons: &HashSet<u64>, request: impl FnOnce() -> bool) -> &'static str {
    if keys.is_empty() && buttons.is_empty() && request() { "ok" } else { "error lock_request" }
}

fn release(keys: &mut HashSet<u16>, buttons: &mut HashSet<u64>) {
    for value in keys.clone() {
        if key(value, false, false) { keys.remove(&value); }
    }
    for value in buttons.clone() {
        if button(value, false) { buttons.remove(&value); }
    }
}

fn desktop_ready() -> bool {
    match desktop::require_unlocked() {
        Ok(()) => true,
        Err(desktop::DesktopStatus::Locked) => {
            write_line("locked"); false
        }
        Err(desktop::DesktopStatus::Error(status)) => {
            write_line(&format!("error input_desktop {status}")); false
        }
    }
}

fn clipboard_counter() -> Result<u32, ()> {
    desktop::require_unlocked().map_err(|_| ())?;
    Ok(unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() })
}

fn counter_session() {
    let (sender, receiver) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            match input.by_ref().take(34).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) if line.len() > 33 || line.last() != Some(&b'\n') => break,
                Ok(_) => if sender.send(line).is_err() { break; },
            }
        }
    });
    while let Ok(line) = receiver.recv_timeout(Duration::from_secs(5)) {
        let Ok(line) = std::str::from_utf8(&line) else { break; };
        let parts: Vec<_> = line.trim_end().split(' ').collect();
        if parts.len() != 2 || parts[0].len() > 16 || parts[0].parse::<u64>().is_err()
            || !["0", "1"].contains(&parts[1]) { break; }
        let value = clipboard_counter().map(|v| v.to_string()).unwrap_or_else(|_| "unavailable".into());
        println!("{} {}", parts[0], value);
        if io::stdout().flush().is_err() { break; }
    }
}

fn main() {
    let service_worker = std::env::args().nth(1).as_deref() == Some("--service-worker");
    if service_worker && (std::env::args().len() != 2 || !authorized_worker()) {
        std::process::exit(2);
    }
    if std::env::args().nth(1).as_deref() == Some("--privacy-input") {
        if desktop::require_unlocked().is_err() { std::process::exit(2); }
        privacy::run();
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--clipboard-counter") {
        counter_session();
        return;
    }
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some("--clipboard-selection" | "--clipboard-content-selection")
    ) {
        let portable = std::env::args().nth(1).as_deref()
            == Some("--clipboard-content-selection");
        match selection::read(portable) {
            Ok(text) => println!("{}", serde_json::json!({ "text": text })),
            Err(_) => std::process::exit(2),
        }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--clipboard-version") {
        if desktop::require_unlocked().is_err() {
            std::process::exit(2);
        }
        let version = unsafe {
            windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber()
        };
        println!("{version}");
        return;
    }
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
    let mut bound_desktop = worker_desktop::InputDesktop::new();
    if service_worker {
        if bound_desktop.bind().is_err() { std::process::exit(2); }
    } else if !desktop_ready() { return; }

    let (sender, receiver) = mpsc::sync_channel(64);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            match input.by_ref().take(32_769).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) if line.len() > 32_768 || line.last() != Some(&b'\n') => break,
                Ok(_) if sender.send(line).is_err() => break,
                Ok(_) => (),
            }
        }
    });

    let mut keys = HashSet::new();
    let mut buttons = HashSet::new();
    if !write_line("ready") { return; }
    'input: loop {
        let line = match receiver.recv_timeout(Duration::from_secs(5)) {
            Ok(line) => line,
            Err(_) => break,
        };
        let input_held = !keys.is_empty() || !buttons.is_empty();
        let desktop_changed = if service_worker {
            if !authorized_worker() { break; }
            match bound_desktop.bind_when(|| input_batch(&line, true, input_held).is_some()) {
                Ok(changed) => changed,
                Err(status) => {
                    write_line(&format!("error input_desktop {status}"));
                    break;
                }
            }
        } else {
            if !desktop_ready() { break; }
            false
        };
        let Some(events) = input_batch(&line, desktop_changed, input_held) else {
            break;
        };
        for event in events {
            if service_worker {
                if !authorized_worker() || bound_desktop.bind_when(|| false) != Ok(false) { break 'input; }
            } else if desktop::require_unlocked().is_err() { break 'input; }
            if FAILED.load(std::sync::atomic::Ordering::SeqCst) { break 'input; }
            match event["kind"].as_str().unwrap_or("") {
                "release" => release(&mut keys, &mut buttons),
                kind @ ("move" | "button") => {
                    if let (Some(x), Some(y)) = (event["x"].as_f64(), event["y"].as_f64()) {
                        if x.is_finite() && y.is_finite() {
                            unsafe {
                                let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
                                let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
                                let width = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2);
                                let height = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2);
                                mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                                    (((x - left as f64) * 65535.0) / (width - 1) as f64) as i32,
                                    (((y - top as f64) * 65535.0) / (height - 1) as f64) as i32, 0);
                            }
                        }
                    }
                    if kind == "button" {
                        if let (Some(value), Some(down)) = (event["button"].as_u64(), event["down"].as_bool()) {
                            if value <= 2 {
                                if down { buttons.insert(value); }
                                if button(value, down) && !down { buttons.remove(&value); }
                            }
                        }
                    }
                }
                "key" => {
                    if let (Some(value), Some(down)) =
                        (event["code"].as_str().and_then(code), event["down"].as_bool()) {
                        if lock_chord(&keys, value, down) {
                            release(&mut keys, &mut buttons);
                            if !FAILED.load(std::sync::atomic::Ordering::SeqCst) {
                                write_line(lock_reply(&keys, &buttons, || {
                                    (!service_worker || (authorized_worker() && bound_desktop.bind_when(|| false) == Ok(false)))
                                        && desktop::request_lock()
                                }));
                            }
                            // Never replay the rest of this batch or a queued
                            // request in the desktop which follows the lock.
                            break 'input;
                        }
                        if down { keys.insert(value); }
                        if key(value, down, false) && !down { keys.remove(&value); }
                    }
                }
                "text" => {
                    if let Some(text) = event["text"].as_str() {
                        for value in text.encode_utf16().take(4_096) {
                            if service_worker {
                                if !authorized_worker() || bound_desktop.bind_when(|| false) != Ok(false) { break 'input; }
                            } else if desktop::require_unlocked().is_err() { break 'input; }
                            key(value, true, true); key(value, false, true);
                        }
                    }
                }
                "scroll" => {
                    let dy = event["dy"].as_f64().unwrap_or(0.0).clamp(-2_000.0, 2_000.0) as i32;
                    let dx = event["dx"].as_f64().unwrap_or(0.0).clamp(-2_000.0, 2_000.0) as i32;
                    if dy != 0 { mouse(MOUSEEVENTF_WHEEL, 0, 0, (-dy) as u32); }
                    if dx != 0 { mouse(MOUSEEVENTF_HWHEEL, 0, 0, dx as u32); }
                }
                _ => (),
            }
        }
        if FAILED.load(std::sync::atomic::Ordering::SeqCst) { break; }
        if !write_line("ok") { break; }
    }
    release(&mut keys, &mut buttons);
}

// A command-line flag never elevates ordinary input. Only the broker's SYSTEM
// process in a kernel-owned job on the active console can enter this mode.
fn authorized_worker() -> bool {
    use windows_sys::Win32::{Foundation::*, Security::*, System::{Threading::*, RemoteDesktop::*, JobObjects::*}};
    unsafe {
        let process = GetCurrentProcess();
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 { return false; }
        let mut user = [0usize; 128];
        let mut size = 0;
        let mut session = 0u32;
        let mut in_job = 0;
        let system = GetTokenInformation(token, TokenUser, user.as_mut_ptr().cast(),
            std::mem::size_of_val(&user) as u32, &mut size) != 0
            && IsWellKnownSid((*(user.as_ptr().cast::<TOKEN_USER>())).User.Sid, WinLocalSystemSid) != 0;
        let active = GetTokenInformation(token, TokenSessionId, (&mut session as *mut u32).cast(),
            4, &mut size) != 0 && session != 0 && session == WTSGetActiveConsoleSessionId();
        CloseHandle(token);
        system && active && IsProcessInJob(process, std::ptr::null_mut(), &mut in_job) != 0 && in_job != 0
    }
}

#[cfg(test)]
mod input_batch_tests {
    use super::{code, input_batch, keyboard_input, lock_chord, lock_reply, reply, worker_desktop::InputDesktop};
    use std::collections::HashSet;
    use std::{io::Error, ptr::null_mut, time::Instant};
    use windows_sys::Win32::Foundation::ERROR_RETRY;
    use windows_sys::Win32::System::{StationsAndDesktops::*, Threading::GetCurrentThreadId};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;

    #[test]
    fn scan_codes_preserve_side_and_never_treat_unicode_as_extended_keys() {
        for (name, value, extended) in [
            ("ControlLeft", 0xa2, false), ("ControlRight", 0xa3, true),
            ("AltLeft", 0xa4, false), ("AltRight", 0xa5, true),
            ("MetaLeft", 0x5b, true), ("MetaRight", 0x5c, true),
            ("ShiftLeft", 0xa0, false), ("ShiftRight", 0xa1, false),
            ("CapsLock", 0x14, false), ("Delete", 0x2e, true), ("ArrowUp", 0x26, true),
        ] {
            assert_eq!(code(name), Some(value));
            let key = unsafe { keyboard_input(value, false, false).Anonymous.ki };
            assert_eq!(key.wVk, value);
            assert_ne!(key.wScan, 0, "{name}");
            assert_eq!(key.dwFlags, KEYEVENTF_KEYUP | if extended { KEYEVENTF_EXTENDEDKEY } else { 0 });
            let text = unsafe { keyboard_input(value, true, true).Anonymous.ki };
            assert_eq!((text.wVk, text.wScan, text.dwFlags), (0, value, KEYEVENTF_UNICODE));
        }
    }

    #[test]
    fn only_a_bare_windows_l_press_requests_a_lock_after_all_input_is_released() {
        let l = code("KeyL").unwrap();
        assert!(!lock_chord(&HashSet::new(), l, true));
        for meta in [0x5b, 0x5c] {
            let keys = HashSet::from([meta]);
            assert!(lock_chord(&keys, l, true));
            assert!(!lock_chord(&keys, l, false));
            assert!(!lock_chord(&keys, code("KeyK").unwrap(), true));
            for other in 0xa0..=0xa5 {
                assert!(!lock_chord(&HashSet::from([meta, other]), l, true));
            }
            assert_eq!(lock_reply(&keys, &HashSet::new(), || panic!("still held")), "error lock_request");
        }
        let keys = HashSet::new();
        assert_eq!(lock_reply(&keys, &HashSet::from([0]), || panic!("still held")), "error lock_request");
        assert_eq!(lock_reply(&keys, &HashSet::new(), || false), "error lock_request");
        assert_eq!(lock_reply(&keys, &HashSet::new(), || true), "ok");
    }

    #[test]
    fn a_disconnected_controller_does_not_abort_before_cleanup() {
        let mut output = Vec::new();
        assert!(reply(&mut output, "ok"));
        assert_eq!(output, b"ok\n");
        assert!(!reply(&mut [0u8; 1][..], "ok"));
    }

    fn accepts_zero_movement() -> bool {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) == 1 }
    }

    struct DesktopRoundTrip {
        original: HDESK,
        alternate: HDESK,
    }

    impl Drop for DesktopRoundTrip {
        fn drop(&mut self) {
            unsafe {
                SwitchDesktop(self.original);
                if !self.alternate.is_null() {
                    CloseDesktop(self.alternate);
                }
                CloseDesktop(self.original);
            }
        }
    }

    #[test]
    #[ignore = "temporarily switches the foreground desktop on an isolated GitHub-hosted runner"]
    fn exercises_a_real_input_desktop_round_trip() {
        assert_eq!(
            std::env::var("RUNNER_ENVIRONMENT").as_deref(),
            Ok("github-hosted")
        );
        assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
        let original = unsafe { OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP) };
        assert!(!original.is_null(), "open original desktop: {}", Error::last_os_error());
        let mut desktops = DesktopRoundTrip { original, alternate: null_mut() };
        let thread_desktop = unsafe { GetThreadDesktop(GetCurrentThreadId()) };
        assert!(!thread_desktop.is_null(), "read thread desktop: {}", Error::last_os_error());
        let name: Vec<_> = format!("JokoInputFixture{}\0", std::process::id()).encode_utf16().collect();
        desktops.alternate = unsafe {
            CreateDesktopW(
                name.as_ptr(),
                null_mut(),
                null_mut(),
                0,
                DESKTOP_CREATEWINDOW | DESKTOP_SWITCHDESKTOP,
                null_mut(),
            )
        };
        assert!(!desktops.alternate.is_null(), "create isolated desktop: {}", Error::last_os_error());
        assert_ne!(unsafe { SetThreadDesktop(thread_desktop) }, 0,
            "restore test thread: {}", Error::last_os_error());

        let mut previous = InputDesktop::new();
        assert_eq!(previous.bind(), Ok(false));
        assert_eq!(previous.bind(), Ok(false));
        let started = Instant::now();
        assert_ne!(unsafe { SwitchDesktop(desktops.alternate) }, 0,
            "switch to isolated desktop: {}", Error::last_os_error());
        let pending_input = br#"[{"kind":"move","x":0,"y":0}]"#;
        let before = unsafe { GetThreadDesktop(GetCurrentThreadId()) };
        assert_eq!(previous.bind_when(|| input_batch(pending_input, true, false).is_some()), Err(ERROR_RETRY));
        assert_eq!(previous.bind_when(|| input_batch(b"[]", true, true).is_some()), Err(ERROR_RETRY));
        assert_eq!(unsafe { GetThreadDesktop(GetCurrentThreadId()) }, before);
        let changed = previous.bind_when(|| input_batch(b"[]", true, false).is_some())
            .expect("bind the newly active desktop");
        assert!(changed);
        assert!(input_batch(pending_input, changed, false).is_none());
        assert!(input_batch(b"[]", changed, true).is_none());
        assert_eq!(input_batch(b"[]", changed, false), Some(vec![]));
        drop(previous);

        let mut reattached = InputDesktop::new();
        assert_eq!(reattached.bind(), Ok(false));
        assert!(input_batch(pending_input, false, false).is_some());
        assert_ne!(unsafe { SwitchDesktop(desktops.original) }, 0,
            "restore original desktop: {}", Error::last_os_error());
        assert_eq!(reattached.bind(), Ok(true));
        assert_eq!(reattached.bind(), Ok(false));
        println!("Windows input desktop round trip observed in {} ms", started.elapsed().as_millis());
    }

    #[test]
    fn binding_and_rechecking_preserve_input_access() {
        assert!(
            accepts_zero_movement(),
            "requires an interactive Windows desktop"
        );
        {
            let mut desktop = InputDesktop::new();
            assert_eq!(desktop.bind(), Ok(false));
            assert!(
                accepts_zero_movement(),
                "binding must retain SendInput access"
            );
            assert_eq!(desktop.bind(), Ok(false));
            assert!(
                accepts_zero_movement(),
                "rechecking must retain SendInput access"
            );
        }
        assert!(
            accepts_zero_movement(),
            "drop must restore the original desktop"
        );
    }

    #[test]
    fn only_an_idle_heartbeat_can_cross_an_input_desktop_change() {
        assert_eq!(input_batch(b"[]\n", true, false), Some(vec![]));
        assert_eq!(input_batch(b"[]\n", true, true), None);
        assert_eq!(input_batch(b"[{\"kind\":\"release\"}]\n", true, false), None);
        let key = br#"[{"kind":"key","code":"KeyA","down":true}]"#;
        assert_eq!(input_batch(key, true, false), None);
        assert_eq!(input_batch(key, false, false).unwrap().len(), 1);
    }
}
