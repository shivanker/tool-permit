//! Serves the web app from `web/dist`.
//!
//! A release build embeds the files in the binary. A debug build reads them
//! from disk, so `npm run build` in `web/` is enough to see a change.

use axum::Json;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use rust_embed::{Embed, EmbeddedFile};
use serde_json::json;

#[derive(Embed)]
#[folder = "../../web/dist"]
// Build the core without the web app, for example for the Rust tests.
#[allow_missing = true]
struct Assets;

const NOT_BUILT: &str = "The web app is not built. Run `npm ci && npm run build` in web/, then build tool-permit again.";

/// Serves a file of the web app. Paths without a file extension are app
/// routes (for example `/requests/3`), so they get `index.html`.
pub async fn serve_app(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path == "api" || path.starts_with("api/") {
        let error = json!({ "error": "No such API route." });
        return (StatusCode::NOT_FOUND, Json(error)).into_response();
    }
    if let Some(file) = Assets::get(path).filter(|_| !path.is_empty()) {
        return file_response(path, file);
    }
    if !is_app_route(path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match Assets::get("index.html") {
        Some(index) => file_response("index.html", index),
        None => (StatusCode::NOT_FOUND, NOT_BUILT).into_response(),
    }
}

fn is_app_route(path: &str) -> bool {
    let last = path.rsplit('/').next().unwrap_or_default();
    !last.contains('.')
}

fn file_response(path: &str, file: EmbeddedFile) -> Response {
    // Vite puts a content hash in each file name under assets/, so those
    // files never change. Check the others on each load.
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    let headers = [
        (CONTENT_TYPE, file.metadata.mimetype().to_owned()),
        (CACHE_CONTROL, cache.to_owned()),
    ];
    (headers, file.data).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_without_an_extension_are_app_routes() {
        assert!(is_app_route(""));
        assert!(is_app_route("requests/3"));
        assert!(is_app_route("history"));
        assert!(!is_app_route("favicon.svg"));
        assert!(!is_app_route("assets/index-abc123.js"));
    }

    #[tokio::test]
    async fn unknown_api_routes_are_not_found() {
        let response = serve_app(Uri::from_static("/api/nothing")).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = serve_app(Uri::from_static("/missing.js")).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
