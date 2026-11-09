//! The `--policy-file` option, with the real binary. A policy file that
//! cannot be read or has a mistake stops startup: tool-permit must not run
//! with rules that the owner did not mean.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

fn tool_permit(data: &Path, policy_file: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tool-permit"));
    command
        .args(["--hook-addr", "127.0.0.1:0", "--http-addr", "127.0.0.1:0"])
        .arg("--policy-file")
        .arg(policy_file)
        .env("TOOL_PERMIT_OWNER_TOKEN", "test-owner-token-0123456789")
        .env("TOOL_PERMIT_DATA_DIR", data)
        .env("NO_COLOR", "1") // No escape codes in the log.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// Kills the child process when the test ends, also if it fails.
struct KillOnDrop(Child);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_policy_file_with_a_mistake_stops_startup() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("policy.toml");
    for (what, text) in [
        ("an unknown outcome", "[defaults]\nping = \"maybe\""),
        ("an unknown section", "[default]\nping = \"allow\""),
        ("a syntax error", "[defaults\nping = \"allow\""),
    ] {
        std::fs::write(&file, text).unwrap();
        let output = tool_permit(dir.path(), &file).output().unwrap();
        assert!(!output.status.success(), "{what}: tool-permit started");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("policy.toml"), "{what}: {stderr}");
    }
}

#[test]
fn a_missing_policy_file_stops_startup() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nothing.toml");
    let output = tool_permit(dir.path(), &missing).output().unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("cannot read the policy file"), "{stderr}");
}

#[test]
fn a_good_policy_file_is_loaded() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("policy.toml");
    std::fs::write(
        &file,
        "[defaults]\n\"tasks/get\" = \"ask\"\n[agents.a]\n\"ping\" = \"deny\"\n",
    )
    .unwrap();
    let mut child = tool_permit(dir.path(), &file).spawn().unwrap();
    let stdout = child.stdout.take().unwrap();
    let _guard = KillOnDrop(child);

    // Read the log in a thread, so that the test can stop waiting.
    let (lines, received) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if lines.send(line).is_err() {
                return;
            }
        }
    });
    loop {
        let line = received
            .recv_timeout(Duration::from_secs(20))
            .expect("tool-permit did not report that it is ready");
        if line.contains("tool-permit is ready") {
            assert!(line.contains("policy_rules=2"), "{line}");
            return;
        }
    }
}
