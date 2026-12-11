//! Production Modbus TCP Server (Port 502) for Rungline Soft-PLC.
//!
//! Register map (Factory I/O compatible, single contiguous S7 PII/PIQ):
//! - Coils 0..55 (R/W)             -> %I0.0..%I6.7 (Plant inputs)
//! - Coils 56..63 (R/O via Modbus) -> %I7.0..%I7.7 (Physical GPIO; Modbus writes ignored + warned)
//! - Discrete Inputs 0..63 (R/O)   -> %Q0.0..%Q7.7
//! - Holding Registers 0..15 (R/W) -> %IW64..%IW94 (Big-Endian S7 words)
//! - Input Registers 0..15 (R/O)   -> %QW64..%QW94 (Big-Endian S7 words)

use crate::rt_timing::monotonic_now_ns;
use crate::shared_mem::SharedRuntimeState;
use socket2::{SockRef, TcpKeepalive};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::Instant;

pub const COIL_COUNT: usize = 64;
pub const PLANT_COIL_COUNT: usize = 56;
pub const REG_COUNT: usize = 16;
pub const DEFAULT_MAX_CONNECTIONS: usize = 4;
pub const DEFAULT_FRAME_TIMEOUT_MS: u64 = 2000;

pub const EXC_ILLEGAL_FUNCTION: u8 = 0x01;
pub const EXC_ILLEGAL_DATA_ADDRESS: u8 = 0x02;
pub const EXC_ILLEGAL_DATA_VALUE: u8 = 0x03;
pub const EXC_SERVER_DEVICE_BUSY: u8 = 0x06;

#[derive(Debug, Clone)]
pub struct ModbusConfig {
    pub bind_addr: String,
    pub max_connections: usize,
    pub link_check_interval_ms: u64,
    pub frame_timeout_ms: u64,
}

impl Default for ModbusConfig {
    fn default() -> Self {
        Self {
            bind_addr: "0.0.0.0:502".to_string(),
            max_connections: DEFAULT_MAX_CONNECTIONS,
            link_check_interval_ms: 50,
            frame_timeout_ms: DEFAULT_FRAME_TIMEOUT_MS,
        }
    }
}

