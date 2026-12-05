//! Input belongs to the active Windows desktop, not permanently to Default.
//! This does not grant access: the OS still checks the process token. Secure
//! desktops require the session worker to be launched by the SYSTEM broker.
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::StationsAndDesktops::*;

pub struct InputDesktop {
    handle: HDESK,
    original: HDESK,
    name: Vec<u16>,
}

impl InputDesktop {
    pub fn new() -> Self {
        Self {
            handle: std::ptr::null_mut(),
            original: unsafe {
                GetThreadDesktop(windows_sys::Win32::System::Threading::GetCurrentThreadId())
            },
            name: Vec::new(),
        }
    }

    /// Call only on the input thread, which must never own windows or hooks.
    /// Once bound, true means a different desktop is active. The worker stays
    /// on the original desktop until it releases its held input and exits.
    /// On failure, return the Win32 status of the call that failed.
    pub fn bind(&mut self) -> Result<bool, u32> {
        unsafe {
            let next = OpenInputDesktop(
                0,
                0,
                // An explicitly attached desktop needs JOURNALPLAYBACK access
                // for SendInput, even though we do not install journaling hooks.
                // Without it binding succeeds, then the first input fails with
                // ERROR_ACCESS_DENIED. The desktop ACL and UIPI still apply.
                DESKTOP_READOBJECTS
                    | DESKTOP_WRITEOBJECTS
                    | DESKTOP_SWITCHDESKTOP
                    | DESKTOP_JOURNALPLAYBACK,
            );
            if next.is_null() {
                return Err(GetLastError());
            }
            let mut name = vec![0u16; 256];
            let mut needed = 0;
            if GetUserObjectInformationW(
                next,
                UOI_NAME,
                name.as_mut_ptr().cast(),
                (name.len() * 2) as u32,
                &mut needed,
            ) == 0
            {
                // Read the status before closing: closing has its own result.
                let status = GetLastError();
                CloseDesktop(next);
                return Err(status);
            }
            name.truncate((needed as usize / 2).min(name.len()));
            if !self.handle.is_null() {
                CloseDesktop(next);
                return Ok(name != self.name);
            }
            if SetThreadDesktop(next) == 0 {
                let status = GetLastError();
                CloseDesktop(next);
                return Err(status);
            }
            self.handle = next;
            self.name = name;
            Ok(false)
        }
    }
}

impl Drop for InputDesktop {
    fn drop(&mut self) {
        unsafe {
            // A desktop cannot be closed while still assigned to this thread.
            if !self.handle.is_null() && SetThreadDesktop(self.original) != 0 {
                CloseDesktop(self.handle);
            }
        }
    }
}
