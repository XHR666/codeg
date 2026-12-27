//! Muse Code subscription / allowance quota via `muse usage --json`, honoring
//! each profile's `XDG_CONFIG_HOME` / `XDG_DATA_HOME` overrides (so multiple
//! custom Muse profiles each resolve to their own card).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;

use crate::usage_limits::http::redact_token_like;
use crate::usage_limits::model::{
    BalanceUnit, UsageBalance, UsageFigures, UsageProblem, UsageWindow, WindowKind,
};
use crate::usage_limits::ownership::EffectiveEnv;

use super::{clamp_percent, number, report_id, time, title_case, Attempt, Failure, Fetched};

const USAGE_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_STDOUT: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MuseLocation {
    pub config_home: PathBuf,
    pub data_home: PathBuf,
    pub overrides: BTreeMap<String, String>,
}

impl MuseLocation {
    pub fn from_env(env: &EffectiveEnv) -> Option<Self> {
        let home = dirs::home_dir().unwrap_or_default();
        let config_home = env
            .get("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        let data_home = env
            .get("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local").join("share"));
        Some(Self {
            config_home,
            data_home,
            overrides: env.overrides().clone(),
        })
    }

    pub fn report_id(&self) -> String {
        report_id(
            "muse",
            &format!(
                "{}:{}",
                self.config_home.display(),
                self.data_home.display()
            ),
        )
    }
}

pub async fn fetch(location: &MuseLocation) -> Attempt {
    Attempt {
        fingerprint: None,
        result: read(location).await.map_err(|failure| failure.redacted("")),
    }
}

async fn read(location: &MuseLocation) -> Result<Fetched, Failure> {
    let binary = which::which("muse")
        .map_err(|_| Failure::failed("muse CLI not found on PATH"))?;
    let mut cmd = crate::process::tokio_command(&binary);
    for (key, value) in &location.overrides {
        if value.is_empty() {
            cmd.env_remove(key);
        } else {
            cmd.env(key, value);
        }
    }
    crate::appimage_env::restore_tokio(&mut cmd);
    cmd.args(["usage", "--json"])
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = match tokio::time::timeout(USAGE_TIMEOUT, cmd.output()).await {
        Err(_) => return Err(Failure::failed("muse usage did not finish in time")),
        Ok(Err(error)) => return Err(Failure::failed(format!("could not run muse: {error}"))),
        Ok(Ok(output)) => output,
    };

    let stdout = String::from_utf8_lossy(&output.stdout[..output.stdout.len().min(MAX_STDOUT)]);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status.success() {
        return parse_output(&stdout);
    }
    Err(classify_stderr(&stderr, &stdout))
}

pub fn classify_stderr(stderr: &str, stdout: &str) -> Failure {
    let combined = format!("{stderr}\n{stdout}");
    let lower = combined.to_ascii_lowercase();
    if lower.contains("not logged in")
        || lower.contains("muse login")
        || lower.contains("please sign in")
        || lower.contains("no credentials")
    {
        return Failure::new(UsageProblem::NotSignedIn);
    }
    let line = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .unwrap_or("muse usage failed");
    Failure::failed(
        redact_token_like(line)
            .chars()
            .take(300)
            .collect::<String>(),
    )
}

