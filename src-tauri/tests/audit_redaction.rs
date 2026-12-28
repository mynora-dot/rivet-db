use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::drivers::postgres::{
    save_pg_connection_with_refs, PgSshConfigRef, PgTlsConfigRef,
};
use rivet_db_lib::security::audit::{
    hash_audit_field, open_audit_payload, redact_log_message, seal_audit_payload, AuditAction,
    AuditRecordInput, AuditSink, AuditStatus,
};
use rivet_db_lib::security::keyring::{
    CredentialKind, CredentialRef, CredentialStore, InMemoryCredentialStore, SecretBytes,
};
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::{Environment, MetaStore};
use tempfile::tempdir;

#[test]
fn log_redaction_strips_uri_passwords_tokens_emails_and_sql_literals() {
    let raw = "PG error on postgres://admin:TopSecretPwd88@db.prod:5432/orders: failed SQL SELECT * FROM users WHERE email = 'ops@acme.cn' AND api_key = 'sk-proj-supersecret' token sk-live-999999 contact vip@acme.cn";
    let clean = redact_log_message(raw);

    assert!(!clean.contains("TopSecretPwd88"));
    assert!(!clean.contains("ops@acme.cn"));
    assert!(!clean.contains("sk-proj-supersecret"));
    assert!(!clean.contains("sk-live-999999"));
    assert!(!clean.contains("vip@acme.cn"));
    assert!(clean.contains("[REDACTED]"));
    assert!(clean.contains("[REDACTED_TOKEN]"));
    assert!(clean.contains("***@acme.cn"));
}

