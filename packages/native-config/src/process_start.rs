#[cfg(any(windows, test))]
fn filetime_to_epoch_ms(ticks: u64) -> Option<i64> {
    ticks
        .checked_sub(116_444_736_000_000_000)
        .map(|value| (value / 10_000) as i64)
}

#[cfg(windows)]
struct ListedProcess {
    pid: u32,
    created: u64,
}

#[cfg(windows)]
fn process_list() -> Option<Vec<ListedProcess>> {
    use windows_sys::Wdk::System::SystemInformation::{
        NtQuerySystemInformation, SystemProcessInformation,
    };
    use windows_sys::Win32::Foundation::{STATUS_INFO_LENGTH_MISMATCH, STATUS_SUCCESS};

    let mut capacity: usize = 1024 * 1024;
    while capacity <= 64 * 1024 * 1024 {
        let mut buffer = vec![0u64; capacity.div_ceil(size_of::<u64>())];
        let mut written = 0;
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessInformation,
                buffer.as_mut_ptr().cast(),
                capacity as u32,
                &mut written,
            )
        };
        if status == STATUS_INFO_LENGTH_MISMATCH {
            capacity = (2 * capacity).max(written as usize);
            continue;
        }
        if status != STATUS_SUCCESS || written as usize > capacity {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast(), written as usize) };
        return parse_process_list(bytes);
    }
    None
}

#[cfg(windows)]
fn parse_process_list(mut bytes: &[u8]) -> Option<Vec<ListedProcess>> {
    use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;

    const CREATE_TIME_OFFSET: usize = 32;
    const PID_OFFSET: usize = std::mem::offset_of!(SYSTEM_PROCESS_INFORMATION, UniqueProcessId);
    const HEADER_SIZE: usize = size_of::<SYSTEM_PROCESS_INFORMATION>();

    let mut processes = Vec::new();
    while bytes.len() >= HEADER_SIZE {
        let next = u32::from_le_bytes(*bytes.first_chunk()?) as usize;
        if next != 0 && !(HEADER_SIZE..=bytes.len()).contains(&next) {
            return None;
        }
        processes.push(ListedProcess {
            pid: usize::from_le_bytes(*bytes[PID_OFFSET..].first_chunk()?) as u32,
            created: u64::from_le_bytes(*bytes[CREATE_TIME_OFFSET..].first_chunk()?),
        });
        if next == 0 {
            return Some(processes);
        }
        bytes = &bytes[next..];
    }
    None
}

#[cfg(windows)]
fn start_after_open_failure(pid: u32, error: &std::io::Error) -> Option<i64> {
    use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;

    if error.raw_os_error() != Some(ERROR_ACCESS_DENIED as i32) {
        return None;
    }
    let listed = process_list()?
        .into_iter()
        .find(|process| process.pid == pid)?;
    filetime_to_epoch_ms(listed.created)
}

#[cfg(windows)]
fn is_refused(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED as i32);
    }
    unsafe { CloseHandle(handle) };
    false
}

#[cfg(windows)]
fn shows_more_than_the_caller_may_open(processes: &[ListedProcess]) -> bool {
    const IDLE_AND_SYSTEM: [u32; 2] = [0, 4];

    processes
        .iter()
        .any(|process| !IDLE_AND_SYSTEM.contains(&process.pid) && is_refused(process.pid))
}

#[cfg(windows)]
pub fn is_ended_process_held(pid: u32) -> bool {
    is_refused(pid)
        && process_list().is_some_and(|processes| {
            processes.iter().all(|process| process.pid != pid)
                && shows_more_than_the_caller_may_open(&processes)
        })
}

#[cfg(not(windows))]
pub fn is_ended_process_held(_pid: u32) -> bool {
    false
}

#[cfg(windows)]
pub fn read(pid: u32) -> Result<Option<i64>, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        let error = std::io::Error::last_os_error();
        if let Some(start) = start_after_open_failure(pid, &error) {
            return Ok(Some(start));
        }
        return Err(format!("OpenProcess: {error}"));
    }
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let success =
        unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) };
    let result = if success == 0 {
        Err(format!(
            "GetProcessTimes: {}",
            std::io::Error::last_os_error()
        ))
    } else {
        let ticks = (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
        Ok(filetime_to_epoch_ms(ticks))
    };
    unsafe { CloseHandle(handle) };
    result
}

