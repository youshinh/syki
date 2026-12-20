//! Crate-internal Win32 Job Object helpers and `CREATE_NO_WINDOW` process flag.
//!
//! Centralizes unsafe `CreateJobObjectW`, `SetInformationJobObject`,
//! `AssignProcessToJobObject`, `TerminateJobObject`, and `CloseHandle` calls
//! with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so both per-command guards
//! (`shell_pipe.rs`) and process-lifetime sidecars (`llama_sidecar.rs`) share
//! one audited implementation.

use std::process::Child;

/// Win32 process creation flag: suppress console window creation.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
mod imp {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;

    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    fn create_kill_on_close_job() -> Result<HANDLE, String> {
        unsafe {
            let job = CreateJobObjectW(None, None)
                .map_err(|e| format!("CreateJobObjectW failed: {e}"))?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if let Err(e) = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) {
                let _ = CloseHandle(job);
                return Err(format!("SetInformationJobObject failed: {e}"));
            }
            Ok(job)
        }
    }

    fn assign_raw_to_job(job: HANDLE, raw_handle: *mut std::ffi::c_void) -> Result<(), String> {
        let proc_handle = HANDLE(raw_handle);
        unsafe {
            AssignProcessToJobObject(job, proc_handle)
                .map_err(|e| format!("AssignProcessToJobObject failed: {e}"))
        }
    }

    fn assign_to_job(job: HANDLE, child: &Child) -> Result<(), String> {
        assign_raw_to_job(job, child.as_raw_handle())
    }

    fn shared_job_handle() -> Result<HANDLE, String> {
        static JOB: OnceLock<Result<isize, String>> = OnceLock::new();
        let raw = JOB
            .get_or_init(|| create_kill_on_close_job().map(|job| job.0 as isize))
            .as_ref()
            .map_err(Clone::clone)?;
        Ok(HANDLE(*raw as *mut std::ffi::c_void))
    }

    /// Assigns `child` to the process-lifetime Job Object configured with
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    pub(crate) fn assign_child_to_shared_job(child: &Child) -> Result<(), String> {
        let job = shared_job_handle()?;
        assign_to_job(job, child)
    }

    /// RAII wrapper around a per-command/per-session Windows Job Object configured with
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so the direct child and all descendant
    /// processes are terminated on close, sleep, cancel, timeout, or guard drop.
    pub(crate) struct ProcessJobGuard {
        handle: HANDLE,
    }

    // SAFETY: Win32 Job Object kernel handles are thread-safe to transfer across
    // threads and pass to AssignProcessToJobObject / TerminateJobObject; CloseHandle
    // is invoked exactly once in Drop with &mut self.
    unsafe impl Send for ProcessJobGuard {}
    unsafe impl Sync for ProcessJobGuard {}

    impl ProcessJobGuard {
        pub(crate) fn new() -> Result<Self, String> {
            Ok(Self {
                handle: create_kill_on_close_job()?,
            })
        }

        pub(crate) fn assign(&self, child: &Child) -> Result<(), String> {
            assign_to_job(self.handle, child)
        }

        pub(crate) fn assign_raw_handle(
            &self,
            raw_handle: *mut std::ffi::c_void,
        ) -> Result<(), String> {
            assign_raw_to_job(self.handle, raw_handle)
        }

        pub(crate) fn terminate(&self, exit_code: u32) {
            let _ = unsafe { TerminateJobObject(self.handle, exit_code) };
        }

        #[cfg(test)]
        pub(crate) fn process_ids(&self) -> Result<Vec<u32>, String> {
            use windows::Win32::System::JobObjects::{
                JobObjectBasicProcessIdList, QueryInformationJobObject,
                JOBOBJECT_BASIC_PROCESS_ID_LIST,
            };

            const MAX_PIDS: usize = 64;
            let header_words = std::mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()
                .div_ceil(std::mem::size_of::<usize>());
            let mut buf = vec![0usize; header_words + MAX_PIDS];
            let buf_bytes = (buf.len() * std::mem::size_of::<usize>()) as u32;
            unsafe {
                QueryInformationJobObject(
                    Some(self.handle),
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr().cast(),
                    buf_bytes,
                    None,
                )
                .map_err(|e| format!("QueryInformationJobObject failed: {e}"))?;
                let list = &*(buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST);
                let count = (list.NumberOfProcessIdsInList as usize).min(MAX_PIDS);
                let slice = std::slice::from_raw_parts(list.ProcessIdList.as_ptr(), count);
                Ok(slice.iter().map(|&pid| pid as u32).collect())
            }
        }
    }

    impl Drop for ProcessJobGuard {
        fn drop(&mut self) {
            let _ = unsafe { CloseHandle(self.handle) };
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::process::Child;

    pub(crate) fn assign_child_to_shared_job(_child: &Child) -> Result<(), String> {
        Ok(())
    }

    pub(crate) struct ProcessJobGuard;

    impl ProcessJobGuard {
        pub(crate) fn new() -> Result<Self, String> {
            Ok(Self)
        }

        pub(crate) fn assign(&self, _child: &Child) -> Result<(), String> {
            Ok(())
        }

        pub(crate) fn assign_raw_handle(
            &self,
            _raw_handle: *mut std::ffi::c_void,
        ) -> Result<(), String> {
            Ok(())
        }

        pub(crate) fn terminate(&self, _exit_code: u32) {}
    }
}

pub(crate) use imp::ProcessJobGuard;

/// Assigns `child` to the process-lifetime Job Object configured with
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
pub(crate) fn assign_child_to_shared_job(child: &Child) -> Result<(), String> {
    imp::assign_child_to_shared_job(child)
}
