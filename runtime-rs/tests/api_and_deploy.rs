use base64::{engine::general_purpose::STANDARD, Engine as _};
use rungline_plc::api::{start_api_server, ApiConfig, ApiServerHandle};
use rungline_plc::gpio::{GpioDriver, MockGpioDriver};
use rungline_plc::scan::{spawn_scan_thread, ScanConfig, ScanHandle};
use rungline_plc::shared_mem::{CpuState, SharedRuntimeState};
use rungline_plc::storage;
use rungline_plc::vm::bytecode::RBC_MAX_FILE_BYTES;
use serde::Deserialize;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const TEST_API_KEY: &str = "test-secret-api-key-987654";

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "rungline_m4_test_{}_{}",
            std::process::id(),
            id
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[derive(Deserialize)]
struct GoldenVectorFile {
    rbc_base64: String,
}

fn load_golden_rbc(file_name: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("tests")
        .join("golden_vectors")
        .join(file_name);
    let raw = fs::read_to_string(&p).expect("read golden file");
    let vec: GoldenVectorFile = serde_json::from_str(&raw).expect("parse golden json");
    STANDARD
        .decode(vec.rbc_base64.trim())
        .expect("decode base64")
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    api_key: Option<&str>,
    body: &[u8],
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect api");
    let mut req = format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: {}\r\n",
        method,
        path,
        addr,
        body.len()
    );
    if let Some(key) = api_key {
        req.push_str(&format!("X-API-Key: {}\r\n", key));
    }
    if !body.is_empty() {
        req.push_str("Content-Type: application/octet-stream\r\n");
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.unwrap();
    if !body.is_empty() {
        stream.write_all(body).await.unwrap();
    }

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let split_pos = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("http header separator");
    let head = String::from_utf8_lossy(&raw[..split_pos]);
    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .expect("http status code");
    let resp_body = String::from_utf8_lossy(&raw[split_pos + 4..]).to_string();
    (status_code, resp_body)
}

async fn ws_connect_and_read_frames(
    addr: SocketAddr,
    path: &str,
    api_key: &str,
    count: usize,
) -> Vec<String> {
    let mut stream = TcpStream::connect(addr).await.expect("connect ws");
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-API-Key: {}\r\n\r\n",
        path, addr, api_key
    );
    stream.write_all(req.as_bytes()).await.unwrap();

    let mut hdr_buf = Vec::new();
    let mut tmp = [0u8; 1];
    loop {
        stream.read_exact(&mut tmp).await.unwrap();
        hdr_buf.push(tmp[0]);
        if hdr_buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let hdr_str = String::from_utf8_lossy(&hdr_buf);
    assert!(
        hdr_str.starts_with("HTTP/1.1 101"),
        "Expected 101 Switching Protocols, got: {}",
        hdr_str
    );

    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let mut h = [0u8; 2];
        stream.read_exact(&mut h).await.unwrap();
        let len_code = (h[1] & 0x7F) as usize;
        let payload_len = if len_code == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.unwrap();
            u16::from_be_bytes(ext) as usize
        } else if len_code == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await.unwrap();
            u64::from_be_bytes(ext) as usize
        } else {
            len_code
        };
        let mut payload = vec![0u8; payload_len];
        stream.read_exact(&mut payload).await.unwrap();
        out.push(String::from_utf8(payload).unwrap());
    }
    out
}

struct TestHarness {
    shared: Arc<SharedRuntimeState>,
    gpio: Arc<MockGpioDriver>,
    api: ApiServerHandle,
    scan: ScanHandle,
}

impl TestHarness {
    async fn start(data_dir: PathBuf) -> Self {
        let initial_prog = storage::load_active_rbc(&data_dir).expect("load_active_rbc");
        let gpio = Arc::new(MockGpioDriver::new());
        let gpio_dyn: Arc<dyn GpioDriver> = gpio.clone();
        let shared = Arc::new(SharedRuntimeState::new());
        let (controller, scan) = spawn_scan_thread(
            Arc::clone(&shared),
            gpio_dyn,
            initial_prog,
            ScanConfig {
                rt_enabled: false,
                priority: 80,
                cpu: None,
                default_period_ms: 10,
            },
        );
        let api = start_api_server(
            Arc::clone(&shared),
            controller,
            ApiConfig {
                bind_addr: "127.0.0.1:0".to_string(),
                api_key: TEST_API_KEY.to_string(),
                data_dir,
                telemetry_interval_ms: 30,
            },
        )
        .await
        .expect("start api");

        Self {
            shared,
            gpio,
            api,
            scan,
        }
    }

    async fn stop(self) {
        self.api.stop().await;
        self.scan.stop();
    }
}

