use crate::api::protocol_v1::{ApiError, ErrorCode};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlDialect {
    Sqlite,
    Mysql,
    Postgres,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlExecutionMode {
    ReadOnly,
    Write,
    Ddl,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QualifiedName {
    pub schema: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum StatementKind {
    Select,
    Explain,
    /// Aggregate execution result only; never accepted as a SQL keyword.
    Script,
    Insert,
    Update,
    Delete,
    Truncate,
    Drop,
    Alter,
    Create,
    Call,
    DoBlock,
    Prepare,
    Execute,
    Copy,
    Pragma,
    Transaction,
    Set,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementAnalysis {
    pub index: usize,
    pub kind: StatementKind,
    pub is_write: bool,
    pub is_ddl: bool,
    pub has_where: bool,
    pub is_dangerous: bool,
    pub target_objects: Vec<QualifiedName>,
    pub summary: String,
}

#[derive(Debug, Clone)]
pub struct SqlGuardRequest<'a> {
    pub dialect: SqlDialect,
    pub sql: &'a str,
    pub mode: SqlExecutionMode,
    pub allow_multi_statement: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlAnalysis {
    pub statements: Vec<StatementAnalysis>,
    pub normalized_sql_hash: String,
    pub target_objects: Vec<QualifiedName>,
    pub requires_confirmation: bool,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum SqlGuardError {
    #[error("invalid SQL: {0}")]
    InvalidSql(String),
    #[error("SQL parse failed (fail-closed): {0}")]
    ParseFailed(String),
    #[error("multi-statement script blocked ({count} statements)")]
    MultiStatementBlocked { count: usize },
    #[error("SQL write/DDL blocked in {mode:?} mode: {reason}")]
    WriteBlocked {
        mode: SqlExecutionMode,
        reason: String,
    },
    #[error("dangerous SQL requires explicit confirmation: {reason}")]
    DangerousConfirmationRequired { reason: String },
}

impl From<SqlGuardError> for ApiError {
    fn from(err: SqlGuardError) -> Self {
        let code = match &err {
            SqlGuardError::InvalidSql(_) => ErrorCode::InvalidSql,
            SqlGuardError::ParseFailed(_) => ErrorCode::SqlParseFailed,
            SqlGuardError::MultiStatementBlocked { .. } => ErrorCode::MultiStatementBlocked,
            SqlGuardError::WriteBlocked { .. } => ErrorCode::SqlWriteBlocked,
            SqlGuardError::DangerousConfirmationRequired { .. } => {
                ErrorCode::DangerousSqlConfirmationRequired
            }
        };
        ApiError::new(code, err.to_string())
    }
}

pub trait SqlGuard: Send + Sync {
    fn analyze(&self, req: SqlGuardRequest<'_>) -> Result<SqlAnalysis, SqlGuardError>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultSqlGuard;

impl SqlGuard for DefaultSqlGuard {
    fn analyze(&self, req: SqlGuardRequest<'_>) -> Result<SqlAnalysis, SqlGuardError> {
        let tokens = tokenize_sql(req.dialect, req.sql)?;
        if tokens.is_empty() {
            return Err(SqlGuardError::InvalidSql(
                "SQL contains no executable tokens".into(),
            ));
        }

        let raw_stmts = split_statements(&tokens)?;
        if raw_stmts.is_empty() {
            return Err(SqlGuardError::InvalidSql(
                "SQL contains no executable statements".into(),
            ));
        }

        if raw_stmts.len() > 1 && !req.allow_multi_statement {
            return Err(SqlGuardError::MultiStatementBlocked {
                count: raw_stmts.len(),
            });
        }

        let mut statements = Vec::with_capacity(raw_stmts.len());
        let mut all_targets = Vec::new();
        let mut requires_confirmation = false;

        for (idx, stmt_tokens) in raw_stmts.iter().enumerate() {
            let analysis = analyze_single_statement(req.dialect, idx, stmt_tokens)?;
            match req.mode {
                SqlExecutionMode::ReadOnly => {
                    if analysis.is_write || analysis.is_ddl {
                        return Err(SqlGuardError::WriteBlocked {
                            mode: req.mode,
                            reason: format!(
                                "statement #{} ({:?}) is not permitted in ReadOnly mode: {}",
                                idx + 1,
                                analysis.kind,
                                analysis.summary
                            ),
                        });
                    }
                }
                SqlExecutionMode::Write => {
                    if analysis.is_ddl {
                        return Err(SqlGuardError::WriteBlocked {
                            mode: req.mode,
                            reason: format!(
                                "statement #{} ({:?}) requires DDL mode: {}",
                                idx + 1,
                                analysis.kind,
                                analysis.summary
                            ),
                        });
                    }
                }
                SqlExecutionMode::Ddl => {}
            }

            if analysis.is_dangerous {
                requires_confirmation = true;
            }
            all_targets.extend(analysis.target_objects.clone());
            statements.push(analysis);
        }

        let normalized_sql_hash = hash_normalized_statements(&raw_stmts);

        Ok(SqlAnalysis {
            statements,
            normalized_sql_hash,
            target_objects: all_targets,
            requires_confirmation,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    Word(String), // Uppercase canonical keyword/unquoted identifier
    QuotedIdent(String),
    StringLit,
    NumberLit,
    DollarString,
    LParen,
    RParen,
    Comma,
    Dot,
    Semicolon,
    Eq,
    Symbol(char),
}

pub(crate) fn dash_comment(dialect: SqlDialect, after: Option<char>) -> bool {
    dialect != SqlDialect::Mysql
        || after.is_none_or(|c| c.is_ascii_whitespace() || c.is_ascii_control())
}

fn line_end(dialect: SqlDialect, c: char) -> bool {
    c == '\n' || (dialect == SqlDialect::Postgres && c == '\r')
}

fn tokenize_sql(dialect: SqlDialect, sql: &str) -> Result<Vec<Token>, SqlGuardError> {
    let mut tokens = Vec::new();
    scan_sql(
        dialect,
        &sql.chars().collect::<Vec<_>>(),
        &mut 0,
        |token, _, _| tokens.push(token),
    )?;
    Ok(tokens)
}

// A single lexer owns both the guard and the exact offsets used for execution.
fn scan_sql(
    dialect: SqlDialect,
    chars: &[char],
    cursor: &mut usize,
    mut visit: impl FnMut(Token, usize, usize),
) -> Result<(), SqlGuardError> {
    if chars.contains(&'\0') {
        return Err(SqlGuardError::ParseFailed(
            "SQL contains a NUL character".into(),
        ));
    }
    let len = chars.len();
    let mut i = 0;

    while i < len {
        let c = chars[i];
        *cursor = i;
        let offset = i;
        let mut emit = |token, end| visit(token, offset, end);

        // 1. Handle ALL Unicode whitespace (NBSP, ideographic space, BOM, etc.)
        if c.is_whitespace() || c == '\u{FEFF}' {
            i += 1;
            continue;
        }

        // 2. Line comment: -- ... \n
        if c == '-'
            && chars.get(i + 1) == Some(&'-')
            && dash_comment(dialect, chars.get(i + 2).copied())
        {
            i += 2;
            while i < len && !line_end(dialect, chars[i]) {
                i += 1;
            }
            continue;
        }

        // 3. MySQL # line comment
        if c == '#' {
            if dialect == SqlDialect::Mysql {
                i += 1;
                while i < len && !line_end(dialect, chars[i]) {
                    i += 1;
                }
                continue;
            }
            // In Postgres, `#` can be an operator (e.g. JSONB `#>` / `#>>`), tokenize as symbol
            emit(Token::Symbol('#'), i + 1);
            i += 1;
            continue;
        }

        // 4. Block comment: /* ... */ (with MySQL executable comment rejection & PG nesting)
        if c == '/' && i + 1 < len && chars[i + 1] == '*' {
            if dialect == SqlDialect::Mysql && i + 2 < len && chars[i + 2] == '!' {
                return Err(SqlGuardError::ParseFailed(
                    "MySQL executable conditional comments (/*! ... */) are rejected".into(),
                ));
            }
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if dialect == SqlDialect::Postgres
                    && chars[i] == '/'
                    && i + 1 < len
                    && chars[i + 1] == '*'
                {
                    depth += 1;
                    i += 2;
                } else if chars[i] == '*' && i + 1 < len && chars[i + 1] == '/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if depth != 0 {
                return Err(SqlGuardError::ParseFailed(
                    "unterminated block comment".into(),
                ));
            }
            continue;
        }

        // 5. PostgreSQL dollar-quoted string: $tag$...$tag$
        if c == '$' && dialect == SqlDialect::Postgres {
            if let Some((tag_end, tag)) = parse_dollar_tag(chars, i) {
                i = tag_end;
                let mut closed = false;
                while i < len {
                    if chars[i] == '$' {
                        if let Some((close_end, close_tag)) = parse_dollar_tag(chars, i) {
                            if close_tag == tag {
                                i = close_end;
                                closed = true;
                                break;
                            }
                        }
                    }
                    i += 1;
                }
                if !closed {
                    return Err(SqlGuardError::ParseFailed(
                        "unterminated PostgreSQL dollar-quoted string".into(),
                    ));
                }
                emit(Token::DollarString, i);
                continue;
            }
        }

        // 6. Single-quoted string literal (with PG E'...' / MySQL backslash escape support)
        if c == '\'' {
            let backslash_escape = dialect == SqlDialect::Mysql;
            i = consume_single_quoted(chars, i, backslash_escape)?;
            emit(Token::StringLit, i);
            continue;
        }
        if dialect == SqlDialect::Postgres
            && (c == 'e' || c == 'E')
            && i + 1 < len
            && chars[i + 1] == '\''
        {
            i = consume_single_quoted(chars, i + 1, true)?;
            emit(Token::StringLit, i);
            continue;
        }

        // 7. Double-quoted identifier
        if c == '"' {
            let (next_i, ident) =
                consume_quoted_ident(chars, i, '"', dialect == SqlDialect::Mysql)?;
            i = next_i;
            emit(Token::QuotedIdent(ident), i);
            continue;
        }

        // 8. Backtick-quoted identifier (MySQL / SQLite)
        if c == '`' {
            if dialect == SqlDialect::Postgres {
                return Err(SqlGuardError::ParseFailed(
                    "unexpected backtick in PostgreSQL dialect".into(),
                ));
            }
            let (next_i, ident) = consume_quoted_ident(chars, i, '`', false)?;
            i = next_i;
            emit(Token::QuotedIdent(ident), i);
            continue;
        }

        // 9. Bracket-quoted identifier (SQLite)
        if c == '[' && dialect == SqlDialect::Sqlite {
            i += 1;
            let mut ident = String::new();
            let mut closed = false;
            while i < len {
                if chars[i] == ']' {
                    i += 1;
                    closed = true;
                    break;
                }
                ident.push(chars[i]);
                i += 1;
            }
            if !closed {
                return Err(SqlGuardError::ParseFailed(
                    "unterminated bracket identifier".into(),
                ));
            }
            emit(Token::QuotedIdent(ident), i);
            continue;
        }

        // 10. Numbers
        if c.is_ascii_digit() {
            i += 1;
            while i < len
                && (chars[i].is_ascii_alphanumeric() || chars[i] == '.' || chars[i] == '_')
            {
                i += 1;
            }
            emit(Token::NumberLit, i);
            continue;
        }

        // 11. Words (keywords / unquoted identifiers)
        if is_word_start(c) {
            let start = i;
            i += 1;
            while i < len && is_word_continue(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            emit(Token::Word(word.to_ascii_uppercase()), i);
            continue;
        }

        // 12. Punctuation / operators
        match c {
            '(' => emit(Token::LParen, i + 1),
            ')' => emit(Token::RParen, i + 1),
            ',' => emit(Token::Comma, i + 1),
            '.' => emit(Token::Dot, i + 1),
            ';' => emit(Token::Semicolon, i + 1),
            '=' => emit(Token::Eq, i + 1),
            other => emit(Token::Symbol(other), i + 1),
        }
        i += 1;
    }

    Ok(())
}

fn parse_dollar_tag(chars: &[char], start: usize) -> Option<(usize, String)> {
    if chars.get(start) != Some(&'$') {
        return None;
    }
    let mut i = start + 1;
    while i < chars.len() {
        let c = chars[i];
        if c == '$' {
            let tag: String = chars[start + 1..i].iter().collect();
            return Some((i + 1, tag));
        }
        if !(c == '_' || c.is_alphabetic() || (i > start + 1 && c.is_ascii_digit())) {
            return None;
        }
        i += 1;
    }
    None
}

fn consume_single_quoted(
    chars: &[char],
    start: usize,
    backslash_escape: bool,
) -> Result<usize, SqlGuardError> {
    let mut i = start + 1;
    while i < chars.len() {
        let c = chars[i];
        if backslash_escape && c == '\\' {
            if i + 1 >= chars.len() {
                return Err(SqlGuardError::ParseFailed(
                    "unterminated escape sequence in string literal".into(),
                ));
            }
            i += 2;
            continue;
        }
        if c == '\'' {
            if i + 1 < chars.len() && chars[i + 1] == '\'' {
                i += 2;
                continue;
            }
            return Ok(i + 1);
        }
        i += 1;
    }
    Err(SqlGuardError::ParseFailed(
        "unterminated single-quoted string literal".into(),
    ))
}

fn consume_quoted_ident(
    chars: &[char],
    start: usize,
    quote: char,
    backslash: bool,
) -> Result<(usize, String), SqlGuardError> {
    let mut i = start + 1;
    let mut ident = String::new();
    while i < chars.len() {
        let c = chars[i];
        if backslash && c == '\\' && i + 1 < chars.len() {
            ident.push(chars[i + 1]);
            i += 2;
            continue;
        }
        if c == quote {
            if i + 1 < chars.len() && chars[i + 1] == quote {
                ident.push(quote);
                i += 2;
                continue;
            }
            return Ok((i + 1, ident));
        }
        ident.push(c);
        i += 1;
    }
    Err(SqlGuardError::ParseFailed(format!(
        "unterminated {quote}-quoted identifier"
    )))
}

fn is_word_start(c: char) -> bool {
    c.is_alphabetic() || c == '_'
}

fn is_word_continue(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn split_statements(tokens: &[Token]) -> Result<Vec<&[Token]>, SqlGuardError> {
    let mut stmts = Vec::new();
    let mut start = 0usize;
    let mut depth = 0i32;

    for (idx, tok) in tokens.iter().enumerate() {
        match tok {
            Token::LParen => depth += 1,
            Token::RParen => {
                depth -= 1;
                if depth < 0 {
                    return Err(SqlGuardError::ParseFailed(
                        "unmatched closing parenthesis".into(),
                    ));
                }
            }
            Token::Semicolon if depth == 0 => {
                if idx > start {
                    stmts.push(&tokens[start..idx]);
                }
                start = idx + 1;
            }
            _ => {}
        }
    }

    if depth != 0 {
        return Err(SqlGuardError::ParseFailed(
            "unclosed opening parenthesis".into(),
        ));
    }

    if start < tokens.len() {
        stmts.push(&tokens[start..]);
    }
    Ok(stmts)
}

fn word_at(tokens: &[Token], idx: usize) -> Option<&str> {
    match tokens.get(idx) {
        Some(Token::Word(w)) => Some(w.as_str()),
        _ => None,
    }
}

fn ident_at(tokens: &[Token], idx: usize) -> Option<String> {
    match tokens.get(idx) {
        Some(Token::Word(w)) => Some(w.to_ascii_lowercase()),
        Some(Token::QuotedIdent(q)) => Some(q.clone()),
        _ => None,
    }
}

fn parse_qualified_name(tokens: &[Token], idx: usize) -> Option<(QualifiedName, usize)> {
    let first = ident_at(tokens, idx)?;
    if matches!(tokens.get(idx + 1), Some(Token::Dot)) {
        let second = ident_at(tokens, idx + 2)?;
        Some((
            QualifiedName {
                schema: Some(first),
                name: second,
            },
            idx + 3,
        ))
    } else {
        Some((
            QualifiedName {
                schema: None,
                name: first,
            },
            idx + 1,
        ))
    }
}

fn has_top_level_non_empty_where(tokens: &[Token]) -> bool {
    let mut depth = 0i32;
    for (idx, tok) in tokens.iter().enumerate() {
        match tok {
            Token::LParen => depth += 1,
            Token::RParen => depth -= 1,
            Token::Word(w) if depth == 0 && w == "WHERE" => {
                // Must have at least one predicate token following WHERE
                return idx + 1 < tokens.len();
            }
            _ => {}
        }
    }
    false
}

fn scan_contains_write_keywords(tokens: &[Token]) -> bool {
    for tok in tokens {
        if let Token::Word(w) = tok {
            if matches!(
                w.as_str(),
                "INSERT"
                    | "UPDATE"
                    | "DELETE"
                    | "MERGE"
                    | "REPLACE"
                    | "TRUNCATE"
                    | "DROP"
                    | "ALTER"
                    | "CREATE"
                    | "CALL"
                    | "DO"
                    | "PREPARE"
                    | "EXECUTE"
                    | "COPY"
                    | "ATTACH"
                    | "DETACH"
            ) {
                return true;
            }
        }
    }
    false
}

fn analyze_single_statement(
    dialect: SqlDialect,
    index: usize,
    tokens: &[Token],
) -> Result<StatementAnalysis, SqlGuardError> {
    if tokens.is_empty() {
        return Err(SqlGuardError::InvalidSql("empty statement".into()));
    }

    // Strip wrapping parentheses only if the entire statement is `(SELECT ...)`
    let tokens = strip_outer_parens(tokens);

    let first = word_at(tokens, 0).ok_or_else(|| {
        SqlGuardError::ParseFailed("statement does not start with a recognized SQL keyword".into())
    })?;

    match first {
        "WITH" => analyze_with_cte(dialect, index, tokens),
        "SELECT" | "VALUES" | "TABLE" => analyze_select(dialect, index, tokens),
        "SHOW" | "DESCRIBE" | "DESC" => {
            if dialect == SqlDialect::Sqlite {
                return Err(SqlGuardError::ParseFailed(format!(
                    "keyword '{first}' is not a valid SQLite statement"
                )));
            }
            Ok(StatementAnalysis {
                index,
                kind: StatementKind::Select,
                is_write: false,
                is_ddl: false,
                has_where: false,
                is_dangerous: false,
                target_objects: Vec::new(),
                summary: format!("read-only metadata inspection ({first})"),
            })
        }
        "EXPLAIN" => analyze_explain(dialect, index, tokens),
        "INSERT" | "REPLACE" | "MERGE" => analyze_insert_like(index, tokens, first),
        "UPDATE" => analyze_update(index, tokens),
        "DELETE" => analyze_delete(index, tokens),
        "TRUNCATE" => analyze_truncate(index, tokens),
        "DROP" => analyze_drop(index, tokens),
        "CREATE" => analyze_ddl_simple(index, tokens, StatementKind::Create, "CREATE"),
        "ALTER" => analyze_ddl_simple(index, tokens, StatementKind::Alter, "ALTER"),
        "CALL" | "EXEC" => Ok(StatementAnalysis {
            index,
            kind: StatementKind::Call,
            is_write: true,
            is_ddl: false,
            has_where: false,
            is_dangerous: false,
            target_objects: parse_qualified_name(tokens, 1)
                .map(|(q, _)| vec![q])
                .unwrap_or_default(),
            summary: format!("stored procedure invocation ({first}) treated as write"),
        }),
        "DO" => Ok(StatementAnalysis {
            index,
            kind: StatementKind::DoBlock,
            is_write: true,
            is_ddl: false,
            has_where: false,
            is_dangerous: false,
            target_objects: Vec::new(),
            summary: "anonymous DO block treated as write".into(),
        }),
        "PREPARE" => Ok(StatementAnalysis {
            index,
            kind: StatementKind::Prepare,
            is_write: true,
            is_ddl: false,
            has_where: false,
            is_dangerous: false,
            target_objects: Vec::new(),
            summary: "dynamic PREPARE statement treated as write".into(),
        }),
        "EXECUTE" | "DEALLOCATE" => Ok(StatementAnalysis {
            index,
            kind: StatementKind::Execute,
            is_write: true,
            is_ddl: false,
            has_where: false,
            is_dangerous: false,
            target_objects: Vec::new(),
            summary: format!("dynamic {first} statement treated as write"),
        }),
        "COPY" => Ok(StatementAnalysis {
            index,
            kind: StatementKind::Copy,
            is_write: true,
            is_ddl: false,
            has_where: false,
            is_dangerous: false,
            target_objects: parse_qualified_name(tokens, 1)
                .map(|(q, _)| vec![q])
                .unwrap_or_default(),
            summary: "COPY statement treated as write".into(),
        }),
        "PRAGMA" => analyze_pragma(dialect, index, tokens),
        "BEGIN" | "START" | "COMMIT" | "ROLLBACK" | "SAVEPOINT" | "RELEASE" => {
            Ok(StatementAnalysis {
                index,
                kind: StatementKind::Transaction,
                is_write: true,
                is_ddl: false,
                has_where: false,
                is_dangerous: false,
                target_objects: Vec::new(),
                summary: format!("transaction control ({first}) requires explicit session control"),
            })
        }
        "SET" | "RESET" | "USE" | "ATTACH" | "DETACH" | "VACUUM" | "REINDEX" | "GRANT"
        | "REVOKE" | "RENAME" | "LOCK" | "UNLOCK" | "LOAD" | "LISTEN" | "UNLISTEN" | "NOTIFY"
        | "DISCARD" | "CLUSTER" | "CHECKPOINT" | "REFRESH" | "COMMENT" | "SECURITY" => {
            Ok(StatementAnalysis {
                index,
                kind: StatementKind::Set,
                is_write: true,
                is_ddl: matches!(
                    first,
                    "ATTACH" | "DETACH" | "GRANT" | "REVOKE" | "RENAME" | "COMMENT" | "SECURITY"
                ),
                has_where: false,
                is_dangerous: false,
                target_objects: Vec::new(),
                summary: format!("session/admin statement ({first}) treated as write"),
            })
        }
        other => Err(SqlGuardError::ParseFailed(format!(
            "unrecognized or unsupported SQL statement starting with '{other}'"
        ))),
    }
}

fn strip_outer_parens(mut tokens: &[Token]) -> &[Token] {
    while tokens.len() >= 2
        && matches!(tokens.first(), Some(Token::LParen))
        && matches!(tokens.last(), Some(Token::RParen))
    {
        let mut depth = 0i32;
        let mut wraps_whole = true;
        for (idx, tok) in tokens.iter().enumerate() {
            match tok {
                Token::LParen => depth += 1,
                Token::RParen => {
                    depth -= 1;
                    if depth == 0 && idx + 1 < tokens.len() {
                        wraps_whole = false;
                        break;
                    }
                }
                _ => {}
            }
        }
        if wraps_whole {
            tokens = &tokens[1..tokens.len() - 1];
        } else {
            break;
        }
    }
    tokens
}

fn analyze_select(
    dialect: SqlDialect,
    index: usize,
    tokens: &[Token],
) -> Result<StatementAnalysis, SqlGuardError> {
    if tokens.len() < 2 {
        return Err(SqlGuardError::ParseFailed(
            "incomplete SELECT/VALUES statement".into(),
        ));
    }
    // Check for side-effecting SELECT clauses:
    // - SELECT ... INTO <table/outfile>
    // - SELECT ... FOR UPDATE / LOCK IN SHARE MODE
    let mut depth = 0i32;
    let mut saw_from = false;
    for (idx, tok) in tokens.iter().enumerate() {
        match tok {
            Token::LParen => depth += 1,
            Token::RParen => depth -= 1,
            Token::Word(w) if depth == 0 => {
                if w == "FROM" {
                    saw_from = true;
                } else if w == "INTO" {
                    // SELECT ... INTO table (PG) or SELECT ... INTO OUTFILE/DUMPFILE (MySQL)
                    if !saw_from
                        || (dialect == SqlDialect::Mysql
                            && matches!(
                                word_at(tokens, idx + 1),
                                Some("OUTFILE") | Some("DUMPFILE")
                            ))
                    {
                        return Ok(StatementAnalysis {
                            index,
                            kind: StatementKind::Select,
                            is_write: true,
                            is_ddl: !saw_from,
                            has_where: has_top_level_non_empty_where(tokens),
                            is_dangerous: false,
                            target_objects: Vec::new(),
                            summary: "SELECT INTO treated as write/file output".into(),
                        });
                    }
                } else if w == "FOR"
                    && matches!(word_at(tokens, idx + 1), Some("UPDATE") | Some("NO"))
                {
                    return Ok(StatementAnalysis {
                        index,
                        kind: StatementKind::Select,
                        is_write: true,
                        is_ddl: false,
                        has_where: has_top_level_non_empty_where(tokens),
                        is_dangerous: false,
                        target_objects: Vec::new(),
                        summary: "SELECT ... FOR UPDATE acquires write locks".into(),
                    });
                }
            }
            _ => {}
        }
    }

    // Also fail-safe if a subquery hides a write keyword
    if scan_contains_write_keywords(tokens) {
        return Ok(StatementAnalysis {
            index,
            kind: StatementKind::Select,
            is_write: true,
            is_ddl: false,
            has_where: has_top_level_non_empty_where(tokens),
            is_dangerous: false,
            target_objects: Vec::new(),
            summary: "SELECT contains nested data-modifying keyword".into(),
        });
    }

    // In PostgreSQL, block well-known side-effecting admin/file/sequence functions in ReadOnly mode
    if dialect == SqlDialect::Postgres && contains_pg_side_effect_function(tokens) {
        return Ok(StatementAnalysis {
            index,
            kind: StatementKind::Select,
            is_write: true,
            is_ddl: false,
            has_where: has_top_level_non_empty_where(tokens),
            is_dangerous: false,
            target_objects: Vec::new(),
            summary: "SELECT invokes side-effecting PostgreSQL administrative/mutation function"
                .into(),
        });
    }

    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Select,
        is_write: false,
        is_ddl: false,
        has_where: has_top_level_non_empty_where(tokens),
        is_dangerous: false,
        target_objects: Vec::new(),
        summary: "read-only SELECT query".into(),
    })
}

fn contains_pg_side_effect_function(tokens: &[Token]) -> bool {
    for (idx, tok) in tokens.iter().enumerate() {
        let name = match tok {
            Token::Word(w) => w.as_str(),
            Token::QuotedIdent(q) => q.as_str(),
            _ => continue,
        };
        if !matches!(tokens.get(idx + 1), Some(Token::LParen)) {
            continue;
        }
        let upper = name.to_ascii_uppercase();
        if matches!(
            upper.as_str(),
            "PG_TERMINATE_BACKEND"
                | "PG_CANCEL_BACKEND"
                | "PG_RELOAD_CONF"
                | "PG_ROTATE_LOGFILE"
                | "PG_WRITE_FILE"
                | "PG_FILE_WRITE"
                | "PG_FILE_UNLINK"
                | "PG_FILE_RENAME"
                | "LO_IMPORT"
                | "LO_EXPORT"
                | "LO_UNLINK"
                | "SETVAL"
                | "NEXTVAL"
                | "SET_CONFIG"
                | "DBLINK_EXEC"
        ) {
            return true;
        }
    }
    false
}

fn analyze_with_cte(
    dialect: SqlDialect,
    index: usize,
    tokens: &[Token],
) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    if word_at(tokens, i) == Some("RECURSIVE") {
        i += 1;
    }

    let mut cte_has_write = false;
    let mut cte_is_dangerous = false;
    let mut targets = Vec::new();

    loop {
        // Expect CTE name
        if ident_at(tokens, i).is_none() {
            return Err(SqlGuardError::ParseFailed(
                "expected CTE name after WITH".into(),
            ));
        }
        i += 1;

        // Optional column list: (col1, col2)
        if matches!(tokens.get(i), Some(Token::LParen)) {
            i = skip_balanced_parens(tokens, i)?;
        }

        // Expect AS
        if word_at(tokens, i) != Some("AS") {
            return Err(SqlGuardError::ParseFailed(
                "expected AS in CTE definition".into(),
            ));
        }
        i += 1;

        // Optional PostgreSQL [NOT] MATERIALIZED
        if word_at(tokens, i) == Some("NOT") {
            i += 1;
        }
        if word_at(tokens, i) == Some("MATERIALIZED") {
            i += 1;
        }

        // Expect CTE body: (...)
        if !matches!(tokens.get(i), Some(Token::LParen)) {
            return Err(SqlGuardError::ParseFailed(
                "expected parenthesized CTE body".into(),
            ));
        }
        let body_end = skip_balanced_parens(tokens, i)?;
        let body_tokens = &tokens[i + 1..body_end - 1];
        let body_analysis = analyze_single_statement(dialect, index, body_tokens)?;
        if body_analysis.is_write || body_analysis.is_ddl {
            cte_has_write = true;
        }
        if body_analysis.is_dangerous {
            cte_is_dangerous = true;
        }
        targets.extend(body_analysis.target_objects);
        i = body_end;

        // Optional PostgreSQL SEARCH / CYCLE clauses are skipped until `,` or main keyword
        if matches!(tokens.get(i), Some(Token::Comma)) {
            i += 1;
            continue;
        }
        break;
    }

    if i >= tokens.len() {
        return Err(SqlGuardError::ParseFailed(
            "WITH clause missing main statement".into(),
        ));
    }

    let mut main_analysis = analyze_single_statement(dialect, index, &tokens[i..])?;
    if cte_has_write {
        main_analysis.is_write = true;
        main_analysis.summary = format!("data-modifying CTE ({})", main_analysis.summary);
    }
    if cte_is_dangerous {
        main_analysis.is_dangerous = true;
    }
    targets.extend(main_analysis.target_objects);
    main_analysis.target_objects = targets;
    Ok(main_analysis)
}

fn skip_balanced_parens(tokens: &[Token], start: usize) -> Result<usize, SqlGuardError> {
    if !matches!(tokens.get(start), Some(Token::LParen)) {
        return Err(SqlGuardError::ParseFailed(
            "expected opening parenthesis".into(),
        ));
    }
    let mut depth = 0i32;
    let mut i = start;
    while i < tokens.len() {
        match tokens[i] {
            Token::LParen => depth += 1,
            Token::RParen => {
                depth -= 1;
                if depth == 0 {
                    return Ok(i + 1);
                }
            }
            _ => {}
        }
        i += 1;
    }
    Err(SqlGuardError::ParseFailed(
        "unclosed parenthesis in SQL expression".into(),
    ))
}

fn analyze_explain(
    dialect: SqlDialect,
    index: usize,
    tokens: &[Token],
) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    let mut has_analyze = false;

    // Parse EXPLAIN options:
    // - SQLite: EXPLAIN QUERY PLAN <stmt>
    // - Postgres: EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) <stmt> or EXPLAIN ANALYZE <stmt>
    // - MySQL: EXPLAIN ANALYZE <stmt> or EXPLAIN FORMAT=JSON <stmt>
    while i < tokens.len() {
        if matches!(tokens.get(i), Some(Token::LParen)) {
            let end = skip_balanced_parens(tokens, i)?;
            for tok in &tokens[i + 1..end - 1] {
                if matches!(tok, Token::Word(w) if w == "ANALYZE" || w == "ANALYSE") {
                    has_analyze = true;
                }
            }
            i = end;
            continue;
        }
        match word_at(tokens, i) {
            Some("ANALYZE") | Some("ANALYSE") => {
                has_analyze = true;
                i += 1;
            }
            Some("QUERY") if word_at(tokens, i + 1) == Some("PLAN") => {
                i += 2;
            }
            Some("VERBOSE") | Some("COSTS") | Some("BUFFERS") | Some("TIMING")
            | Some("EXTENDED") | Some("PARTITIONS") => {
                i += 1;
            }
            Some("FORMAT") => {
                i += 1;
                if matches!(tokens.get(i), Some(Token::Eq)) {
                    i += 1;
                }
                if i < tokens.len() {
                    i += 1;
                }
            }
            _ => break,
        }
    }

    if i >= tokens.len() {
        return Err(SqlGuardError::ParseFailed(
            "EXPLAIN missing target statement".into(),
        ));
    }

    let inner = analyze_single_statement(dialect, index, &tokens[i..])?;
    // EXPLAIN ANALYZE actually executes the query (and can trigger volatile functions / writes)
    let is_write = has_analyze || inner.is_write;
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Explain,
        is_write,
        is_ddl: inner.is_ddl,
        has_where: inner.has_where,
        is_dangerous: has_analyze && inner.is_dangerous,
        target_objects: inner.target_objects,
        summary: if has_analyze {
            "EXPLAIN ANALYZE executes statement and is blocked in ReadOnly mode".into()
        } else {
            format!("read-only EXPLAIN plan ({})", inner.summary)
        },
    })
}

fn analyze_insert_like(
    index: usize,
    tokens: &[Token],
    kw: &str,
) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    if word_at(tokens, i) == Some("OR") {
        // SQLite INSERT OR REPLACE/IGNORE
        i += 2;
    } else if word_at(tokens, i) == Some("IGNORE") {
        i += 1;
    }
    if word_at(tokens, i) == Some("INTO") {
        i += 1;
    }
    let (target, _) = parse_qualified_name(tokens, i).ok_or_else(|| {
        SqlGuardError::ParseFailed(format!("{kw} missing valid target table name"))
    })?;
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Insert,
        is_write: true,
        is_ddl: false,
        has_where: false,
        is_dangerous: false,
        target_objects: vec![target],
        summary: format!("{kw} write statement"),
    })
}

fn analyze_update(index: usize, tokens: &[Token]) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    if word_at(tokens, i) == Some("OR") {
        i += 2;
    } else if matches!(word_at(tokens, i), Some("ONLY") | Some("IGNORE")) {
        i += 1;
    }
    let (target, _) = parse_qualified_name(tokens, i).ok_or_else(|| {
        SqlGuardError::ParseFailed("UPDATE missing valid target table name".into())
    })?;
    let has_where = has_top_level_non_empty_where(tokens);
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Update,
        is_write: true,
        is_ddl: false,
        has_where,
        is_dangerous: !has_where,
        target_objects: vec![target],
        summary: if has_where {
            "scoped UPDATE statement".into()
        } else {
            "DANGEROUS: UPDATE without WHERE clause".into()
        },
    })
}

