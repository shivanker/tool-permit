fn main() -> Result<(), Box<dyn std::error::Error>> {
    // `sqlx::migrate!` embeds the migrations at compile time. Without this,
    // Cargo does not notice a new migration file.
    println!("cargo:rerun-if-changed=migrations");

    // Use the protoc from protoc-bin-vendored, so the build needs no system protoc.
    let mut config = tonic_prost_build::Config::new();
    config.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);

    let include = protoc_bin_vendored::include_path()?; // google/protobuf/*.proto
    tonic_prost_build::configure()
        .build_client(false)
        .compile_with_config(
            config,
            &[
                "proto/agentgateway/ext_mcp.proto".into(),
                "proto/agentgateway/ext_authz.proto".into(),
            ],
            &["proto/agentgateway".into(), include],
        )?;
    Ok(())
}
