param(
    [switch]$Down,
    [switch]$OnlyLiveTests
)

$ErrorActionPreference = "Stop"

if ($Down) {
    Write-Host "[rivet-db] Stopping and removing local test containers..."
    docker compose -f docker-compose.test.yml down -v
    exit $LASTEXITCODE
}

Write-Host "[rivet-db] Starting PostgreSQL 16, MySQL 8.4, and Redis 7 test containers..."
docker compose -f docker-compose.test.yml up -d --wait
if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to start Docker test services."
    exit $LASTEXITCODE
}

$env:RIVET_TEST_PG_URL = "postgres://rivet:rivet_test_pw@127.0.0.1:55432/rivet_test"
$env:RIVET_TEST_MYSQL_URL = "mysql://root:rivet_test_pw@127.0.0.1:33306/rivet_test"
$env:RIVET_TEST_REDIS_HOST = "127.0.0.1"
$env:RIVET_TEST_REDIS_PORT = "56379"
$env:RIVET_TEST_REDIS_PASSWORD = "rivet_test_pw"

Write-Host "[rivet-db] Live DB endpoints ready:"
Write-Host "  PostgreSQL: 127.0.0.1:55432/rivet_test"
Write-Host "  MySQL:      127.0.0.1:33306/rivet_test"
Write-Host "  Redis:      127.0.0.1:56379 (AUTH enabled)"

if ($OnlyLiveTests) {
    cargo test --manifest-path src-tauri\Cargo.toml --locked --offline --test postgres_integration --test postgres_cancel --test mysql_integration --test mysql_cancel --test redis_workbench -- --nocapture
} else {
    cargo test --manifest-path src-tauri\Cargo.toml --locked --offline -- --nocapture
}
exit $LASTEXITCODE
