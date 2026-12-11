import * as net from 'node:net'

export class ModbusExceptionError extends Error {
  readonly functionCode: number
  readonly exceptionCode: number

  constructor(functionCode: number, exceptionCode: number) {
    super(`Modbus exception 0x${exceptionCode.toString(16).padStart(2, '0')} on FC 0x${functionCode.toString(16).padStart(2, '0')}`)
    this.name = 'ModbusExceptionError'
    this.functionCode = functionCode
    this.exceptionCode = exceptionCode
  }
}

export interface ModbusTcpClientOptions {
  host: string
  port: number
  unitId?: number
  timeoutMs?: number
}

interface PendingTx {
  txId: number
  fc: number
  resolve: (pdu: Buffer) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ModbusTcpClient {
  private host: string
  private port: number
  private readonly unitId: number
  private readonly timeoutMs: number

  private socket: net.Socket | null = null
  private connectPromise: Promise<void> | null = null
  private rxBuf: Buffer = Buffer.alloc(0)
  private nextTxId = 1
  private inFlight: PendingTx | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(options: ModbusTcpClientOptions) {
    this.host = options.host
    this.port = options.port
    this.unitId = options.unitId ?? 1
    this.timeoutMs = options.timeoutMs ?? 1500
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.socket.writable
  }

  updateEndpoint(host: string, port: number): void {
    const cleanHost = host.trim()
    if (cleanHost !== this.host || port !== this.port) {
      this.host = cleanHost
      this.port = port
      this.disconnect()
    }
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port })
      sock.setNoDelay(true)

      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        sock.destroy()
        reject(new Error(`Modbus TCP connect timed out (${this.host}:${this.port})`))
      }, this.timeoutMs)

      sock.once('connect', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.socket = sock
        this.rxBuf = Buffer.alloc(0)
        resolve()
      })

      sock.on('data', (chunk: Buffer) => {
        this.onData(chunk)
      })

      sock.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
          return
        }
        this.failPending(err)
        if (this.socket === sock) {
          this.socket = null
        }
      })

      sock.on('close', () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`Modbus TCP socket closed before connect (${this.host}:${this.port})`))
        }
        if (this.socket === sock) {
          this.socket = null
        }
        this.failPending(new Error('Modbus TCP connection closed'))
      })
    }).finally(() => {
      this.connectPromise = null
    })

    return this.connectPromise
  }

  disconnect(): void {
    this.failPending(new Error('Modbus TCP client disconnected'))
    this.rxBuf = Buffer.alloc(0)
    if (this.socket) {
      const s = this.socket
      this.socket = null
      s.destroy()
    }
  }

  async readCoils(startAddr: number, count: number): Promise<boolean[]> {
    const pdu = Buffer.allocUnsafe(5)
    pdu[0] = 0x01
    pdu.writeUInt16BE(startAddr, 1)
    pdu.writeUInt16BE(count, 3)
    const rsp = await this.transact(pdu)
    return unpackBits(rsp, 1, count)
  }

  async readDiscreteInputs(startAddr: number, count: number): Promise<boolean[]> {
    const pdu = Buffer.allocUnsafe(5)
    pdu[0] = 0x02
    pdu.writeUInt16BE(startAddr, 1)
    pdu.writeUInt16BE(count, 3)
    const rsp = await this.transact(pdu)
    return unpackBits(rsp, 1, count)
  }

  async readHoldingRegisters(startAddr: number, count: number): Promise<number[]> {
    const pdu = Buffer.allocUnsafe(5)
    pdu[0] = 0x03
    pdu.writeUInt16BE(startAddr, 1)
    pdu.writeUInt16BE(count, 3)
    const rsp = await this.transact(pdu)
    return unpackWords(rsp, 1, count)
  }

  async readInputRegisters(startAddr: number, count: number): Promise<number[]> {
    const pdu = Buffer.allocUnsafe(5)
    pdu[0] = 0x04
    pdu.writeUInt16BE(startAddr, 1)
    pdu.writeUInt16BE(count, 3)
    const rsp = await this.transact(pdu)
    return unpackWords(rsp, 1, count)
  }

  async writeSingleCoil(addr: number, value: boolean): Promise<void> {
    const pdu = Buffer.allocUnsafe(5)
    pdu[0] = 0x05
    pdu.writeUInt16BE(addr, 1)
    pdu.writeUInt16BE(value ? 0xff00 : 0x0000, 3)
    await this.transact(pdu)
  }

  async writeSingleRegister(addr: number, value: number): Promise<void> {
    const pdu = Buffer.allocUnsafe(5)
    pdu[0] = 0x06
    pdu.writeUInt16BE(addr, 1)
    pdu.writeUInt16BE(value & 0xffff, 3)
    await this.transact(pdu)
  }

  async writeMultipleCoils(startAddr: number, bits: boolean[]): Promise<void> {
    const count = bits.length
    const byteCount = Math.ceil(count / 8)
    const pdu = Buffer.alloc(6 + byteCount, 0)
    pdu[0] = 0x0f
    pdu.writeUInt16BE(startAddr, 1)
    pdu.writeUInt16BE(count, 3)
    pdu[5] = byteCount
    for (let i = 0; i < count; i++) {
      if (bits[i]) {
        pdu[6 + Math.floor(i / 8)] |= 1 << (i % 8)
      }
    }
    await this.transact(pdu)
  }

  async writeMultipleRegisters(startAddr: number, words: number[]): Promise<void> {
    const count = words.length
    const byteCount = count * 2
    const pdu = Buffer.allocUnsafe(6 + byteCount)
    pdu[0] = 0x10
    pdu.writeUInt16BE(startAddr, 1)
    pdu.writeUInt16BE(count, 3)
    pdu[5] = byteCount
    for (let i = 0; i < count; i++) {
      pdu.writeUInt16BE(words[i] & 0xffff, 6 + i * 2)
    }
    await this.transact(pdu)
  }

  private transact(pdu: Buffer): Promise<Buffer> {
    const run = this.queue.then(() => this.sendPduOnce(pdu))
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async sendPduOnce(pdu: Buffer): Promise<Buffer> {
    await this.connect()
    const sock = this.socket
    if (!sock || sock.destroyed || !sock.writable) {
      throw new Error('Modbus TCP socket is not writable')
    }

    const txId = this.nextTxId
    this.nextTxId = (this.nextTxId + 1) & 0xffff
    if (this.nextTxId === 0) this.nextTxId = 1

    const frame = Buffer.allocUnsafe(7 + pdu.length)
    frame.writeUInt16BE(txId, 0)
    frame.writeUInt16BE(0, 2) // Protocol ID = 0
    frame.writeUInt16BE(1 + pdu.length, 4)
    frame[6] = this.unitId & 0xff
    pdu.copy(frame, 7)

    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.inFlight && this.inFlight.txId === txId) {
          this.inFlight = null
        }
        this.disconnect()
        reject(new Error(`Modbus transaction 0x${pdu[0].toString(16)} timed out after ${this.timeoutMs} ms`))
      }, this.timeoutMs)

      this.inFlight = {
        txId,
        fc: pdu[0],
        resolve,
        reject,
        timer
      }

      sock.write(frame, (err) => {
        if (err) {
          this.failPending(err)
        }
      })
    })
  }

  private onData(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.rxBuf = this.rxBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.rxBuf, chunk])

    while (this.rxBuf.length >= 7) {
      const txId = this.rxBuf.readUInt16BE(0)
      const proto = this.rxBuf.readUInt16BE(2)
      const len = this.rxBuf.readUInt16BE(4)
      if (proto !== 0 || len < 2 || len > 260) {
        this.failPending(new Error(`Invalid MBAP header (proto=${proto}, len=${len})`))
        this.disconnect()
        return
      }
      const totalLen = 6 + len
      if (this.rxBuf.length < totalLen) break

      const pdu = Buffer.from(this.rxBuf.subarray(7, totalLen))
      this.rxBuf = Buffer.from(this.rxBuf.subarray(totalLen))

      const pending = this.inFlight
      if (!pending || pending.txId !== txId) {
        continue
      }
      this.inFlight = null
      clearTimeout(pending.timer)

      if (pdu.length === 0) {
        pending.reject(new Error('Empty Modbus response PDU'))
        continue
      }

      const rspFc = pdu[0]
      if ((rspFc & 0x80) !== 0) {
        const excCode = pdu.length >= 2 ? pdu[1] : 0
        pending.reject(new ModbusExceptionError(rspFc & 0x7f, excCode))
        continue
      }

      if (rspFc !== pending.fc) {
        pending.reject(new Error(`Unexpected Modbus FC 0x${rspFc.toString(16)} (expected 0x${pending.fc.toString(16)})`))
        continue
      }

      pending.resolve(pdu)
    }
  }

  private failPending(err: Error): void {
    if (this.inFlight) {
      const pending = this.inFlight
      this.inFlight = null
      clearTimeout(pending.timer)
      pending.reject(err)
    }
  }
}

function unpackBits(pdu: Buffer, offset: number, count: number): boolean[] {
  if (pdu.length < offset + 1) {
    throw new Error('Truncated Modbus bit response')
  }
  const byteCount = pdu[offset]
  if (pdu.length < offset + 1 + byteCount) {
    throw new Error('Truncated Modbus bit payload')
  }
  const bits: boolean[] = []
  for (let i = 0; i < count; i++) {
    const byteIdx = Math.floor(i / 8)
    const bitIdx = i % 8
    const b = byteIdx < byteCount ? pdu[offset + 1 + byteIdx] : 0
    bits.push(((b >> bitIdx) & 1) === 1)
  }
  return bits
}

function unpackWords(pdu: Buffer, offset: number, count: number): number[] {
  if (pdu.length < offset + 1) {
    throw new Error('Truncated Modbus register response')
  }
  const byteCount = pdu[offset]
  if (byteCount < count * 2 || pdu.length < offset + 1 + count * 2) {
    throw new Error('Truncated Modbus register payload')
  }
  const words: number[] = []
  for (let i = 0; i < count; i++) {
    words.push(pdu.readUInt16BE(offset + 1 + i * 2))
  }
  return words
}
