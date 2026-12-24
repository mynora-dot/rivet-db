use crate::api::protocol_v1::{ApiError, ErrorCode, FloatSpecial, ValueEnvelopeV2};
use bigdecimal::BigDecimal;
use std::cmp::Ordering;
use std::str::FromStr;
use thiserror::Error;

/// Strict value parsing, comparison, and binding error.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ValueError {
    #[error("type range error: {0}")]
    TypeRange(String),
    #[error("precision loss error: {0}")]
    PrecisionLoss(String),
    #[error("unsupported value: {0}")]
    UnsupportedValue(String),
}

impl ValueError {
    pub fn error_code(&self) -> ErrorCode {
        match self {
            Self::TypeRange(_) => ErrorCode::TypeRange,
            Self::PrecisionLoss(_) => ErrorCode::PrecisionLoss,
            Self::UnsupportedValue(_) => ErrorCode::UnsupportedValue,
        }
    }
}

impl From<ValueError> for ApiError {
    fn from(err: ValueError) -> Self {
        ApiError::new(err.error_code(), err.to_string())
    }
}

/// Validates and parses an exact decimal string into `BigDecimal` without binary floating-point conversion.
pub fn parse_decimal_text(text: &str) -> Result<BigDecimal, ValueError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(ValueError::UnsupportedValue(
            "decimal text must not be empty".into(),
        ));
    }

    let unsigned = trimmed
        .strip_prefix('+')
        .or_else(|| trimmed.strip_prefix('-'))
        .unwrap_or(trimmed);

    if unsigned.is_empty() {
        return Err(ValueError::UnsupportedValue(format!(
            "invalid decimal literal '{trimmed}'"
        )));
    }

    // Reject scientific notation, NaN, Infinity, underscores, or multi-dot strings
    let mut dot_seen = false;
    let mut digit_count = 0usize;
    for ch in unsigned.chars() {
        if ch.is_ascii_digit() {
            digit_count += 1;
        } else if ch == '.' && !dot_seen {
            dot_seen = true;
        } else {
            return Err(ValueError::UnsupportedValue(format!(
                "invalid decimal literal '{trimmed}'"
            )));
        }
    }

    if digit_count == 0 {
        return Err(ValueError::UnsupportedValue(format!(
            "decimal literal '{trimmed}' contains no digits"
        )));
    }

    BigDecimal::from_str(trimmed)
        .map_err(|e| ValueError::UnsupportedValue(format!("failed to parse decimal: {e}")))
}

/// Counts integer digits (excluding leading zeros) and fractional digits (exact textual scale).
fn inspect_decimal_digits(text: &str) -> (usize, usize) {
    let trimmed = text.trim();
    let unsigned = trimmed
        .strip_prefix('+')
        .or_else(|| trimmed.strip_prefix('-'))
        .unwrap_or(trimmed);
    let (int_raw, frac_raw) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    let int_trimmed = int_raw.trim_start_matches('0');
    let frac_significant = frac_raw.trim_end_matches('0');
    (int_trimmed.len(), frac_significant.len())
}

/// Validates a decimal text string against optional column `(precision, scale)` bounds.
pub fn validate_decimal_bounds(
    text: &str,
    precision: Option<u16>,
    scale: Option<u16>,
) -> Result<(), ValueError> {
    let (int_digits, frac_digits) = inspect_decimal_digits(text);

    if let Some(max_scale) = scale {
        if frac_digits > max_scale as usize {
            return Err(ValueError::PrecisionLoss(format!(
                "decimal fractional scale {frac_digits} exceeds column scale {max_scale}"
            )));
        }
        if let Some(max_precision) = precision {
            let max_int_digits = (max_precision as usize).saturating_sub(max_scale as usize);
            if int_digits > max_int_digits {
                return Err(ValueError::TypeRange(format!(
                    "decimal integer digits {int_digits} exceed NUMERIC({max_precision},{max_scale}) bound"
                )));
            }
        }
    } else if let Some(max_precision) = precision {
        if int_digits + frac_digits > max_precision as usize {
            return Err(ValueError::TypeRange(format!(
                "decimal total digits {} exceed precision {max_precision}",
                int_digits + frac_digits
            )));
        }
    }

    Ok(())
}

/// Compares two arbitrary-precision decimal strings stably across different scales and signed zero.
pub fn compare_decimal_text(a: &str, b: &str) -> Result<Ordering, ValueError> {
    let da = parse_decimal_text(a)?;
    let db = parse_decimal_text(b)?;
    Ok(da.cmp(&db))
}

/// Produces a canonical `BigDecimal` sort key from decimal text.
pub fn decimal_sort_key(text: &str) -> Result<BigDecimal, ValueError> {
    parse_decimal_text(text)
}

/// Parses and validates a decimal string against optional column bounds for database parameter binding.
pub fn bind_decimal(
    text: &str,
    precision: Option<u16>,
    scale: Option<u16>,
) -> Result<BigDecimal, ValueError> {
    let dec = parse_decimal_text(text)?;
    validate_decimal_bounds(text, precision, scale)?;
    Ok(dec)
}

/// Parses a signed 64-bit integer from decimal text, distinguishing syntax vs range errors.
pub fn parse_int64_text(text: &str) -> Result<i64, ValueError> {
    let trimmed = text.trim();
    if !is_signed_integer_syntax(trimmed) {
        return Err(ValueError::UnsupportedValue(format!(
            "invalid int64 literal '{trimmed}'"
        )));
    }
    trimmed
        .parse::<i64>()
        .map_err(|_| ValueError::TypeRange(format!("int64 out of range: '{trimmed}'")))
}