fn analyze_delete(index: usize, tokens: &[Token]) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    if word_at(tokens, i) == Some("FROM") {
        i += 1;
    }
    if word_at(tokens, i) == Some("ONLY") {
        i += 1;
    }
    let (target, _) = parse_qualified_name(tokens, i).ok_or_else(|| {
        SqlGuardError::ParseFailed("DELETE missing valid target table name".into())
    })?;
    let has_where = has_top_level_non_empty_where(tokens);
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Delete,
        is_write: true,
        is_ddl: false,
        has_where,
        is_dangerous: !has_where,
        target_objects: vec![target],
        summary: if has_where {
            "scoped DELETE statement".into()
        } else {
            "DANGEROUS: DELETE without WHERE clause".into()
        },
    })
}

fn analyze_truncate(index: usize, tokens: &[Token]) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    if word_at(tokens, i) == Some("TABLE") {
        i += 1;
    }
    if word_at(tokens, i) == Some("ONLY") {
        i += 1;
    }
    let (target, _) = parse_qualified_name(tokens, i).ok_or_else(|| {
        SqlGuardError::ParseFailed("TRUNCATE missing valid target table name".into())
    })?;
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Truncate,
        is_write: true,
        is_ddl: true,
        has_where: false,
        is_dangerous: true,
        target_objects: vec![target],
        summary: "DANGEROUS: TRUNCATE TABLE".into(),
    })
}

