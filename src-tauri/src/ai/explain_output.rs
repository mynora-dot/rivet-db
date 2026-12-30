use super::{
    analyze_generated_sql_with_guard, extract_clean_sql_from_llm_output, EngineKind,
    ExplainAiFinding, ExplainAiRating, ExplainAiSuggestion,
};
use serde_json::Value;

fn finding(item: &Value) -> Option<ExplainAiFinding> {
    let title = text(item).or_else(|| text(&item["title"]));
    let detail = text(&item["detail"]).or_else(|| text(&item["description"]));
    Some(ExplainAiFinding {
        severity: super::normalize_finding_severity(text(&item["severity"])),
        title: title.or(detail)?.to_owned(),
        detail: if title.is_some() {
            detail.unwrap_or_default().to_owned()
        } else {
            String::new()
        },
    })
}

fn suggestion(engine: EngineKind, item: &Value) -> Option<ExplainAiSuggestion> {
    let title = text(item).or_else(|| text(&item["title"]));
    let rationale = text(&item["rationale"]).or_else(|| text(&item["reason"]));
    let sql = text(&item["sql"])
        .map(extract_clean_sql_from_llm_output)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("null"));
    if title.is_none() && rationale.is_none() && sql.is_none() {
        return None;
    }
    let (guard_verdict, guard_warnings) = match &sql {
        Some(query) => {
            let (verdict, warnings) = analyze_generated_sql_with_guard(engine, query);
            (Some(verdict), warnings)
        }
        None => (None, vec![]),
    };
    Some(ExplainAiSuggestion {
        title: title.unwrap_or("优化建议").to_owned(),
        rationale: rationale.unwrap_or_default().to_owned(),
        sql,
        guard_verdict,
        guard_warnings,
    })
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn items(value: &Value) -> &[Value] {
    match value {
        Value::Array(list) => list,
        Value::Null => &[],
        item => std::slice::from_ref(item),
    }
}

// Use serde's byte offsets so escaped quotes, braces inside SQL and UTF-8 do
// not confuse the boundary between two fields.
fn read_value(input: &mut &str) -> Option<Value> {
    let mut stream = serde_json::Deserializer::from_str(input).into_iter::<Value>();
    let value = stream.next()?.ok()?;
    *input = input[stream.byte_offset()..].trim_start();
    Some(value)
}

// A token limit can end the answer mid-array or mid-string. Only retain fully
// decoded values. Never close an unfinished SQL string or suggestion object.
fn complete_fields(mut input: &str) -> Value {
    let mut fields = serde_json::Map::new();
    while let Some(Value::String(key)) = read_value(&mut input) {
        let Some(rest) = input.strip_prefix(':') else {
            break;
        };
        input = rest.trim_start();
        if let Some(rest) = input.strip_prefix('[') {
            input = rest.trim_start();
            let mut list = Vec::new();
            while let Some(item) = read_value(&mut input) {
                list.push(item);
                let Some(rest) = input.strip_prefix(',') else {
                    break;
                };
                input = rest.trim_start();
            }
            fields.insert(key, Value::Array(list));
            let Some(rest) = input.strip_prefix(']') else {
                break;
            };
            input = rest.trim_start();
        } else {
            let Some(value) = read_value(&mut input) else {
                break;
            };
            fields.insert(key, value);
        }
        let Some(rest) = input.strip_prefix(',') else {
            break;
        };
        input = rest.trim_start();
    }
    Value::Object(fields)
}

fn clean_response(raw: &str) -> &str {
    let mut body = raw.trim().trim_start_matches('\u{feff}').trim();
    while let Some(rest) = body.strip_prefix("<think>") {
        body = rest
            .split_once("</think>")
            .map_or("", |(_, after)| after.trim());
    }
    if let Some(rest) = body.strip_prefix("```") {
        body = rest
            .trim_start_matches(|c: char| c.is_ascii_alphabetic())
            .trim()
            .trim_end_matches("```")
            .trim();
    }
    body
}

type Interpretation = (
    ExplainAiRating,
    String,
    Vec<String>,
    Vec<ExplainAiFinding>,
    Vec<ExplainAiSuggestion>,
    Option<String>,
);