#[test]
fn encrypted_audit_store_persists_ciphertext_only_and_pg_save_blocks_when_keyring_unavailable() {
    let dir = tempdir().unwrap();
    let meta_path = dir.path().join("rivet_meta.db");

    // 1. Keyring unavailable -> blocks saving PG connection with CREDENTIAL_STORE_UNAVAILABLE
    let meta = MetaStore::open(&meta_path).unwrap();
    let locked_kr = InMemoryCredentialStore::unavailable();
    let fake_pem = concat!(
        "-----BEGIN ",
        "OPENSSH PRIVATE KEY-----\nFAKE_TEST_MATERIAL"
    );
    let err = save_pg_connection_with_refs(
        &meta,
        &locked_kr,
        "Prod PG".into(),
        Environment::Prod,
        "db.prod.internal".into(),
        5432,
        "orders".into(),
        "ops_ro".into(),
        Some(SecretBytes::from_utf8("MyProdDbPassword!")),
        PgTlsConfigRef {
            mode: "verify-full".into(),
            ca_cert_path: Some("/etc/ssl/prod-ca.pem".into()),
            client_cert_path: None,
            client_key_ref: None,
        },
        PgSshConfigRef {
            enabled: true,
            host: Some("bastion.internal".into()),
            port: Some(22),
            username: Some("jump".into()),
            private_key_ref: None,
            passphrase_ref: None,
            known_hosts_ref: Some("/home/ops/.ssh/known_hosts".into()),
        },
        Some(SecretBytes::from_utf8(fake_pem)),
        Some(SecretBytes::from_utf8("SshPassphrase99!")),
        false,
    )
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::CredentialStoreUnavailable);

    // 2. Keyring healthy -> secrets go ONLY to Keyring; meta DB stores ONLY keyring:// refs + PROD readonly=true
    let kr = InMemoryCredentialStore::new();
    let saved = save_pg_connection_with_refs(
        &meta,
        &kr,
        "Prod PG".into(),
        Environment::Prod,
        "db.prod.internal".into(),
        5432,
        "orders".into(),
        "ops_ro".into(),
        Some(SecretBytes::from_utf8("MyProdDbPassword!")),
        PgTlsConfigRef {
            mode: "verify-full".into(),
            ca_cert_path: Some("/etc/ssl/prod-ca.pem".into()),
            client_cert_path: None,
            client_key_ref: None,
        },
        PgSshConfigRef {
            enabled: true,
            host: Some("bastion.internal".into()),
            port: Some(22),
            username: Some("jump".into()),
            private_key_ref: None,
            passphrase_ref: None,
            known_hosts_ref: Some("/home/ops/.ssh/known_hosts".into()),
        },
        Some(SecretBytes::from_utf8(fake_pem)),
        Some(SecretBytes::from_utf8("SshPassphrase99!")),
        false,
    )
    .expect("save PG connection with healthy keyring");

    assert!(saved.readonly_default);
    let pwd_ref = CredentialRef(saved.credential_ref.clone().unwrap());
    assert!(pwd_ref.as_str().starts_with("keyring://db-password/"));
    assert_eq!(
        kr.get(CredentialKind::DatabasePassword, &pwd_ref)
            .unwrap()
            .as_bytes(),
        b"MyProdDbPassword!"
    );

    // 3. Encrypted audit record persisted to rivet_meta.db without plaintext business/PII bytes
    let audit_store = SqliteAuditStore::open(&meta_path, 30).unwrap();
    let audit_key = b"keyring-master-audit-key-2026";
    let before_plain = br#"{"email":"ceo@acme.cn","balance":"999999.99"}"#;
    let sealed = seal_audit_payload(before_plain, "keyring://audit/master", audit_key).unwrap();
    assert_eq!(
        open_audit_payload(&sealed, audit_key).unwrap(),
        before_plain
    );

    audit_store
        .append(AuditRecordInput {
            audit_id: "audit-001".into(),
            conn_id: saved.id.clone(),
            generation: 1,
            owner_id_hash: hash_audit_field("tab-orders"),
            action: AuditAction::GridCommit,
            request_hash: hash_audit_field("UPDATE orders SET status=?"),
            target: Some(QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            }),
            before: Some(sealed),
            after: None,
            metadata: serde_json::json!({ "rows": 1 }),
            status: AuditStatus::Committed,
        })
        .expect("append encrypted audit record");
    assert_eq!(audit_store.count_records().unwrap(), 1);

    // Raw disk scan of rivet_meta.db MUST find ZERO plaintext secrets or PII
    let disk_bytes = std::fs::read(&meta_path).unwrap();
    let disk_str = String::from_utf8_lossy(&disk_bytes);
    assert!(!disk_str.contains("MyProdDbPassword!"));
    assert!(!disk_str.contains("SshPassphrase99!"));
    assert!(!disk_str.contains("OPENSSH PRIVATE KEY"));
    assert!(!disk_str.contains("ceo@acme.cn"));

    // Fail-closed audit store returns AUDIT_WRITE_FAILED
    audit_store.set_fail_closed(true);
    let fail_err = audit_store
        .append(AuditRecordInput {
            audit_id: "audit-002".into(),
            conn_id: saved.id,
            generation: 1,
            owner_id_hash: hash_audit_field("tab-orders"),
            action: AuditAction::Unlock,
            request_hash: hash_audit_field("unlock"),
            target: None,
            before: None,
            after: None,
            metadata: serde_json::json!({}),
            status: AuditStatus::Pending,
        })
        .unwrap_err();
    assert_eq!(
        rivet_db_lib::api::protocol_v1::ApiError::from(fail_err).code,
        ErrorCode::AuditWriteFailed
    );
}

