fn main() {
    #[cfg(target_os = "windows")]
    {
        println!("cargo:rerun-if-changed=../../app.ico");
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../../app.ico");
        if let Err(err) = res.compile() {
            panic!("failed to compile Windows icon resource: {err}");
        }

        if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
            && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
        {
            println!("cargo:rustc-link-lib=delayimp");
            println!("cargo:rustc-link-arg=/DELAYLOAD:bcryptprimitives.dll");
        }
    }
}
