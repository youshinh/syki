//! Minimal, isolated ONNX Runtime C API dynamic FFI wrapper for Layer 2 PII inference.
//!
//! Dynamically loads `onnxruntime.dll` (v1.23.2, API v17+) via Win32 `LoadLibraryW` /
//! `GetProcAddress` and binds only the subset of `OrtApi` needed by `pii.rs`.
//! Every ONNX Runtime handle (`OrtStatus`, `OrtEnv`, `OrtSessionOptions`,
//! `OrtSession`, `OrtMemoryInfo`, `OrtValue`, `OrtTensorTypeAndShapeInfo`) is owned
//! by an RAII wrapper that deterministically releases it on both success and error paths.

use std::ffi::{c_char, c_int, c_void, CStr};
use std::path::Path;
use std::ptr;
use std::sync::Arc;

/// Minimum ONNX Runtime C API version requested from `OrtGetApiBase()->GetApi(...)`.
/// All bound slots (`0..=100`) have been ABI-stable since ORT v1 and are supported by
/// `onnxruntime.dll` v1.17 through v1.23.2+.
#[cfg(windows)]
const ORT_API_VERSION: u32 = 17;

const ORT_LOGGING_LEVEL_WARNING: c_int = 2;
const ORT_ALLOCATOR_DEVICE: c_int = 0;
const ORT_MEM_TYPE_DEFAULT: c_int = 0;
const ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT: c_int = 1;
const ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64: c_int = 7;

#[cfg(windows)]
type OrtChar = u16;
#[cfg(not(windows))]
type OrtChar = c_char;

// Opaque C API handle types.
#[repr(C)]
struct OrtEnv {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtStatus {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtMemoryInfo {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtSessionHandle {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtValue {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtRunOptions {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtTensorTypeAndShapeInfo {
    _private: [u8; 0],
}
#[repr(C)]
struct OrtSessionOptions {
    _private: [u8; 0],
}

#[cfg(windows)]
#[repr(C)]
struct OrtApiBase {
    get_api: unsafe extern "system" fn(version: u32) -> *const OrtApi,
    _get_version_string: unsafe extern "system" fn() -> *const c_char,
}

/// Prefix of the ONNX Runtime `OrtApi` vtable (slots `0..=100`).
/// Slot indices are verified by unit test `test_ort_api_vtable_offsets`.
#[repr(C)]
struct OrtApi {
    _create_status: *const c_void,  // 0
    _get_error_code: *const c_void, // 1
    get_error_message: unsafe extern "system" fn(status: *const OrtStatus) -> *const c_char, // 2
    create_env: unsafe extern "system" fn(
        log_severity_level: c_int,
        logid: *const c_char,
        out: *mut *mut OrtEnv,
    ) -> *mut OrtStatus, // 3
    _pad_4_6: [*const c_void; 3],   // 4..=6
    create_session: unsafe extern "system" fn(
        env: *const OrtEnv,
        model_path: *const OrtChar,
        options: *const OrtSessionOptions,
        out: *mut *mut OrtSessionHandle,
    ) -> *mut OrtStatus, // 7
    _create_session_from_array: *const c_void, // 8
    run: unsafe extern "system" fn(
        session: *mut OrtSessionHandle,
        run_options: *const OrtRunOptions,
        input_names: *const *const c_char,
        inputs: *const *const OrtValue,
        input_len: usize,
        output_names: *const *const c_char,
        output_names_len: usize,
        outputs: *mut *mut OrtValue,
    ) -> *mut OrtStatus, // 9
    create_session_options:
        unsafe extern "system" fn(options: *mut *mut OrtSessionOptions) -> *mut OrtStatus, // 10
    _pad_11_23: [*const c_void; 13], // 11..=23
    set_intra_op_num_threads: unsafe extern "system" fn(
        options: *mut OrtSessionOptions,
        intra_op_num_threads: c_int,
    ) -> *mut OrtStatus, // 24
    _pad_25_48: [*const c_void; 24], // 25..=48
    create_tensor_with_data_as_ort_value: unsafe extern "system" fn(
        info: *const OrtMemoryInfo,
        p_data: *mut c_void,
        p_data_len: usize,
        shape: *const i64,
        shape_len: usize,
        type_: c_int,
        out: *mut *mut OrtValue,
    ) -> *mut OrtStatus, // 49
    is_tensor: unsafe extern "system" fn(value: *const OrtValue, out: *mut c_int) -> *mut OrtStatus, // 50
    get_tensor_mutable_data:
        unsafe extern "system" fn(value: *mut OrtValue, out: *mut *mut c_void) -> *mut OrtStatus, // 51
    _pad_52_59: [*const c_void; 8], // 52..=59
    get_tensor_element_type: unsafe extern "system" fn(
        info: *const OrtTensorTypeAndShapeInfo,
        out: *mut c_int,
    ) -> *mut OrtStatus, // 60
    get_dimensions_count: unsafe extern "system" fn(
        info: *const OrtTensorTypeAndShapeInfo,
        out: *mut usize,
    ) -> *mut OrtStatus, // 61
    get_dimensions: unsafe extern "system" fn(
        info: *const OrtTensorTypeAndShapeInfo,
        dim_values: *mut i64,
        dim_values_length: usize,
    ) -> *mut OrtStatus, // 62
    _get_symbolic_dimensions: *const c_void, // 63
    get_tensor_shape_element_count: unsafe extern "system" fn(
        info: *const OrtTensorTypeAndShapeInfo,
        out: *mut usize,
    ) -> *mut OrtStatus, // 64
    get_tensor_type_and_shape: unsafe extern "system" fn(
        value: *const OrtValue,
        out: *mut *mut OrtTensorTypeAndShapeInfo,
    ) -> *mut OrtStatus, // 65
    _pad_66_68: [*const c_void; 3], // 66..=68
    create_cpu_memory_info: unsafe extern "system" fn(
        allocator_type: c_int,
        mem_type: c_int,
        out: *mut *mut OrtMemoryInfo,
    ) -> *mut OrtStatus, // 69
    _pad_70_91: [*const c_void; 22], // 70..=91
    release_env: unsafe extern "system" fn(input: *mut OrtEnv), // 92
    release_status: unsafe extern "system" fn(input: *mut OrtStatus), // 93
    release_memory_info: unsafe extern "system" fn(input: *mut OrtMemoryInfo), // 94
    release_session: unsafe extern "system" fn(input: *mut OrtSessionHandle), // 95
    release_value: unsafe extern "system" fn(input: *mut OrtValue), // 96
    _pad_97_98: [*const c_void; 2], // 97..=98
    release_tensor_type_and_shape_info:
        unsafe extern "system" fn(input: *mut OrtTensorTypeAndShapeInfo), // 99
    release_session_options: unsafe extern "system" fn(input: *mut OrtSessionOptions), // 100
}

// ---------------------------------------------------------------------------
// RAII Guards
// ---------------------------------------------------------------------------

struct OrtStatusGuard {
    api: *const OrtApi,
    ptr: *mut OrtStatus,
}

impl Drop for OrtStatusGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                ((*self.api).release_status)(self.ptr);
            }
        }
    }
}

/// Checks an `OrtStatus*` returned by an ORT C API call, extracting its message
/// and releasing the status via `OrtStatusGuard` on failure.
unsafe fn check_status(api: *const OrtApi, status: *mut OrtStatus) -> Result<(), String> {
    if status.is_null() {
        return Ok(());
    }
    let guard = OrtStatusGuard { api, ptr: status };
    let msg_ptr = ((*api).get_error_message)(guard.ptr);
    let msg = if msg_ptr.is_null() {
        "unknown ONNX Runtime error".to_string()
    } else {
        CStr::from_ptr(msg_ptr).to_string_lossy().into_owned()
    };
    drop(guard);
    Err(msg)
}

struct OrtSessionOptionsGuard {
    api: *const OrtApi,
    ptr: *mut OrtSessionOptions,
}

impl Drop for OrtSessionOptionsGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                ((*self.api).release_session_options)(self.ptr);
            }
        }
    }
}

