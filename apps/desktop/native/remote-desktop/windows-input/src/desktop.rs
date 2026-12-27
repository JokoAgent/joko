use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::RemoteDesktop::*;
use windows_sys::Win32::System::Shutdown::LockWorkStation;
use windows_sys::Win32::System::StationsAndDesktops::*;

#[derive(Debug, PartialEq)]
pub enum DesktopStatus {
    Locked,
    Error(u32),
}

// Ordinary user input and clipboard remain restricted to the unlocked desktop.
pub fn require_unlocked() -> Result<(), DesktopStatus> {
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            return Err(DesktopStatus::Error(GetLastError()));
        }
        let mut name = [0u16; 256];
        let mut needed = 0;
        let ok = GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            (name.len() * 2) as u32,
            &mut needed,
        );
        let status = if ok == 0 { Some(GetLastError()) } else { None };
        CloseDesktop(desktop);
        if let Some(status) = status {
            return Err(DesktopStatus::Error(status));
        }
        let length = name.iter().position(|value| *value == 0).unwrap_or(name.len());
        if String::from_utf16_lossy(&name[..length]) != "Default" {
            return Err(DesktopStatus::Locked);
        }
        Ok(())
    }
}

fn session_unlocked() -> bool {
    let mut buffer = std::ptr::null_mut();
    let mut bytes = 0;
    unsafe {
        if WTSQuerySessionInformationW(std::ptr::null_mut(), WTS_CURRENT_SESSION,
            WTSSessionInfoEx, &mut buffer, &mut bytes) == 0 || buffer.is_null() {
            return false;
        }
        let unlocked = bytes as usize >= std::mem::size_of::<WTSINFOEXW>() && {
            let info = buffer.cast::<WTSINFOEXW>().read_unaligned();
            info.Level == 1 && info.Data.WTSInfoExLevel1.SessionFlags as u32 == WTS_SESSIONSTATE_UNLOCK
        };
        WTSFreeMemory(buffer.cast());
        unlocked
    }
}

// LockWorkStation acknowledges an asynchronous request, not the resulting desktop.
pub fn request_lock() -> bool {
    session_unlocked() && require_unlocked().is_ok() && unsafe { LockWorkStation() != 0 }
}
