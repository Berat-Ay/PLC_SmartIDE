//! HTTP REST + WebSocket Control & Telemetry API (Port 8080).
//!
//! Security note (lab LAN): All `/api/v1/*` routes enforce constant-time `X-API-Key`
//! authentication. TLS is scheduled for v2; on a shared network treat traffic as plaintext.

use crate::scan::{CommandOutcome, ScanCommand, ScanController};
use crate::shared_mem::{CpuState, SharedRuntimeState, TelemetrySnapshot};
use crate::storage;
use crate::vm::bytecode::RBC_MAX_FILE_BYTES;
use crate::vm::engine::PreparedProgram;
use crate::vm::verifier::verify_rbc;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

#[derive(Debug, Clone)]
pub struct ApiConfig {
    pub bind_addr: String,
    pub api_key: String,
    pub data_dir: PathBuf,
    pub telemetry_interval_ms: u64,
}

impl Default for ApiConfig {
    fn default() -> Self {
        Self {
            bind_addr: "0.0.0.0:8080".to_string(),
            api_key: String::new(),
            data_dir: PathBuf::from("/var/lib/rungline-plc"),
            telemetry_interval_ms: 100,
        }
    }
}

pub struct ApiServerHandle {
    pub local_addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

impl ApiServerHandle {
    pub async fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.task.await;
    }
}

#[derive(Clone)]
struct ApiState {
    shared: Arc<SharedRuntimeState>,
    controller: ScanController,
    api_key: String,
    data_dir: PathBuf,
    deploy_lock: Arc<tokio::sync::Mutex<()>>,
    telemetry_read_lock: Arc<Mutex<()>>,
    telemetry_tx: watch::Sender<TelemetrySnapshot>,
    telemetry_rx: watch::Receiver<TelemetrySnapshot>,
}

fn read_latest_telemetry(state: &ApiState) -> TelemetrySnapshot {
    let _guard = state.telemetry_read_lock.lock().unwrap();
    state.shared.telemetry_snap.read()
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<Vec<String>>,
}

#[derive(Serialize)]
struct DeployResponse {
    status: &'static str,
    cpu_state: &'static str,
    sha256: String,
}

#[derive(Serialize)]
struct ControlResponse {
    status: &'static str,
    cpu_state: &'static str,
}

#[derive(Serialize)]
struct StatusResponse {
    cpu_state_name: &'static str,
    program_sha256_hex: String,
    active_modbus_clients: usize,
    modbus_requests: u64,
    writer_busy_rejections: u64,
    reserved_coil_write_warnings: u64,
    #[serde(flatten)]
    telemetry: TelemetrySnapshot,
}

fn to_hex(bytes: &[u8; 32]) -> String {
    let mut s = String::with_capacity(64);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

async fn auth_middleware(
    State(state): State<ApiState>,
    req: Request,
    next: Next,
) -> Response {
    let provided = req
        .headers()
        .get("X-API-Key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let ok = !state.api_key.is_empty()
        && bool::from(provided.as_bytes().ct_eq(state.api_key.as_bytes()));

    if !ok {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorBody {
                error: "Unauthorized".to_string(),
                details: None,
            }),
        )
            .into_response();
    }

    next.run(req).await
}

async fn get_status(State(state): State<ApiState>) -> Json<StatusResponse> {
    let telemetry = read_latest_telemetry(&state);
    let cpu_state_name = CpuState::from_u8(telemetry.cpu_state).as_str();
    let program_sha256_hex = to_hex(&telemetry.program_sha256);
    Json(StatusResponse {
        cpu_state_name,
        program_sha256_hex,
        active_modbus_clients: state
            .shared
            .active_modbus_clients
            .load(std::sync::atomic::Ordering::Acquire),
        modbus_requests: state
            .shared
            .modbus_requests
            .load(std::sync::atomic::Ordering::Relaxed),
        writer_busy_rejections: state
            .shared
            .writer_busy_rejections
            .load(std::sync::atomic::Ordering::Relaxed),
        reserved_coil_write_warnings: state
            .shared
            .reserved_coil_write_warnings
            .load(std::sync::atomic::Ordering::Relaxed),
        telemetry,
    })
}

async fn post_deploy(State(state): State<ApiState>, body: Bytes) -> Response {
    let _deploy_guard = state.deploy_lock.lock().await;

    let program = match verify_rbc(&body) {
        Ok(p) => p,
        Err(details) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorBody {
                    error: "Invalid bytecode".to_string(),
                    details: Some(details),
                }),
            )
                .into_response();
        }
    };

    let sha_hex = to_hex(&program.header.sha256);
    let prepared = PreparedProgram::from_verified(program);

    // STOP-before-disk-save: ensure PLC is stopped and outputs safe before modifying active.rbc.
    if let Err(e) = state.controller.send_command(ScanCommand::Stop).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: e,
                details: None,
            }),
        )
            .into_response();
    }

    if let Err(e) = storage::save_active_rbc(&state.data_dir, &body) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: e,
                details: None,
            }),
        )
            .into_response();
    }

    match state
        .controller
        .send_command(ScanCommand::Deploy(prepared))
        .await
    {
        Ok(CommandOutcome::Ok {
            cpu_state,
            dropped_program,
        }) => {
            drop(dropped_program);
            let _ = state.telemetry_tx.send(read_latest_telemetry(&state));
            (
                StatusCode::OK,
                Json(DeployResponse {
                    status: "deployed",
                    cpu_state: cpu_state.as_str(),
                    sha256: sha_hex,
                }),
            )
                .into_response()
        }
        Ok(CommandOutcome::Conflict(msg)) => (
            StatusCode::CONFLICT,
            Json(ErrorBody {
                error: msg,
                details: None,
            }),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: e,
                details: None,
            }),
        )
            .into_response(),
    }
}

