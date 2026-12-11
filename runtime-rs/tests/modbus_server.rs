use rungline_plc::modbus::{start_modbus_server, ModbusConfig, EXC_SERVER_DEVICE_BUSY};
use rungline_plc::shared_mem::{CpuState, SharedRuntimeState};
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

async fn send_pdu(stream: &mut TcpStream, tx_id: u16, pdu: &[u8]) -> std::io::Result<Vec<u8>> {
    let len = (1 + pdu.len()) as u16;
    let mut frame = Vec::with_capacity(7 + pdu.len());
    frame.extend_from_slice(&tx_id.to_be_bytes());
    frame.extend_from_slice(&0u16.to_be_bytes());
    frame.extend_from_slice(&len.to_be_bytes());
    frame.push(1u8);
    frame.extend_from_slice(pdu);
    stream.write_all(&frame).await?;

    let mut mbap = [0u8; 7];
    stream.read_exact(&mut mbap).await?;
    let resp_len = u16::from_be_bytes([mbap[4], mbap[5]]) as usize;
    let mut resp_pdu = vec![0u8; resp_len - 1];
    stream.read_exact(&mut resp_pdu).await?;
    Ok(resp_pdu)
}

async fn start_test_server(
    timeout_ms: u64,
) -> (
    Arc<SharedRuntimeState>,
    rungline_plc::modbus::ModbusServerHandle,
    SocketAddr,
) {
    let shared = Arc::new(SharedRuntimeState::new());
    shared
        .plant_link_timeout_ms
        .store(timeout_ms, Ordering::Release);
    shared.set_cpu_state(CpuState::Run);

    let handle = start_modbus_server(
        Arc::clone(&shared),
        ModbusConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            max_connections: 4,
            link_check_interval_ms: 20,
            frame_timeout_ms: 500,
        },
    )
    .await
    .expect("start modbus server");
    let addr = handle.local_addr;
    (shared, handle, addr)
}

#[tokio::test]
async fn fc01_through_fc16_and_cpu_state_output_gating() {
    let (shared, handle, addr) = start_test_server(1000).await;
    shared.gpio_inputs.store(0b1010_0101, Ordering::Release);
    shared
        .modbus_di
        .store(0x0000_0000_0000_0F03, Ordering::Release);
    shared.modbus_ir.write([
        111, 222, 333, 444, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 999,
    ]);

    let mut client = TcpStream::connect(addr).await.unwrap();

    // FC05: set coil 3
    let r = send_pdu(&mut client, 1, &[0x05, 0, 3, 0xFF, 0x00])
        .await
        .unwrap();
    assert_eq!(r, vec![0x05, 0, 3, 0xFF, 0x00]);

    // FC01: read 64 coils (includes plant coil 3 and GPIO %I7.x bits 56..63)
    let r = send_pdu(&mut client, 2, &[0x01, 0, 0, 0, 64]).await.unwrap();
    assert_eq!(r[0], 0x01);
    assert_eq!(r[1], 8);
    assert_eq!(r[2], 0x08); // bit 3
    assert_eq!(r[9], 0b1010_0101); // %I7.x

    // FC06 + FC16 + FC03
    let r = send_pdu(&mut client, 3, &[0x06, 0, 0, 0x12, 0x34])
        .await
        .unwrap();
    assert_eq!(r, vec![0x06, 0, 0, 0x12, 0x34]);
    let r = send_pdu(&mut client, 4, &[0x10, 0, 1, 0, 2, 4, 0xAB, 0xCD, 0x00, 0x2A])
        .await
        .unwrap();
    assert_eq!(r, vec![0x10, 0, 1, 0, 2]);
    let r = send_pdu(&mut client, 5, &[0x03, 0, 0, 0, 3]).await.unwrap();
    assert_eq!(r, vec![0x03, 6, 0x12, 0x34, 0xAB, 0xCD, 0x00, 0x2A]);
    assert_eq!(shared.modbus_hr.read()[0..3], [0x1234, 0xABCD, 42]);

    // FC02 + FC04 in RUN mode
    let r = send_pdu(&mut client, 6, &[0x02, 0, 0, 0, 16]).await.unwrap();
    assert_eq!(r, vec![0x02, 2, 0x03, 0x0F]);
    let r = send_pdu(&mut client, 7, &[0x04, 0, 0, 0, 2]).await.unwrap();
    assert_eq!(r, vec![0x04, 4, 0, 111, 0, 222]);

    // Gating in STOP / ESTOP / ERROR -> outputs must read 0
    for st in [CpuState::Stop, CpuState::Estop, CpuState::Error] {
        shared.set_cpu_state(st);
        let r_di = send_pdu(&mut client, 8, &[0x02, 0, 0, 0, 16]).await.unwrap();
        assert_eq!(r_di, vec![0x02, 2, 0, 0]);
        let r_ir = send_pdu(&mut client, 9, &[0x04, 0, 0, 0, 2]).await.unwrap();
        assert_eq!(r_ir, vec![0x04, 4, 0, 0, 0, 0]);
    }

    drop(client);
    handle.stop().await;
}

