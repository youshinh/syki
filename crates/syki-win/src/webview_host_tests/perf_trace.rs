use super::super::*;
use super::PERF_TRACE_ENV_LOCK;

#[test]
fn perf_event_name_sanitizes_instance_id() {
    assert_eq!(
        perf_event_name("syki-bench-123", "app_ready"),
        r"Local\syki-perf-syki-bench-123-app_ready"
    );
    assert_eq!(
        perf_event_name("my/inst:01 ", "detached"),
        r"Local\syki-perf-my_inst_01-detached"
    );
    assert_eq!(
        perf_event_name("   ", "suspended"),
        r"Local\syki-perf-primary-suspended"
    );
}

#[test]
fn perf_event_signaling_stays_inactive_when_trace_env_unset() {
    use windows::Win32::Foundation::WAIT_TIMEOUT;
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

    let _env_guard = PERF_TRACE_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
    let prev_inst = std::env::var_os("SYKI_INSTANCE_ID");
    if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
        *cached = None;
    }

    let inst = format!("syki-test-unset-{}", std::process::id());
    let ev_name = perf_event_name(&inst, "app_ready");
    let wide: Vec<u16> = ev_name.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = unsafe { CreateEventW(None, true, false, PCWSTR(wide.as_ptr())) }
        .expect("create named test event");

    std::env::remove_var("SYKI_PERF_TRACE_FILE");
    std::env::set_var("SYKI_INSTANCE_ID", &inst);

    init_perf_event_instance(&inst);
    assert!(
        PERF_EVENT_INSTANCE_ID
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none(),
        "init_perf_event_instance must stay inactive when SYKI_PERF_TRACE_FILE is unset"
    );
    assert!(!signal_perf_lifecycle_event("app_ready"));
    write_perf_trace_event("app_ready", 12.34);

    let wait_res = unsafe { WaitForSingleObject(handle, 0) };
    assert_eq!(
        wait_res, WAIT_TIMEOUT,
        "named event must remain unsignaled when SYKI_PERF_TRACE_FILE is unset"
    );

    // Blank whitespace value must also keep signaling inactive.
    std::env::set_var("SYKI_PERF_TRACE_FILE", "   ");
    assert!(!signal_perf_lifecycle_event("app_ready"));
    let wait_blank = unsafe { WaitForSingleObject(handle, 0) };
    assert_eq!(wait_blank, WAIT_TIMEOUT);

    unsafe {
        let _ = CloseHandle(handle);
    }
    match prev_trace {
        Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
        None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
    }
    match prev_inst {
        Some(v) => std::env::set_var("SYKI_INSTANCE_ID", v),
        None => std::env::remove_var("SYKI_INSTANCE_ID"),
    }
}

#[test]
fn perf_event_signaling_fires_and_writes_trace_when_enabled() {
    use windows::Win32::Foundation::WAIT_OBJECT_0;
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

    let _env_guard = PERF_TRACE_ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let prev_trace = std::env::var_os("SYKI_PERF_TRACE_FILE");
    let prev_inst = std::env::var_os("SYKI_INSTANCE_ID");
    if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
        *cached = None;
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let trace_file = std::env::temp_dir().join(format!("syki-perf-sig-{nanos}.jsonl"));
    let inst = format!("syki-test-on-{nanos}");
    std::env::set_var("SYKI_PERF_TRACE_FILE", &trace_file);
    std::env::set_var("SYKI_INSTANCE_ID", &inst);
    init_perf_event_instance(&inst);

    for (phase, ms) in [("app_ready", 42.5), ("suspended", 3.25), ("detached", 8.75)] {
        let ev_name = perf_event_name(&inst, phase);
        let wide: Vec<u16> = ev_name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateEventW(None, true, false, PCWSTR(wide.as_ptr())) }
            .expect("create named test event");

        write_perf_trace_event(phase, ms);

        let wait_res = unsafe { WaitForSingleObject(handle, 0) };
        assert_eq!(
            wait_res, WAIT_OBJECT_0,
            "phase `{phase}` should signal its Win32 named event"
        );
        unsafe {
            let _ = CloseHandle(handle);
        }
    }

    let body = std::fs::read_to_string(&trace_file).expect("trace file should be written");
    assert!(body.contains(r#"{"phase":"app_ready","ms":42.50}"#));
    assert!(body.contains(r#"{"phase":"suspended","ms":3.25}"#));
    assert!(body.contains(r#"{"phase":"detached","ms":8.75}"#));

    let _ = std::fs::remove_file(&trace_file);
    if let Ok(mut cached) = PERF_EVENT_INSTANCE_ID.lock() {
        *cached = None;
    }
    match prev_trace {
        Some(v) => std::env::set_var("SYKI_PERF_TRACE_FILE", v),
        None => std::env::remove_var("SYKI_PERF_TRACE_FILE"),
    }
    match prev_inst {
        Some(v) => std::env::set_var("SYKI_INSTANCE_ID", v),
        None => std::env::remove_var("SYKI_INSTANCE_ID"),
    }
}
