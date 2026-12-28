use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::storage::meta::Environment;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub const MAX_REDIS_SCAN_COUNT: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RedisCommandClass {
    ReadOnlySafe,
    WriteRequiresCapability,
    KeysBlockedInProdStaging,
    DedicatedSessionOnly,
    DangerousBlocked,
    UnknownRejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeySummary {
    pub key: String,
    pub key_type: String,
    pub ttl_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanResponse {
    pub cursor: String,
    pub next_cursor: String,
    pub items: Vec<RedisKeySummary>,
    pub total_matched_in_page: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisExecResponse {
    pub command: String,
    pub command_class: RedisCommandClass,
    pub output: String,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSessionSummary {
    pub session_id: String,
    pub name: String,
    pub environment: Environment,
    pub host: String,
    pub port: u16,
    pub db: u8,
    pub read_only: bool,
    pub is_sandbox: bool,
    pub generation: u64,
}

/// Tokenizes a Redis CLI command line respecting single/double quotes and backslash escapes.
pub fn tokenize_redis_cli(input: &str) -> Result<Vec<String>, ApiError> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut has_token = false;

    for ch in input.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            has_token = true;
            continue;
        }
        if ch == '\\' && !in_single {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            has_token = true;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            has_token = true;
            continue;
        }
        if ch.is_whitespace() && !in_single && !in_double {
            if has_token {
                tokens.push(std::mem::take(&mut cur));
                has_token = false;
            }
            continue;
        }
        cur.push(ch);
        has_token = true;
    }

    if in_single || in_double || escaped {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "unterminated quote or escape in Redis CLI command",
        ));
    }
    if has_token {
        tokens.push(cur);
    }
    if tokens.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "Redis CLI command must not be empty",
        ));
    }
    Ok(tokens)
}

/// Authoritative Redis CLI command allowlist classifier (T4-04 / R1 P1-11):
/// - Blocks `KEYS` in PROD and STAGING (forces cursor `SCAN`).
/// - Rejects Pub/Sub & blocking commands on shared multiplexed sessions.
/// - Rejects dangerous admin commands (`FLUSHALL`, `FLUSHDB`, `CONFIG`, `EVAL`, etc.).
/// - Strictly rejects unknown commands instead of faking `"OK"`.
pub fn classify_redis_command(cmd: &str, env: Environment) -> RedisCommandClass {
    match cmd.trim().to_ascii_uppercase().as_str() {
        "PING" | "ECHO" | "GET" | "MGET" | "STRLEN" | "TYPE" | "TTL" | "PTTL" | "EXISTS"
        | "SCAN" | "HGET" | "HGETALL" | "HLEN" | "HKEYS" | "LRANGE" | "LLEN" | "SMEMBERS"
        | "SCARD" | "SISMEMBER" | "ZRANGE" | "ZCARD" | "ZSCORE" | "INFO" | "DBSIZE" => {
            RedisCommandClass::ReadOnlySafe
        }
        "KEYS" => {
            if matches!(env, Environment::Prod | Environment::Staging) {
                RedisCommandClass::KeysBlockedInProdStaging
            } else {
                RedisCommandClass::ReadOnlySafe
            }
        }
        "SET" | "MSET" | "DEL" | "UNLINK" | "EXPIRE" | "PEXPIRE" | "PERSIST" | "INCR" | "DECR"
        | "HSET" | "HDEL" | "LPUSH" | "RPUSH" | "LPOP" | "RPOP" | "SADD" | "SREM" | "ZADD"
        | "ZREM" => RedisCommandClass::WriteRequiresCapability,
        "SUBSCRIBE" | "PSUBSCRIBE" | "UNSUBSCRIBE" | "PUNSUBSCRIBE" | "BLPOP" | "BRPOP"
        | "BLMOVE" | "BZPOPMIN" | "BZPOPMAX" | "MONITOR" => RedisCommandClass::DedicatedSessionOnly,
        "FLUSHALL" | "FLUSHDB" | "CONFIG" | "SHUTDOWN" | "DEBUG" | "SLAVEOF" | "REPLICAOF"
        | "EVAL" | "EVALSHA" | "SCRIPT" | "MIGRATE" | "SAVE" | "BGSAVE" | "ACL" | "CLIENT"
        | "MODULE" => RedisCommandClass::DangerousBlocked,
        _ => RedisCommandClass::UnknownRejected,
    }
}