#[tokio::test]
async fn fc15_spanning_0_to_63_writes_plant_bits_and_ignores_reserved_gpio_bits() {
    let (shared, handle, addr) = start_test_server(1000).await;
    let mut client = TcpStream::connect(addr).await.unwrap();

    // FC15: start=0, count=64, byte_count=8, all 0xFF
    let mut pdu = vec![0x0F, 0, 0, 0, 64, 8];
    pdu.extend_from_slice(&[0xFF; 8]);
    let r = send_pdu(&mut client, 1, &pdu).await.unwrap();
    assert_eq!(r, vec![0x0F, 0, 0, 0, 64]);

    assert_eq!(
        shared.modbus_coils.load(Ordering::Acquire),
        0x00FF_FFFF_FFFF_FFFF
    );
    assert!(shared.reserved_coil_write_warnings.load(Ordering::Acquire) >= 1);

    drop(client);
    handle.stop().await;
}

#[tokio::test]
async fn single_writer_lock_returns_0x06_busy_while_secondary_can_read() {
    let (shared, handle, addr) = start_test_server(1000).await;
    shared.modbus_di.store(0x00AA, Ordering::Release);
    shared.modbus_ir.write([77; 16]);

    let mut client_a = TcpStream::connect(addr).await.unwrap();
    let mut client_b = TcpStream::connect(addr).await.unwrap();

    // Client A writes and acquires lock
    let r = send_pdu(&mut client_a, 1, &[0x05, 0, 0, 0xFF, 0x00])
        .await
        .unwrap();
    assert_eq!(r[0], 0x05);

    // Client B can still read FC02 and FC04
    let r_di = send_pdu(&mut client_b, 2, &[0x02, 0, 0, 0, 8]).await.unwrap();
    assert_eq!(r_di, vec![0x02, 1, 0xAA]);
    let r_ir = send_pdu(&mut client_b, 3, &[0x04, 0, 0, 0, 1]).await.unwrap();
    assert_eq!(r_ir, vec![0x04, 2, 0, 77]);

    // Client B gets 0x06 (Server Device Busy) on all write FCs
    for (tx, pdu) in [
        (4u16, vec![0x05, 0, 1, 0xFF, 0x00]),
        (5, vec![0x06, 0, 0, 0, 9]),
        (6, vec![0x0F, 0, 0, 0, 8, 1, 0x01]),
        (7, vec![0x10, 0, 0, 0, 1, 2, 0, 5]),
    ] {
        let exc = send_pdu(&mut client_b, tx, &pdu).await.unwrap();
        assert_eq!(exc, vec![pdu[0] | 0x80, EXC_SERVER_DEVICE_BUSY]);
    }
    assert!(shared.writer_busy_rejections.load(Ordering::Acquire) >= 4);

    drop(client_a);
    drop(client_b);
    handle.stop().await;
}