struct OrtMemoryInfoGuard {
    api: *const OrtApi,
    ptr: *mut OrtMemoryInfo,
}

impl Drop for OrtMemoryInfoGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                ((*self.api).release_memory_info)(self.ptr);
            }
        }
    }
}

struct OrtValueGuard {
    api: *const OrtApi,
    ptr: *mut OrtValue,
}

impl Drop for OrtValueGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                ((*self.api).release_value)(self.ptr);
            }
        }
    }
}

struct OrtTensorTypeAndShapeInfoGuard {
    api: *const OrtApi,
    ptr: *mut OrtTensorTypeAndShapeInfo,
}

impl Drop for OrtTensorTypeAndShapeInfoGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                ((*self.api).release_tensor_type_and_shape_info)(self.ptr);
            }
        }
    }
}

#[cfg(windows)]
struct LibraryGuard {
    module: windows::Win32::Foundation::HMODULE,
}

#[cfg(windows)]
impl Drop for LibraryGuard {
    fn drop(&mut self) {
        if !self.module.is_invalid() {
            unsafe {
                let _ = windows::Win32::Foundation::FreeLibrary(self.module);
            }
        }
    }
}

struct OrtEnvInner {
    api: *const OrtApi,
    env: *mut OrtEnv,
    #[cfg(windows)]
    _library: LibraryGuard,
}

impl Drop for OrtEnvInner {
    fn drop(&mut self) {
        if !self.env.is_null() {
            unsafe {
                ((*self.api).release_env)(self.env);
            }
        }
        // `_library` is dropped after `release_env` completes.
    }
}

// Per ONNX Runtime C API contract, `OrtApi` is an immutable static table and
// `OrtEnv` is thread-safe and intended to be shared across sessions.
unsafe impl Send for OrtEnvInner {}
unsafe impl Sync for OrtEnvInner {}

/// Shared, reference-counted ONNX Runtime environment + loaded DLL handle.
#[derive(Clone)]
pub struct OrtEnvironment {
    inner: Arc<OrtEnvInner>,
}

impl std::fmt::Debug for OrtEnvironment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrtEnvironment").finish_non_exhaustive()
    }
}

