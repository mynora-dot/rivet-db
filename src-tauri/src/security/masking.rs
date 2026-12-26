use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::drivers::ColumnMeta;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use thiserror::Error;
use uuid::Uuid;

pub const DEFAULT_REVEAL_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PiiClass {
    None,
    Email,
    Phone,
    Token,
    Secret,
    Identity,
    StructuredJson,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MaskAction {
    Grid,
    SqlResult,
    Export,
    Clipboard,
    ForeignKeyPeek,
    AiContext,
    Edit,
}

#[derive(Debug, Clone)]
pub struct MaskingContext {
    pub conn_id: String,
    pub table_name: Option<String>,
    pub row_key: Option<String>,
    pub owner_id: String,
    pub action: MaskAction,
    pub reveal_token: Option<String>,
    pub export_unmasked_authorized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnedRow {
    pub columns: Vec<ColumnMeta>,
    pub cells: Vec<ValueEnvelopeV2>,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum MaskingError {
    #[error("PII reveal or unmasked export denied: {0}")]
    RevealDenied(String),
}

impl From<MaskingError> for ApiError {
    fn from(err: MaskingError) -> Self {
        ApiError::new(ErrorCode::PiiRevealDenied, err.to_string())
    }
}

pub trait MaskingPolicy: Send + Sync {
    fn classify(&self, column: &ColumnMeta, value: &ValueEnvelopeV2) -> PiiClass;
    fn apply(&self, ctx: &MaskingContext, row: OwnedRow) -> Result<OwnedRow, MaskingError>;
    fn assert_export_safe(
        &self,
        ctx: &MaskingContext,
        rows: &[OwnedRow],
    ) -> Result<(), MaskingError>;
}

#[derive(Debug, Clone)]
struct RevealGrant {
    conn_id: String,
    table_name: Option<String>,
    row_key: String,
    owner_id: String,
    /// Single-row reveal is strictly bound to `MaskAction::Grid` and NEVER escalates to export/copy/edit/AI.
    allowed_action: MaskAction,
    expires_at: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPiiRule {
    pub id: String,
    pub connection_id: Option<String>,
    pub table_name: String,
    pub column_name: String,
    pub pii_class: PiiClass,
    pub mask_strategy: String,
    pub enabled: bool,
}

#[derive(Default)]
pub struct DefaultMaskingPolicy {
    reveals: Mutex<HashMap<String, RevealGrant>>,
    custom_rules: Mutex<Vec<CustomPiiRule>>,
}

impl DefaultMaskingPolicy {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replaces the in-memory custom PII rules snapshot (synced from `rivet_meta.db::pii_rules`).
    pub fn set_custom_rules(&self, rules: Vec<CustomPiiRule>) {
        *self.custom_rules.lock().unwrap() = rules;
    }

    pub fn list_custom_rules(&self) -> Vec<CustomPiiRule> {
        self.custom_rules.lock().unwrap().clone()
    }

    fn custom_rule_class(
        &self,
        conn_id: &str,
        table_name: Option<&str>,
        column_name: &str,
    ) -> Option<PiiClass> {
        let rules = self.custom_rules.lock().unwrap();
        let col_lower = column_name.to_ascii_lowercase();
        let tbl_lower = table_name.map(|t| t.to_ascii_lowercase());
        // Prefer connection-specific rules over global (`connection_id == None`) rules
        let mut fallback: Option<PiiClass> = None;
        for rule in rules.iter() {
            if !rule.enabled {
                continue;
            }
            if rule.column_name.to_ascii_lowercase() != col_lower {
                continue;
            }
            let tbl_matches = rule.table_name == "*"
                || tbl_lower
                    .as_deref()
                    .map(|t| rule.table_name.eq_ignore_ascii_case(t))
                    .unwrap_or(false);
            if !tbl_matches {
                continue;
            }
            match rule.connection_id.as_deref() {
                Some(cid) if cid == conn_id => return Some(rule.pii_class),
                None => fallback = Some(rule.pii_class),
                _ => {}
            }
        }
        fallback
    }

    pub fn classify_with_context(
        &self,
        ctx: &MaskingContext,
        column: &ColumnMeta,
        value: &ValueEnvelopeV2,
    ) -> PiiClass {
        if matches!(value, ValueEnvelopeV2::Null { .. }) {
            return PiiClass::None;
        }
        let heuristic = self.classify(column, value);
        // Never allow a custom rule to downgrade Secret/Token detection (fail-closed)
        if matches!(heuristic, PiiClass::Secret | PiiClass::Token) {
            return heuristic;
        }
        if let Some(custom) =
            self.custom_rule_class(&ctx.conn_id, ctx.table_name.as_deref(), &column.name)
        {
            if custom != PiiClass::None {
                return custom;
            }
        }
        heuristic
    }

    /// Issues a short-lived, single-row `MaskAction::Grid` reveal token.
    /// Does NOT authorize copy, export, edit, FK peek, SQL result, or AI context.
    pub fn issue_grid_reveal(
        &self,
        conn_id: impl Into<String>,
        table_name: Option<String>,
        row_key: impl Into<String>,
        owner_id: impl Into<String>,
        ttl: Duration,
    ) -> Result<String, MaskingError> {
        if ttl.is_zero() || ttl > Duration::from_secs(300) {
            return Err(MaskingError::RevealDenied(
                "reveal TTL must be between 1ms and 300s".into(),
            ));
        }
        let token = Uuid::new_v4().to_string();
        let grant = RevealGrant {
            conn_id: conn_id.into(),
            table_name,
            row_key: row_key.into(),
            owner_id: owner_id.into(),
            allowed_action: MaskAction::Grid,
            expires_at: Instant::now() + ttl,
        };
        self.reveals.lock().unwrap().insert(token.clone(), grant);
        Ok(token)
    }

    pub fn revoke_owner_reveals(&self, owner_id: &str) {
        self.reveals
            .lock()
            .unwrap()
            .retain(|_, g| g.owner_id != owner_id);
    }

    pub fn revoke_conn_reveals(&self, conn_id: &str) {
        self.reveals
            .lock()
            .unwrap()
            .retain(|_, g| g.conn_id != conn_id);
    }

    pub fn revoke_all_reveals(&self) {
        self.reveals.lock().unwrap().clear();
    }

    fn verify_reveal_grant(&self, ctx: &MaskingContext, token: &str) -> Result<bool, MaskingError> {
        let mut map = self.reveals.lock().unwrap();
        let Some(grant) = map.get(token).cloned() else {
            return Err(MaskingError::RevealDenied(
                "reveal token unknown or revoked".into(),
            ));
        };
        if Instant::now() >= grant.expires_at {
            map.remove(token);
            return Err(MaskingError::RevealDenied("reveal token expired".into()));
        }
        // Single-row view grant NEVER escalates across egress actions
        if ctx.action != grant.allowed_action {
            return Err(MaskingError::RevealDenied(format!(
                "reveal token scoped to {:?} cannot be used for {:?}",
                grant.allowed_action, ctx.action
            )));
        }
        if grant.conn_id != ctx.conn_id
            || grant.owner_id != ctx.owner_id
            || grant.table_name != ctx.table_name
            || ctx.row_key.as_deref() != Some(grant.row_key.as_str())
        {
            return Err(MaskingError::RevealDenied(
                "reveal token binding mismatch (conn/table/row/owner)".into(),
            ));
        }
        Ok(true)
    }
}

impl MaskingPolicy for DefaultMaskingPolicy {
    fn classify(&self, column: &ColumnMeta, value: &ValueEnvelopeV2) -> PiiClass {
        if matches!(value, ValueEnvelopeV2::Null { .. }) {
            return PiiClass::None;
        }

        // 1. Inspect structured JSON regardless of column name
        if let ValueEnvelopeV2::Json { text, .. } = value {
            if json_text_contains_pii(text) {
                return PiiClass::StructuredJson;
            }
        }

        // 2. Column metadata hint
        let col = column.name.to_ascii_lowercase();
        if col.contains("password")
            || col.contains("secret")
            || col.contains("private_key")
            || col.contains("passphrase")
        {
            return PiiClass::Secret;
        }
        if col.contains("token") || col.contains("api_key") || col.contains("apikey") {
            return PiiClass::Token;
        }
        if col.contains("email") || col.contains("mail") {
            return PiiClass::Email;
        }
        if col.contains("phone") || col.contains("mobile") || col.contains("tel") {
            return PiiClass::Phone;
        }
        if col.contains("id_card")
            || col.contains("ssn")
            || col.contains("passport")
            || col.contains("national_id")
        {
            return PiiClass::Identity;
        }

        // 3. Content-based detection (never relies solely on column names)
        if let ValueEnvelopeV2::Text { text } = value {
            if looks_like_secret_token(text) {
                return PiiClass::Token;
            }
            if looks_like_email(text) {
                return PiiClass::Email;
            }
            if looks_like_phone(text) {
                return PiiClass::Phone;
            }
            if text.trim_start().starts_with('{') && json_text_contains_pii(text) {
                return PiiClass::StructuredJson;
            }
        }

        PiiClass::None
    }

    fn apply(&self, ctx: &MaskingContext, mut row: OwnedRow) -> Result<OwnedRow, MaskingError> {
        let mut allow_plaintext = false;

        if let Some(ref token) = ctx.reveal_token {
            allow_plaintext = self.verify_reveal_grant(ctx, token)?;
        } else if ctx.action == MaskAction::Export && ctx.export_unmasked_authorized {
            allow_plaintext = true;
        }

        // AI context NEVER receives unmasked PII under any circumstance
        if ctx.action == MaskAction::AiContext {
            allow_plaintext = false;
        }

        if allow_plaintext {
            return Ok(row);
        }

        for (col, cell) in row.columns.iter().zip(row.cells.iter_mut()) {
            let class = self.classify_with_context(ctx, col, cell);
            if class != PiiClass::None {
                *cell = mask_envelope_value(class, cell);
            }
        }
        Ok(row)
    }

    fn assert_export_safe(
        &self,
        ctx: &MaskingContext,
        rows: &[OwnedRow],
    ) -> Result<(), MaskingError> {
        if ctx.action == MaskAction::Export && ctx.export_unmasked_authorized {
            return Ok(());
        }
        for row in rows {
            for (col, cell) in row.columns.iter().zip(row.cells.iter()) {
                let class = self.classify_with_context(ctx, col, cell);
                if class != PiiClass::None && !is_already_masked(cell) {
                    return Err(MaskingError::RevealDenied(format!(
                        "unmasked PII ({class:?}) detected in column '{}' for {:?} egress",
                        col.name, ctx.action
                    )));
                }
            }
        }
        Ok(())
    }
}

fn is_already_masked(val: &ValueEnvelopeV2) -> bool {
    match val {
        ValueEnvelopeV2::Text { text } => {
            text.contains("***") || text.contains("****") || text == "[MASKED_SECRET]"
        }
        ValueEnvelopeV2::Json { text, .. } => {
            !json_text_contains_pii(text)
                || text.contains("***")
                || text.contains("[MASKED_SECRET]")
        }
        _ => false,
    }
}

pub fn mask_envelope_value(class: PiiClass, val: &ValueEnvelopeV2) -> ValueEnvelopeV2 {
    match (class, val) {
        (PiiClass::Email, ValueEnvelopeV2::Text { text }) => ValueEnvelopeV2::Text {
            text: mask_email(text),
        },
        (PiiClass::Phone, ValueEnvelopeV2::Text { text }) => ValueEnvelopeV2::Text {
            text: mask_phone(text),
        },
        (PiiClass::Token | PiiClass::Secret, _) => ValueEnvelopeV2::Text {
            text: "[MASKED_SECRET]".into(),
        },
        (PiiClass::Identity, ValueEnvelopeV2::Text { text }) => ValueEnvelopeV2::Text {
            text: mask_identity(text),
        },
        (PiiClass::StructuredJson, ValueEnvelopeV2::Json { text, binary }) => {
            ValueEnvelopeV2::Json {
                text: mask_json_string(text),
                binary: *binary,
            }
        }
        (PiiClass::StructuredJson, ValueEnvelopeV2::Text { text }) => ValueEnvelopeV2::Text {
            text: mask_json_string(text),
        },
        (_, ValueEnvelopeV2::Text { .. }) => ValueEnvelopeV2::Text { text: "***".into() },
        _ => ValueEnvelopeV2::Text {
            text: "[MASKED]".into(),
        },
    }
}

fn mask_email(s: &str) -> String {
    if let Some((local, domain)) = s.split_once('@') {
        let prefix: String = local.chars().take(2).collect();
        format!("{prefix}***@{domain}")
    } else {
        "***".into()
    }
}

fn mask_phone(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() >= 7 {
        let head: String = chars[..3].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}****{tail}")
    } else {
        "****".into()
    }
}

fn mask_identity(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() >= 8 {
        let head: String = chars[..3].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}***{tail}")
    } else {
        "***".into()
    }
}

fn looks_like_email(s: &str) -> bool {
    let t = s.trim();
    if t.contains("***") || t.contains(' ') {
        return false;
    }
    if let Some((local, domain)) = t.split_once('@') {
        !local.is_empty()
            && domain.contains('.')
            && !domain.starts_with('.')
            && !domain.ends_with('.')
    } else {
        false
    }
}

fn looks_like_phone(s: &str) -> bool {
    let t = s.trim();
    if t.contains('*') {
        return false;
    }
    let digits: Vec<char> = t.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.len() >= 10
        && digits.len() <= 15
        && t.chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | ' ' | '(' | ')'))
}