#[tokio::test]
async fn silent_writer_timeout_zeroes_inputs_keeps_plc_running_and_releases_lock() {
    let (shared, handle, addr) = start_test_server(120).await;
    let mut client_a = TcpStream::connect(addr).await.unwrap();
    let mut client_b = TcpStream::connect(addr).await.unwrap();

    // Client A writes coils and HR, then goes silent
    let _ = send_pdu(&mut client_a, 1, &[0x05, 0, 2, 0xFF, 0x00])
        .await
        .unwrap();
    let _ = send_pdu(&mut client_a, 2, &[0x06, 0, 0, 0x10, 0x00])
        .await
        .unwrap();
    assert!(shared.plant_link_alive.load(Ordering::Acquire));

    // Client B keeps polling FC02 every 25ms (must NOT keep plant link alive!)
    for i in 0..8u16 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        let r = send_pdu(&mut client_b, 10 + i, &[0x02, 0, 0, 0, 8])
            .await
            .unwrap();
        assert_eq!(r[0], 0x02);
    }

    assert!(!shared.plant_link_alive.load(Ordering::Acquire));
    assert!(shared.plant_link_lost_count.load(Ordering::Acquire) >= 1);
    assert_eq!(shared.modbus_coils.load(Ordering::Acquire), 0);
    assert_eq!(shared.modbus_hr.read(), [0u16; 16]);
    assert_eq!(shared.cpu_state(), CpuState::Run);

    // Writer lock has been released: Client B can now acquire and write!
    let r = send_pdu(&mut client_b, 99, &[0x05, 0, 5, 0xFF, 0x00])
        .await
        .unwrap();
    assert_eq!(r, vec![0x05, 0, 5, 0xFF, 0x00]);
    assert!(shared.plant_link_alive.load(Ordering::Acquire));

    drop(client_a);
    drop(client_b);
    handle.stop().await;
}

#[tokio::test]
async fn active_writer_reads_keep_plant_link_alive() {
    let (shared, handle, addr) = start_test_server(120).await;
    let mut client_a = TcpStream::connect(addr).await.unwrap();

    let _ = send_pdu(&mut client_a, 1, &[0x05, 0, 4, 0xFF, 0x00])
        .await
        .unwrap();
    for i in 0..7u16 {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let r = send_pdu(&mut client_a, 10 + i, &[0x02, 0, 0, 0, 8])
            .await
            .unwrap();
        assert_eq!(r[0], 0x02);
    }

    assert!(shared.plant_link_alive.load(Ordering::Acquire));
    assert_eq!(shared.plant_link_lost_count.load(Ordering::Acquire), 0);
    assert_eq!(shared.modbus_coils.load(Ordering::Acquire), 1u64 << 4);

    drop(client_a);
    handle.stop().await;
}

#[tokio::test]
async fn max_4_concurrent_connections_enforced() {
    let (shared, handle, addr) = start_test_server(1000).await;
    let mut clients = Vec::new();
    for i in 0..4u16 {
        let mut s = TcpStream::connect(addr).await.unwrap();
        let r = send_pdu(&mut s, i + 1, &[0x02, 0, 0, 0, 8]).await.unwrap();
        assert_eq!(r[0], 0x02);
        clients.push(s);
    }
    assert_eq!(shared.active_modbus_clients.load(Ordering::Acquire), 4);

    // 5th client must be dropped immediately without serving requests.
    if let Ok(mut fifth) = TcpStream::connect(addr).await {
        let res = tokio::time::timeout(
            Duration::from_millis(250),
            send_pdu(&mut fifth, 99, &[0x02, 0, 0, 0, 8]),
        )
        .await;
        match res {
            Ok(Ok(_)) => panic!("5th Modbus connection should have been rejected"),
            Ok(Err(_)) | Err(_) => {}
        }
    }

    // Existing 4 clients continue functioning normally.
    for (idx, s) in clients.iter_mut().enumerate() {
        let r = send_pdu(s, 20 + idx as u16, &[0x02, 0, 0, 0, 8])
            .await
            .unwrap();
        assert_eq!(r[0], 0x02);
    }

    drop(clients);
    handle.stop().await;
}

