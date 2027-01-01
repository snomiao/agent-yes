//! User-local account metadata. Codex alone reads and manages credentials.
use crate::config::CliConfig;
use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Deserialize, PartialEq)]
enum Kind {
    #[serde(rename = "chatgpt")]
    ChatGpt,
    #[serde(rename = "apiKey")]
    ApiKey,
}

#[derive(Deserialize)]
pub struct Profile {
    kind: Kind,
    pub alias: String,
    pub home: String,
    #[serde(default)]
    email: String,
    #[serde(default, rename = "userId")]
    user_id: String,
}

#[derive(Default, Deserialize)]
struct Registry {
    selected: Option<String>,
    profiles: Vec<Profile>,
}

fn resolve(mut registry: Registry, query: Option<&str>) -> Result<Option<Profile>> {
    let selected = registry.selected.as_deref();
    if query.is_none() && selected.is_none() {
        return Ok(None);
    }
    if let Some(q) = query {
        let q = q.trim().to_ascii_lowercase();
        ensure!(!q.is_empty(), "Empty Codex profile selector");
        registry.profiles.retain(|a| {
            a.alias.to_ascii_lowercase().contains(&q) || a.email.to_ascii_lowercase().contains(&q)
        });
    } else {
        // A saved choice is an exact alias, never a new fuzzy search.
        registry
            .profiles
            .retain(|a| Some(a.alias.as_str()) == selected);
    }
    match registry.profiles.len() {
        0 => bail!("No matching Codex profile. Run ay auth profiles codex list"),
        1 => Ok(registry.profiles.pop()),
        _ => bail!("Ambiguous Codex profile. Use a more specific email or alias"),
    }
}

async fn verify(account: &Profile) -> Result<()> {
    let cmd = agent_yes::own_env::own_env(std::process::Command::new("codex"));
    let mut child = tokio::process::Command::from(cmd)
        .args(["app-server", "--listen", "stdio://"])
        .current_dir(&account.home)
        .env("CODEX_HOME", &account.home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Cannot start Codex profile check")?;
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let input = child.stdin.as_mut().unwrap();
    for (id, request) in [
        (1, r#"{"id":1,"method":"initialize","params":{"clientInfo":{"name":"agent-yes","version":"1"}}}"#),
        (2, "{\"method\":\"initialized\",\"params\":{}}\n{\"id\":2,\"method\":\"account/read\",\"params\":{\"refreshToken\":false}}"),
    ] {
        input.write_all(request.as_bytes()).await?;
        input.write_all(b"\n").await?;
        loop {
            let line = output.next_line().await?.context("Codex profile check disconnected")?;
            let msg: serde_json::Value = serde_json::from_str(&line)?;
            if msg["id"] != id { continue; }
            let result = &msg["result"];
            ensure!(!result.is_null(), "Codex profile check failed");
            if id == 2 {
                let valid = match account.kind {
                    Kind::ApiKey => result["account"]["type"] == "apiKey",
                    Kind::ChatGpt => result["account"]["type"] == "chatgpt"
                        && result["userId"] == account.user_id
                        && result["account"]["email"].as_str().is_some_and(|e| e.eq_ignore_ascii_case(&account.email)),
                };
                ensure!(valid,
                    "Selected Codex login has changed or expired. Check ay auth profiles codex list");
            }
            break;
        }
    }
    drop(child.stdin.take());
    child.wait().await?;
    Ok(())
}

pub async fn select(cli: &str, query: Option<&str>, config: &CliConfig) -> Result<Option<Profile>> {
    if !matches!(cli, "codex" | "codex-cloud") {
        ensure!(
            query.is_none(),
            "--profile requires claude, agy, codex or codex-cloud"
        );
        return Ok(None);
    }
    let registry = registry()?;
    let Some(account) = resolve(registry, query)? else {
        return Ok(None);
    };
    validate(cli, account, config).await.map(Some)
}

fn registry() -> Result<Registry> {
    #[cfg(windows)]
    let home = agent_yes::own_env::home();
    #[cfg(unix)]
    let home = dirs::home_dir().context("No home directory")?;
    let file = home.join(".config/agent-yes/codex-profiles.json");
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid Codex profile registry"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Registry::default()),
        Err(e) => Err(e.into()),
    }
}

async fn validate(cli: &str, account: Profile, config: &CliConfig) -> Result<Profile> {
    if cli == "codex" {
        crate::profile::require(cli)?;
    }
    ensure!(
        cli != "codex-cloud" || account.kind == Kind::ChatGpt,
        "Codex Cloud requires a ChatGPT profile. API keys are local only"
    );
    ensure!(
        config.binary.as_deref().unwrap_or(cli) == "codex",
        "Named profiles require the codex binary"
    );
    // Windows canonical paths use the verbatim drive prefix. Accept only that
    // spelling difference, never a redirected home.
    #[cfg(windows)]
    let mut account = account;
    #[cfg(windows)]
    {
        let canonical = std::fs::canonicalize(&account.home)?;
        let raw = canonical.to_str().context("Invalid Codex path")?;
        if raw
            .strip_prefix(r"\\?\")
            .is_some_and(|v| v.eq_ignore_ascii_case(&account.home))
        {
            account.home = raw.to_owned();
        }
    }
    let path = Path::new(&account.home);
    ensure!(
        path.is_absolute()
            && path.is_dir()
            && path.canonicalize()? == path
            && !account.home.contains('$'),
        "Invalid or moved Codex home"
    );
    ensure!(
        (1..=48).contains(&account.alias.len())
            && account
                .alias
                .starts_with(|c: char| c.is_ascii_alphanumeric())
            && account
                .alias
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            && match account.kind {
                Kind::ChatGpt => !account.user_id.is_empty() && account.email.contains('@'),
                Kind::ApiKey => account.user_id.is_empty(),
            },
        "Invalid Codex registration"
    );
    for key in [
        "CODEX_ACCESS_TOKEN",
        "CODEX_API_KEY",
        "CODEX_SQLITE_HOME",
        "OPENAI_API_KEY",
    ] {
        ensure!(
            std::env::var_os(key).is_none() && !config.env.contains_key(key),
            "Conflicting {key} with named login. Unset it for this launch"
        );
    }
    tokio::time::timeout(Duration::from_secs(12), verify(&account))
        .await
        .context("Codex profile check timed out")??;
    Ok(account)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Registry {
        Registry {
            selected: None,
            profiles: [
                ("first", "dev@example.test"),
                ("first2", "dev2@example.test"),
            ]
            .into_iter()
            .map(|(alias, email)| Profile {
                kind: Kind::ChatGpt,
                alias: alias.into(),
                email: email.into(),
                home: "/example".into(),
                user_id: alias.into(),
            })
            .collect(),
        }
    }

    #[test]
    fn require_unique_login() {
        for invalid in ["", "dev", "first", "@example.test", "absent"] {
            assert!(resolve(sample(), Some(invalid)).is_err());
        }
        for (q, expected) in [
            ("Dev@", "first"),
            ("first2", "first2"),
            ("dev2", "first2"),
            ("dev@example.test", "first"),
        ] {
            assert_eq!(resolve(sample(), Some(q)).unwrap().unwrap().alias, expected);
        }
        assert!(resolve(sample(), None).unwrap().is_none());
        let mut preset = sample();
        preset.selected = Some("first".into());
        assert_eq!(resolve(preset, None).unwrap().unwrap().alias, "first");
    }
}