/// Glob pattern matcher supporting `*` and `?` for sandbox Redis `SCAN MATCH`.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Encodes a RESP2 command array (`*N\r\n$len\r\narg\r\n...`).
pub fn encode_resp2_command(args: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(format!("*{}\r\n", args.len()).as_bytes());
    for arg in args {
        let bytes = arg.as_bytes();
        out.extend_from_slice(format!("${}\r\n", bytes.len()).as_bytes());
        out.extend_from_slice(bytes);
        out.extend_from_slice(b"\r\n");
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resp2Value {
    SimpleString(String),
    Error(String),
    Integer(i64),
    BulkString(Option<String>),
    Array(Option<Vec<Resp2Value>>),
}

impl Resp2Value {
    pub fn format_display(&self) -> String {
        match self {
            Resp2Value::SimpleString(s) => s.clone(),
            Resp2Value::Error(e) => format!("(error) {e}"),
            Resp2Value::Integer(n) => format!("(integer) {n}"),
            Resp2Value::BulkString(Some(s)) => s.clone(),
            Resp2Value::BulkString(None) => "(nil)".to_string(),
            Resp2Value::Array(None) => "(nil)".to_string(),
            Resp2Value::Array(Some(items)) => {
                if items.is_empty() {
                    "(empty array)".to_string()
                } else {
                    items
                        .iter()
                        .enumerate()
                        .map(|(i, v)| format!("{}) {}", i + 1, v.format_display()))
                        .collect::<Vec<_>>()
                        .join("\n")
                }
            }
        }
    }
}

async fn read_resp2_line<R: AsyncBufReadExt + Unpin>(reader: &mut R) -> Result<String, ApiError> {
    let mut line = String::new();
    let n = reader.read_line(&mut line).await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("Redis read failed: {e}"),
        )
    })?;
    if n == 0 {
        return Err(ApiError::new(
            ErrorCode::ConnectionClosed,
            "Redis server closed connection unexpectedly",
        ));
    }
    Ok(line.trim_end_matches(&['\r', '\n'][..]).to_string())
}

fn read_resp2_value_boxed<'a, R: AsyncBufReadExt + AsyncReadExt + Unpin + Send>(
    reader: &'a mut R,
    depth: usize,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Resp2Value, ApiError>> + Send + 'a>>
{
    Box::pin(async move {
        if depth > 8 {
            return Err(ApiError::new(
                ErrorCode::Internal,
                "RESP2 nesting depth exceeded safety bound",
            ));
        }
        let line = read_resp2_line(reader).await?;
        let Some(prefix) = line.chars().next() else {
            return Err(ApiError::new(ErrorCode::Internal, "empty RESP2 frame"));
        };
        let rest = &line[1..];
        match prefix {
            '+' => Ok(Resp2Value::SimpleString(rest.to_string())),
            '-' => Ok(Resp2Value::Error(rest.to_string())),
            ':' => {
                let n = rest.parse::<i64>().map_err(|_| {
                    ApiError::new(
                        ErrorCode::Internal,
                        format!("invalid RESP2 integer: {rest}"),
                    )
                })?;
                Ok(Resp2Value::Integer(n))
            }
            '$' => {
                let len = rest.parse::<i64>().map_err(|_| {
                    ApiError::new(
                        ErrorCode::Internal,
                        format!("invalid RESP2 bulk length: {rest}"),
                    )
                })?;
                if len < 0 {
                    return Ok(Resp2Value::BulkString(None));
                }
                let ulen = len as usize;
                if ulen > 4 * 1024 * 1024 {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        "Redis value exceeds 4 MiB preview cap",
                    ));
                }
                let mut buf = vec![0u8; ulen + 2];
                reader.read_exact(&mut buf).await.map_err(|e| {
                    ApiError::new(
                        ErrorCode::ConnectionFailed,
                        format!("Redis bulk payload read failed: {e}"),
                    )
                })?;
                buf.truncate(ulen);
                Ok(Resp2Value::BulkString(Some(
                    String::from_utf8_lossy(&buf).into_owned(),
                )))
            }
            '*' => {
                let count = rest.parse::<i64>().map_err(|_| {
                    ApiError::new(
                        ErrorCode::Internal,
                        format!("invalid RESP2 array length: {rest}"),
                    )
                })?;
                if count < 0 {
                    return Ok(Resp2Value::Array(None));
                }
                let mut items = Vec::with_capacity((count as usize).min(2048));
                for _ in 0..count {
                    items.push(read_resp2_value_boxed(reader, depth + 1).await?);
                }
                Ok(Resp2Value::Array(Some(items)))
            }
            other => Err(ApiError::new(
                ErrorCode::Internal,
                format!("unsupported RESP2 prefix '{other}'"),
            )),
        }
    })
}