#[tokio::test]
async fn split_mbap_bytes_across_delay_do_not_corrupt_framing() {
    let (_shared, handle, addr) = start_test_server(1000).await;
    let mut client = TcpStream::connect(addr).await.unwrap();

    // Full FC05 frame (12 bytes): tx=7, proto=0, len=6, unit=1, fc=05, addr=2, val=0xFF00
    let frame: [u8; 12] = [0, 7, 0, 0, 0, 6, 1, 0x05, 0, 2, 0xFF, 0x00];
    client.write_all(&frame[..3]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(70)).await;
    client.write_all(&frame[3..]).await.unwrap();

    let mut resp = [0u8; 12];
    client.read_exact(&mut resp).await.unwrap();
    assert_eq!(resp, frame);

    // Follow-up frame on same socket remains aligned
    let r = send_pdu(&mut client, 8, &[0x01, 0, 0, 0, 8]).await.unwrap();
    assert_eq!(r, vec![0x01, 1, 0x04]);

    drop(client);
    handle.stop().await;
}

#[tokio::test]
async fn partial_pdu_hang_times_out_frees_slot_and_does_not_block_stop() {
    let shared = Arc::new(SharedRuntimeState::new());
    shared.set_cpu_state(CpuState::Run);
    let handle = start_modbus_server(
        Arc::clone(&shared),
        ModbusConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            max_connections: 4,
            link_check_interval_ms: 20,
            frame_timeout_ms: 120,
        },
    )
    .await
    .unwrap();
    let addr = handle.local_addr;

    let mut stalled = TcpStream::connect(addr).await.unwrap();
    // Send 7-byte MBAP header claiming 5-byte PDU, then never send PDU bytes
    stalled
        .write_all(&[0, 1, 0, 0, 0, 6, 1])
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_millis(400);
    while shared.active_modbus_clients.load(Ordering::Acquire) != 0
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(shared.active_modbus_clients.load(Ordering::Acquire), 0);

    // Also test stop() while a second stalled client is mid-frame
    let mut stalled2 = TcpStream::connect(addr).await.unwrap();
    stalled2.write_all(&[0, 2, 0, 0, 0, 6, 1]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    tokio::time::timeout(Duration::from_millis(300), handle.stop())
        .await
        .expect("stop() must not hang on half-received Modbus frame");
}

#[tokio::test]
async fn writer_takeover_zeroes_previous_writer_coils_and_holding_regs() {
    let (shared, handle, addr) = start_test_server(1000).await;

    // Client A writes coils 0..5 = 1 and HR[0] = 999, then disconnects
    {
        let mut client_a = TcpStream::connect(addr).await.unwrap();
        let r = send_pdu(&mut client_a, 1, &[0x0F, 0, 0, 0, 6, 1, 0x3F])
            .await
            .unwrap();
        assert_eq!(r[0], 0x0F);
        let r = send_pdu(&mut client_a, 2, &[0x06, 0, 0, 0x03, 0xE7])
            .await
            .unwrap();
        assert_eq!(r[0], 0x06);
        assert_eq!(shared.modbus_coils.load(Ordering::Acquire), 0x3F);
        assert_eq!(shared.modbus_hr.read()[0], 999);
    }

    // Wait briefly so disconnect releases active_writer before Client B connects
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Client B immediately takes over and writes only Coil 7 = 1
    let mut client_b = TcpStream::connect(addr).await.unwrap();
    let r = send_pdu(&mut client_b, 3, &[0x05, 0, 7, 0xFF, 0x00])
        .await
        .unwrap();
    assert_eq!(r[0], 0x05);

    assert_eq!(shared.modbus_coils.load(Ordering::Acquire), 1u64 << 7);
    assert_eq!(shared.modbus_hr.read(), [0u16; 16]);

    drop(client_b);
    handle.stop().await;
}

