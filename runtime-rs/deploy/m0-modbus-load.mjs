#!/usr/bin/env node
// Pure Node.js Modbus TCP load generator simulating Factory I/O polling traffic.
import net from 'node:net';

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 502,
    intervalMs: 20,
    durationSec: 65,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--host' && v) {
      opts.host = v;
      i++;
    } else if (k === '--port' && v) {
      opts.port = Number(v);
      i++;
    } else if (k === '--interval-ms' && v) {
      opts.intervalMs = Number(v);
      i++;
    } else if (k === '--duration-sec' && v) {
      opts.durationSec = Number(v);
      i++;
    }
  }
  return opts;
}

function buildFrame(txId, pdu, unitId = 1) {
  const frame = Buffer.allocUnsafe(7 + pdu.length);
  frame.writeUInt16BE(txId & 0xffff, 0);
  frame.writeUInt16BE(0, 2);
  frame.writeUInt16BE(1 + pdu.length, 4);
  frame.writeUInt8(unitId, 6);
  pdu.copy(frame, 7);
  return frame;
}

function buildFc15Pdu(tick) {
  // FC15: start=0, count=56, byteCount=7
  const pdu = Buffer.alloc(13);
  pdu.writeUInt8(0x0f, 0);
  pdu.writeUInt16BE(0, 1);
  pdu.writeUInt16BE(56, 3);
  pdu.writeUInt8(7, 5);
  pdu.writeUInt8(tick & 0xff, 6);
  pdu.writeUInt8((tick >> 1) & 0xff, 7);
  return pdu;
}

function buildFc16Pdu(tick) {
  // FC16: start=0, count=16, byteCount=32
  const pdu = Buffer.alloc(38);
  pdu.writeUInt8(0x10, 0);
  pdu.writeUInt16BE(0, 1);
  pdu.writeUInt16BE(16, 3);
  pdu.writeUInt8(32, 5);
  for (let i = 0; i < 16; i++) {
    pdu.writeUInt16BE((tick + i * 100) & 0xffff, 6 + i * 2);
  }
  return pdu;
}

function buildReadPdu(fc, start, count) {
  const pdu = Buffer.allocUnsafe(5);
  pdu.writeUInt8(fc, 0);
  pdu.writeUInt16BE(start, 1);
  pdu.writeUInt16BE(count, 3);
  return pdu;
}

async function connectWithRetry(host, port, maxAttempts = 20) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const sock = await new Promise((resolve, reject) => {
        const s = net.createConnection({ host, port });
        s.setNoDelay(true);
        s.once('connect', () => resolve(s));
        s.once('error', reject);
      });
      return sock;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error('Unreachable');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sock = await connectWithRetry(opts.host, opts.port);

  let rxBuf = Buffer.alloc(0);
  let pendingResolve = null;
  let pendingReject = null;

  sock.on('data', (chunk) => {
    rxBuf = Buffer.concat([rxBuf, chunk]);
    if (pendingResolve && rxBuf.length >= 6) {
      const len = rxBuf.readUInt16BE(4);
      const total = 6 + len;
      if (rxBuf.length >= total) {
        const frame = rxBuf.subarray(0, total);
        rxBuf = rxBuf.subarray(total);
        const res = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        res(frame);
      }
    }
  });

  sock.on('error', (err) => {
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(err);
    }
  });

  sock.on('close', () => {
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(new Error('Socket closed'));
    }
  });

  function sendAndWait(txId, pdu) {
    return new Promise((resolve, reject) => {
      pendingResolve = resolve;
      pendingReject = reject;
      sock.write(buildFrame(txId, pdu));
    });
  }

  let nextTx = 1;
  let tick = 0;
  let totalRequests = 0;
  let errors = 0;
  let sumRttMs = 0;
  let maxRttMs = 0;
  const endAt = Date.now() + opts.durationSec * 1000;

  while (Date.now() < endAt) {
    const cycleStart = Date.now();
    const frames = [
      buildFc15Pdu(tick),
      buildFc16Pdu(tick),
      buildReadPdu(0x02, 0, 64),
      buildReadPdu(0x04, 0, 16),
    ];

    for (const pdu of frames) {
      const txId = nextTx++ & 0xffff;
      const expectedFc = pdu[0];
      const t0 = performance.now();
      try {
        const resp = await sendAndWait(txId, pdu);
        const rtt = performance.now() - t0;
        totalRequests++;
        sumRttMs += rtt;
        if (rtt > maxRttMs) maxRttMs = rtt;

        const respTx = resp.readUInt16BE(0);
        const proto = resp.readUInt16BE(2);
        const respFc = resp.readUInt8(7);
        if (respTx !== txId || proto !== 0 || (respFc & 0x80) !== 0 || respFc !== expectedFc) {
          errors++;
        }
      } catch {
        errors++;
        break;
      }
    }

    tick++;
    const elapsed = Date.now() - cycleStart;
    const wait = opts.intervalMs - elapsed;
    if (wait > 0) {
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  sock.end();
  const avgRttMs = totalRequests > 0 ? sumRttMs / totalRequests : 0;
  console.log(
    JSON.stringify(
      {
        host: opts.host,
        port: opts.port,
        total_requests: totalRequests,
        errors,
        avg_rtt_ms: Number(avgRttMs.toFixed(3)),
        max_rtt_ms: Number(maxRttMs.toFixed(3)),
      },
      null,
      2
    )
  );
  if (errors > 0 || totalRequests === 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[m0-modbus-load] ERROR:', err.message);
  process.exit(1);
});