fn analyze_drop(index: usize, tokens: &[Token]) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    // Skip object kind (TABLE, VIEW, MATERIALIZED VIEW, INDEX, SCHEMA, DATABASE, TRIGGER, FUNCTION, PROCEDURE, etc.)
    if word_at(tokens, i) == Some("MATERIALIZED") && word_at(tokens, i + 1) == Some("VIEW") {
        i += 2;
    } else if word_at(tokens, i).is_some() {
        i += 1;
    } else {
        return Err(SqlGuardError::ParseFailed(
            "DROP missing object type".into(),
        ));
    }
    if word_at(tokens, i) == Some("CONCURRENTLY") {
        i += 1;
    }
    if word_at(tokens, i) == Some("IF") && word_at(tokens, i + 1) == Some("EXISTS") {
        i += 2;
    }
    let (target, _) = parse_qualified_name(tokens, i).ok_or_else(|| {
        SqlGuardError::ParseFailed("DROP missing valid target object name".into())
    })?;
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Drop,
        is_write: true,
        is_ddl: true,
        has_where: false,
        is_dangerous: true,
        target_objects: vec![target],
        summary: "DANGEROUS: DROP object".into(),
    })
}

fn analyze_ddl_simple(
    index: usize,
    tokens: &[Token],
    kind: StatementKind,
    kw: &str,
) -> Result<StatementAnalysis, SqlGuardError> {
    let mut i = 1usize;
    while let Some(w) = word_at(tokens, i) {
        if matches!(
            w,
            "OR" | "REPLACE"
                | "TEMP"
                | "TEMPORARY"
                | "UNIQUE"
                | "TABLE"
                | "INDEX"
                | "VIEW"
                | "MATERIALIZED"
                | "SCHEMA"
                | "DATABASE"
                | "IF"
                | "NOT"
                | "EXISTS"
                | "CONCURRENTLY"
        ) {
            i += 1;
        } else {
            break;
        }
    }
    let target = parse_qualified_name(tokens, i)
        .map(|(q, _)| vec![q])
        .unwrap_or_default();
    Ok(StatementAnalysis {
        index,
        kind,
        is_write: true,
        is_ddl: true,
        has_where: false,
        is_dangerous: false,
        target_objects: target,
        summary: format!("{kw} DDL statement"),
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum IndexCreation {
    Ordinary,
    Unique,
}

/// Recognize only a standalone column index, never arbitrary CREATE/ALTER or
/// additional ALTER actions. This refines a preview, not execution permissions.
pub(crate) fn simple_index_creation(dialect: SqlDialect, sql: &str) -> Option<IndexCreation> {
    let tokens = tokenize_sql(dialect, sql).ok()?;
    let statements = split_statements(&tokens).ok()?;
    let [stmt] = statements.as_slice() else {
        return None;
    };

    let mut i = 1;
    let alter = match word_at(stmt, 0)? {
        "CREATE" => false,
        "ALTER" if dialect == SqlDialect::Mysql && word_at(stmt, i) == Some("TABLE") => {
            let (_, next) = parse_qualified_name(stmt, i + 1)?;
            if word_at(stmt, next) != Some("ADD") {
                return None;
            }
            i = next + 1;
            true
        }
        _ => return None,
    };
    let kind = if word_at(stmt, i) == Some("UNIQUE") {
        i += 1;
        IndexCreation::Unique
    } else {
        IndexCreation::Ordinary
    };
    match word_at(stmt, i)? {
        "INDEX" => {}
        "KEY" if alter => {}
        _ => return None,
    }
    i += 1;
    if alter {
        // MySQL can assign a name when ADD INDEX omits it.
        if ident_at(stmt, i).is_some() {
            i += 1;
        }
    } else {
        if dialect == SqlDialect::Postgres && word_at(stmt, i) == Some("CONCURRENTLY") {
            i += 1;
        }
        if dialect != SqlDialect::Mysql && word_at(stmt, i) == Some("IF") {
            if word_at(stmt, i + 1) != Some("NOT") || word_at(stmt, i + 2) != Some("EXISTS") {
                return None;
            }
            i += 3;
        }
        let (_, next) = parse_qualified_name(stmt, i)?;
        if word_at(stmt, next) != Some("ON") {
            return None;
        }
        (_, i) = parse_qualified_name(stmt, next + 1)?;
        if dialect == SqlDialect::Postgres && word_at(stmt, i) == Some("USING") {
            if word_at(stmt, i + 1) != Some("BTREE") {
                return None;
            }
            i += 2;
        }
    }
    if stmt.get(i) != Some(&Token::LParen) || stmt.last() != Some(&Token::RParen) {
        return None;
    }
    for column in stmt[i + 1..stmt.len() - 1].split(|t| *t == Token::Comma) {
        if ident_at(column, 0)?.is_empty() {
            return None;
        }
        match column.len() {
            1 => {}
            2 if matches!(word_at(column, 1), Some("ASC" | "DESC")) => {}
            _ => return None,
        }
    }
    Some(kind)
}

fn analyze_pragma(
    dialect: SqlDialect,
    index: usize,
    tokens: &[Token],
) -> Result<StatementAnalysis, SqlGuardError> {
    if dialect != SqlDialect::Sqlite {
        return Err(SqlGuardError::ParseFailed(
            "PRAGMA is only valid for SQLite dialect".into(),
        ));
    }
    // Any assignment (`PRAGMA x = y`) is a write/mutation; only explicit read-only metadata pragmas are ReadOnly
    let has_eq = tokens.iter().any(|t| matches!(t, Token::Eq));
    let pragma_name = word_at(tokens, 1).unwrap_or_default();
    let is_readonly_meta = !has_eq
        && matches!(
            pragma_name,
            "TABLE_INFO"
                | "TABLE_XINFO"
                | "INDEX_LIST"
                | "INDEX_INFO"
                | "FOREIGN_KEY_LIST"
                | "DATABASE_LIST"
        );
    Ok(StatementAnalysis {
        index,
        kind: StatementKind::Pragma,
        is_write: !is_readonly_meta,
        is_ddl: false,
        has_where: false,
        is_dangerous: false,
        target_objects: Vec::new(),
        summary: if is_readonly_meta {
            format!("read-only SQLite PRAGMA {pragma_name}")
        } else {
            format!("SQLite PRAGMA {pragma_name} treated as write")
        },
    })
}

/// Deterministic FNV-1a 64-bit hash over normalized statement tokens (literals redacted as `?`,
/// optional trailing semicolon ignored).
fn hash_normalized_statements(stmts: &[&[Token]]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(prime);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(prime);
    };

    for (stmt_idx, stmt) in stmts.iter().enumerate() {
        if stmt_idx > 0 {
            feed(b";");
        }
        for tok in *stmt {
            match tok {
                Token::Word(w) => feed(w.as_bytes()),
                Token::QuotedIdent(q) => feed(q.as_bytes()),
                Token::StringLit | Token::NumberLit | Token::DollarString => feed(b"?"),
                Token::LParen => feed(b"("),
                Token::RParen => feed(b")"),
                Token::Comma => feed(b","),
                Token::Dot => feed(b"."),
                Token::Semicolon => feed(b";"),
                Token::Eq => feed(b"="),
                Token::Symbol(c) => {
                    let mut buf = [0u8; 4];
                    feed(c.encode_utf8(&mut buf).as_bytes());
                }
            }
        }
    }
    format!("fnv1a64:{hash:016x}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlDiagnosticSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlDiagnostic {
    pub severity: SqlDiagnosticSeverity,
    pub code: String,
    pub message: String,
    pub from_utf16: usize,
    pub to_utf16: usize,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlStatementSpan {
    pub index: usize,
    pub sql: String,
    pub from_utf16: usize,
    pub to_utf16: usize,
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlConsoleStatement {
    pub index: usize,
    pub sql: String,
    pub from_utf16: usize,
    pub to_utf16: usize,
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
    pub kind: StatementKind,
    pub is_write: bool,
    pub is_ddl: bool,
    pub has_where: bool,
    pub is_dangerous: bool,
    pub target_objects: Vec<QualifiedName>,
    pub summary: String,
}

impl SqlConsoleStatement {
    fn is_batch_dml(&self) -> bool {
        // The guard also classifies REPLACE/MERGE as Insert, and WITH by its
        // final statement. Only admit direct DML with one known target here.
        let keyword = match self.kind {
            StatementKind::Insert => "INSERT",
            StatementKind::Update if self.has_where => "UPDATE",
            StatementKind::Delete if self.has_where => "DELETE",
            _ => return false,
        };
        self.is_write
            && !self.is_ddl
            && !self.is_dangerous
            && self.target_objects.len() == 1
            && self
                .sql
                .get(..keyword.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(keyword))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlAnalyzeResponse {
    pub dialect: SqlDialect,
    pub statements: Vec<SqlConsoleStatement>,
    pub all_read_only: bool,
    pub can_execute_multi_readonly: bool,
    pub can_execute_multi_write: bool,
    pub requires_confirmation: bool,
    pub normalized_sql_hash: String,
    pub diagnostics: Vec<SqlDiagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlSpanError {
    pub message: String,
    pub from_utf16: usize,
    pub to_utf16: usize,
    pub line: usize,
    pub col: usize,
}

/// Use the guard's lexer, not another parser or a reconstruction from tokens.
/// Offsets are character indices internally, UTF-16 for CodeMirror.
pub fn split_sql_statements_with_spans(
    dialect: SqlDialect,
    sql: &str,
) -> Result<Vec<SqlStatementSpan>, SqlSpanError> {
    let chars: Vec<_> = sql.chars().collect();
    let mut ranges = Vec::new();
    let mut start = None;
    let mut end = 0;
    let mut cursor = 0;
    let mut depth = 0usize;
    let mut open = 0;
    let mut unmatched = None;
    let mut offset = 0;
    let mut position = (0, 1, 1);
    let mut advance = |to: usize| {
        for &c in &chars[offset..to] {
            position.0 += c.len_utf16();
            if c == '\n' {
                position.1 += 1;
                position.2 = 1;
            } else {
                position.2 += 1;
            }
        }
        offset = to;
        position
    };
    let result = scan_sql(dialect, &chars, &mut cursor, |token, from, to| {
        match token {
            Token::Semicolon if depth == 0 => {
                if let Some(first) = start.take() {
                    ranges.push((first, end));
                }
                return;
            }
            Token::LParen => {
                if depth == 0 {
                    open = from;
                }
                depth += 1;
            }
            Token::RParen if depth == 0 => {
                unmatched.get_or_insert(from);
            }
            Token::RParen => depth -= 1,
            _ => (),
        }
        start.get_or_insert(from);
        end = to;
    });
    let failure = if let Err(e) = result {
        Some((cursor, e.to_string()))
    } else if let Some(at) = unmatched {
        Some((at, "unmatched closing parenthesis".into()))
    } else if depth > 0 {
        Some((open, "unclosed opening parenthesis".into()))
    } else {
        None
    };
    if let Some((at, message)) = failure {
        let (from_utf16, line, col) = advance(at);
        return Err(SqlSpanError {
            message,
            from_utf16,
            to_utf16: from_utf16 + chars[at].len_utf16(),
            line,
            col,
        });
    }
    if let Some(first) = start {
        ranges.push((first, end));
    }
    Ok(ranges
        .into_iter()
        .enumerate()
        .map(|(index, (from, to))| {
            let (from_utf16, start_line, start_col) = advance(from);
            let (to_utf16, end_line, end_col) = advance(to);
            SqlStatementSpan {
                index,
                sql: chars[from..to].iter().collect(),
                from_utf16,
                to_utf16,
                start_line,
                start_col,
                end_line,
                end_col,
            }
        })
        .collect())
}

/// Authoritative Rust SQL console analyzer powering CodeMirror diagnostics, multi-statement
/// execution planning, and write/danger badges without ever weakening `DefaultSqlGuard`.
pub fn analyze_sql_for_console(
    dialect: SqlDialect,
    sql: &str,
    connection_read_only: bool,
) -> SqlAnalyzeResponse {
    if sql.trim().is_empty() {
        return SqlAnalyzeResponse {
            dialect,
            statements: Vec::new(),
            all_read_only: true,
            can_execute_multi_readonly: false,
            can_execute_multi_write: false,
            requires_confirmation: false,
            normalized_sql_hash: String::new(),
            diagnostics: Vec::new(),
        };
    }

    let spans = match split_sql_statements_with_spans(dialect, sql) {
        Ok(s) => s,
        Err(span_err) => {
            return SqlAnalyzeResponse {
                dialect,
                statements: Vec::new(),
                all_read_only: false,
                can_execute_multi_readonly: false,
                can_execute_multi_write: false,
                requires_confirmation: false,
                normalized_sql_hash: String::new(),
                diagnostics: vec![SqlDiagnostic {
                    severity: SqlDiagnosticSeverity::Error,
                    code: "SQL_PARSE_FAILED".into(),
                    message: span_err.message,
                    from_utf16: span_err.from_utf16,
                    to_utf16: span_err.to_utf16.max(span_err.from_utf16 + 1),
                    line: span_err.line,
                    col: span_err.col,
                }],
            };
        }
    };

    let mut statements = Vec::with_capacity(spans.len());
    let mut diagnostics = Vec::new();
    let mut all_read_only = true;
    let mut requires_confirmation = false;
    let mut has_parse_error = false;

    for span in &spans {
        match DefaultSqlGuard.analyze(SqlGuardRequest {
            dialect,
            sql: &span.sql,
            mode: SqlExecutionMode::Ddl,
            allow_multi_statement: false,
        }) {
            Ok(analysis) => {
                if let Some(stmt) = analysis.statements.first() {
                    if stmt.is_write || stmt.is_ddl {
                        all_read_only = false;
                        if connection_read_only {
                            diagnostics.push(SqlDiagnostic {
                                severity: SqlDiagnosticSeverity::Warning,
                                code: "SQL_WRITE_BLOCKED".into(),
                                message: format!(
                                    "当前连接处于只读保护（{}），执行写入/DDL 前需解锁 WriteCapability",
                                    stmt.summary
                                ),
                                from_utf16: span.from_utf16,
                                to_utf16: span.to_utf16,
                                line: span.start_line,
                                col: span.start_col,
                            });
                        }
                    }
                    if stmt.is_dangerous {
                        requires_confirmation = true;
                        diagnostics.push(SqlDiagnostic {
                            severity: SqlDiagnosticSeverity::Warning,
                            code: "DANGEROUS_SQL_CONFIRMATION_REQUIRED".into(),
                            message: format!(
                                "高危语句（{}）：执行前需要输入目标对象名确认",
                                stmt.summary
                            ),
                            from_utf16: span.from_utf16,
                            to_utf16: span.to_utf16,
                            line: span.start_line,
                            col: span.start_col,
                        });
                    }
                    statements.push(SqlConsoleStatement {
                        index: span.index,
                        sql: span.sql.clone(),
                        from_utf16: span.from_utf16,
                        to_utf16: span.to_utf16,
                        start_line: span.start_line,
                        start_col: span.start_col,
                        end_line: span.end_line,
                        end_col: span.end_col,
                        kind: stmt.kind,
                        is_write: stmt.is_write,
                        is_ddl: stmt.is_ddl,
                        has_where: stmt.has_where,
                        is_dangerous: stmt.is_dangerous,
                        target_objects: stmt.target_objects.clone(),
                        summary: stmt.summary.clone(),
                    });
                }
            }
            Err(err) => {
                has_parse_error = true;
                all_read_only = false;
                diagnostics.push(SqlDiagnostic {
                    severity: SqlDiagnosticSeverity::Error,
                    code: match err {
                        SqlGuardError::InvalidSql(_) => "INVALID_SQL",
                        SqlGuardError::ParseFailed(_) => "SQL_PARSE_FAILED",
                        SqlGuardError::MultiStatementBlocked { .. } => "MULTI_STATEMENT_BLOCKED",
                        SqlGuardError::WriteBlocked { .. } => "SQL_WRITE_BLOCKED",
                        SqlGuardError::DangerousConfirmationRequired { .. } => {
                            "DANGEROUS_SQL_CONFIRMATION_REQUIRED"
                        }
                    }
                    .into(),
                    message: err.to_string(),
                    from_utf16: span.from_utf16,
                    to_utf16: span.to_utf16,
                    line: span.start_line,
                    col: span.start_col,
                });
            }
        }
    }

    let whole_script = DefaultSqlGuard.analyze(SqlGuardRequest {
        dialect,
        sql,
        mode: SqlExecutionMode::Ddl,
        allow_multi_statement: true,
    });
    let can_execute_multi_write = !has_parse_error
        && spans.len() > 1
        && statements.len() == spans.len()
        && statements.iter().all(SqlConsoleStatement::is_batch_dml)
        && whole_script.as_ref().is_ok_and(|plan| {
            !plan.requires_confirmation
                && plan.statements.len() == statements.len()
                && plan.statements.iter().zip(&statements).all(|(a, s)| {
                    a.kind == s.kind && a.target_objects == s.target_objects && !a.is_ddl
                })
        });

    if spans.len() > 1 && !all_read_only && !has_parse_error && !can_execute_multi_write {
        if let Some(blocked) = statements
            .iter()
            .find(|s| !s.is_batch_dml())
            .or(statements.first())
        {
            diagnostics.push(SqlDiagnostic {
                severity: SqlDiagnosticSeverity::Error,
                code: "MULTI_STATEMENT_BLOCKED".into(),
                message: "批量执行仅支持纯查询，或由 INSERT、带 WHERE 的 UPDATE/DELETE 组成的写入脚本。请选中其他语句单独执行。".into(),
                from_utf16: blocked.from_utf16,
                to_utf16: blocked.to_utf16,
                line: blocked.start_line,
                col: blocked.start_col,
            });
        }
    }

    let normalized_sql_hash = whole_script
        .map(|a| a.normalized_sql_hash)
        .unwrap_or_default();

    let can_execute_multi_readonly = !has_parse_error && !statements.is_empty() && all_read_only;

    SqlAnalyzeResponse {
        dialect,
        statements,
        all_read_only: !has_parse_error && all_read_only,
        can_execute_multi_readonly,
        can_execute_multi_write,
        requires_confirmation,
        normalized_sql_hash,
        diagnostics,
    }
}

/// Rust-side SQL literal redactor so persisted query history NEVER stores raw string/number PII.
/// Returns `(sql_redacted, statement_hash)`.
pub fn redact_sql_literals(dialect: SqlDialect, sql: &str) -> (String, String) {
    let chars: Vec<char> = sql.chars().collect();
    let len = chars.len();
    let mut i = 0usize;
    let mut out = String::with_capacity(sql.len());

    while i < len {
        let c = chars[i];
        // Line comment --
        if c == '-'
            && chars.get(i + 1) == Some(&'-')
            && dash_comment(dialect, chars.get(i + 2).copied())
        {
            while i < len && !line_end(dialect, chars[i]) {
                i += 1;
            }
            continue;
        }
        // MySQL # comment
        if c == '#' && dialect == SqlDialect::Mysql {
            while i < len && !line_end(dialect, chars[i]) {
                i += 1;
            }
            continue;
        }
        // Block comment
        if c == '/' && i + 1 < len && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        // PG dollar string
        if c == '$' && dialect == SqlDialect::Postgres {
            if let Some((tag_end, tag)) = parse_dollar_tag(&chars, i) {
                i = tag_end;
                while i < len {
                    if chars[i] == '$' {
                        if let Some((close_end, close_tag)) = parse_dollar_tag(&chars, i) {
                            if close_tag == tag {
                                i = close_end;
                                break;
                            }
                        }
                    }
                    i += 1;
                }
                out.push_str("'?'");
                continue;
            }
        }
        // Single-quoted string literal
        if c == '\'' {
            let backslash_escape = dialect == SqlDialect::Mysql;
            i = consume_single_quoted(&chars, i, backslash_escape).unwrap_or(len);
            out.push_str("'?'");
            continue;
        }
        // Numeric literal
        if c.is_ascii_digit() {
            let prev_is_ident = out
                .chars()
                .last()
                .map(|p| p.is_ascii_alphanumeric() || p == '_' || p == '$')
                .unwrap_or(false);
            if !prev_is_ident {
                while i < len && (chars[i].is_ascii_digit() || chars[i] == '.' || chars[i] == '_') {
                    i += 1;
                }
                out.push('?');
                continue;
            }
        }
        out.push(c);
        i += 1;
    }

    let normalized = out
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches(';')
        .trim()
        .to_string();

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    for b in normalized.to_ascii_uppercase().as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(prime);
    }
    let statement_hash = format!("fnv1a64:{hash:016x}");
    (normalized, statement_hash)
}
