fn main() -> Result<(), Box<dyn std::error::Error>> {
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