#[cfg(not(windows))]
pub fn read(_pid: u32) -> Result<Option<i64>, String> {
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_filetime_to_unix_milliseconds() {
        let ticks = 116_444_736_000_000_000u64 + 1_234_567 * 10_000 + 9999;
        assert_eq!(filetime_to_epoch_ms(ticks), Some(1_234_567));
        assert_eq!(filetime_to_epoch_ms(0), None);
    }

    #[cfg(windows)]
    fn access_denied() -> std::io::Error {
        use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
        std::io::Error::from_raw_os_error(ERROR_ACCESS_DENIED as i32)
    }

    #[cfg(windows)]
    struct RefusingProcess(std::process::Child);

    #[cfg(windows)]
    impl RefusingProcess {
        fn start() -> Self {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Security::Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            };
            use windows_sys::Win32::Security::{
                SetKernelObjectSecurity, DACL_SECURITY_INFORMATION,
            };

            let child = std::process::Command::new("ping.exe")
                .args(["-n", "60", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let refusing = Self(child);
            let mut nobody = std::ptr::null_mut();
            assert_ne!(
                unsafe {
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        windows_sys::w!("D:"),
                        SDDL_REVISION_1,
                        &mut nobody,
                        std::ptr::null_mut(),
                    )
                },
                0
            );
            assert_ne!(
                unsafe {
                    SetKernelObjectSecurity(
                        refusing.0.as_raw_handle(),
                        DACL_SECURITY_INFORMATION,
                        nobody,
                    )
                },
                0
            );
            refusing
        }

        fn pid(&self) -> u32 {
            self.0.id()
        }

        fn end(&mut self) {
            self.0.kill().unwrap();
            self.0.wait().unwrap();
            let ended = std::time::Instant::now();
            while process_list()
                .unwrap()
                .iter()
                .any(|process| process.pid == self.pid())
            {
                assert!(ended.elapsed() < std::time::Duration::from_secs(10));
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }

    #[cfg(windows)]
    impl Drop for RefusingProcess {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[cfg(windows)]
    fn give_up_the_debug_privilege() {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::Security::{
            AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES,
            TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
        };
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        unsafe {
            let mut token = std::ptr::null_mut();
            assert_ne!(
                OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token),
                0
            );
            let mut disabled = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES::default()],
            };
            assert_ne!(
                LookupPrivilegeValueW(
                    std::ptr::null(),
                    windows_sys::w!("SeDebugPrivilege"),
                    &mut disabled.Privileges[0].Luid,
                ),
                0
            );
            assert_ne!(
                AdjustTokenPrivileges(
                    token,
                    0,
                    &disabled,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                ),
                0
            );
            CloseHandle(token);
        }
    }

    #[cfg(windows)]
    #[test]
    fn tells_an_ended_process_from_a_running_one_when_both_refuse_the_caller() {
        give_up_the_debug_privilege();
        let running = RefusingProcess::start();
        let mut ended = RefusingProcess::start();
        ended.end();

        assert!(is_refused(running.pid()) && is_refused(ended.pid()));
        assert!(!is_ended_process_held(running.pid()));
        assert!(is_ended_process_held(ended.pid()));
        assert!(matches!(read(running.pid()), Ok(Some(_))));
        assert!(read(ended.pid()).is_err());
    }

    #[cfg(windows)]
    struct LowIntegrityThread;

    #[cfg(windows)]
    impl LowIntegrityThread {
        fn enter() -> Self {
            use windows_sys::Win32::Foundation::{CloseHandle, LocalFree};
            use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
            use windows_sys::Win32::Security::{
                GetLengthSid, ImpersonateSelf, SecurityImpersonation, SetTokenInformation,
                TokenIntegrityLevel, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT,
                TOKEN_MANDATORY_LABEL,
            };
            use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
            use windows_sys::Win32::System::Threading::{GetCurrentThread, OpenThreadToken};

            unsafe {
                assert_ne!(ImpersonateSelf(SecurityImpersonation), 0);
                let entered = Self;
                let mut token = std::ptr::null_mut();
                assert_ne!(
                    OpenThreadToken(GetCurrentThread(), TOKEN_ADJUST_DEFAULT, 1, &mut token),
                    0
                );
                let mut low = std::ptr::null_mut();
                assert_ne!(
                    ConvertStringSidToSidW(windows_sys::w!("S-1-16-4096"), &mut low),
                    0
                );
                let label = TOKEN_MANDATORY_LABEL {
                    Label: SID_AND_ATTRIBUTES {
                        Sid: low,
                        Attributes: SE_GROUP_INTEGRITY as u32,
                    },
                };
                assert_ne!(
                    SetTokenInformation(
                        token,
                        TokenIntegrityLevel,
                        std::ptr::from_ref(&label).cast(),
                        size_of::<TOKEN_MANDATORY_LABEL>() as u32 + GetLengthSid(low),
                    ),
                    0
                );
                LocalFree(low);
                CloseHandle(token);
                entered
            }
        }
    }

    #[cfg(windows)]
    impl Drop for LowIntegrityThread {
        fn drop(&mut self) {
            unsafe { windows_sys::Win32::Security::RevertToSelf() };
        }
    }

    #[cfg(windows)]
    #[test]
    fn never_calls_a_running_process_ended_for_a_caller_that_sees_a_shortened_list() {
        give_up_the_debug_privilege();
        let running = RefusingProcess::start();
        let _caller = LowIntegrityThread::enter();

        assert!(is_refused(running.pid()));
        assert!(process_list()
            .unwrap()
            .iter()
            .all(|process| process.pid != running.pid()));
        assert!(!is_ended_process_held(running.pid()));
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_system_process_start() {
        let start = read(4).unwrap().expect("System has a creation time");
        assert!(start > 0);
        assert_eq!(start_after_open_failure(4, &access_denied()), Some(start));
    }

    #[cfg(windows)]
    #[test]
    fn reads_current_process_and_refuses_invalid_pid() {
        let start = read(std::process::id())
            .expect("current process is queryable")
            .expect("current process has a creation time");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        assert!(start <= now);
        assert!(start > 0);
        assert_eq!(read(std::process::id()), Ok(Some(start)));
        assert_eq!(
            start_after_open_failure(std::process::id(), &access_denied()),
            Some(start)
        );
        assert_eq!(start_after_open_failure(u32::MAX, &access_denied()), None);
        assert!(read(0).unwrap_err().starts_with("OpenProcess:"));
        assert!(read(u32::MAX).unwrap_err().starts_with("OpenProcess:"));
    }
}