#[tokio::test]
async fn rejects_missing_and_wrong_api_key_with_401() {
    let dir = TempDir::new();
    let h = TestHarness::start(dir.path.clone()).await;
    let addr = h.api.local_addr;

    for (method, path) in [
        ("GET", "/api/v1/status"),
        ("POST", "/api/v1/deploy"),
        ("POST", "/api/v1/control/run"),
        ("POST", "/api/v1/control/stop"),
        ("POST", "/api/v1/control/ack-fault"),
        ("POST", "/api/v1/control/reset-memory"),
        ("GET", "/api/v1/telemetry"),
    ] {
        let (code_missing, _) = http_request(addr, method, path, None, b"").await;
        assert_eq!(code_missing, 401, "{} {} without key", method, path);

        let (code_wrong, _) = http_request(addr, method, path, Some("wrong-key"), b"").await;
        assert_eq!(code_wrong, 401, "{} {} wrong key", method, path);
    }

    let (code_ok, _) = http_request(addr, "GET", "/api/v1/status", Some(TEST_API_KEY), b"").await;
    assert_eq!(code_ok, 200);

    h.stop().await;
}

#[tokio::test]
async fn deploy_rejects_oversized_413_and_tampered_sha_400_preserving_active_program() {
    let dir = TempDir::new();
    let h = TestHarness::start(dir.path.clone()).await;
    let addr = h.api.local_addr;

    let valid1 = load_golden_rbc("01_bit_logic_and_edges.json");
    let (code, _) = http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &valid1).await;
    assert_eq!(code, 200);
    let (_, status1) = http_request(addr, "GET", "/api/v1/status", Some(TEST_API_KEY), b"").await;
    let v1: serde_json::Value = serde_json::from_str(&status1).unwrap();
    let orig_sha = v1["program_sha256_hex"].as_str().unwrap().to_string();

    // Oversized body (> 64 KB) -> 413 Payload Too Large
    let big = vec![0u8; RBC_MAX_FILE_BYTES + 1];
    let (code_big, _) = http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &big).await;
    assert_eq!(code_big, 413);

    // Tampered 1-bit -> 400 Bad Request
    let mut tampered = load_golden_rbc("02_iec_timers.json");
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    let (code_bad, body_bad) =
        http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &tampered).await;
    assert_eq!(code_bad, 400);
    assert!(body_bad.contains("SHA-256"));

    // Active program on disk and in VM remained unchanged
    let (_, status2) = http_request(addr, "GET", "/api/v1/status", Some(TEST_API_KEY), b"").await;
    let v2: serde_json::Value = serde_json::from_str(&status2).unwrap();
    assert_eq!(v2["program_sha256_hex"].as_str().unwrap(), orig_sha);
    assert_eq!(fs::read(dir.path.join("active.rbc")).unwrap(), valid1);

    h.stop().await;
}

#[tokio::test]
async fn deploy_stops_running_plc_writes_prev_backup_and_stays_in_stop() {
    let dir = TempDir::new();
    let h = TestHarness::start(dir.path.clone()).await;
    let addr = h.api.local_addr;

    let rbc1 = load_golden_rbc("01_bit_logic_and_edges.json");
    let rbc2 = load_golden_rbc("02_iec_timers.json");

    let (c, _) = http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &rbc1).await;
    assert_eq!(c, 200);
    let (c, _) = http_request(addr, "POST", "/api/v1/control/run", Some(TEST_API_KEY), b"").await;
    assert_eq!(c, 200);
    assert_eq!(h.shared.cpu_state(), CpuState::Run);

    // Deploy rbc2 while PLC is RUN -> must stop PLC, zero outputs, backup active.rbc.prev, stay STOP
    let (c, body) = http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &rbc2).await;
    assert_eq!(c, 200);
    let resp: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(resp["cpu_state"], "STOP");
    assert_eq!(h.shared.cpu_state(), CpuState::Stop);
    assert_eq!(fs::read(dir.path.join("active.rbc")).unwrap(), rbc2);
    assert_eq!(fs::read(dir.path.join("active.rbc.prev")).unwrap(), rbc1);

    h.stop().await;
}