fn looks_like_secret_token(s: &str) -> bool {
    let t = s.trim();
    t.starts_with("sk-")
        || t.starts_with("ghp_")
        || t.starts_with("github_pat_")
        || t.starts_with("Bearer ")
        || t.starts_with("eyJ")
        || t.contains("-----BEGIN ")
}

fn json_text_contains_pii(text: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(text) else {
        return false;
    };
    json_value_contains_pii(&val)
}

fn json_value_contains_pii(val: &serde_json::Value) -> bool {
    match val {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                let kl = k.to_ascii_lowercase();
                if matches!(
                    kl.as_str(),
                    "email"
                        | "phone"
                        | "mobile"
                        | "token"
                        | "secret"
                        | "password"
                        | "apikey"
                        | "api_key"
                ) {
                    if let Some(s) = v.as_str() {
                        if !s.contains("***") && s != "[MASKED_SECRET]" {
                            return true;
                        }
                    }
                }
                if json_value_contains_pii(v) {
                    return true;
                }
            }
            false
        }
        serde_json::Value::Array(arr) => arr.iter().any(json_value_contains_pii),
        serde_json::Value::String(s) => {
            looks_like_email(s) || looks_like_phone(s) || looks_like_secret_token(s)
        }
        _ => false,
    }
}

pub fn mask_json_string(text: &str) -> String {
    let Ok(mut val) = serde_json::from_str::<serde_json::Value>(text) else {
        return "[MASKED_JSON]".into();
    };
    mask_json_value(&mut val);
    val.to_string()
}

fn mask_json_value(val: &mut serde_json::Value) {
    match val {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                let kl = k.to_ascii_lowercase();
                if let serde_json::Value::String(s) = v {
                    if kl.contains("token")
                        || kl.contains("secret")
                        || kl.contains("password")
                        || kl.contains("key")
                    {
                        *s = "[MASKED_SECRET]".into();
                        continue;
                    }
                    if kl.contains("email") || looks_like_email(s) {
                        *s = mask_email(s);
                        continue;
                    }
                    if kl.contains("phone") || kl.contains("mobile") || looks_like_phone(s) {
                        *s = mask_phone(s);
                        continue;
                    }
                    if looks_like_secret_token(s) {
                        *s = "[MASKED_SECRET]".into();
                        continue;
                    }
                }
                mask_json_value(v);
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                mask_json_value(item);
            }
        }
        serde_json::Value::String(s) => {
            if looks_like_secret_token(s) {
                *s = "[MASKED_SECRET]".into();
            } else if looks_like_email(s) {
                *s = mask_email(s);
            } else if looks_like_phone(s) {
                *s = mask_phone(s);
            }
        }
        _ => {}
    }
}