/// Decode sections independently. A malformed optional field should not turn
/// the entire report into a block of JSON in the Markdown viewer.
pub fn parse_explain_plan_llm_output(engine: EngineKind, raw: &str) -> Interpretation {
    let body = clean_response(raw);
    let decoded = serde_json::from_str::<String>(body).ok();
    let body = decoded.as_deref().map(clean_response).unwrap_or(body);
    let object = body
        .match_indices('{')
        .find(|(i, _)| *i == 0 || body[*i + 1..].trim_start().starts_with('"'));
    let Some((start, _)) = object else {
        let summary = body
            .lines()
            .map(|s| s.trim().trim_start_matches('#').trim())
            .find(|s| !s.is_empty() && !s.starts_with("```"))
            .unwrap_or("模型没有返回有效解读，请重新解读。")
            .chars()
            .take(160)
            .collect();
        let markdown = (!body.is_empty() && body != summary).then(|| body.to_owned());
        return (
            ExplainAiRating::Warn,
            summary,
            vec![],
            vec![],
            vec![],
            markdown,
        );
    };
    let mut input = &body[start..];
    let (data, partial) = match read_value(&mut input) {
        Some(object) => (object, false),
        None => (complete_fields(&body[start + 1..]), true),
    };
    let rating = super::parse_rating_str(text(&data["rating"]));
    let flow = data.get("executionFlow").unwrap_or(&data["execution_flow"]);
    let steps: Vec<_> = items(flow)
        .iter()
        .filter_map(|s| {
            text(s)
                .or_else(|| text(&s["description"]))
                .or_else(|| text(&s["step"]))
        })
        .take(8)
        .map(str::to_owned)
        .collect();
    let mut findings: Vec<_> = items(&data["findings"])
        .iter()
        .filter_map(finding)
        .take(8)
        .collect();
    let suggestions: Vec<_> = items(&data["suggestions"])
        .iter()
        .filter_map(|s| suggestion(engine, s))
        .take(6)
        .collect();
    let summary = text(&data["summary"])
        .or_else(|| findings.first().map(|f| f.title.as_str()))
        .or_else(|| steps.first().map(String::as_str))
        .or_else(|| suggestions.first().map(|s| s.title.as_str()))
        .unwrap_or("模型没有返回可用的解读，请重新解读。")
        .to_owned();
    if partial {
        findings.push(ExplainAiFinding {
            title: "模型回复不完整".into(),
            detail: "仅展示已完整接收的内容，可重新解读。".into(),
            severity: "low".into(),
        });
    }
    (rating, summary, steps, findings, suggestions, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::AiSqlGuardVerdict;

    #[test]
    fn accepts_double_encoded_reports_and_keeps_braces_in_plain_text() {
        let raw = serde_json::to_string("```json{\"summary\":\"索引查找\"}```").unwrap();
        let (_, summary, _, _, _, md) = parse_explain_plan_llm_output(EngineKind::Mysql, &raw);
        assert_eq!(summary, "索引查找");
        assert!(md.is_none());
        let (_, _, _, _, _, md) =
            parse_explain_plan_llm_output(EngineKind::Mysql, "## 查询路径\n检查参数 {id}。");
        assert!(md.unwrap().contains("{id}"));
    }

    #[test]
    fn partial_json_keeps_complete_items_but_never_completes_sql() {
        let raw = r#"{
            "rating": "warn",
            "summary": "命中 fk_orders_user，但仍需额外排序。",
            "executionFlow": ["1. 使用索引", "2. 过滤包含 \"{a}\" 的行"],
            "findings": [{"title":"Using filesort","detail":"预估 2 行"}],
            "suggestions": [{"title":"先核对索引"}, {"title":"建索引","sql":"CREATE INDEX idx ON orders(user_"#;
        let (_, summary, flow, findings, suggestions, md) =
            parse_explain_plan_llm_output(EngineKind::Mysql, raw);
        assert!(summary.contains("fk_orders_user"));
        assert_eq!(flow.len(), 2);
        assert!(flow[1].contains("\"{a}\""));
        assert_eq!(findings[0].title, "Using filesort");
        assert_eq!(suggestions.len(), 1);
        assert!(suggestions[0].sql.is_none());
        assert!(md.is_none());
    }

    #[test]
    fn tolerates_model_formatting_and_checks_sql_independently() {
        let raw = r#"<think>{"summary":"ignore"}</think>
```json
{"summary":"需要排序","rating":"critical","execution_flow":[{"step":1,"description":"索引查找"},null],
 "findings":["Using filesort",null,{"title":"索引","detail":null}],
 "suggestions":[{"sql":"CREATE INDEX i ON orders (user_id, created_at)"}, {"sql":"DROP TABLE orders"}, {"title":"检查数据量","sql":false}]}
```
后记 {结束}"#;
        let (rating, summary, flow, findings, suggestions, md) =
            parse_explain_plan_llm_output(EngineKind::Mysql, raw);
        assert_eq!(rating, ExplainAiRating::Critical);
        assert_eq!(summary, "需要排序");
        assert_eq!(flow, ["索引查找"]);
        assert_eq!(findings.len(), 2);
        assert_eq!(
            suggestions[0].guard_verdict,
            Some(AiSqlGuardVerdict::WriteRequiresUnlock)
        );
        assert_eq!(
            suggestions[1].guard_verdict,
            Some(AiSqlGuardVerdict::DangerousBlocked)
        );
        assert!(suggestions[2].sql.is_none());
        assert!(md.is_none());
    }
}
