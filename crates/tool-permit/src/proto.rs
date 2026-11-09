//! Code generated from agentgateway's protocol files (see `proto/agentgateway`).

// `ext_mcp.proto`: the hook. See [`crate::hook`].
tonic::include_proto!("agentgateway.dev.ext_mcp");

/// Envoy's external authorization protocol, which agentgateway's `extAuthz`
/// policy speaks. See [`crate::gate`]. The modules follow the proto packages,
/// because the generated code refers to its neighbours by those paths.
pub mod envoy {
    pub mod service {
        pub mod auth {
            pub mod v3 {
                tonic::include_proto!("envoy.service.auth.v3");
            }
        }
        pub mod common {
            pub mod v3 {
                tonic::include_proto!("envoy.service.common.v3");
            }
        }
    }
}
