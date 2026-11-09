# agentgateway protocols

agentgateway v1.6.0 speaks two gRPC protocols to tool-permit. These files are unchanged copies from
[`crates/protos/proto`](https://github.com/agentgateway/agentgateway/tree/v1.6.0/crates/protos/proto)
of that release:

- `ext_mcp.proto`: the hook (`mcpGuardrails`), which sees `tools/call`, `resources/read` and `prompts/get`.
- `ext_authz.proto` and `shared_envoy.proto`: Envoy's external authorization protocol (`extAuthz`), which sees every HTTP request. `ext_authz.proto` imports `shared_envoy.proto`.

agentgateway licenses them under the Apache License 2.0; a copy of that license is in [LICENSE](LICENSE).

When you upgrade agentgateway, copy the new files here without changes, and update the version in this README and in `scripts/fetch-agentgateway.sh`. Check that the method and field lists in `src/policy.rs` and `src/gate.rs` still match what the new version accepts.