const REDIS_CONNECT: Duration = Duration::from_secs(5);
const REDIS_INIT: Duration = Duration::from_secs(8);
const REDIS_COMMAND: Duration = Duration::from_secs(8);

fn redis_failure(phase: &str, timed_out: bool) -> ApiError {
    let code = if timed_out {
        ErrorCode::OperationTimeout
    } else {
        ErrorCode::ConnectionFailed
    };
    let reason = if timed_out { "超时" } else { "失败" };
    let outcome = if phase == "command" {
        "unknown"
    } else {
        "notSent"
    };
    let note = if phase == "command" {
        "，命令可能已执行。请核对结果，勿重复执行。"
    } else {
        "，业务命令未发送。"
    };
    ApiError::new(code, format!("Redis {phase} {reason}{note}"))
        .with_details(serde_json::json!({"phase":phase,"outcome":outcome,"retryable":false}))
}

async fn exchange(
    reader: &mut BufReader<TcpStream>,
    deadline: tokio::time::Instant,
    phase: &str,
    args: &[String],
) -> Result<Resp2Value, ApiError> {
    tokio::time::timeout_at(deadline, async {
        reader
            .get_mut()
            .write_all(&encode_resp2_command(args))
            .await
            .map_err(|_| redis_failure(phase, false))?;
        read_resp2_value_boxed(reader, 0)
            .await
            .map_err(|_| redis_failure(phase, false))
    })
    .await
    .map_err(|_| redis_failure(phase, true))?
}

/// Executes a single short-lived RESP2 TCP round-trip (with optional AUTH + SELECT DB) over Tokio.
pub async fn run_live_redis_resp2(
    host: &str,
    port: u16,
    db: u8,
    password: Option<&str>,
    args: &[String],
) -> Result<Resp2Value, ApiError> {
    let stream = tokio::time::timeout(REDIS_CONNECT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| redis_failure("connect", true))?
        .map_err(|_| redis_failure("connect", false))?;
    let mut reader = BufReader::new(stream);
    let init = tokio::time::Instant::now() + REDIS_INIT;
    if let Some(pwd) = password.filter(|p| !p.is_empty()) {
        let reply = exchange(&mut reader, init, "auth", &["AUTH".into(), pwd.into()]).await?;
        if !matches!(reply, Resp2Value::SimpleString(ref s) if s=="OK") {
            return Err(redis_failure("auth", false));
        }
    }
    if db > 0 {
        let reply = exchange(
            &mut reader,
            init,
            "select",
            &["SELECT".into(), db.to_string()],
        )
        .await?;
        if !matches!(reply, Resp2Value::SimpleString(ref s) if s=="OK") {
            return Err(redis_failure("select", false));
        }
    }
    exchange(
        &mut reader,
        tokio::time::Instant::now() + REDIS_COMMAND,
        "command",
        args,
    )
    .await
}

#[derive(Debug, Clone)]
pub enum SandboxRedisValue {
    StringVal(String),
    HashVal(BTreeMap<String, String>),
    ListVal(Vec<String>),
    SetVal(Vec<String>),
}

#[derive(Debug, Clone)]
pub struct SandboxRedisEntry {
    pub value: SandboxRedisValue,
    pub ttl_seconds: i64, // -1 means persistent
}

impl SandboxRedisEntry {
    pub fn key_type(&self) -> &'static str {
        match self.value {
            SandboxRedisValue::StringVal(_) => "string",
            SandboxRedisValue::HashVal(_) => "hash",
            SandboxRedisValue::ListVal(_) => "list",
            SandboxRedisValue::SetVal(_) => "set",
        }
    }
}

