#[cfg(any(windows, test))]
fn filetime_to_epoch_ms(ticks: u64) -> Option<i64> {
    ticks
        .checked_sub(116_444_736_000_000_000)
        .map(|value| (value / 10_000) as i64)
}

#[cfg(windows)]
fn start_after_open_failure(pid: u32, error: &std::io::Error) -> Option<i64> {
    use windows_sys::Wdk::System::SystemInformation::{
        NtQuerySystemInformation, SystemProcessInformation,
    };
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, STATUS_INFO_LENGTH_MISMATCH, STATUS_SUCCESS,
    };

    if error.raw_os_error() != Some(ERROR_ACCESS_DENIED as i32) {
        return None;
    }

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
        return start_in_process_list(bytes, pid);
    }
    None
}

#[cfg(windows)]
fn start_in_process_list(mut bytes: &[u8], pid: u32) -> Option<i64> {
    use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;

    const CREATE_TIME_OFFSET: usize = 32;
    const PID_OFFSET: usize = std::mem::offset_of!(SYSTEM_PROCESS_INFORMATION, UniqueProcessId);
    const HEADER_SIZE: usize = size_of::<SYSTEM_PROCESS_INFORMATION>();

    while bytes.len() >= HEADER_SIZE {
        let next = u32::from_le_bytes(*bytes.first_chunk()?) as usize;
        if next != 0 && !(HEADER_SIZE..=bytes.len()).contains(&next) {
            return None;
        }
        let id = usize::from_le_bytes(*bytes[PID_OFFSET..].first_chunk()?);
        if id == pid as usize {
            let ticks = u64::from_le_bytes(*bytes[CREATE_TIME_OFFSET..].first_chunk()?);
            return filetime_to_epoch_ms(ticks);
        }
        if next == 0 {
            break;
        }
        bytes = &bytes[next..];
    }
    None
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