impl OrtEnvironment {
    /// Dynamically loads `onnxruntime.dll` from `dll_path`, resolves `OrtGetApiBase`,
    /// retrieves `OrtApi`, and creates an `OrtEnv`.
    #[cfg(windows)]
    pub fn from_dll(dll_path: &Path) -> Result<Self, String> {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
        use windows_core::{PCSTR, PCWSTR};

        let wide: Vec<u16> = dll_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let module = unsafe { LoadLibraryW(PCWSTR(wide.as_ptr())) }.map_err(|e| {
            format!(
                "Failed to load ONNX Runtime from {}: {e}",
                dll_path.display()
            )
        })?;
        let library = LibraryGuard { module };

        let proc =
            unsafe { GetProcAddress(library.module, PCSTR(c"OrtGetApiBase".as_ptr().cast())) }
                .ok_or_else(|| {
                    format!(
                        "Failed to load ONNX Runtime from {}: OrtGetApiBase symbol not found",
                        dll_path.display()
                    )
                })?;

        type OrtGetApiBaseFn = unsafe extern "system" fn() -> *const OrtApiBase;
        let get_api_base: OrtGetApiBaseFn = unsafe { std::mem::transmute(proc) };

        let base = unsafe { get_api_base() };
        if base.is_null() {
            return Err(format!(
                "Failed to load ONNX Runtime from {}: OrtGetApiBase returned null",
                dll_path.display()
            ));
        }

        let api = unsafe { ((*base).get_api)(ORT_API_VERSION) };
        if api.is_null() {
            return Err(format!(
                "Failed to load ONNX Runtime from {}: unsupported ORT API version {ORT_API_VERSION}",
                dll_path.display()
            ));
        }

        Self::from_api(api, library)
    }

    #[cfg(not(windows))]
    pub fn from_dll(dll_path: &Path) -> Result<Self, String> {
        Err(format!(
            "Failed to load ONNX Runtime from {}: dynamic DLL loading is only supported on Windows",
            dll_path.display()
        ))
    }

    unsafe fn from_api_raw(
        api: *const OrtApi,
        #[cfg(windows)] library: LibraryGuard,
    ) -> Result<Self, String> {
        let mut env_ptr: *mut OrtEnv = ptr::null_mut();
        let status = ((*api).create_env)(
            ORT_LOGGING_LEVEL_WARNING,
            c"syki-pii".as_ptr(),
            &mut env_ptr,
        );
        check_status(api, status)
            .map_err(|e| format!("Failed to initialize ONNX Runtime environment: {e}"))?;
        if env_ptr.is_null() {
            return Err(
                "Failed to initialize ONNX Runtime environment: CreateEnv returned null"
                    .to_string(),
            );
        }
        Ok(Self {
            inner: Arc::new(OrtEnvInner {
                api,
                env: env_ptr,
                #[cfg(windows)]
                _library: library,
            }),
        })
    }

    #[cfg(windows)]
    fn from_api(api: *const OrtApi, library: LibraryGuard) -> Result<Self, String> {
        unsafe { Self::from_api_raw(api, library) }
    }
}

#[cfg(test)]
type MockRunLogitsFn =
    Box<dyn FnMut(usize, usize, &[i64], &[i64]) -> Result<(Vec<i64>, Vec<f32>), String> + Send>;

/// Owned ONNX Runtime inference session with cached CPU memory info.
pub struct OrtSession {
    session: *mut OrtSessionHandle,
    cpu_mem_info: OrtMemoryInfoGuard,
    env: OrtEnvironment,
    #[cfg(test)]
    mock_run_logits: Option<MockRunLogitsFn>,
}

// `OrtSession` is exclusively accessed through `&mut self` (guarded by `Mutex` in `pii.rs`).
unsafe impl Send for OrtSession {}

impl Drop for OrtSession {
    fn drop(&mut self) {
        if !self.session.is_null() {
            unsafe {
                ((*self.env.inner.api).release_session)(self.session);
            }
        }
        // `cpu_mem_info` and `env` drop afterwards in field declaration order.
    }
}

impl OrtSession {
    /// Creates an ONNX Runtime session from `model_path` with `intra_threads` intra-op threads.
    pub fn from_file(
        env: &OrtEnvironment,
        model_path: &Path,
        intra_threads: usize,
    ) -> Result<Self, String> {
        let api = env.inner.api;

        let mut opts_ptr: *mut OrtSessionOptions = ptr::null_mut();
        unsafe {
            let status = ((*api).create_session_options)(&mut opts_ptr);
            check_status(api, status).map_err(|e| format!("ORT session builder error: {e}"))?;
        }
        if opts_ptr.is_null() {
            return Err(
                "ORT session builder error: CreateSessionOptions returned null".to_string(),
            );
        }
        let opts = OrtSessionOptionsGuard { api, ptr: opts_ptr };

        let threads_i32 = c_int::try_from(intra_threads.clamp(1, i32::MAX as usize)).unwrap_or(1);
        unsafe {
            let status = ((*api).set_intra_op_num_threads)(opts.ptr, threads_i32);
            check_status(api, status).map_err(|e| format!("ORT thread config error: {e}"))?;
        }

        let model_path_os = encode_model_path(model_path)?;
        let mut session_ptr: *mut OrtSessionHandle = ptr::null_mut();
        unsafe {
            let status = ((*api).create_session)(
                env.inner.env,
                model_path_os.as_ptr(),
                opts.ptr,
                &mut session_ptr,
            );
            check_status(api, status).map_err(|e| format!("Failed to load ONNX model: {e}"))?;
        }
        if session_ptr.is_null() {
            return Err("Failed to load ONNX model: CreateSession returned null".to_string());
        }

        let mut mem_info_ptr: *mut OrtMemoryInfo = ptr::null_mut();
        let mem_status = unsafe {
            ((*api).create_cpu_memory_info)(
                ORT_ALLOCATOR_DEVICE,
                ORT_MEM_TYPE_DEFAULT,
                &mut mem_info_ptr,
            )
        };
        if let Err(e) = unsafe { check_status(api, mem_status) } {
            unsafe {
                ((*api).release_session)(session_ptr);
            }
            return Err(format!("ORT session builder error: {e}"));
        }
        if mem_info_ptr.is_null() {
            unsafe {
                ((*api).release_session)(session_ptr);
            }
            return Err("ORT session builder error: CreateCpuMemoryInfo returned null".to_string());
        }

        Ok(Self {
            session: session_ptr,
            cpu_mem_info: OrtMemoryInfoGuard {
                api,
                ptr: mem_info_ptr,
            },
            env: env.clone(),
            #[cfg(test)]
            mock_run_logits: None,
        })
    }