pub fn parse_output(stdout: &str) -> Result<Fetched, Failure> {
    let value: Value = serde_json::from_str(stdout.trim())
        .map_err(|_| Failure::failed("muse usage did not print JSON"))?;

    let account_label = value
        .pointer("/account/email")
        .or_else(|| value.pointer("/user/email"))
        .or_else(|| value.get("email"))
        .or_else(|| value.get("account"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let plan_label = value
        .pointer("/plan/name")
        .or_else(|| value.get("plan"))
        .or_else(|| value.get("tier"))
        .and_then(Value::as_str)
        .and_then(title_case);

    let mut windows = Vec::new();
    let mut balances = Vec::new();

    // Parse array-shaped windows / buckets / limits if present.
    for key in ["windows", "limits", "buckets", "quotas"] {
        if let Some(items) = value.get(key).and_then(Value::as_array) {
            for (idx, item) in items.iter().enumerate() {
                if let Some(w) = parse_window(item, idx) {
                    windows.push(w);
                }
            }
        }
    }

    // Parse named top-level window objects (e.g. session / five_hour / weekly / monthly).
    for (field, id, kind, label) in [
        ("session", "five_hour", WindowKind::Session, "Session"),
        ("five_hour", "five_hour", WindowKind::Session, "Session"),
        ("daily", "daily", WindowKind::Session, "Daily"),
        ("weekly", "weekly", WindowKind::Weekly, "Weekly"),
        ("monthly", "monthly", WindowKind::Monthly, "Monthly"),
    ] {
        if let Some(obj) = value.get(field).filter(|v| v.is_object()) {
            if !windows.iter().any(|w| w.id == id) {
                if let Some(mut w) = parse_window(obj, windows.len()) {
                    w.id = id.to_string();
                    w.kind = kind;
                    w.label = label.to_string();
                    windows.push(w);
                }
            }
        }
    }

    // Parse credits / balance fields if present.
    if let Some(credits) = value.get("credits").filter(|v| v.is_object()) {
        let used = number(credits.get("used"));
        let remaining = number(credits.get("remaining"));
        let limit = number(credits.get("limit")).or_else(|| number(credits.get("total")));
        if used.is_some() || remaining.is_some() || limit.is_some() {
            let mut bal = UsageBalance::new("credits", "Credits", BalanceUnit::Credits);
            bal.used = used;
            bal.remaining = remaining;
            bal.limit = limit;
            balances.push(bal);
        }
    } else if let Some(rem) = number(value.get("remaining_credits"))
        .or_else(|| number(value.get("credits_remaining")))
    {
        let mut bal = UsageBalance::new("credits", "Credits", BalanceUnit::Credits);
        bal.remaining = Some(rem);
        bal.limit = number(value.get("total_credits")).or_else(|| number(value.get("credit_limit")));
        balances.push(bal);
    }

    if windows.is_empty() && balances.is_empty() {
        // Check if root itself holds used/limit/percent numbers.
        if let Some(w) = parse_window(&value, 0) {
            windows.push(w);
        }
    }

    if windows.is_empty() && balances.is_empty() {
        return Err(Failure::new(UsageProblem::NoSubscription {
            message: value
                .get("message")
                .and_then(Value::as_str)
                .map(String::from),
        }));
    }

    Ok(Fetched {
        figures: UsageFigures {
            windows,
            balances,
            reset_credits: None,
        },
        account_label,
        plan_label,
    })
}

fn parse_window(obj: &Value, idx: usize) -> Option<UsageWindow> {
    let used_percent = number(obj.get("used_percent"))
        .or_else(|| number(obj.get("usedPercent")))
        .or_else(|| number(obj.get("utilization")))
        .or_else(|| number(obj.get("percentage")))
        .or_else(|| {
            let rem = number(obj.get("remaining_percent"))
                .or_else(|| number(obj.get("remainingPercent")))?;
            Some(100.0 - rem)
        })
        .or_else(|| {
            let limit = number(obj.get("limit")).or_else(|| number(obj.get("total")))?;
            if limit <= 0.0 {
                return None;
            }
            let used = number(obj.get("used"))
                .or_else(|| number(obj.get("remaining")).map(|r| (limit - r).max(0.0)))?;
            Some(used / limit * 100.0)
        })?;

    let raw_id = obj
        .get("id")
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("muse:window_{idx}"));

    let lower = raw_id.to_ascii_lowercase();
    let kind = if lower.contains("week") {
        WindowKind::Weekly
    } else if lower.contains("month") {
        WindowKind::Monthly
    } else if lower.contains("hour") || lower.contains("session") || lower.contains("day") {
        WindowKind::Session
    } else {
        WindowKind::Other
    };

    let label = obj
        .get("label")
        .or_else(|| obj.get("title"))
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| "Quota".to_string());

    let resets_at = time(obj.get("resets_at"))
        .or_else(|| time(obj.get("resetsAt")))
        .or_else(|| time(obj.get("reset_at")))
        .or_else(|| time(obj.get("nextResetTime")));

    Some(UsageWindow {
        id: raw_id,
        kind,
        label,
        scope_label: obj
            .get("scope")
            .and_then(Value::as_str)
            .map(String::from),
        used_percent: clamp_percent(used_percent),
        resets_at,
        duration_mins: number(obj.get("duration_mins")).map(|v| v as u32),
        model_scope: Vec::new(),
    })
}
