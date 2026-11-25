# syntax=docker/dockerfile:1
#
# One image with two programs:
# - tool-permit (the entrypoint): the approval service, with the web app
#   embedded;
# - demo-mail: an MCP server with a fake mailbox, for trying tool-permit.
#
# Build: docker build -t tool-permit .

FROM node:24-trixie-slim AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM rust:1.98-slim-trixie AS core
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
# tool-permit checks a deployment's gateway config against this one, which
# the build puts in the binary.
COPY deploy/agentgateway/config.yaml deploy/agentgateway/config.yaml
# A release build embeds web/dist in the binary.
COPY --from=web /src/web/dist web/dist
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked --bin tool-permit --bin demo-mail \
    && mkdir -p /out/data \
    && cp target/release/tool-permit target/release/demo-mail /out/

# glibc and libgcc only, and no shell. The default user is nonroot (65532).
FROM gcr.io/distroless/cc-debian13:nonroot
LABEL org.opencontainers.image.source="https://github.com/shivanker/tool-permit" \
      org.opencontainers.image.description="Approve your AI agents' tool calls from your phone" \
      org.opencontainers.image.licenses="MIT"
COPY --from=core /out/tool-permit /out/demo-mail /usr/local/bin/
# The request history. Mount a volume here; a new volume copies the owner.
COPY --from=core --chown=65532:65532 /out/data /data
ENV TOOL_PERMIT_HTTP_ADDR=0.0.0.0:7300 \
    TOOL_PERMIT_HOOK_ADDR=0.0.0.0:7301 \
    TOOL_PERMIT_DATA_DIR=/data \
    DEMO_MAIL_ADDR=0.0.0.0:7302
# 7300: the approval app and API. 7301: the agentgateway hook (gRPC).
# 7302: demo-mail.
EXPOSE 7300 7301 7302
ENTRYPOINT ["/usr/local/bin/tool-permit"]