#[tokio::test]
async fn estop_blocks_run_until_released_and_ack_fault_and_reset_memory_requires_stop() {
    let dir = TempDir::new();
    let h = TestHarness::start(dir.path.clone()).await;
    let addr = h.api.local_addr;

    let rbc1 = load_golden_rbc("01_bit_logic_and_edges.json");
    let (c, _) = http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &rbc1).await;
    assert_eq!(c, 200);
    assert!(!h.gpio.last_leds().fault, "Deploy must not light FAULT LED");
    let (c, _) = http_request(addr, "POST", "/api/v1/control/run", Some(TEST_API_KEY), b"").await;
    assert_eq!(c, 200);

    // reset-memory rejected while RUN
    let (c, _) = http_request(
        addr,
        "POST",
        "/api/v1/control/reset-memory",
        Some(TEST_API_KEY),
        b"",
    )
    .await;
    assert_eq!(c, 409);

    // Trigger physical E-Stop
    h.gpio.set_estop_pressed(true);
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(h.shared.cpu_state(), CpuState::Estop);
    assert!(h.gpio.last_leds().fault, "E-Stop must light FAULT LED");

    // ack-fault rejected while physical E-Stop still pressed
    let (c, _) = http_request(
        addr,
        "POST",
        "/api/v1/control/ack-fault",
        Some(TEST_API_KEY),
        b"",
    )
    .await;
    assert_eq!(c, 409);

    // Release E-Stop: still latched in ESTOP -> RUN rejected
    h.gpio.set_estop_pressed(false);
    tokio::time::sleep(Duration::from_millis(30)).await;
    let (c, _) = http_request(addr, "POST", "/api/v1/control/run", Some(TEST_API_KEY), b"").await;
    assert_eq!(c, 409);

    // ack-fault clears latch -> STOP, then reset-memory succeeds, then RUN succeeds
    let (c, _) = http_request(
        addr,
        "POST",
        "/api/v1/control/ack-fault",
        Some(TEST_API_KEY),
        b"",
    )
    .await;
    assert_eq!(c, 200);
    assert_eq!(h.shared.cpu_state(), CpuState::Stop);

    let (c, _) = http_request(
        addr,
        "POST",
        "/api/v1/control/reset-memory",
        Some(TEST_API_KEY),
        b"",
    )
    .await;
    assert_eq!(c, 200);

    let (c, _) = http_request(addr, "POST", "/api/v1/control/run", Some(TEST_API_KEY), b"").await;
    assert_eq!(c, 200);
    assert_eq!(h.shared.cpu_state(), CpuState::Run);

    h.stop().await;
}

#[tokio::test]
async fn cold_restart_loads_persisted_rbc_in_stop_mode() {
    let dir = TempDir::new();
    let rbc1 = load_golden_rbc("01_bit_logic_and_edges.json");

    {
        let h1 = TestHarness::start(dir.path.clone()).await;
        let (c, _) = http_request(
            h1.api.local_addr,
            "POST",
            "/api/v1/deploy",
            Some(TEST_API_KEY),
            &rbc1,
        )
        .await;
        assert_eq!(c, 200);
        let (c, _) = http_request(
            h1.api.local_addr,
            "POST",
            "/api/v1/control/run",
            Some(TEST_API_KEY),
            b"",
        )
        .await;
        assert_eq!(c, 200);
        h1.stop().await;
    }

    // Cold restart on same data_dir -> loads active.rbc and stays safely in STOP
    let h2 = TestHarness::start(dir.path.clone()).await;
    let (c, body) = http_request(
        h2.api.local_addr,
        "GET",
        "/api/v1/status",
        Some(TEST_API_KEY),
        b"",
    )
    .await;
    assert_eq!(c, 200);
    let status: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(status["cpu_state_name"], "STOP");
    assert_eq!(status["has_program"], true);

    h2.stop().await;
}

#[tokio::test]
async fn telemetry_ws_streams_live_snapshots_with_valid_api_key() {
    let dir = TempDir::new();
    let h = TestHarness::start(dir.path.clone()).await;
    let addr = h.api.local_addr;

    let rbc1 = load_golden_rbc("01_bit_logic_and_edges.json");
    let (c, _) = http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &rbc1).await;
    assert_eq!(c, 200);
    let (c, _) = http_request(addr, "POST", "/api/v1/control/run", Some(TEST_API_KEY), b"").await;
    assert_eq!(c, 200);

    let frames = ws_connect_and_read_frames(addr, "/api/v1/telemetry", TEST_API_KEY, 3).await;
    assert_eq!(frames.len(), 3);
    let first: serde_json::Value = serde_json::from_str(&frames[0]).unwrap();
    let last: serde_json::Value = serde_json::from_str(&frames[2]).unwrap();
    assert_eq!(first["has_program"], true);
    assert!(last["cycle_number"].as_u64().unwrap() >= first["cycle_number"].as_u64().unwrap());

    h.stop().await;
}

#[tokio::test]
async fn concurrent_deploy_requests_serialize_without_corrupting_active_rbc() {
    let dir = TempDir::new();
    let h = TestHarness::start(dir.path.clone()).await;
    let addr = h.api.local_addr;

    let rbc1 = load_golden_rbc("01_bit_logic_and_edges.json");
    let rbc2 = load_golden_rbc("02_iec_timers.json");

    let (r1, r2) = tokio::join!(
        http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &rbc1),
        http_request(addr, "POST", "/api/v1/deploy", Some(TEST_API_KEY), &rbc2)
    );
    assert_eq!(r1.0, 200);
    assert_eq!(r2.0, 200);

    let on_disk = fs::read(dir.path.join("active.rbc")).unwrap();
    assert!(
        on_disk == rbc1 || on_disk == rbc2,
        "active.rbc must match one of the serialized deployments cleanly"
    );
    assert!(rungline_plc::vm::verifier::verify_rbc(&on_disk).is_ok());

    h.stop().await;
}
