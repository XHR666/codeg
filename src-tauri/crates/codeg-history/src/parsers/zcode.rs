//! Native session history parser for ZCode CLI (`~/.zcode/cli/db/db.sqlite`),
//! merged with Codeg's own ACP transcript fallback (`AcpNativeParser`).
//!
//! ZCode stores native CLI sessions in an OpenCode-derived SQLite schema
//! (`session`, `message`, `part`). Reading it synchronously via `rusqlite`
//! (read-only) surfaces existing ZCode sessions in Codeg's history & import
//! picker without blocking on a nested runtime or touching ZCode's live WAL.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;

use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::models::{
    AgentType, ContentBlock, ConversationDetail, ConversationSummary, MessageTurn, TurnRole,
    TurnUsage,
};
use crate::parsers::acp_native::AcpNativeParser;
use crate::parsers::{
    compute_session_stats, folder_name_from_path, title_from_user_text, truncate_str, AgentEnv,
    AgentParser, ParseError,
};

pub fn resolve_zcode_db_path_for_env(env: &AgentEnv) -> PathBuf {
    let root = env
        .var_os("ZCODE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".zcode"));
    root.join("cli").join("db").join("db.sqlite")
}

pub struct ZCodeParser {
    db_path: PathBuf,
    acp_fallback: AcpNativeParser,
}

impl ZCodeParser {
    pub fn for_env(env: &AgentEnv) -> Self {
        Self {
            db_path: resolve_zcode_db_path_for_env(env),
            acp_fallback: AcpNativeParser::for_env(AgentType::ZCode, env),
        }
    }

    fn open_ro(&self) -> Option<Connection> {
        if !self.db_path.is_file() {
            return None;
        }
        let conn = Connection::open_with_flags(
            &self.db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        let _ = conn.busy_timeout(Duration::from_millis(2000));
        Some(conn)
    }

    fn list_native(&self) -> Vec<ConversationSummary> {
        let Some(conn) = self.open_ro() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT s.id, \
                    COALESCE(NULLIF(s.directory, ''), NULLIF(s.path, ''), s.owner_project_path) AS dir, \
                    s.title, \
                    s.parent_id, \
                    s.time_created, \
                    s.time_updated, \
                    (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msg_count \
             FROM session s \
             WHERE s.time_deleted IS NULL AND s.parent_id IS NULL \
             ORDER BY s.time_updated DESC",
        ) else {
            return Vec::new();
        };

        let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, i64>(6)?,
            ))
        }) else {
            return Vec::new();
        };

        let mut out = Vec::new();
        for row in rows.flatten() {
            let (id, dir, raw_title, parent_id, created_ms, updated_ms, msg_count) = row;
            if msg_count <= 0 {
                continue;
            }
            let folder_path = dir.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
            let folder_name = folder_path.as_deref().map(folder_name_from_path);
            let title = raw_title
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("untitled session"))
                .or_else(|| first_user_prompt_title(&conn, &id));
            let model = latest_session_model(&conn, &id);
            out.push(ConversationSummary {
                id,
                agent_type: AgentType::ZCode,
                folder_name,
                folder_path,
                title,
                started_at: ms_to_utc(created_ms),
                ended_at: updated_ms.filter(|&m| m > 0).map(ms_to_utc),
                message_count: u32::try_from(msg_count).unwrap_or(u32::MAX),
                model,
                git_branch: None,
                parent_id,
                parent_tool_use_id: None,
                delegation_call_id: None,
            });
        }
        out
    }

    fn get_native(&self, conversation_id: &str) -> Option<ConversationDetail> {
        let conn = self.open_ro()?;
        let (dir, raw_title, parent_id, created_ms, updated_ms): (
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
            Option<i64>,
        ) = conn
            .query_row(
                "SELECT COALESCE(NULLIF(directory, ''), NULLIF(path, ''), owner_project_path), \
                        title, parent_id, time_created, time_updated \
                 FROM session WHERE id = ?1",
                [conversation_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .ok()?;

        // Group parts by message_id in sequence order.
        let mut parts_by_msg: HashMap<String, Vec<Value>> = HashMap::new();
        if let Ok(mut pstmt) = conn.prepare(
            "SELECT message_id, data FROM part WHERE session_id = ?1 \
             ORDER BY sequence ASC, time_created ASC",
        ) {
            if let Ok(prows) = pstmt.query_map([conversation_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            }) {
                for (msg_id, raw) in prows.flatten() {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        parts_by_msg.entry(msg_id).or_default().push(val);
                    }
                }
            }
        }

        let mut turns: Vec<MessageTurn> = Vec::new();
        let mut last_model: Option<String> = None;
        let mut first_user_text: Option<String> = None;
        let mut message_count: u32 = 0;

        if let Ok(mut mstmt) = conn.prepare(
            "SELECT id, time_created, time_updated, data FROM message \
             WHERE session_id = ?1 ORDER BY sequence ASC, time_created ASC",
        ) {
            if let Ok(mrows) = mstmt.query_map([conversation_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, String>(3)?,
                ))
            }) {
                for (msg_id, msg_created, msg_updated, raw) in mrows.flatten() {
                    let Ok(meta) = serde_json::from_str::<Value>(&raw) else {
                        continue;
                    };
                    if is_runtime_injected_message(&meta) {
                        continue;
                    }
                    let role = match meta.get("role").and_then(Value::as_str) {
                        Some("user") => TurnRole::User,
                        Some("assistant") => TurnRole::Assistant,
                        _ => continue,
                    };
                    let msg_model = meta
                        .get("modelID")
                        .and_then(Value::as_str)
                        .or_else(|| meta.pointer("/modelSelection/modelId").and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    if msg_model.is_some() {
                        last_model.clone_from(&msg_model);
                    }

                    let parts = parts_by_msg.remove(&msg_id).unwrap_or_default();
                    let mut blocks = Vec::new();
                    let mut turn_usage: Option<TurnUsage> = None;

                    for part in parts {
                        match part.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text" => {
                                let text = part
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default();
                                if !text.trim().is_empty() {
                                    if matches!(role, TurnRole::User) && first_user_text.is_none() {
                                        first_user_text = Some(title_from_user_text(text.trim()));
                                    }
                                    blocks.push(ContentBlock::Text {
                                        text: text.to_string(),
                                    });
                                }
                            }
                            "reasoning" => {
                                let text = part
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default();
                                if !text.trim().is_empty() {
                                    blocks.push(ContentBlock::Thinking {
                                        text: text.to_string(),
                                    });
                                }
                            }
                            "tool" => {
                                let call_id = part
                                    .get("callID")
                                    .and_then(Value::as_str)
                                    .map(String::from);
                                let tool_name = part
                                    .get("tool")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let state = part.get("state");
                                let input_preview = state
                                    .and_then(|s| s.get("input"))
                                    .and_then(|v| serde_json::to_string(v).ok())
                                    .map(|s| truncate_str(&s, 8000));
                                blocks.push(ContentBlock::ToolUse {
                                    tool_use_id: call_id.clone(),
                                    tool_name,
                                    input_preview,
                                    status: None,
                                    meta: None,
                                });
                                if let Some(st) = state {
                                    let status = st.get("status").and_then(Value::as_str).unwrap_or("");
                                    let output = st
                                        .get("output")
                                        .and_then(Value::as_str)
                                        .or_else(|| st.get("error").and_then(Value::as_str))
                                        .map(|s| truncate_str(s, 16_000));
                                    if output.is_some() || status == "error" || status == "completed" {
                                        blocks.push(ContentBlock::ToolResult {
                                            tool_use_id: call_id,
                                            output_preview: output,
                                            is_error: status == "error",
                                            agent_stats: None,
                                            images: Vec::new(),
                                            exit_code: None,
                                        });
                                    }
                                }
                            }
                            "step-finish" => {
                                if let Some(u) = parse_step_usage(part.get("tokens")) {
                                    turn_usage = Some(match turn_usage.take() {
                                        Some(prev) => TurnUsage {
                                            input_tokens: prev.input_tokens.saturating_add(u.input_tokens),
                                            output_tokens: prev.output_tokens.saturating_add(u.output_tokens),
                                            cache_creation_input_tokens: prev
                                                .cache_creation_input_tokens
                                                .saturating_add(u.cache_creation_input_tokens),
                                            cache_read_input_tokens: prev
                                                .cache_read_input_tokens
                                                .saturating_add(u.cache_read_input_tokens),
                                        },
                                        None => u,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }

                    if blocks.is_empty() {
                        continue;
                    }
                    message_count += 1;
                    let ts = ms_to_utc(msg_created);
                    let completed_at = msg_updated.filter(|&m| m > 0).map(ms_to_utc).or(Some(ts));
                    turns.push(MessageTurn {
                        send_id: None,
                        extension_appended: Vec::new(),
                        id: msg_id,
                        role,
                        blocks,
                        timestamp: ts,
                        usage: turn_usage,
                        duration_ms: None,
                        model: msg_model,
                        completed_at,
                        agent_message_id: None,
                    });
                }
            }
        }

        let folder_path = dir.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
        let folder_name = folder_path.as_deref().map(folder_name_from_path);
        let title = raw_title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("untitled session"))
            .or(first_user_text);
        let session_stats = compute_session_stats(&turns);

        Some(ConversationDetail {
            summary: ConversationSummary {
                id: conversation_id.to_string(),
                agent_type: AgentType::ZCode,
                folder_name,
                folder_path,
                title,
                started_at: ms_to_utc(created_ms),
                ended_at: updated_ms.filter(|&m| m > 0).map(ms_to_utc),
                message_count,
                model: last_model,
                git_branch: None,
                parent_id,
                parent_tool_use_id: None,
                delegation_call_id: None,
            },
            turns,
            session_stats,
            transcript_watermark: None,
        })
    }
}

impl AgentParser for ZCodeParser {
    fn list_conversations(&self) -> Result<Vec<ConversationSummary>, ParseError> {
        let mut out = self.list_native();
        let mut seen: HashSet<String> = out.iter().map(|c| c.id.clone()).collect();
        if let Ok(acp_list) = self.acp_fallback.list_conversations() {
            for item in acp_list {
                if seen.insert(item.id.clone()) {
                    out.push(item);
                }
            }
        }
        out.sort_by_key(|c| std::cmp::Reverse(c.started_at));
        Ok(out)
    }

    fn get_conversation(&self, conversation_id: &str) -> Result<ConversationDetail, ParseError> {
        if let Some(detail) = self.get_native(conversation_id) {
            if !detail.turns.is_empty() {
                return Ok(detail);
            }
        }
        self.acp_fallback.get_conversation(conversation_id)
    }
}

fn is_runtime_injected_message(meta: &Value) -> bool {
    if meta
        .pointer("/metadata/visibility")
        .and_then(Value::as_str)
        == Some("model-only")
    {
        return true;
    }
    meta.pointer("/metadata/runtimeMessage").is_some()
}

fn first_user_prompt_title(conn: &Connection, session_id: &str) -> Option<String> {
    let mut stmt = conn
        .prepare(
            "SELECT m.data, p.data FROM message m \
             JOIN part p ON p.message_id = m.id \
             WHERE m.session_id = ?1 \
             ORDER BY m.sequence ASC, m.time_created ASC, p.sequence ASC \
             LIMIT 32",
        )
        .ok()?;
    let rows = stmt
        .query_map([session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .ok()?;
    for (mraw, praw) in rows.flatten() {
        let Ok(meta) = serde_json::from_str::<Value>(&mraw) else {
            continue;
        };
        if meta.get("role").and_then(Value::as_str) != Some("user")
            || is_runtime_injected_message(&meta)
        {
            continue;
        }
        let Ok(part) = serde_json::from_str::<Value>(&praw) else {
            continue;
        };
        if part.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(title_from_user_text(trimmed));
                }
            }
        }
    }
    None
}

fn latest_session_model(conn: &Connection, session_id: &str) -> Option<String> {
    let raw: String = conn
        .query_row(
            "SELECT data FROM message WHERE session_id = ?1 \
             ORDER BY sequence DESC, time_created DESC LIMIT 1",
            [session_id],
            |row| row.get(0),
        )
        .ok()?;
    let meta: Value = serde_json::from_str(&raw).ok()?;
    meta.get("modelID")
        .and_then(Value::as_str)
        .or_else(|| meta.pointer("/modelSelection/modelId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn parse_step_usage(tokens: Option<&Value>) -> Option<TurnUsage> {
    let t = tokens?;
    let input = t.get("input").and_then(Value::as_u64).unwrap_or(0);
    let output = t.get("output").and_then(Value::as_u64).unwrap_or(0);
    let cache_read = t.pointer("/cache/read").and_then(Value::as_u64).unwrap_or(0);
    let cache_write = t.pointer("/cache/write").and_then(Value::as_u64).unwrap_or(0);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    Some(TurnUsage {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: cache_write,
        cache_read_input_tokens: cache_read,
    })
}

fn ms_to_utc(ms: i64) -> DateTime<Utc> {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now)
}