pub struct ModbusServerHandle {
    pub local_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl ModbusServerHandle {
    pub async fn stop(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.task.await;
    }
}

struct WriterState {
    active_writer: Option<u64>,
    last_writer_id: Option<u64>,
    last_activity_ns: u64,
    hr_shadow: [u16; REG_COUNT],
}

impl WriterState {
    fn new() -> Self {
        Self {
            active_writer: None,
            last_writer_id: None,
            last_activity_ns: 0,
            hr_shadow: [0u16; REG_COUNT],
        }
    }
}

struct ServerContext {
    shared: Arc<SharedRuntimeState>,
    writer: Mutex<WriterState>,
    ir_read_lock: Mutex<()>,
    next_client_id: AtomicU64,
    frame_timeout: Duration,
}

struct ConnPermit {
    shared: Arc<SharedRuntimeState>,
}

impl ConnPermit {
    fn try_acquire(shared: &Arc<SharedRuntimeState>, max_conns: usize) -> Option<Self> {
        loop {
            let cur = shared.active_modbus_clients.load(Ordering::Acquire);
            if cur >= max_conns {
                return None;
            }
            if shared
                .active_modbus_clients
                .compare_exchange_weak(cur, cur + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Some(Self {
                    shared: Arc::clone(shared),
                });
            }
        }
    }
}

impl Drop for ConnPermit {
    fn drop(&mut self) {
        self.shared
            .active_modbus_clients
            .fetch_sub(1, Ordering::AcqRel);
    }
}

fn configure_tcp_socket(stream: &TcpStream) {
    let _ = stream.set_nodelay(true);
    let ka = TcpKeepalive::new()
        .with_time(Duration::from_secs(2))
        .with_interval(Duration::from_secs(1));
    #[cfg(target_os = "linux")]
    let ka = ka.with_retries(2);
    let _ = SockRef::from(stream).set_tcp_keepalive(&ka);
}

fn exception_pdu(fc: u8, code: u8) -> Vec<u8> {
    vec![fc | 0x80, code]
}

fn acquire_or_refresh_writer(
    ctx: &ServerContext,
    client_id: u64,
    now_ns: u64,
) -> Result<(), u8> {
    let timeout_ns = ctx
        .shared
        .plant_link_timeout_ms
        .load(Ordering::Acquire)
        .saturating_mul(1_000_000);
    let mut w = ctx.writer.lock().unwrap();
    let is_owner = w.active_writer == Some(client_id);
    let timed_out = w.active_writer.is_some()
        && !is_owner
        && now_ns.saturating_sub(w.last_activity_ns) > timeout_ns;
    let allow = w.active_writer.is_none() || is_owner || timed_out;

    if !allow {
        ctx.shared
            .writer_busy_rejections
            .fetch_add(1, Ordering::Relaxed);
        return Err(EXC_SERVER_DEVICE_BUSY);
    }

    if timed_out {
        ctx.shared
            .plant_link_lost_count
            .fetch_add(1, Ordering::Relaxed);
    }

    // Zero stale plant inputs whenever a different writer client takes over.
    if w.last_writer_id != Some(client_id) {
        ctx.shared.modbus_coils.store(0, Ordering::Release);
        w.hr_shadow = [0u16; REG_COUNT];
        ctx.shared.modbus_hr.write(w.hr_shadow);
    }

    w.active_writer = Some(client_id);
    w.last_writer_id = Some(client_id);
    w.last_activity_ns = now_ns;
    ctx.shared
        .last_writer_activity_ns
        .store(now_ns, Ordering::Release);
    ctx.shared.plant_link_alive.store(true, Ordering::Release);
    Ok(())
}

fn touch_if_active_writer(ctx: &ServerContext, client_id: u64, now_ns: u64) {
    let mut w = ctx.writer.lock().unwrap();
    if w.active_writer == Some(client_id) {
        w.last_activity_ns = now_ns;
        ctx.shared
            .last_writer_activity_ns
            .store(now_ns, Ordering::Release);
        ctx.shared.plant_link_alive.store(true, Ordering::Release);
    }
}

fn release_writer_if_owner(ctx: &ServerContext, client_id: u64) {
    let mut w = ctx.writer.lock().unwrap();
    if w.active_writer == Some(client_id) {
        w.active_writer = None;
    }
}

fn check_plant_link_timeout(ctx: &ServerContext) {
    let timeout_ns = ctx
        .shared
        .plant_link_timeout_ms
        .load(Ordering::Acquire)
        .saturating_mul(1_000_000);
    let now_ns = monotonic_now_ns();
    let mut w = ctx.writer.lock().unwrap();
    let is_alive = ctx.shared.plant_link_alive.load(Ordering::Acquire);
    if (is_alive || w.active_writer.is_some())
        && w.last_activity_ns != 0
        && now_ns.saturating_sub(w.last_activity_ns) > timeout_ns
    {
        w.active_writer = None;
        w.last_writer_id = None;
        ctx.shared.modbus_coils.store(0, Ordering::Release);
        w.hr_shadow = [0u16; REG_COUNT];
        ctx.shared.modbus_hr.write(w.hr_shadow);
        ctx.shared.plant_link_alive.store(false, Ordering::Release);
        ctx.shared
            .plant_link_lost_count
            .fetch_add(1, Ordering::Relaxed);
    }
}

fn read_bits_pdu(fc: u8, bits: u64, pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 5 {
        return exception_pdu(fc, EXC_ILLEGAL_DATA_VALUE);
    }
    let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
    if count == 0 || start + count > COIL_COUNT {
        return exception_pdu(fc, EXC_ILLEGAL_DATA_ADDRESS);
    }
    let byte_count = count.div_ceil(8);
    let mut resp = Vec::with_capacity(2 + byte_count);
    resp.push(fc);
    resp.push(byte_count as u8);
    resp.resize(2 + byte_count, 0);
    for i in 0..count {
        if ((bits >> (start + i)) & 1) != 0 {
            resp[2 + (i / 8)] |= 1 << (i % 8);
        }
    }
    resp
}

fn read_regs_pdu(fc: u8, regs: &[u16; REG_COUNT], pdu: &[u8]) -> Vec<u8> {
    if pdu.len() < 5 {
        return exception_pdu(fc, EXC_ILLEGAL_DATA_VALUE);
    }
    let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
    let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
    if count == 0 || start + count > REG_COUNT {
        return exception_pdu(fc, EXC_ILLEGAL_DATA_ADDRESS);
    }
    let mut resp = Vec::with_capacity(2 + count * 2);
    resp.push(fc);
    resp.push((count * 2) as u8);
    for &v in &regs[start..start + count] {
        resp.extend_from_slice(&v.to_be_bytes());
    }
    resp
}

fn handle_pdu(ctx: &ServerContext, client_id: u64, pdu: &[u8]) -> Vec<u8> {
    if pdu.is_empty() {
        return exception_pdu(0x00, EXC_ILLEGAL_FUNCTION);
    }
    let fc = pdu[0];
    let now_ns = monotonic_now_ns();

    match fc {
        0x01 => {
            touch_if_active_writer(ctx, client_id, now_ns);
            read_bits_pdu(0x01, ctx.shared.read_coils_with_gpio(), pdu)
        }
        0x02 => {
            touch_if_active_writer(ctx, client_id, now_ns);
            read_bits_pdu(0x02, ctx.shared.read_di_or_zero(), pdu)
        }
        0x03 => {
            touch_if_active_writer(ctx, client_id, now_ns);
            let snapshot = {
                let w = ctx.writer.lock().unwrap();
                w.hr_shadow
            };
            read_regs_pdu(0x03, &snapshot, pdu)
        }
        0x04 => {
            touch_if_active_writer(ctx, client_id, now_ns);
            let snapshot = {
                let _guard = ctx.ir_read_lock.lock().unwrap();
                ctx.shared.read_ir_or_zero()
            };
            read_regs_pdu(0x04, &snapshot, pdu)
        }
        0x05 => {
            if pdu.len() < 5 {
                return exception_pdu(0x05, EXC_ILLEGAL_DATA_VALUE);
            }
            let addr = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
            let val = u16::from_be_bytes([pdu[3], pdu[4]]);
            if addr >= COIL_COUNT {
                return exception_pdu(0x05, EXC_ILLEGAL_DATA_ADDRESS);
            }
            if val != 0x0000 && val != 0xFF00 {
                return exception_pdu(0x05, EXC_ILLEGAL_DATA_VALUE);
            }
            if let Err(exc) = acquire_or_refresh_writer(ctx, client_id, now_ns) {
                return exception_pdu(0x05, exc);
            }
            if addr < PLANT_COIL_COUNT {
                let mask = 1u64 << addr;
                if val == 0xFF00 {
                    ctx.shared.modbus_coils.fetch_or(mask, Ordering::Release);
                } else {
                    ctx.shared.modbus_coils.fetch_and(!mask, Ordering::Release);
                }
            } else {
                ctx.shared
                    .reserved_coil_write_warnings
                    .fetch_add(1, Ordering::Relaxed);
            }
            pdu[0..5].to_vec()
        }
        0x06 => {
            if pdu.len() < 5 {
                return exception_pdu(0x06, EXC_ILLEGAL_DATA_VALUE);
            }
            let addr = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
            let val = u16::from_be_bytes([pdu[3], pdu[4]]);
            if addr >= REG_COUNT {
                return exception_pdu(0x06, EXC_ILLEGAL_DATA_ADDRESS);
            }
            if let Err(exc) = acquire_or_refresh_writer(ctx, client_id, now_ns) {
                return exception_pdu(0x06, exc);
            }
            {
                let mut w = ctx.writer.lock().unwrap();
                w.hr_shadow[addr] = val;
                ctx.shared.modbus_hr.write(w.hr_shadow);
            }
            pdu[0..5].to_vec()
        }
        0x0F => {
            if pdu.len() < 6 {
                return exception_pdu(0x0F, EXC_ILLEGAL_DATA_VALUE);
            }
            let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
            let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
            let byte_count = pdu[5] as usize;
            if count == 0 || start + count > COIL_COUNT {
                return exception_pdu(0x0F, EXC_ILLEGAL_DATA_ADDRESS);
            }
            if byte_count != count.div_ceil(8) || pdu.len() < 6 + byte_count {
                return exception_pdu(0x0F, EXC_ILLEGAL_DATA_VALUE);
            }
            if let Err(exc) = acquire_or_refresh_writer(ctx, client_id, now_ns) {
                return exception_pdu(0x0F, exc);
            }

            let mut set_mask: u64 = 0;
            let mut clear_mask: u64 = 0;
            let mut touched_reserved = false;
            for i in 0..count {
                let idx = start + i;
                if idx >= PLANT_COIL_COUNT {
                    touched_reserved = true;
                    continue;
                }
                let on = ((pdu[6 + (i / 8)] >> (i % 8)) & 1) != 0;
                let mask = 1u64 << idx;
                if on {
                    set_mask |= mask;
                } else {
                    clear_mask |= mask;
                }
            }
            if touched_reserved {
                ctx.shared
                    .reserved_coil_write_warnings
                    .fetch_add(1, Ordering::Relaxed);
            }
            loop {
                let cur = ctx.shared.modbus_coils.load(Ordering::Acquire);
                let next = (cur & !clear_mask) | set_mask;
                if ctx
                    .shared
                    .modbus_coils
                    .compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    break;
                }
            }
            vec![0x0F, pdu[1], pdu[2], pdu[3], pdu[4]]
        }
        0x10 => {
            if pdu.len() < 6 {
                return exception_pdu(0x10, EXC_ILLEGAL_DATA_VALUE);
            }
            let start = u16::from_be_bytes([pdu[1], pdu[2]]) as usize;
            let count = u16::from_be_bytes([pdu[3], pdu[4]]) as usize;
            let byte_count = pdu[5] as usize;
            if count == 0 || start + count > REG_COUNT {
                return exception_pdu(0x10, EXC_ILLEGAL_DATA_ADDRESS);
            }
            if byte_count != count * 2 || pdu.len() < 6 + byte_count {
                return exception_pdu(0x10, EXC_ILLEGAL_DATA_VALUE);
            }
            if let Err(exc) = acquire_or_refresh_writer(ctx, client_id, now_ns) {
                return exception_pdu(0x10, exc);
            }
            {
                let mut w = ctx.writer.lock().unwrap();
                for i in 0..count {
                    w.hr_shadow[start + i] =
                        u16::from_be_bytes([pdu[6 + i * 2], pdu[6 + i * 2 + 1]]);
                }
                ctx.shared.modbus_hr.write(w.hr_shadow);
            }
            vec![0x10, pdu[1], pdu[2], pdu[3], pdu[4]]
        }
        _ => exception_pdu(fc, EXC_ILLEGAL_FUNCTION),
    }
}