    #[cfg(test)]
    pub(crate) fn from_mock_handler<F>(handler: F) -> Self
    where
        F: FnMut(usize, usize, &[i64], &[i64]) -> Result<(Vec<i64>, Vec<f32>), String>
            + Send
            + 'static,
    {
        unsafe extern "system" fn noop_get_error_message(_: *const OrtStatus) -> *const c_char {
            c"".as_ptr()
        }
        unsafe extern "system" fn noop_create_env(
            _: c_int,
            _: *const c_char,
            out: *mut *mut OrtEnv,
        ) -> *mut OrtStatus {
            *out = ptr::dangling_mut::<OrtEnv>();
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_create_session(
            _: *const OrtEnv,
            _: *const OrtChar,
            _: *const OrtSessionOptions,
            out: *mut *mut OrtSessionHandle,
        ) -> *mut OrtStatus {
            *out = ptr::null_mut();
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_run(
            _: *mut OrtSessionHandle,
            _: *const OrtRunOptions,
            _: *const *const c_char,
            _: *const *const OrtValue,
            _: usize,
            _: *const *const c_char,
            _: usize,
            _: *mut *mut OrtValue,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_create_session_options(
            _: *mut *mut OrtSessionOptions,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_set_intra_threads(
            _: *mut OrtSessionOptions,
            _: c_int,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_create_tensor(
            _: *const OrtMemoryInfo,
            _: *mut c_void,
            _: usize,
            _: *const i64,
            _: usize,
            _: c_int,
            _: *mut *mut OrtValue,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_is_tensor(
            _: *const OrtValue,
            _: *mut c_int,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_get_mutable_data(
            _: *mut OrtValue,
            _: *mut *mut c_void,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_get_elem_type(
            _: *const OrtTensorTypeAndShapeInfo,
            _: *mut c_int,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_get_dims_count(
            _: *const OrtTensorTypeAndShapeInfo,
            _: *mut usize,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_get_dims(
            _: *const OrtTensorTypeAndShapeInfo,
            _: *mut i64,
            _: usize,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_get_elem_count(
            _: *const OrtTensorTypeAndShapeInfo,
            _: *mut usize,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_get_type_and_shape(
            _: *const OrtValue,
            _: *mut *mut OrtTensorTypeAndShapeInfo,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_create_cpu_mem_info(
            _: c_int,
            _: c_int,
            _: *mut *mut OrtMemoryInfo,
        ) -> *mut OrtStatus {
            ptr::null_mut()
        }
        unsafe extern "system" fn noop_release_env(_: *mut OrtEnv) {}
        unsafe extern "system" fn noop_release_status(_: *mut OrtStatus) {}
        unsafe extern "system" fn noop_release_mem_info(_: *mut OrtMemoryInfo) {}
        unsafe extern "system" fn noop_release_session(_: *mut OrtSessionHandle) {}
        unsafe extern "system" fn noop_release_value(_: *mut OrtValue) {}
        unsafe extern "system" fn noop_release_type_and_shape(_: *mut OrtTensorTypeAndShapeInfo) {}
        unsafe extern "system" fn noop_release_session_options(_: *mut OrtSessionOptions) {}

        struct SyncOrtApi(OrtApi);
        unsafe impl Sync for SyncOrtApi {}

        static NOOP_API: SyncOrtApi = SyncOrtApi(OrtApi {
            _create_status: ptr::null(),
            _get_error_code: ptr::null(),
            get_error_message: noop_get_error_message,
            create_env: noop_create_env,
            _pad_4_6: [ptr::null(); 3],
            create_session: noop_create_session,
            _create_session_from_array: ptr::null(),
            run: noop_run,
            create_session_options: noop_create_session_options,
            _pad_11_23: [ptr::null(); 13],
            set_intra_op_num_threads: noop_set_intra_threads,
            _pad_25_48: [ptr::null(); 24],
            create_tensor_with_data_as_ort_value: noop_create_tensor,
            is_tensor: noop_is_tensor,
            get_tensor_mutable_data: noop_get_mutable_data,
            _pad_52_59: [ptr::null(); 8],
            get_tensor_element_type: noop_get_elem_type,
            get_dimensions_count: noop_get_dims_count,
            get_dimensions: noop_get_dims,
            _get_symbolic_dimensions: ptr::null(),
            get_tensor_shape_element_count: noop_get_elem_count,
            get_tensor_type_and_shape: noop_get_type_and_shape,
            _pad_66_68: [ptr::null(); 3],
            create_cpu_memory_info: noop_create_cpu_mem_info,
            _pad_70_91: [ptr::null(); 22],
            release_env: noop_release_env,
            release_status: noop_release_status,
            release_memory_info: noop_release_mem_info,
            release_session: noop_release_session,
            release_value: noop_release_value,
            _pad_97_98: [ptr::null(); 2],
            release_tensor_type_and_shape_info: noop_release_type_and_shape,
            release_session_options: noop_release_session_options,
        });

        let api_ptr = &NOOP_API.0 as *const OrtApi;
        #[cfg(windows)]
        let env = unsafe {
            OrtEnvironment::from_api_raw(
                api_ptr,
                LibraryGuard {
                    module: windows::Win32::Foundation::HMODULE::default(),
                },
            )
            .expect("mock OrtEnvironment")
        };
        #[cfg(not(windows))]
        let env = unsafe { OrtEnvironment::from_api_raw(api_ptr).expect("mock OrtEnvironment") };

        Self {
            session: ptr::null_mut(),
            cpu_mem_info: OrtMemoryInfoGuard {
                api: api_ptr,
                ptr: ptr::null_mut(),
            },
            env,
            mock_run_logits: Some(Box::new(handler)),
        }
    }

    /// Runs the session with `[batch_size, seq_len]` `i64` tensors named `input_ids` and
    /// `attention_mask`, returning the `f32` `logits` tensor `(shape, data)`.
    pub fn run_logits(
        &mut self,
        batch_size: usize,
        seq_len: usize,
        input_ids: &[i64],
        attention_mask: &[i64],
    ) -> Result<(Vec<i64>, Vec<f32>), String> {
        #[cfg(test)]
        if let Some(ref mut mock_fn) = self.mock_run_logits {
            return mock_fn(batch_size, seq_len, input_ids, attention_mask);
        }

        let expected_len = batch_size
            .checked_mul(seq_len)
            .ok_or_else(|| "Tensor input_ids error: shape overflow".to_string())?;
        if input_ids.len() != expected_len {
            return Err(format!(
                "Tensor input_ids error: length {} does not match shape [{batch_size}, {seq_len}]",
                input_ids.len()
            ));
        }
        if attention_mask.len() != expected_len {
            return Err(format!(
                "Tensor attention_mask error: length {} does not match shape [{batch_size}, {seq_len}]",
                attention_mask.len()
            ));
        }

        let api = self.env.inner.api;
        let shape = [batch_size as i64, seq_len as i64];

        let ids_val = unsafe {
            let mut ptr: *mut OrtValue = ptr::null_mut();
            let status = ((*api).create_tensor_with_data_as_ort_value)(
                self.cpu_mem_info.ptr,
                input_ids.as_ptr() as *mut c_void,
                std::mem::size_of_val(input_ids),
                shape.as_ptr(),
                shape.len(),
                ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64,
                &mut ptr,
            );
            check_status(api, status).map_err(|e| format!("Tensor input_ids error: {e}"))?;
            if ptr.is_null() {
                return Err(
                    "Tensor input_ids error: CreateTensorWithDataAsOrtValue returned null"
                        .to_string(),
                );
            }
            OrtValueGuard { api, ptr }
        };

        let mask_val = unsafe {
            let mut ptr: *mut OrtValue = ptr::null_mut();
            let status = ((*api).create_tensor_with_data_as_ort_value)(
                self.cpu_mem_info.ptr,
                attention_mask.as_ptr() as *mut c_void,
                std::mem::size_of_val(attention_mask),
                shape.as_ptr(),
                shape.len(),
                ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64,
                &mut ptr,
            );
            check_status(api, status).map_err(|e| format!("Tensor attention_mask error: {e}"))?;
            if ptr.is_null() {
                return Err(
                    "Tensor attention_mask error: CreateTensorWithDataAsOrtValue returned null"
                        .to_string(),
                );
            }
            OrtValueGuard { api, ptr }
        };

        let input_names = [c"input_ids".as_ptr(), c"attention_mask".as_ptr()];
        let inputs = [
            ids_val.ptr as *const OrtValue,
            mask_val.ptr as *const OrtValue,
        ];
        let output_names = [c"logits".as_ptr()];
        let mut output_ptr: *mut OrtValue = ptr::null_mut();

        let run_status = unsafe {
            ((*api).run)(
                self.session,
                ptr::null(),
                input_names.as_ptr(),
                inputs.as_ptr(),
                inputs.len(),
                output_names.as_ptr(),
                output_names.len(),
                &mut output_ptr,
            )
        };
        // Wrap output_ptr immediately so it is released even if check_status or validation fails.
        let output_val = OrtValueGuard {
            api,
            ptr: output_ptr,
        };
        unsafe {
            check_status(api, run_status).map_err(|e| format!("ORT inference failed: {e}"))?;
        }
        if output_val.ptr.is_null() {
            return Err("Failed to extract logits: output tensor is null".to_string());
        }

        let mut is_tensor: c_int = 0;
        unsafe {
            let status = ((*api).is_tensor)(output_val.ptr, &mut is_tensor);
            check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
        }
        if is_tensor == 0 {
            return Err("Failed to extract logits: output is not a tensor".to_string());
        }

        let info = unsafe {
            let mut info_ptr: *mut OrtTensorTypeAndShapeInfo = ptr::null_mut();
            let status = ((*api).get_tensor_type_and_shape)(output_val.ptr, &mut info_ptr);
            check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
            if info_ptr.is_null() {
                return Err(
                    "Failed to extract logits: GetTensorTypeAndShape returned null".to_string(),
                );
            }
            OrtTensorTypeAndShapeInfoGuard { api, ptr: info_ptr }
        };

        let mut elem_type: c_int = 0;
        unsafe {
            let status = ((*api).get_tensor_element_type)(info.ptr, &mut elem_type);
            check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
        }
        if elem_type != ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT {
            return Err(format!(
                "Failed to extract logits: unexpected element type {elem_type} (expected float32)"
            ));
        }

        let mut dims_count: usize = 0;
        unsafe {
            let status = ((*api).get_dimensions_count)(info.ptr, &mut dims_count);
            check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
        }
        let mut dims = vec![0i64; dims_count];
        if dims_count > 0 {
            unsafe {
                let status = ((*api).get_dimensions)(info.ptr, dims.as_mut_ptr(), dims_count);
                check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
            }
        }

        let mut elem_count: usize = 0;
        unsafe {
            let status = ((*api).get_tensor_shape_element_count)(info.ptr, &mut elem_count);
            check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
        }

        let data = if elem_count == 0 {
            Vec::new()
        } else {
            let mut data_ptr: *mut c_void = ptr::null_mut();
            unsafe {
                let status = ((*api).get_tensor_mutable_data)(output_val.ptr, &mut data_ptr);
                check_status(api, status).map_err(|e| format!("Failed to extract logits: {e}"))?;
            }
            if data_ptr.is_null() {
                return Err("Failed to extract logits: tensor data pointer is null".to_string());
            }
            unsafe { std::slice::from_raw_parts(data_ptr as *const f32, elem_count).to_vec() }
        };

        Ok((dims, data))
    }
}

#[cfg(windows)]
fn encode_model_path(path: &Path) -> Result<Vec<u16>, String> {
    use std::os::windows::ffi::OsStrExt;
    Ok(path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect())
}

#[cfg(not(windows))]
fn encode_model_path(path: &Path) -> Result<Vec<c_char>, String> {
    use std::ffi::CString;
    let s = path
        .to_str()
        .ok_or_else(|| "Failed to load ONNX model: non-UTF8 path".to_string())?;
    let cstr = CString::new(s)
        .map_err(|_| "Failed to load ONNX model: path contains interior NUL".to_string())?;
    Ok(cstr
        .into_bytes_with_nul()
        .into_iter()
        .map(|b| b as c_char)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};

    #[test]
    fn test_ort_api_vtable_offsets() {
        let ptr_size = std::mem::size_of::<*const c_void>();
        assert_eq!(
            std::mem::offset_of!(OrtApi, get_error_message),
            2 * ptr_size
        );
        assert_eq!(std::mem::offset_of!(OrtApi, create_env), 3 * ptr_size);
        assert_eq!(std::mem::offset_of!(OrtApi, create_session), 7 * ptr_size);
        assert_eq!(std::mem::offset_of!(OrtApi, run), 9 * ptr_size);
        assert_eq!(
            std::mem::offset_of!(OrtApi, create_session_options),
            10 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, set_intra_op_num_threads),
            24 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, create_tensor_with_data_as_ort_value),
            49 * ptr_size
        );
        assert_eq!(std::mem::offset_of!(OrtApi, is_tensor), 50 * ptr_size);
        assert_eq!(
            std::mem::offset_of!(OrtApi, get_tensor_mutable_data),
            51 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, get_tensor_element_type),
            60 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, get_dimensions_count),
            61 * ptr_size
        );
        assert_eq!(std::mem::offset_of!(OrtApi, get_dimensions), 62 * ptr_size);
        assert_eq!(
            std::mem::offset_of!(OrtApi, get_tensor_shape_element_count),
            64 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, get_tensor_type_and_shape),
            65 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, create_cpu_memory_info),
            69 * ptr_size
        );
        assert_eq!(std::mem::offset_of!(OrtApi, release_env), 92 * ptr_size);
        assert_eq!(std::mem::offset_of!(OrtApi, release_status), 93 * ptr_size);
        assert_eq!(
            std::mem::offset_of!(OrtApi, release_memory_info),
            94 * ptr_size
        );
        assert_eq!(std::mem::offset_of!(OrtApi, release_session), 95 * ptr_size);
        assert_eq!(std::mem::offset_of!(OrtApi, release_value), 96 * ptr_size);
        assert_eq!(
            std::mem::offset_of!(OrtApi, release_tensor_type_and_shape_info),
            99 * ptr_size
        );
        assert_eq!(
            std::mem::offset_of!(OrtApi, release_session_options),
            100 * ptr_size
        );
        assert_eq!(std::mem::size_of::<OrtApi>(), 101 * ptr_size);
    }

    // --- Fake ORT vtable to verify deterministic RAII handle release on success & error paths ---

    static LIVE_STATUS: AtomicIsize = AtomicIsize::new(0);
    static LIVE_ENV: AtomicIsize = AtomicIsize::new(0);
    static LIVE_OPTS: AtomicIsize = AtomicIsize::new(0);
    static LIVE_SESSION: AtomicIsize = AtomicIsize::new(0);
    static LIVE_MEMINFO: AtomicIsize = AtomicIsize::new(0);
    static LIVE_VALUE: AtomicIsize = AtomicIsize::new(0);
    static LIVE_TYPEINFO: AtomicIsize = AtomicIsize::new(0);
    static FAIL_MODE: AtomicUsize = AtomicUsize::new(0);
    static MOCK_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    // Fail modes:
    // 0 = success, 1 = fail CreateSession, 2 = fail Run, 3 = wrong elem type
    static mut FAKE_LOGITS: [f32; 18] = [
        0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9,
    ];

    fn alloc_status(msg: &'static CStr) -> *mut OrtStatus {
        LIVE_STATUS.fetch_add(1, Ordering::SeqCst);
        Box::into_raw(Box::new(msg.as_ptr())) as *mut OrtStatus
    }

    unsafe extern "system" fn mock_get_error_message(status: *const OrtStatus) -> *const c_char {
        *(status as *const *const c_char)
    }

    unsafe extern "system" fn mock_release_status(status: *mut OrtStatus) {
        LIVE_STATUS.fetch_sub(1, Ordering::SeqCst);
        let _ = Box::from_raw(status as *mut *const c_char);
    }

    unsafe extern "system" fn mock_create_env(
        _: c_int,
        _: *const c_char,
        out: *mut *mut OrtEnv,
    ) -> *mut OrtStatus {
        LIVE_ENV.fetch_add(1, Ordering::SeqCst);
        *out = 0x1001 as *mut OrtEnv;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_release_env(_: *mut OrtEnv) {
        LIVE_ENV.fetch_sub(1, Ordering::SeqCst);
    }

    unsafe extern "system" fn mock_create_session_options(
        out: *mut *mut OrtSessionOptions,
    ) -> *mut OrtStatus {
        LIVE_OPTS.fetch_add(1, Ordering::SeqCst);
        *out = 0x2002 as *mut OrtSessionOptions;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_release_session_options(_: *mut OrtSessionOptions) {
        LIVE_OPTS.fetch_sub(1, Ordering::SeqCst);
    }

    unsafe extern "system" fn mock_set_intra_threads(
        _: *mut OrtSessionOptions,
        _: c_int,
    ) -> *mut OrtStatus {
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_create_session(
        _: *const OrtEnv,
        _: *const OrtChar,
        _: *const OrtSessionOptions,
        out: *mut *mut OrtSessionHandle,
    ) -> *mut OrtStatus {
        if FAIL_MODE.load(Ordering::SeqCst) == 1 {
            return alloc_status(c"corrupted protobuf model");
        }
        LIVE_SESSION.fetch_add(1, Ordering::SeqCst);
        *out = 0x3003 as *mut OrtSessionHandle;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_release_session(_: *mut OrtSessionHandle) {
        LIVE_SESSION.fetch_sub(1, Ordering::SeqCst);
    }

    unsafe extern "system" fn mock_create_cpu_mem_info(
        _: c_int,
        _: c_int,
        out: *mut *mut OrtMemoryInfo,
    ) -> *mut OrtStatus {
        LIVE_MEMINFO.fetch_add(1, Ordering::SeqCst);
        *out = 0x4004 as *mut OrtMemoryInfo;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_release_mem_info(_: *mut OrtMemoryInfo) {
        LIVE_MEMINFO.fetch_sub(1, Ordering::SeqCst);
    }

    unsafe extern "system" fn mock_create_tensor(
        _: *const OrtMemoryInfo,
        _: *mut c_void,
        _: usize,
        _: *const i64,
        _: usize,
        _: c_int,
        out: *mut *mut OrtValue,
    ) -> *mut OrtStatus {
        LIVE_VALUE.fetch_add(1, Ordering::SeqCst);
        *out = 0x5005 as *mut OrtValue;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_release_value(_: *mut OrtValue) {
        LIVE_VALUE.fetch_sub(1, Ordering::SeqCst);
    }

    unsafe extern "system" fn mock_run(
        _: *mut OrtSessionHandle,
        _: *const OrtRunOptions,
        _: *const *const c_char,
        _: *const *const OrtValue,
        _: usize,
        _: *const *const c_char,
        _: usize,
        outputs: *mut *mut OrtValue,
    ) -> *mut OrtStatus {
        if FAIL_MODE.load(Ordering::SeqCst) == 2 {
            return alloc_status(c"synthetic runtime error");
        }
        LIVE_VALUE.fetch_add(1, Ordering::SeqCst);
        *outputs = 0x6006 as *mut OrtValue;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_is_tensor(
        _: *const OrtValue,
        out: *mut c_int,
    ) -> *mut OrtStatus {
        *out = 1;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_get_type_and_shape(
        _: *const OrtValue,
        out: *mut *mut OrtTensorTypeAndShapeInfo,
    ) -> *mut OrtStatus {
        LIVE_TYPEINFO.fetch_add(1, Ordering::SeqCst);
        *out = 0x7007 as *mut OrtTensorTypeAndShapeInfo;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_release_type_and_shape(_: *mut OrtTensorTypeAndShapeInfo) {
        LIVE_TYPEINFO.fetch_sub(1, Ordering::SeqCst);
    }

    unsafe extern "system" fn mock_get_elem_type(
        _: *const OrtTensorTypeAndShapeInfo,
        out: *mut c_int,
    ) -> *mut OrtStatus {
        *out = if FAIL_MODE.load(Ordering::SeqCst) == 3 {
            ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64
        } else {
            ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
        };
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_get_dims_count(
        _: *const OrtTensorTypeAndShapeInfo,
        out: *mut usize,
    ) -> *mut OrtStatus {
        *out = 3;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_get_dims(
        _: *const OrtTensorTypeAndShapeInfo,
        dim_values: *mut i64,
        dim_values_length: usize,
    ) -> *mut OrtStatus {
        let dst = std::slice::from_raw_parts_mut(dim_values, dim_values_length);
        dst.copy_from_slice(&[1, 2, 9]);
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_get_elem_count(
        _: *const OrtTensorTypeAndShapeInfo,
        out: *mut usize,
    ) -> *mut OrtStatus {
        *out = 18;
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_get_mutable_data(
        _: *mut OrtValue,
        out: *mut *mut c_void,
    ) -> *mut OrtStatus {
        *out = ptr::addr_of_mut!(FAKE_LOGITS) as *mut c_void;
        ptr::null_mut()
    }

    fn mock_api() -> OrtApi {
        OrtApi {
            _create_status: ptr::null(),
            _get_error_code: ptr::null(),
            get_error_message: mock_get_error_message,
            create_env: mock_create_env,
            _pad_4_6: [ptr::null(); 3],
            create_session: mock_create_session,
            _create_session_from_array: ptr::null(),
            run: mock_run,
            create_session_options: mock_create_session_options,
            _pad_11_23: [ptr::null(); 13],
            set_intra_op_num_threads: mock_set_intra_threads,
            _pad_25_48: [ptr::null(); 24],
            create_tensor_with_data_as_ort_value: mock_create_tensor,
            is_tensor: mock_is_tensor,
            get_tensor_mutable_data: mock_get_mutable_data,
            _pad_52_59: [ptr::null(); 8],
            get_tensor_element_type: mock_get_elem_type,
            get_dimensions_count: mock_get_dims_count,
            get_dimensions: mock_get_dims,
            _get_symbolic_dimensions: ptr::null(),
            get_tensor_shape_element_count: mock_get_elem_count,
            get_tensor_type_and_shape: mock_get_type_and_shape,
            _pad_66_68: [ptr::null(); 3],
            create_cpu_memory_info: mock_create_cpu_mem_info,
            _pad_70_91: [ptr::null(); 22],
            release_env: mock_release_env,
            release_status: mock_release_status,
            release_memory_info: mock_release_mem_info,
            release_session: mock_release_session,
            release_value: mock_release_value,
            _pad_97_98: [ptr::null(); 2],
            release_tensor_type_and_shape_info: mock_release_type_and_shape,
            release_session_options: mock_release_session_options,
        }
    }

    fn assert_zero_leaked_handles() {
        assert_eq!(LIVE_STATUS.load(Ordering::SeqCst), 0, "leaked OrtStatus");
        assert_eq!(LIVE_ENV.load(Ordering::SeqCst), 0, "leaked OrtEnv");
        assert_eq!(
            LIVE_OPTS.load(Ordering::SeqCst),
            0,
            "leaked OrtSessionOptions"
        );
        assert_eq!(LIVE_SESSION.load(Ordering::SeqCst), 0, "leaked OrtSession");
        assert_eq!(
            LIVE_MEMINFO.load(Ordering::SeqCst),
            0,
            "leaked OrtMemoryInfo"
        );
        assert_eq!(LIVE_VALUE.load(Ordering::SeqCst), 0, "leaked OrtValue");
        assert_eq!(
            LIVE_TYPEINFO.load(Ordering::SeqCst),
            0,
            "leaked OrtTensorTypeAndShapeInfo"
        );
    }

    fn new_mock_env(api: &OrtApi) -> OrtEnvironment {
        #[cfg(windows)]
        let env = unsafe {
            OrtEnvironment::from_api_raw(
                api as *const OrtApi,
                LibraryGuard {
                    module: windows::Win32::Foundation::HMODULE::default(),
                },
            )
            .unwrap()
        };
        #[cfg(not(windows))]
        let env = unsafe { OrtEnvironment::from_api_raw(api as *const OrtApi).unwrap() };
        env
    }

    #[test]
    fn test_raii_releases_all_handles_on_success_and_error_paths() {
        let _guard = MOCK_LOCK.lock().unwrap();
        let api = mock_api();

        // 1. Success path
        FAIL_MODE.store(0, Ordering::SeqCst);
        {
            let env = new_mock_env(&api);
            let mut session = OrtSession::from_file(&env, Path::new("model.onnx"), 4).unwrap();
            let (shape, data) = session.run_logits(1, 2, &[1, 2], &[1, 1]).unwrap();
            assert_eq!(shape, vec![1, 2, 9]);
            assert_eq!(data.len(), 18);
            assert!((data[0] - 0.1).abs() < 1e-6);
        }
        assert_zero_leaked_handles();

        // 2. CreateSession failure releases OrtStatus + OrtSessionOptions + OrtEnv
        FAIL_MODE.store(1, Ordering::SeqCst);
        {
            let env = new_mock_env(&api);
            let err = match OrtSession::from_file(&env, Path::new("bad.onnx"), 4) {
                Ok(_) => panic!("expected CreateSession error"),
                Err(e) => e,
            };
            assert!(err.contains("Failed to load ONNX model"));
            assert!(err.contains("corrupted protobuf model"));
        }
        assert_zero_leaked_handles();

        // 3. Run failure releases OrtStatus + input OrtValues + session + env
        FAIL_MODE.store(0, Ordering::SeqCst);
        {
            let env = new_mock_env(&api);
            let mut session = OrtSession::from_file(&env, Path::new("model.onnx"), 2).unwrap();
            FAIL_MODE.store(2, Ordering::SeqCst);
            let err = session.run_logits(1, 2, &[1, 2], &[1, 1]).unwrap_err();
            assert!(err.contains("ORT inference failed"));
            assert!(err.contains("synthetic runtime error"));
        }
        assert_zero_leaked_handles();

        // 4. Wrong output element type releases OrtTensorTypeAndShapeInfo + output/input OrtValues
        FAIL_MODE.store(0, Ordering::SeqCst);
        {
            let env = new_mock_env(&api);
            let mut session = OrtSession::from_file(&env, Path::new("model.onnx"), 2).unwrap();
            FAIL_MODE.store(3, Ordering::SeqCst);
            let err = session.run_logits(1, 2, &[1, 2], &[1, 1]).unwrap_err();
            assert!(err.contains("unexpected element type"));
        }
        assert_zero_leaked_handles();
    }

    #[test]
    fn test_missing_dll_returns_ort_load_failed_error() {
        let err = match OrtEnvironment::from_dll(Path::new("nonexistent_onnxruntime_12345.dll")) {
            Ok(_) => panic!("expected missing DLL to fail"),
            Err(e) => e,
        };
        assert!(
            err.contains("Failed to load ONNX Runtime"),
            "unexpected error: {err}"
        );
    }
}