/// Parses an unsigned 64-bit integer from decimal text, rejecting negative values with `TypeRange`.
pub fn parse_uint64_text(text: &str) -> Result<u64, ValueError> {
    let trimmed = text.trim();
    if trimmed.starts_with('-') && is_signed_integer_syntax(trimmed) {
        return Err(ValueError::TypeRange(format!(
            "unsigned int64 cannot be negative: '{trimmed}'"
        )));
    }
    let unsigned = trimmed.strip_prefix('+').unwrap_or(trimmed);
    if unsigned.is_empty() || !unsigned.chars().all(|c| c.is_ascii_digit()) {
        return Err(ValueError::UnsupportedValue(format!(
            "invalid uint64 literal '{trimmed}'"
        )));
    }
    unsigned
        .parse::<u64>()
        .map_err(|_| ValueError::TypeRange(format!("uint64 out of range: '{trimmed}'")))
}

fn is_signed_integer_syntax(s: &str) -> bool {
    let unsigned = s
        .strip_prefix('+')
        .or_else(|| s.strip_prefix('-'))
        .unwrap_or(s);
    !unsigned.is_empty() && unsigned.chars().all(|c| c.is_ascii_digit())
}

/// Total, deterministic comparator for `ValueEnvelopeV2`.
/// - `Null` == `Null` -> `Ordering::Equal`; `Null` sorts before all non-null values.
/// - Numeric variants (`Int64`, `UInt64`, `Decimal`, finite `Float64`) compare exactly via `BigDecimal`.
/// - `FloatSpecial` order: `NegativeInfinity < finite < PositiveInfinity < NaN` (`NaN == NaN`).
pub fn compare_envelopes_v2(
    a: &ValueEnvelopeV2,
    b: &ValueEnvelopeV2,
) -> Result<Ordering, ValueError> {
    use ValueEnvelopeV2::*;
    match (a, b) {
        (Null { .. }, Null { .. }) => Ok(Ordering::Equal),
        (Null { .. }, _) => Ok(Ordering::Less),
        (_, Null { .. }) => Ok(Ordering::Greater),

        (
            Float64 {
                text: ta,
                special: sa,
                ..
            },
            Float64 {
                text: tb,
                special: sb,
                ..
            },
        ) => compare_float_repr(ta, *sa, tb, *sb),

        (a_num, b_num) if is_numeric_envelope(a_num) && is_numeric_envelope(b_num) => {
            let (ta, sa) = extract_numeric_repr(a_num);
            let (tb, sb) = extract_numeric_repr(b_num);
            compare_float_repr(ta, sa, tb, sb)
        }

        (Text { text: ta }, Text { text: tb }) => Ok(ta.cmp(tb)),
        (Uuid { text: ta }, Uuid { text: tb }) => {
            Ok(ta.to_ascii_lowercase().cmp(&tb.to_ascii_lowercase()))
        }
        (Timestamp { text: ta, .. }, Timestamp { text: tb, .. }) => {
            let da = chrono::DateTime::parse_from_rfc3339(ta);
            let db = chrono::DateTime::parse_from_rfc3339(tb);
            match (da, db) {
                (Ok(xa), Ok(xb)) => Ok(xa.cmp(&xb)),
                _ => Ok(ta.cmp(tb)),
            }
        }
        (Json { text: ta, .. }, Json { text: tb, .. }) => Ok(ta.cmp(tb)),
        (Blob { byte_len: la, .. }, Blob { byte_len: lb, .. }) => Ok(la.cmp(lb)),

        _ => Err(ValueError::UnsupportedValue(
            "cannot compare incompatible ValueEnvelopeV2 variants".into(),
        )),
    }
}

fn is_numeric_envelope(v: &ValueEnvelopeV2) -> bool {
    matches!(
        v,
        ValueEnvelopeV2::Int64 { .. }
            | ValueEnvelopeV2::UInt64 { .. }
            | ValueEnvelopeV2::Decimal { .. }
            | ValueEnvelopeV2::Float64 { .. }
    )
}

fn extract_numeric_repr(v: &ValueEnvelopeV2) -> (&str, Option<FloatSpecial>) {
    match v {
        ValueEnvelopeV2::Int64 { text, .. } => (text.as_str(), None),
        ValueEnvelopeV2::UInt64 { text } => (text.as_str(), None),
        ValueEnvelopeV2::Decimal { text, .. } => (text.as_str(), None),
        ValueEnvelopeV2::Float64 { text, special, .. } => (text.as_str(), *special),
        _ => ("", None),
    }
}

fn compare_float_repr(
    ta: &str,
    sa: Option<FloatSpecial>,
    tb: &str,
    sb: Option<FloatSpecial>,
) -> Result<Ordering, ValueError> {
    let rank = |s: Option<FloatSpecial>| -> u8 {
        match s {
            Some(FloatSpecial::NegativeInfinity) => 0,
            None => 1,
            Some(FloatSpecial::PositiveInfinity) => 2,
            Some(FloatSpecial::NaN) => 3,
        }
    };
    let ra = rank(sa);
    let rb = rank(sb);
    if ra != rb {
        return Ok(ra.cmp(&rb));
    }
    if ra != 1 {
        return Ok(Ordering::Equal);
    }
    // Both finite — parse via BigDecimal (handles standard decimal & scientific float text cleanly)
    let da = BigDecimal::from_str(ta.trim())
        .map_err(|e| ValueError::UnsupportedValue(format!("invalid numeric text '{ta}': {e}")))?;
    let db = BigDecimal::from_str(tb.trim())
        .map_err(|e| ValueError::UnsupportedValue(format!("invalid numeric text '{tb}': {e}")))?;
    Ok(da.cmp(&db))
}