/// Built-in local sandbox Redis store for immediate zero-Docker desktop inspection and unit tests.
pub struct SandboxRedisStore {
    entries: BTreeMap<String, SandboxRedisEntry>,
}

impl Default for SandboxRedisStore {
    fn default() -> Self {
        let mut entries = BTreeMap::new();
        for i in 1..=12 {
            entries.insert(
                format!("session:user:{i:03}"),
                SandboxRedisEntry {
                    value: SandboxRedisValue::StringVal(format!(
                        r#"{{"userId":{i},"role":"member","tier":"pro","active":true}}"#
                    )),
                    ttl_seconds: 1800 - (i as i64 * 45),
                },
            );
        }
        let mut rate_hash = BTreeMap::new();
        rate_hash.insert("limit".into(), "1000".into());
        rate_hash.insert("remaining".into(), "842".into());
        rate_hash.insert("window_sec".into(), "60".into());
        entries.insert(
            "ratelimit:api:gateway".into(),
            SandboxRedisEntry {
                value: SandboxRedisValue::HashVal(rate_hash),
                ttl_seconds: 42,
            },
        );
        entries.insert(
            "queue:order:webhooks".into(),
            SandboxRedisEntry {
                value: SandboxRedisValue::ListVal(vec![
                    "evt_ord_1871549203847192576".into(),
                    "evt_ord_1871549203847192577".into(),
                    "evt_ord_1871549203847192578".into(),
                ]),
                ttl_seconds: -1,
            },
        );
        entries.insert(
            "feature:flags:enabled".into(),
            SandboxRedisEntry {
                value: SandboxRedisValue::SetVal(vec![
                    "streaming_v1".into(),
                    "schema_diff".into(),
                    "ai_schema_only".into(),
                ]),
                ttl_seconds: -1,
            },
        );
        Self { entries }
    }
}

impl SandboxRedisStore {
    /// True cursor-based SCAN paginating across sorted keys (NEVER fixed to cursor=0!).
    pub fn scan(
        &self,
        cursor: &str,
        pattern: &str,
        count: usize,
    ) -> Result<RedisScanResponse, ApiError> {
        let start_idx: usize = cursor.trim().parse().map_err(|_| {
            ApiError::new(
                ErrorCode::InvalidRequest,
                format!("invalid Redis SCAN cursor '{cursor}'"),
            )
        })?;
        let limit = count.clamp(1, MAX_REDIS_SCAN_COUNT);
        let matched: Vec<RedisKeySummary> = self
            .entries
            .iter()
            .filter(|(k, _)| glob_match(pattern, k))
            .map(|(k, v)| RedisKeySummary {
                key: k.clone(),
                key_type: v.key_type().to_string(),
                ttl_seconds: v.ttl_seconds,
            })
            .collect();

        if start_idx >= matched.len() {
            return Ok(RedisScanResponse {
                cursor: cursor.to_string(),
                next_cursor: "0".to_string(),
                items: vec![],
                total_matched_in_page: 0,
            });
        }

        let end = (start_idx + limit).min(matched.len());
        let next_cursor = if end >= matched.len() {
            "0".to_string()
        } else {
            end.to_string()
        };
        let items = matched[start_idx..end].to_vec();
        let total_matched_in_page = items.len();
        Ok(RedisScanResponse {
            cursor: cursor.to_string(),
            next_cursor,
            items,
            total_matched_in_page,
        })
    }

