//! Native session discovery for Muse Code (`$XDG_DATA_HOME/muse/session-index.db`),
//! merged with Codeg's own ACP transcript fallback (`AcpNativeParser`).
//!
//! Honors per-profile `XDG_DATA_HOME` overrides so multiple custom Muse
//! profiles each surface their own native CLI sessions cleanly.

use std::collections::HashSet;
use std::path::PathBuf;
use std::time::Duration;

use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags};

use crate::models::{
    AgentType, ContentBlock, ConversationDetail, ConversationSummary, MessageTurn, TurnRole,
};
use crate::parsers::acp_native::AcpNativeParser;
use crate::parsers::{folder_name_from_path, title_from_user_text, AgentEnv, AgentParser, ParseError};

pub fn resolve_muse_index_db_for_env(env: &AgentEnv) -> PathBuf {
    let data_home = env
        .var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".local").join("share"));
    data_home.join("muse").join("session-index.db")
}

pub struct MuseParser {
    agent_type: AgentType,
    db_path: PathBuf,
    acp_fallback: AcpNativeParser,
}

impl MuseParser {
    pub fn for_env(agent_type: AgentType, env: &AgentEnv) -> Self {
        Self {
            agent_type,
            db_path: resolve_muse_index_db_for_env(env),
            acp_fallback: AcpNativeParser::for_env(agent_type, env),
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
        let _ = conn.busy_timeout(Duration::from_millis(1500));
        Some(conn)
    }

    fn list_native(&self) -> Vec<ConversationSummary> {
        let Some(conn) = self.open_ro() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT session_id, workspace_root, model_id, git_branch, \
                    COALESCE(NULLIF(title, ''), NULLIF(msp_title, ''), first_user_prompt, msp_first_user_prompt) AS display_title, \
                    COALESCE(created_at_us, msp_created_at_us, 0), \
                    COALESCE(updated_at_us, msp_updated_at_us, 0), \
                    COALESCE(prompt_count, msp_turn_count, 0), \
                    msp_parent_session_id \
             FROM sessions \
             WHERE msp_parent_session_id IS NULL \
             ORDER BY COALESCE(updated_at_us, msp_updated_at_us, created_at_us, 0) DESC",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        }) else {
            return Vec::new();
        };

        let mut out = Vec::new();
        for row in rows.flatten() {
            let (id, workspace, model, branch, raw_title, created_us, updated_us, prompts, parent) =
                row;
            if prompts <= 0 && raw_title.as_deref().map(str::trim).unwrap_or("").is_empty() {
                continue;
            }
            let folder_path = workspace
                .map(|w| w.trim().to_string())
                .filter(|w| !w.is_empty());
            let folder_name = folder_path.as_deref().map(folder_name_from_path);
            let title = raw_title
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .map(|t| title_from_user_text(&t));
            out.push(ConversationSummary {
                id,
                agent_type: self.agent_type,
                folder_name,
                folder_path,
                title,
                started_at: us_to_utc(created_us),
                ended_at: (updated_us > 0).then(|| us_to_utc(updated_us)),
                message_count: u32::try_from(prompts.max(0)).unwrap_or(u32::MAX),
                model: model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty()),
                git_branch: branch
                    .map(|b| b.trim().to_string())
                    .filter(|b| !b.is_empty()),
                parent_id: parent,
                parent_tool_use_id: None,
                delegation_call_id: None,
            });
        }
        out
    }

    fn get_native_fallback(&self, conversation_id: &str) -> Option<ConversationDetail> {
        let conn = self.open_ro()?;
        let (workspace, model, branch, raw_title, first_prompt, created_us, updated_us, prompts): (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
            i64,
            i64,
        ) = conn
            .query_row(
                "SELECT workspace_root, model_id, git_branch, \
                        COALESCE(NULLIF(title, ''), msp_title), \
                        COALESCE(NULLIF(first_user_prompt, ''), msp_first_user_prompt), \
                        COALESCE(created_at_us, msp_created_at_us, 0), \
                        COALESCE(updated_at_us, msp_updated_at_us, 0), \
                        COALESCE(prompt_count, msp_turn_count, 0) \
                 FROM sessions WHERE session_id = ?1",
                [conversation_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )
            .ok()?;

        let started_at = us_to_utc(created_us);
        let mut turns = Vec::new();
        if let Some(prompt) = first_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            turns.push(MessageTurn {
                send_id: None,
                extension_appended: Vec::new(),
                id: format!("muse-seed-{conversation_id}"),
                role: TurnRole::User,
                blocks: vec![ContentBlock::Text {
                    text: prompt.to_string(),
                }],
                timestamp: started_at,
                usage: None,
                duration_ms: None,
                model: None,
                completed_at: Some(started_at),
                agent_message_id: None,
            });
        }
        let folder_path = workspace
            .map(|w| w.trim().to_string())
            .filter(|w| !w.is_empty());
        let folder_name = folder_path.as_deref().map(folder_name_from_path);
        let title = raw_title
            .or(first_prompt)
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .map(|t| title_from_user_text(&t));

        Some(ConversationDetail {
            summary: ConversationSummary {
                id: conversation_id.to_string(),
                agent_type: self.agent_type,
                folder_name,
                folder_path,
                title,
                started_at,
                ended_at: (updated_us > 0).then(|| us_to_utc(updated_us)),
                message_count: u32::try_from(prompts.max(0)).unwrap_or(u32::MAX),
                model,
                git_branch: branch,
                parent_id: None,
                parent_tool_use_id: None,
                delegation_call_id: None,
            },
            turns,
            session_stats: None,
            transcript_watermark: None,
        })
    }
}

impl AgentParser for MuseParser {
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
        if let Ok(detail) = self.acp_fallback.get_conversation(conversation_id) {
            return Ok(detail);
        }
        self.get_native_fallback(conversation_id)
            .ok_or_else(|| ParseError::ConversationNotFound(conversation_id.to_string()))
    }
}

fn us_to_utc(us: i64) -> DateTime<Utc> {
    if us <= 0 {
        return Utc::now();
    }
    Utc.timestamp_micros(us)
        .single()
        .unwrap_or_else(Utc::now)
}
