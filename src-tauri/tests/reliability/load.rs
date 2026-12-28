//! Real, disposable tables. Run each case alone to measure its process high-water mark.
use super::*;
use std::fmt::Write;
use tokio::time::timeout;

#[derive(Clone, Copy, Debug)]
pub(super) enum Kind {
    Wide,
    Large,
    Concurrent,
}
const MIB: usize = 1 << 20;
const COLS: usize = 128;
const PREFIX: &str = "测试,\"内容\"-";

fn sequence(engine: EngineKind, n: usize) -> String {
    if engine == EngineKind::Postgres {
        return format!("SELECT generate_series(1,{n}) AS n");
    }
    let digits="(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
    let count = (n - 1).ilog10() + 1;
    let sources = (0..count)
        .map(|i| format!("{digits} t{i}"))
        .collect::<Vec<_>>()
        .join(" CROSS JOIN ");
    let expr = (0..count)
        .map(|i| format!("{}*t{i}.d", 10usize.pow(i)))
        .collect::<Vec<_>>()
        .join("+");
    format!("SELECT 1+{expr} AS n FROM {sources} WHERE {expr}<{n}")
}
impl Kind {
    pub(super) fn columns(self, engine: EngineKind) -> String {
        match self {
            Self::Wide => (1..COLS)
                .map(|i| format!("c{i} INT NOT NULL"))
                .collect::<Vec<_>>()
                .join(","),
            Self::Large if engine == EngineKind::Mysql => "payload LONGTEXT NOT NULL".into(),
            Self::Large => "payload TEXT NOT NULL".into(),
            Self::Concurrent => "payload VARCHAR(128) NOT NULL".into(),
        }
    }
    pub(super) async fn run(self, engine: EngineKind, table: &str, db: &mut Observer) {
        let (rows, expr) = match self {
            Self::Wide => (
                100_000,
                (1..COLS)
                    .map(|i| format!("n+{i}"))
                    .collect::<Vec<_>>()
                    .join(","),
            ),
            Self::Large => (
                128,
                format!("CONCAT('{PREFIX}', REPEAT('x',{}))", MIB - PREFIX.len()),
            ),
            Self::Concurrent => (250_000, "REPEAT('a',128)".into()),
        };
        let start = Instant::now();
        let sql = format!(
            "INSERT INTO {table} SELECT n,{expr} FROM ({}) numbers_src ORDER BY n",
            sequence(engine, rows)
        );
        assert_eq!(db.execute(&sql).await, rows as u64);
        assert_eq!(db.count(table).await, rows as i64);
        eprintln!(
            "DRILL {engine:?} {self:?} rows={rows} seed_count_ms={}",
            start.elapsed().as_millis()
        );
        let client = Client::connect(engine, database_url(engine)).await;
        let sql = format!("SELECT * FROM {table} ORDER BY id");
        if matches!(self, Self::Concurrent) {
            let client = Arc::new(client);
            concurrent(engine, &client, table, rows, 8, false).await;
            concurrent(engine, &client, table, rows, 4, true).await;
            return;
        }
        let start = Instant::now();
        let result = timeout(
            Duration::from_secs(180),
            client.export(sql, &Uuid::new_v4().to_string()),
        )
        .await
        .unwrap()
        .unwrap();
        let elapsed = start.elapsed();
        assert_eq!(result.rows_written, rows);
        assert!(!result.cancelled);
        let path = client.dir.path().join("data.csv");
        assert_eq!(fs::metadata(&path).unwrap().len(), result.bytes_written);
        let wide = matches!(self, Self::Wide);
        let mut reader = BufReader::new(fs::File::open(&path).unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let header = if wide {
            (1..COLS)
                .map(|i| format!("c{i}"))
                .collect::<Vec<_>>()
                .join(",")
        } else {
            "payload".into()
        };
        assert_eq!(line, format!("id,{header}\r\n"));
        let mut expected = String::new();
        let large = if wide {
            String::new()
        } else {
            format!("\"测试,\"\"内容\"\"-{}\"", "x".repeat(MIB - PREFIX.len()))
        };
        for id in 1..=rows {
            line.clear();
            expected.clear();
            reader.read_line(&mut line).unwrap();
            write!(expected, "{id}").unwrap();
            if wide {
                for col in 1..COLS {
                    write!(expected, ",{}", id + col).unwrap();
                }
            } else {
                write!(expected, ",{large}").unwrap();
            }
            expected.push_str("\r\n");
            assert!(
                line == expected,
                "CSV content mismatch at row {id}, bytes={}",
                line.len()
            );
        }
        line.clear();
        assert_eq!(reader.read_line(&mut line).unwrap(), 0);
        assert!(client.tasks.list_active(None).is_empty());
        eprintln!(
            "DRILL {engine:?} {self:?} export_ms={} verified={rows} bytes={} MiB_s={:.2}",
            elapsed.as_millis(),
            result.bytes_written,
            result.bytes_written as f64 / MIB as f64 / elapsed.as_secs_f64()
        );
        if !wide {
            large_binary(engine, &client).await;
        }
    }
}

async fn large_binary(engine: EngineKind, client: &Client) {
    use rivet_db_lib::api::protocol_v1::ErrorCode;
    let sql = if engine == EngineKind::Postgres {
        "SELECT decode(repeat('00',1048576),'hex') AS bytes"
    } else {
        "SELECT REPEAT(CHAR(0),1048576) AS bytes"
    };
    let path = client.dir.path().join("blob.csv");
    fs::write(&path, b"prior").unwrap();
    let err = client
        .export_to(sql.into(), &Uuid::new_v4().to_string(), "blob.csv")
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::PrecisionLoss, "{err:?}");
    assert!(err.message.contains("1048576"));
    assert_eq!(fs::read(path).unwrap(), b"prior");
    assert_eq!(fs::read_dir(client.dir.path()).unwrap().count(), 2);
    eprintln!(
        "DRILL {engine:?} 1MiB binary refused without truncation: {}",
        err.message
    );
}

