const COMCTL32_V6_MANIFEST: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>
"#;

fn main() {
    println!("cargo:rerun-if-changed=../../app.ico");
    let mut res = winresource::WindowsResource::new();
    res.set_icon("../../app.ico");
    res.set_manifest(COMCTL32_V6_MANIFEST);
    if let Err(err) = res.compile() {
        panic!("failed to compile Windows icon and manifest resource: {err}");
    }
}