#[test]
fn audit_aead_uses_random_nonce_and_rejects_ciphertext_or_aad_tampering() {
    let key = b"super-strong-audit-master-key-material-32b";
    let plain = br#"{"email":"ops.admin@acme.cn","amount":"999999999999999999.99"}"#;

    let s1 = seal_audit_payload(plain, "keyring://audit/master", key).unwrap();
    let s2 = seal_audit_payload(plain, "keyring://audit/master", key).unwrap();
    assert_eq!(&s1.ciphertext[..8], b"RVAE0002");
    assert_ne!(
        s1.ciphertext, s2.ciphertext,
        "random 96-bit nonce must produce distinct ciphertexts for identical plaintext"
    );
    assert_eq!(open_audit_payload(&s1, key).unwrap(), plain);
    assert_eq!(open_audit_payload(&s2, key).unwrap(), plain);

    // Flip 1 bit in ciphertext -> Poly1305 tag verification MUST fail
    let mut tampered = s1.clone();
    let last = tampered.ciphertext.len() - 1;
    tampered.ciphertext[last] ^= 0x01;
    assert!(open_audit_payload(&tampered, key).is_err());

    // Tamper AAD (key_ref) -> Poly1305 tag verification MUST fail
    let mut bad_aad = s1;
    bad_aad.key_ref = "keyring://audit/other".into();
    assert!(open_audit_payload(&bad_aad, key).is_err());
}

#[test]
fn r2_03_audit_store_persists_master_key_in_keyring_across_restarts_and_fails_closed_if_missing() {
    let dir = tempdir().unwrap();
    let meta_path = dir.path().join("rivet_meta.db");
    let meta = MetaStore::open(&meta_path).unwrap();
    let conn = meta
        .ensure_connection_with_id(
            "sqlite-default",
            rivet_db_lib::storage::meta::NewConnectionRecord {
                name: "default".into(),
                engine: rivet_db_lib::drivers::EngineKind::Sqlite,
                environment: Environment::Dev,
                group_name: None,
                default_schema: None,
                favorite: false,
                sort_order: 0,
                host: None,
                port: None,
                database_name: "local.db".into(),
                username: None,
                credential_ref: None,
                tls_config_json: "{}".into(),
                ssh_config_json: "{}".into(),
                proxy_config_json: "{}".into(),
                readonly_default: true,
            },
        )
        .unwrap();

    let kr = InMemoryCredentialStore::new();
    let audit_id = "audit-reopen-001";
    let secret_plain = br#"{"status":"REOPEN_DECRYPTABLE"}"#;

    // 1. First boot initializes and persists key in Keyring, seals & stores audit record
    {
        let store1 = SqliteAuditStore::open_with_credential_store(&meta_path, 30, &kr)
            .expect("first boot opens keyring-backed audit store");
        let sealed = store1.seal_payload(secret_plain).unwrap();
        store1
            .append(AuditRecordInput {
                audit_id: audit_id.into(),
                conn_id: conn.id.clone(),
                generation: 1,
                owner_id_hash: hash_audit_field("tab-1"),
                action: AuditAction::GridCommit,
                request_hash: hash_audit_field("req"),
                target: None,
                before: Some(sealed),
                after: None,
                metadata: serde_json::json!({}),
                status: AuditStatus::Committed,
            })
            .unwrap();
    }

    // 2. Restart (reopen with same Keyring): MUST load same key & decrypt historical ciphertext!
    {
        let store2 = SqliteAuditStore::open_with_credential_store(&meta_path, 30, &kr)
            .expect("reopen loads persisted key from keyring");
        let (before_ct, _, key_ref) = store2.read_ciphertexts(audit_id).unwrap().unwrap();
        let opened = open_audit_payload(
            &rivet_db_lib::security::audit::EncryptedPayload {
                key_ref: key_ref.unwrap(),
                ciphertext: before_ct.unwrap(),
            },
            store2.key_material(),
        )
        .expect("historical audit record MUST remain decryptable across restarts!");
        assert_eq!(opened, secret_plain);
    }

    // 3. Reopen non-empty audit DB with an empty Keyring (key lost) -> MUST fail closed!
    let empty_kr = InMemoryCredentialStore::new();
    let err = match SqliteAuditStore::open_with_credential_store(&meta_path, 30, &empty_kr) {
        Ok(_) => panic!("non-empty audit DB with missing master key MUST fail closed!"),
        Err(e) => e,
    };
    assert!(err.to_string().contains("recovery required"));
}