    pub fn exec(&mut self, args: &[String]) -> Result<String, ApiError> {
        let cmd = args[0].to_ascii_uppercase();
        match cmd.as_str() {
            "PING" => Ok(args.get(1).cloned().unwrap_or_else(|| "PONG".into())),
            "ECHO" => Ok(args.get(1).cloned().unwrap_or_default()),
            "DBSIZE" => Ok(format!("(integer) {}", self.entries.len())),
            "INFO" => Ok(format!(
                "# Server\nredis_version:7.2.4-rivet-sandbox\n# Keyspace\ndb0:keys={}",
                self.entries.len()
            )),
            "TYPE" => {
                let k = args
                    .get(1)
                    .ok_or_else(|| ApiError::new(ErrorCode::InvalidRequest, "TYPE requires key"))?;
                Ok(self
                    .entries
                    .get(k)
                    .map(|e| e.key_type())
                    .unwrap_or("none")
                    .into())
            }
            "TTL" | "PTTL" => {
                let k = args
                    .get(1)
                    .ok_or_else(|| ApiError::new(ErrorCode::InvalidRequest, "TTL requires key"))?;
                let ttl = self.entries.get(k).map(|e| e.ttl_seconds).unwrap_or(-2);
                Ok(format!(
                    "(integer) {}",
                    if cmd == "PTTL" && ttl > 0 {
                        ttl * 1000
                    } else {
                        ttl
                    }
                ))
            }
            "EXISTS" => {
                let k = args.get(1).ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "EXISTS requires key")
                })?;
                Ok(format!(
                    "(integer) {}",
                    if self.entries.contains_key(k) { 1 } else { 0 }
                ))
            }
            "GET" => {
                let k = args
                    .get(1)
                    .ok_or_else(|| ApiError::new(ErrorCode::InvalidRequest, "GET requires key"))?;
                match self.entries.get(k) {
                    None => Ok("(nil)".into()),
                    Some(e) => match &e.value {
                        SandboxRedisValue::StringVal(s) => Ok(s.clone()),
                        _ => Err(ApiError::new(
                            ErrorCode::InvalidRequest,
                            "WRONGTYPE Operation against a key holding the wrong kind of value",
                        )),
                    },
                }
            }
            "HGETALL" => {
                let k = args.get(1).ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "HGETALL requires key")
                })?;
                match self.entries.get(k) {
                    None => Ok("(empty array)".into()),
                    Some(e) => match &e.value {
                        SandboxRedisValue::HashVal(map) => {
                            Ok(serde_json::to_string_pretty(map).unwrap_or_default())
                        }
                        _ => Err(ApiError::new(
                            ErrorCode::InvalidRequest,
                            "WRONGTYPE expected hash",
                        )),
                    },
                }
            }
            "LRANGE" => {
                let k = args.get(1).ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "LRANGE requires key")
                })?;
                match self.entries.get(k) {
                    None => Ok("(empty array)".into()),
                    Some(e) => match &e.value {
                        SandboxRedisValue::ListVal(items) => {
                            Ok(serde_json::to_string_pretty(items).unwrap_or_default())
                        }
                        _ => Err(ApiError::new(
                            ErrorCode::InvalidRequest,
                            "WRONGTYPE expected list",
                        )),
                    },
                }
            }
            "SMEMBERS" => {
                let k = args.get(1).ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "SMEMBERS requires key")
                })?;
                match self.entries.get(k) {
                    None => Ok("(empty array)".into()),
                    Some(e) => match &e.value {
                        SandboxRedisValue::SetVal(items) => {
                            Ok(serde_json::to_string_pretty(items).unwrap_or_default())
                        }
                        _ => Err(ApiError::new(
                            ErrorCode::InvalidRequest,
                            "WRONGTYPE expected set",
                        )),
                    },
                }
            }
            "SCAN" => {
                let cursor = args.get(1).map(String::as_str).unwrap_or("0");
                let mut pattern = "*";
                let mut count = 10usize;
                let mut i = 2;
                while i + 1 < args.len() {
                    if args[i].eq_ignore_ascii_case("MATCH") {
                        pattern = &args[i + 1];
                        i += 2;
                    } else if args[i].eq_ignore_ascii_case("COUNT") {
                        count = args[i + 1].parse().unwrap_or(10);
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                let res = self.scan(cursor, pattern, count)?;
                let keys: Vec<&str> = res.items.iter().map(|it| it.key.as_str()).collect();
                Ok(format!(
                    "cursor={} keys=[{}]",
                    res.next_cursor,
                    keys.join(", ")
                ))
            }
            "KEYS" => {
                let pattern = args.get(1).map(String::as_str).unwrap_or("*");
                let keys: Vec<&str> = self
                    .entries
                    .keys()
                    .filter(|k| glob_match(pattern, k))
                    .map(String::as_str)
                    .collect();
                Ok(keys.join("\n"))
            }
            "SET" => {
                if args.len() < 3 {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        "SET requires key and value",
                    ));
                }
                let ttl = self
                    .entries
                    .get(&args[1])
                    .map(|e| e.ttl_seconds)
                    .unwrap_or(-1);
                self.entries.insert(
                    args[1].clone(),
                    SandboxRedisEntry {
                        value: SandboxRedisValue::StringVal(args[2].clone()),
                        ttl_seconds: ttl,
                    },
                );
                Ok("OK".into())
            }
            "DEL" | "UNLINK" => {
                if args.len() < 2 {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        "DEL requires at least one key",
                    ));
                }
                let mut removed = 0usize;
                for k in &args[1..] {
                    if self.entries.remove(k).is_some() {
                        removed += 1;
                    }
                }
                Ok(format!("(integer) {removed}"))
            }
            "EXPIRE" => {
                if args.len() < 3 {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        "EXPIRE requires key and seconds",
                    ));
                }
                let secs: i64 = args[2].parse().map_err(|_| {
                    ApiError::new(ErrorCode::InvalidRequest, "EXPIRE seconds must be integer")
                })?;
                if let Some(entry) = self.entries.get_mut(&args[1]) {
                    entry.ttl_seconds = secs;
                    Ok("(integer) 1".into())
                } else {
                    Ok("(integer) 0".into())
                }
            }
            "PERSIST" => {
                let k = args.get(1).ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "PERSIST requires key")
                })?;
                if let Some(entry) = self.entries.get_mut(k) {
                    entry.ttl_seconds = -1;
                    Ok("(integer) 1".into())
                } else {
                    Ok("(integer) 0".into())
                }
            }
            other => Err(ApiError::new(
                ErrorCode::UnsupportedCapability,
                format!("Redis sandbox does not implement command '{other}'"),
            )),
        }
    }
}