async fn concurrent(
    engine: EngineKind,
    client: &Arc<Client>,
    table: &str,
    rows: usize,
    n: usize,
    cancel: bool,
) {
    use tokio::sync::Barrier;
    let mut jobs = tokio::task::JoinSet::new();
    let ready = Arc::new(Barrier::new(n + 1));
    let mut ids = Vec::new();
    for i in 0..n {
        let worker = client.clone();
        let barrier = ready.clone();
        let id = Uuid::new_v4().to_string();
        ids.push(id.clone());
        let sql = format!("SELECT id,{i} AS job,payload FROM {table} ORDER BY id");
        jobs.spawn(async move {
            let name = format!("{i}.csv");
            barrier.wait().await;
            let start = Instant::now();
            let result = worker.export_to(sql, &id, &name).await;
            (i, start.elapsed(), result)
        });
    }
    let start = Instant::now();
    ready.wait().await;
    let mut peak = 0;
    let mut writing = 0;
    let mut cancelled = None;
    let mut finished = Vec::new();
    while !jobs.is_empty() {
        assert!(start.elapsed() < Duration::from_secs(120));
        peak = peak.max(client.tasks.list_active(None).len());
        let tmp = fs::read_dir(client.dir.path())
            .unwrap()
            .flatten()
            .filter(|f| {
                f.path().extension().is_some_and(|s| s == "tmp")
                    && f.metadata().is_ok_and(|m| m.len() >= 8192)
            })
            .count();
        writing = writing.max(tmp);
        if cancel && cancelled.is_none() && tmp == n {
            assert!(client.tasks.cancel(&ids[0]));
            cancelled = Some(start.elapsed());
        }
        if let Ok(Some(job)) = timeout(Duration::from_millis(3), jobs.join_next()).await {
            finished.push(job.unwrap());
        }
    }
    let elapsed = start.elapsed();
    assert!(client.tasks.list_active(None).is_empty());
    assert_eq!(peak, n);
    assert!(writing >= 2);
    assert_eq!(cancel, cancelled.is_some());
    let mut bytes = 0;
    let mut times = Vec::new();
    let text = "a".repeat(128);
    for (i, t, result) in finished {
        let file = client.dir.path().join(format!("{i}.csv"));
        let result = result.unwrap();
        if cancel && i == 0 {
            assert!(result.cancelled && result.rows_written > 0 && !file.exists());
            eprintln!(
                "DRILL {engine:?} cancelled_rows={} stop_ms={:.2}",
                result.rows_written,
                (t.saturating_sub(cancelled.unwrap())).as_secs_f64() * 1000.
            );
            continue;
        }
        assert!(!result.cancelled);
        assert_eq!(result.rows_written, rows);
        assert_eq!(fs::metadata(&file).unwrap().len(), result.bytes_written);
        times.push(t.as_millis());
        bytes += result.bytes_written;
        let mut lines = BufReader::new(fs::File::open(&file).unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap(), "id,job,payload");
        for id in 1..=rows {
            assert_eq!(lines.next().unwrap().unwrap(), format!("{id},{i},{text}"));
        }
        assert!(lines.next().is_none());
        fs::remove_file(file).unwrap();
    }
    assert_eq!(fs::read_dir(client.dir.path()).unwrap().count(), 0);
    times.sort_unstable();
    eprintln!("DRILL {engine:?} concurrent={peak} peak_partial_files={writing} completed={} verified={} total_ms={} bytes={bytes} job_ms={times:?}",times.len(),times.len()*rows,elapsed.as_millis());
}

macro_rules! case {
    ($name:ident,$engine:ident,$kind:ident) => {
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        #[ignore = "live load drill: run in a separate process against rivet_test"]
        async fn $name() {
            with_table(EngineKind::$engine, Scenario::Load(Kind::$kind)).await;
        }
    };
}
case!(pg_wide, Postgres, Wide);
case!(my_wide, Mysql, Wide);
case!(pg_large, Postgres, Large);
case!(my_large, Mysql, Large);
case!(pg_concurrent, Postgres, Concurrent);
case!(my_concurrent, Mysql, Concurrent);
