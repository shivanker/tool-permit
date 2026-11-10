//! Tests of `scripts/new-deployment.sh`, which creates a deployment on the
//! gateway host. It writes the owner token and the agent keys, so a mistake
//! in it can leak a secret or give agents the wrong names.

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;
use sha2::{Digest, Sha256};

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Runs the script for a deployment in `dir`, with these agents.
fn new_deployment(dir: &Path, agents: &[&str]) -> Output {
    Command::new("bash")
        .arg(repo().join("scripts/new-deployment.sh"))
        .arg(dir)
        .args(agents)
        // The optional settings of the script, unset.
        .env_remove("TOOL_PERMIT_IMAGE")
        .env_remove("TOOL_PERMIT_HTTP_PORT")
        .env_remove("TOOL_PERMIT_GATEWAY_PORT")
        .env_remove("TOOL_PERMIT_MAX_WAIT")
        .output()
        .unwrap()
}

fn mode(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

/// The `NAME=value` lines of an env file.
fn env_file(path: &Path) -> HashMap<String, String> {
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
}

fn yaml(path: &Path) -> Value {
    serde_yaml_ng::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn a_new_deployment_has_private_secrets_and_a_key_for_each_agent() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("deploy");
    // `123` and `true` are names that YAML would read as other things
    // without quotes.
    let agents = ["claude-code", "123", "true"];
    let output = new_deployment(&dir, &agents);
    assert!(output.status.success(), "{output:?}");

    // The secrets are readable by the owner only.
    assert_eq!(mode(&dir.join(".env")), 0o600);
    assert_eq!(mode(&dir.join("secrets.env")), 0o600);
    let secrets = env_file(&dir.join("secrets.env"));
    let owner_token = &secrets["TOOL_PERMIT_OWNER_TOKEN"];
    assert_eq!(owner_token.len(), 64);
    assert_eq!(
        &env_file(&dir.join(".env"))["TOOL_PERMIT_OWNER_TOKEN"],
        owner_token
    );

    // The gateway config has a hash of each agent's key, and the agent's
    // name as text.
    let config_path = dir.join("agentgateway/config.yaml");
    let config_text = std::fs::read_to_string(&config_path).unwrap();
    let config = yaml(&config_path);
    let keys = config["mcp"]["policies"]["apiKey"]["keys"]
        .as_array()
        .unwrap();
    assert_eq!(keys.len(), agents.len());
    for (agent, entry) in agents.iter().zip(keys) {
        assert_eq!(entry["metadata"]["agent"], Value::String((*agent).into()));
        let variable = format!("AGENT_KEY_{}", agent.to_uppercase().replace('-', "_"));
        let key = &secrets[&variable];
        assert!(key.starts_with("tp_"), "{key}");
        let hash = format!("sha256:{}", hex::encode(Sha256::digest(key)));
        assert_eq!(entry["keyHash"], Value::String(hash));
        assert!(
            !config_text.contains(key.as_str()),
            "a plain key in the config"
        );
    }
    assert!(!config_text.contains(owner_token.as_str()));

    // Apart from the keys, the config is the shipped one.
    let mut shipped = yaml(&repo().join("deploy/agentgateway/config.yaml"));
    let mut written = config.clone();
    for config in [&mut shipped, &mut written] {
        let api_key = config["mcp"]["policies"]["apiKey"].as_object_mut().unwrap();
        api_key.remove("keys");
    }
    assert_eq!(written, shipped);

    // The other files are copies, readable by the containers.
    for file in ["compose.yaml", "policy.toml"] {
        let copy = std::fs::read(dir.join(file)).unwrap();
        assert_eq!(
            copy,
            std::fs::read(repo().join("deploy").join(file)).unwrap()
        );
        assert_eq!(mode(&dir.join(file)), 0o644);
    }
    assert_eq!(mode(&config_path), 0o644);
}

#[test]
fn bad_or_repeated_agent_names_and_an_existing_deployment_are_refused() {
    let temp = tempfile::tempdir().unwrap();
    for agents in [
        vec!["Claude"],
        vec!["claude_code"],
        vec!["-x"],
        vec!["a b"],
        vec!["codex", "codex"],
    ] {
        let dir = temp.path().join("refused");
        let output = new_deployment(&dir, &agents);
        assert!(!output.status.success(), "{agents:?}");
        assert!(!dir.join("secrets.env").exists(), "{agents:?}");
    }

    let dir = temp.path().join("deploy");
    assert!(new_deployment(&dir, &["codex"]).status.success());
    let before = std::fs::read(dir.join("secrets.env")).unwrap();
    let again = new_deployment(&dir, &["codex"]);
    assert!(!again.status.success());
    assert_eq!(std::fs::read(dir.join("secrets.env")).unwrap(), before);
}