async fn read_exact_until(
    stream: &mut TcpStream,
    buf: &mut [u8],
    mut pos: usize,
    deadline: Instant,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> bool {
    while pos < buf.len() {
        if *shutdown_rx.borrow() {
            return false;
        }
        tokio::select! {
            res = stream.read(&mut buf[pos..]) => {
                match res {
                    Ok(0) | Err(_) => return false,
                    Ok(n) => pos += n,
                }
            }
            _ = tokio::time::sleep_until(deadline) => return false,
            _ = shutdown_rx.changed() => return false,
        }
    }
    true
}

/// Cancel-safe Modbus TCP frame reader.
/// Idle wait between frames uses `stream.read(&mut mbap)` so shutdown never drops partial bytes.
/// Once the first byte of a frame arrives, the remaining bytes must complete within `frame_timeout`.
async fn read_modbus_frame(
    stream: &mut TcpStream,
    shutdown_rx: &mut watch::Receiver<bool>,
    frame_timeout: Duration,
) -> Option<(u16, u8, Vec<u8>)> {
    let mut mbap = [0u8; 7];
    let first_read = loop {
        if *shutdown_rx.borrow() {
            return None;
        }
        tokio::select! {
            res = stream.read(&mut mbap) => {
                match res {
                    Ok(0) | Err(_) => return None,
                    Ok(n) => break n,
                }
            }
            _ = shutdown_rx.changed() => return None,
        }
    };

    let deadline = Instant::now() + frame_timeout;
    if first_read < 7 && !read_exact_until(stream, &mut mbap, first_read, deadline, shutdown_rx).await {
        return None;
    }

    let tx_id = u16::from_be_bytes([mbap[0], mbap[1]]);
    let proto_id = u16::from_be_bytes([mbap[2], mbap[3]]);
    let length = u16::from_be_bytes([mbap[4], mbap[5]]) as usize;
    let unit_id = mbap[6];

    if proto_id != 0 || length < 2 || length > 256 {
        return None;
    }

    let pdu_len = length - 1;
    let mut pdu = vec![0u8; pdu_len];
    if !read_exact_until(stream, &mut pdu, 0, deadline, shutdown_rx).await {
        return None;
    }

    Some((tx_id, unit_id, pdu))
}

async fn handle_client(
    mut stream: TcpStream,
    ctx: Arc<ServerContext>,
    client_id: u64,
    mut shutdown_rx: watch::Receiver<bool>,
    _permit: ConnPermit,
) {
    configure_tcp_socket(&stream);

    while let Some((tx_id, unit_id, pdu)) =
        read_modbus_frame(&mut stream, &mut shutdown_rx, ctx.frame_timeout).await
    {
        ctx.shared.modbus_requests.fetch_add(1, Ordering::Relaxed);
        let resp_pdu = handle_pdu(&ctx, client_id, &pdu);

        let resp_len = (1 + resp_pdu.len()) as u16;
        let mut frame = Vec::with_capacity(7 + resp_pdu.len());
        frame.extend_from_slice(&tx_id.to_be_bytes());
        frame.extend_from_slice(&0u16.to_be_bytes());
        frame.extend_from_slice(&resp_len.to_be_bytes());
        frame.push(unit_id);
        frame.extend_from_slice(&resp_pdu);

        if stream.write_all(&frame).await.is_err() {
            break;
        }
    }

    release_writer_if_owner(&ctx, client_id);
}

pub async fn start_modbus_server(
    shared: Arc<SharedRuntimeState>,
    cfg: ModbusConfig,
) -> Result<ModbusServerHandle, String> {
    let listener = TcpListener::bind(&cfg.bind_addr)
        .await
        .map_err(|e| format!("Failed to bind Modbus TCP on {}: {}", cfg.bind_addr, e))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("Failed to query Modbus local_addr: {}", e))?;

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let ctx = Arc::new(ServerContext {
        shared: Arc::clone(&shared),
        writer: Mutex::new(WriterState::new()),
        ir_read_lock: Mutex::new(()),
        next_client_id: AtomicU64::new(1),
        frame_timeout: Duration::from_millis(cfg.frame_timeout_ms.max(50)),
    });

    let link_ctx = Arc::clone(&ctx);
    let mut link_shutdown = shutdown_rx.clone();
    let link_interval = Duration::from_millis(cfg.link_check_interval_ms.max(10));
    let link_task = tokio::spawn(async move {
        loop {
            if *link_shutdown.borrow() {
                break;
            }
            check_plant_link_timeout(&link_ctx);
            tokio::select! {
                _ = tokio::time::sleep(link_interval) => {}
                _ = link_shutdown.changed() => break,
            }
        }
    });

    let max_conns = cfg.max_connections.max(1);
    let accept_ctx = Arc::clone(&ctx);
    let task = tokio::spawn(async move {
        let mut client_handles: Vec<JoinHandle<()>> = Vec::new();
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            tokio::select! {
                accepted = listener.accept() => {
                    if let Ok((stream, _peer)) = accepted {
                        if let Some(permit) = ConnPermit::try_acquire(&accept_ctx.shared, max_conns) {
                            let client_id = accept_ctx.next_client_id.fetch_add(1, Ordering::Relaxed);
                            let c = Arc::clone(&accept_ctx);
                            let rx = shutdown_rx.clone();
                            client_handles.push(tokio::spawn(async move {
                                handle_client(stream, c, client_id, rx, permit).await;
                            }));
                            client_handles.retain(|h| !h.is_finished());
                        } else {
                            drop(stream);
                        }
                    }
                }
                _ = shutdown_rx.changed() => break,
            }
        }
        let _ = link_task.await;
        for h in client_handles {
            let _ = h.await;
        }
    });

    Ok(ModbusServerHandle {
        local_addr,
        shutdown_tx,
        task,
    })
}
