use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::drivers::ColumnMeta;
use rivet_db_lib::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow, PiiClass,
};
use std::thread;
use std::time::Duration;

fn sample_pii_row() -> OwnedRow {
    OwnedRow {
        columns: vec![
            ColumnMeta {
                name: "email".into(),
                data_type: "text".into(),
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "phone".into(),
                data_type: "text".into(),
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "metadata".into(),
                data_type: "jsonb".into(),
                nullable: true,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "notes".into(),
                data_type: "text".into(),
                nullable: true,
                is_primary_key: false,
            },
        ],
        cells: vec![
            ValueEnvelopeV2::Text {
                text: "ops.admin@acme.cn".into(),
            },
            ValueEnvelopeV2::Text {
                text: "13800138899".into(),
            },
            ValueEnvelopeV2::Json {
                text: r#"{"contact":"vip@acme.cn","token":"sk-live-99999"}"#.into(),
                binary: true,
            },
            ValueEnvelopeV2::Text {
                text: "sk-proj-leaked-in-generic-column".into(),
            },
        ],
    }
}

#[test]
fn masking_policy_enforces_all_six_egresses_plus_edit_and_json_nested_pii() {
    let policy = DefaultMaskingPolicy::new();
    let raw = sample_pii_row();

    // Content-based classification catches token even in generic "notes" column
    assert_eq!(
        policy.classify(&raw.columns[3], &raw.cells[3]),
        PiiClass::Token
    );
    assert_eq!(
        policy.classify(&raw.columns[2], &raw.cells[2]),
        PiiClass::StructuredJson
    );

    // Every egress masks plaintext PII by default
    for action in [
        MaskAction::Grid,
        MaskAction::SqlResult,
        MaskAction::Export,
        MaskAction::Clipboard,
        MaskAction::ForeignKeyPeek,
        MaskAction::AiContext,
        MaskAction::Edit,
    ] {
        let ctx = MaskingContext {
            conn_id: "prod-pg".into(),
            table_name: Some("users".into()),
            row_key: Some("id=1".into()),
            owner_id: "tab-1".into(),
            action,
            reveal_token: None,
            export_unmasked_authorized: false,
        };
        let masked = policy.apply(&ctx, raw.clone()).expect("apply masking");
        let serialized = serde_json::to_string(&masked.cells).unwrap();
        assert!(
            !serialized.contains("ops.admin@acme.cn"),
            "email leaked on {action:?}"
        );
        assert!(
            !serialized.contains("13800138899"),
            "phone leaked on {action:?}"
        );
        assert!(
            !serialized.contains("vip@acme.cn"),
            "nested JSON email leaked on {action:?}"
        );
        assert!(
            !serialized.contains("sk-live-99999"),
            "nested JSON token leaked on {action:?}"
        );
        assert!(
            !serialized.contains("sk-proj-leaked"),
            "generic column token leaked on {action:?}"
        );

        // assert_export_safe accepts masked rows and rejects raw unmasked rows
        policy
            .assert_export_safe(&ctx, &[masked])
            .expect("masked row must pass export safety check");
        let raw_err = policy
            .assert_export_safe(&ctx, std::slice::from_ref(&raw))
            .unwrap_err();
        assert_eq!(ApiError::from(raw_err).code, ErrorCode::PiiRevealDenied);
    }
}

#[test]
fn single_row_grid_reveal_never_escalates_to_export_copy_edit_ai_and_expires() {
    let policy = DefaultMaskingPolicy::new();
    let raw = sample_pii_row();

    let token = policy
        .issue_grid_reveal(
            "prod-pg",
            Some("users".into()),
            "id=1",
            "tab-1",
            Duration::from_millis(40),
        )
        .expect("issue grid reveal");

    // 1. Works for exact Grid row while fresh
    let grid_ctx = MaskingContext {
        conn_id: "prod-pg".into(),
        table_name: Some("users".into()),
        row_key: Some("id=1".into()),
        owner_id: "tab-1".into(),
        action: MaskAction::Grid,
        reveal_token: Some(token.clone()),
        export_unmasked_authorized: false,
    };
    let revealed = policy
        .apply(&grid_ctx, raw.clone())
        .expect("grid reveal ok");
    assert_eq!(
        revealed.cells[0],
        ValueEnvelopeV2::Text {
            text: "ops.admin@acme.cn".into()
        }
    );

    // 2. Same reveal token MUST be rejected for Export, Clipboard, Edit, AiContext, SqlResult, ForeignKeyPeek
    for forbidden_action in [
        MaskAction::Export,
        MaskAction::Clipboard,
        MaskAction::Edit,
        MaskAction::AiContext,
        MaskAction::SqlResult,
        MaskAction::ForeignKeyPeek,
    ] {
        let bad_ctx = MaskingContext {
            action: forbidden_action,
            ..grid_ctx.clone()
        };
        let err = policy.apply(&bad_ctx, raw.clone()).unwrap_err();
        assert_eq!(
            ApiError::from(err).code,
            ErrorCode::PiiRevealDenied,
            "reveal token must not escalate to {forbidden_action:?}"
        );
    }

    // 3. After TTL expires, even Grid reveal is immediately rejected
    thread::sleep(Duration::from_millis(60));
    let expired_err = policy.apply(&grid_ctx, raw).unwrap_err();
    assert_eq!(ApiError::from(expired_err).code, ErrorCode::PiiRevealDenied);
}