pub struct RedisSessionEntry {
    pub summary: RedisSessionSummary,
    pub credential_ref: Option<String>,
    pub sandbox: Option<Mutex<SandboxRedisStore>>,
}

/// Thread-safe registry managing Redis workbench sessions (built-in sandbox + live RESP2 TCP connections).
pub struct RedisWorkbenchRegistry {
    sessions: Mutex<HashMap<String, std::sync::Arc<RedisSessionEntry>>>,
}

impl Default for RedisWorkbenchRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl RedisWorkbenchRegistry {
    pub fn new() -> Self {
        let mut map = HashMap::new();
        let demo = std::sync::Arc::new(RedisSessionEntry {
            summary: RedisSessionSummary {
                session_id: "redis-sandbox".into(),
                name: "Session Redis (Sandbox)".into(),
                environment: Environment::Staging,
                host: "127.0.0.1".into(),
                port: 6379,
                db: 0,
                read_only: false,
                is_sandbox: true,
                generation: 1,
            },
            credential_ref: None,
            sandbox: Some(Mutex::new(SandboxRedisStore::default())),
        });
        map.insert("redis-sandbox".into(), demo);
        Self {
            sessions: Mutex::new(map),
        }
    }

    pub fn list(&self) -> Vec<RedisSessionSummary> {
        let guard = self.sessions.lock().unwrap();
        let mut out: Vec<RedisSessionSummary> = guard.values().map(|e| e.summary.clone()).collect();
        out.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        out
    }

    pub fn get(&self, session_id: &str) -> Result<std::sync::Arc<RedisSessionEntry>, ApiError> {
        self.sessions
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("Redis session '{session_id}' not found"),
                )
            })
    }

    pub fn validate_lease(
        &self,
        session_id: &str,
        generation: u64,
    ) -> Result<RedisSessionSummary, ApiError> {
        let entry = self.get(session_id)?;
        if entry.summary.generation != generation {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "Redis session '{session_id}' generation mismatch: expected {}, got {generation}",
                    entry.summary.generation
                ),
            ));
        }
        Ok(entry.summary.clone())
    }

    pub fn insert(&self, entry: RedisSessionEntry) -> RedisSessionSummary {
        let summary = entry.summary.clone();
        self.sessions
            .lock()
            .unwrap()
            .insert(summary.session_id.clone(), std::sync::Arc::new(entry));
        summary
    }
}

pub fn now_ms_since(start: Instant) -> u64 {
    start.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}
