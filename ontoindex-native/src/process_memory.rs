use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Physical footprint includes compressed memory on macOS, unlike RSS.
#[cfg(target_os = "macos")]
#[napi]
pub fn process_physical_footprint(pid: u32) -> Result<f64> {
    let mut usage: libc::rusage_info_v3 = unsafe { std::mem::zeroed() };
    let status = unsafe {
        libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V3,
            &mut usage as *mut _ as *mut libc::rusage_info_t,
        )
    };
    if status != 0 {
        return Err(Error::from_reason(format!(
            "Cannot read process footprint: {}",
            std::io::Error::last_os_error()
        )));
    }
    Ok(usage.ri_phys_footprint as f64)
}

#[cfg(target_os = "macos")]
#[napi]
pub fn process_start_identity(pid: u32) -> Result<String> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>();
    let status = unsafe {
        libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0,
            &mut info as *mut _ as *mut libc::c_void, size as libc::c_int)
    };
    if status != size as libc::c_int || info.pbi_pid != pid {
        return Err(Error::from_reason(format!("Cannot read process identity: {}", std::io::Error::last_os_error())));
    }
    Ok(format!("macos:{}:{}", info.pbi_start_tvsec, info.pbi_start_tvusec))
}