async fn run_control(state: &ApiState, cmd: ScanCommand) -> Response {
    match state.controller.send_command(cmd).await {
        Ok(CommandOutcome::Ok {
            cpu_state,
            dropped_program,
        }) => {
            drop(dropped_program);
            let _ = state.telemetry_tx.send(read_latest_telemetry(state));
            (
                StatusCode::OK,
                Json(ControlResponse {
                    status: "ok",
                    cpu_state: cpu_state.as_str(),
                }),
            )
                .into_response()
        }
        Ok(CommandOutcome::Conflict(msg)) => (
            StatusCode::CONFLICT,
            Json(ErrorBody {
                error: msg,
                details: None,
            }),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: e,
                details: None,
            }),
        )
            .into_response(),
    }
}

async fn post_run(State(state): State<ApiState>) -> Response {
    run_control(&state, ScanCommand::Run).await
}

async fn post_stop(State(state): State<ApiState>) -> Response {
    run_control(&state, ScanCommand::Stop).await
}

async fn post_ack_fault(State(state): State<ApiState>) -> Response {
    run_control(&state, ScanCommand::AckFault).await
}

async fn post_reset_memory(State(state): State<ApiState>) -> Response {
    run_control(&state, ScanCommand::ResetMemory).await
}

async fn ws_telemetry(
    ws: WebSocketUpgrade,
    State(state): State<ApiState>,
) -> impl IntoResponse {
    let initial = read_latest_telemetry(&state);
    let mut rx = state.telemetry_rx.clone();
    let _ = rx.borrow_and_update();
    ws.on_upgrade(move |socket| handle_ws_client(socket, initial, rx))
}

async fn handle_ws_client(
    mut socket: WebSocket,
    initial: TelemetrySnapshot,
    mut rx: watch::Receiver<TelemetrySnapshot>,
) {
    if let Ok(txt) = serde_json::to_string(&initial) {
        if socket.send(Message::Text(txt)).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            changed = rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let snap = *rx.borrow();
                if let Ok(txt) = serde_json::to_string(&snap) {
                    if socket.send(Message::Text(txt)).await.is_err() {
                        break;
                    }
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

pub async fn start_api_server(
    shared: Arc<SharedRuntimeState>,
    controller: ScanController,
    cfg: ApiConfig,
) -> Result<ApiServerHandle, String> {
    if cfg.api_key.is_empty() {
        return Err("API key must not be empty".to_string());
    }

    let listener = TcpListener::bind(&cfg.bind_addr)
        .await
        .map_err(|e| format!("Failed to bind API server on {}: {}", cfg.bind_addr, e))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("Failed to query API local_addr: {}", e))?;

    let telemetry_read_lock = Arc::new(Mutex::new(()));
    let initial_snap = {
        let _guard = telemetry_read_lock.lock().unwrap();
        shared.telemetry_snap.read()
    };
    let (telemetry_tx, telemetry_rx) = watch::channel(initial_snap);

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let state = ApiState {
        shared: Arc::clone(&shared),
        controller,
        api_key: cfg.api_key,
        data_dir: cfg.data_dir,
        deploy_lock: Arc::new(tokio::sync::Mutex::new(())),
        telemetry_read_lock: Arc::clone(&telemetry_read_lock),
        telemetry_tx: telemetry_tx.clone(),
        telemetry_rx,
    };

    let v1_routes = Router::new()
        .route("/status", get(get_status))
        .route(
            "/deploy",
            post(post_deploy).layer(DefaultBodyLimit::max(RBC_MAX_FILE_BYTES)),
        )
        .route("/control/run", post(post_run))
        .route("/control/stop", post(post_stop))
        .route("/control/ack-fault", post(post_ack_fault))
        .route("/control/reset-memory", post(post_reset_memory))
        .route("/telemetry", get(ws_telemetry))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ));

    let app = Router::new()
        .nest("/api/v1", v1_routes)
        .with_state(state);

    let broadcaster_shared = Arc::clone(&shared);
    let broadcaster_lock = Arc::clone(&telemetry_read_lock);
    let interval = Duration::from_millis(cfg.telemetry_interval_ms.max(20));

    let task = tokio::spawn(async move {
        let broadcast_handle = tokio::spawn(async move {
            loop {
                tokio::time::sleep(interval).await;
                let snap = {
                    let _guard = broadcaster_lock.lock().unwrap();
                    broadcaster_shared.telemetry_snap.read()
                };
                if telemetry_tx.send(snap).is_err() {
                    break;
                }
            }
        });

        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;

        broadcast_handle.abort();
    });

    Ok(ApiServerHandle {
        local_addr,
        shutdown_tx: Some(shutdown_tx),
        task,
    })
}
