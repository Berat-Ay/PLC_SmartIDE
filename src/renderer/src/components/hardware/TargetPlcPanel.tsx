import React, { useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  Key,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  Square,
  Upload,
  Wifi,
  WifiOff,
  XCircle
} from 'lucide-react'
import {
  getTargetCpuStateLabel,
  useHardwareTargetStore
} from '../../stores/useHardwareTargetStore'

function toSigned16(val: number): number {
  return val > 32767 ? val - 65536 : val
}

function formatHex4(val: number): string {
  return `0x${(val & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`
}

const CpuStateBadge: React.FC<{ state: string }> = ({ state }) => {
  const styles: Record<string, string> = {
    RUN: 'bg-emerald-950/90 text-emerald-300 border-emerald-600',
    STOP: 'bg-amber-950/90 text-amber-300 border-amber-600',
    ESTOP: 'bg-red-950/90 text-red-200 border-red-500 animate-pulse',
    ERROR: 'bg-red-950/90 text-red-300 border-red-600',
    OFFLINE: 'bg-industrial-950 text-industrial-400 border-industrial-700'
  }
  return (
    <span
      data-testid="target-plc-cpu-state"
      className={`px-2.5 py-0.5 text-xs font-mono font-bold border ${styles[state] || styles.OFFLINE}`}
    >
      {state}
    </span>
  )
}

export const TargetPlcPanel: React.FC = () => {
  const [showKey, setShowKey] = useState(false)
  const {
    host,
    port,
    apiKey,
    hasSavedKey,
    connectionStatus,
    connectionError,
    telemetry,
    statusMeta,
    lastCompileDiagnostics,
    lastDeployInfo,
    isBusy,
    lastActionMessage,
    lastError,
    init,
    setHost,
    setPort,
    setApiKey,
    saveApiKey,
    connect,
    disconnect,
    refreshStatus,
    compileAndDeploy,
    sendControl
  } = useHardwareTargetStore()

  useEffect(() => {
    void init()
  }, [init])

  const cpuState = getTargetCpuStateLabel(telemetry)
  const isConnected = connectionStatus === 'connected'
  const isEstop = Boolean(telemetry?.estop_active || telemetry?.cpu_state === 2)
  const isWatchdogOrError = Boolean(telemetry?.watchdog_fault || telemetry?.cpu_state === 3)
  const isPlantLinkLost = Boolean(isConnected && telemetry && !telemetry.plant_link_alive)

  const shaHex =
    statusMeta?.program_sha256_hex ||
    (telemetry?.program_sha256
      ? telemetry.program_sha256.map((b) => b.toString(16).padStart(2, '0')).join('')
      : '')

  const piiBytes = telemetry?.pii_digital ?? [0, 0, 0, 0, 0, 0, 0, 0]
  const piqBytes = telemetry?.piq_digital ?? [0, 0, 0, 0, 0, 0, 0, 0]
  const aiWords = telemetry?.ai_words ?? Array(16).fill(0)
  const aqWords = telemetry?.aq_words ?? Array(16).fill(0)

  return (
    <div data-testid="target-plc-panel" className="h-full overflow-y-auto bg-industrial-900 text-industrial-100 p-4 space-y-4 select-none">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-industrial-800">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 bg-industrial-950 border border-cyan-700/60 flex items-center justify-center">
            <Server className="w-5 h-5 text-cyan-400" />
          </div>
          <div>
            <h1 className="text-sm font-bold text-white flex items-center gap-2">
              <span>Target PLC — Tinker Board SoftPLC</span>
              <CpuStateBadge state={cpuState} />
            </h1>
            <p className="text-[11px] text-industrial-400 font-mono">
              .rbc v1 Binary Deploy • Authenticated REST &amp; WebSocket Telemetry (Port {port})
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs font-mono">
          {isConnected ? (
            <span className="flex items-center gap-1.5 px-2.5 py-1 bg-emerald-950/70 border border-emerald-700 text-emerald-300">
              <Wifi className="w-3.5 h-3.5" />
              <span>WS LIVE</span>
            </span>
          ) : connectionStatus === 'connecting' ? (
            <span className="flex items-center gap-1.5 px-2.5 py-1 bg-amber-950/70 border border-amber-700 text-amber-300">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>CONNECTING</span>
            </span>
          ) : (
            <span className="flex items-center gap-1.5 px-2.5 py-1 bg-industrial-950 border border-industrial-750 text-industrial-400">
              <WifiOff className="w-3.5 h-3.5" />
              <span>DISCONNECTED</span>
            </span>
          )}
        </div>
      </div>

      {/* Safety & Link Alert Banners */}
      {isEstop && (
        <div
          data-testid="target-plc-estop-banner"
          className="px-4 py-2.5 bg-red-950/90 border border-red-500 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 text-red-200 text-xs">
            <ShieldAlert className="w-5 h-5 text-red-400 shrink-0" />
            <div>
              <div className="font-bold tracking-wide">HARDWARE E-STOP ACTIVE</div>
              <div className="text-[11px] text-red-300">
                All outputs forced to safe_state. Release the physical dual-channel NC E-Stop switch, then click ACK FAULT.
              </div>
            </div>
          </div>
          <button
            onClick={() => void sendControl('ack-fault')}
            disabled={isBusy}
            className="px-3 py-1.5 bg-red-700 hover:bg-red-600 text-white text-xs font-mono font-bold border border-red-400 shrink-0"
          >
            ACK FAULT
          </button>
        </div>
      )}

      {isWatchdogOrError && !isEstop && (
        <div
          data-testid="target-plc-watchdog-banner"
          className="px-4 py-2.5 bg-red-950/80 border border-red-600 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 text-red-200 text-xs">
            <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
            <div>
              <div className="font-bold tracking-wide">WATCHDOG / CPU ERROR LATCHED</div>
              <div className="text-[11px] text-red-300">
                Scan execution exceeded watchdog limit or encountered a runtime fault. Inspect cycle timings and click ACK FAULT.
              </div>
            </div>
          </div>
          <button
            onClick={() => void sendControl('ack-fault')}
            disabled={isBusy}
            className="px-3 py-1.5 bg-red-700 hover:bg-red-600 text-white text-xs font-mono font-bold border border-red-400 shrink-0"
          >
            ACK FAULT
          </button>
        </div>
      )}

      {isPlantLinkLost && (
        <div
          data-testid="target-plc-plant-link-lost-banner"
          className="px-4 py-2 bg-amber-950/80 border border-amber-600 flex items-center justify-between gap-3 text-xs text-amber-200"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              <strong className="font-mono">plant link lost</strong> — No active Modbus TCP writer within timeout. Modbus inputs (%I0..%I6, %IW64..%IW94) are zeroed while PLC stays in {cpuState}.
            </span>
          </div>
          <span className="font-mono text-[11px] text-amber-300 shrink-0">
            Lost count: {telemetry?.plant_link_lost_count ?? 0}
          </span>
        </div>
      )}

      {/* Connection Bar */}
      <div className="bg-industrial-950 border border-industrial-800 p-3 space-y-2.5">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-industrial-400">
          Target Connection
        </div>
        <div className="grid grid-cols-12 gap-2 items-end">
          <div className="col-span-12 sm:col-span-4">
            <label className="block text-[10px] font-mono text-industrial-400 mb-1">Host / IP</label>
            <input
              data-testid="target-plc-host-input"
              type="text"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="rungline-plc.local"
              className="w-full h-8 px-2.5 bg-industrial-900 border border-industrial-750 text-xs font-mono text-white focus:outline-none focus:border-cyan-500"
            />
          </div>

          <div className="col-span-4 sm:col-span-2">
            <label className="block text-[10px] font-mono text-industrial-400 mb-1">API Port</label>
            <input
              data-testid="target-plc-port-input"
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(Number(e.target.value))}
              className="w-full h-8 px-2.5 bg-industrial-900 border border-industrial-750 text-xs font-mono text-white focus:outline-none focus:border-cyan-500"
            />
          </div>

          <div className="col-span-8 sm:col-span-4">
            <label className="block text-[10px] font-mono text-industrial-400 mb-1">
              X-API-Key {hasSavedKey && <span className="text-emerald-400">(Saved)</span>}
            </label>
            <div className="flex">
              <input
                data-testid="target-plc-apikey-input"
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Enter target X-API-Key"
                className="flex-1 h-8 px-2.5 bg-industrial-900 border border-industrial-750 text-xs font-mono text-white focus:outline-none focus:border-cyan-500"
              />
              <button
                type="button"
                onClick={() => setShowKey((s) => !s)}
                title={showKey ? 'Hide API key' : 'Show API key'}
                className="h-8 px-2 bg-industrial-900 border border-l-0 border-industrial-750 text-industrial-400 hover:text-white"
              >
                {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                data-testid="target-plc-save-key-btn"
                onClick={() => void saveApiKey()}
                title="Store API key in OS encrypted secret store"
                className="h-8 px-2.5 bg-industrial-900 border border-l-0 border-industrial-750 text-cyan-300 hover:bg-industrial-850 hover:text-white flex items-center gap-1 text-[11px] font-mono"
              >
                <Key className="w-3 h-3" />
                <span>Save</span>
              </button>
            </div>
          </div>

          <div className="col-span-12 sm:col-span-2 flex gap-1.5">
            {isConnected ? (
              <button
                data-testid="target-plc-disconnect-btn"
                onClick={() => void disconnect()}
                className="flex-1 h-8 px-2.5 bg-industrial-850 hover:bg-industrial-800 border border-industrial-600 text-xs font-mono font-bold text-industrial-200"
              >
                Disconnect
              </button>
            ) : (
              <button
                data-testid="target-plc-connect-btn"
                onClick={() => void connect()}
                disabled={isBusy}
                className="flex-1 h-8 px-2.5 bg-cyan-700 hover:bg-cyan-600 disabled:opacity-50 border border-cyan-500 text-xs font-mono font-bold text-white"
              >
                Connect
              </button>
            )}
            <button
              data-testid="target-plc-refresh-btn"
              onClick={() => void refreshStatus()}
              disabled={isBusy}
              title="Fetch GET /api/v1/status"
              className="h-8 px-2 bg-industrial-900 hover:bg-industrial-850 border border-industrial-750 text-industrial-300 hover:text-white"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {(connectionError || lastError || lastActionMessage) && (
          <div className="pt-1 flex flex-col gap-1 text-[11px] font-mono">
            {(lastError || connectionError) && (
              <div className="flex items-center gap-1.5 text-red-300">
                <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>{lastError || connectionError}</span>
              </div>
            )}
            {lastActionMessage && !lastError && (
              <div className="flex items-center gap-1.5 text-emerald-300">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>{lastActionMessage}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* CPU Control & Deploy */}
      <div className="bg-industrial-950 border border-industrial-800 p-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              data-testid="target-plc-deploy-btn"
              onClick={() => void compileAndDeploy()}
              disabled={isBusy}
              className="h-8 px-3 bg-cyan-700 hover:bg-cyan-600 disabled:opacity-50 border border-cyan-500 text-white text-xs font-mono font-bold flex items-center gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Compile &amp; Deploy (.rbc)</span>
            </button>

            <button
              data-testid="target-plc-run-btn"
              onClick={() => void sendControl('run')}
              disabled={isBusy || isEstop || isWatchdogOrError || cpuState === 'RUN'}
              className="h-8 px-3 bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 border border-emerald-500 text-white text-xs font-mono font-bold flex items-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>RUN</span>
            </button>

            <button
              data-testid="target-plc-stop-btn"
              onClick={() => void sendControl('stop')}
              disabled={isBusy || cpuState === 'STOP'}
              className="h-8 px-3 bg-amber-700 hover:bg-amber-600 disabled:opacity-40 border border-amber-500 text-white text-xs font-mono font-bold flex items-center gap-1.5"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>STOP</span>
            </button>

            <button
              data-testid="target-plc-ack-fault-btn"
              onClick={() => void sendControl('ack-fault')}
              disabled={isBusy || (!isEstop && !isWatchdogOrError)}
              className="h-8 px-3 bg-red-800 hover:bg-red-700 disabled:opacity-40 border border-red-500 text-white text-xs font-mono font-bold flex items-center gap-1.5"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>ACK FAULT</span>
            </button>

            <button
              data-testid="target-plc-reset-mem-btn"
              onClick={() => void sendControl('reset-memory')}
              disabled={isBusy || cpuState !== 'STOP'}
              title="Clears %M, timers, counters, and edges (STOP mode only)"
              className="h-8 px-3 bg-industrial-850 hover:bg-industrial-800 disabled:opacity-40 border border-industrial-600 text-industrial-200 text-xs font-mono font-bold flex items-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>RESET MEMORY</span>
            </button>
          </div>

          <div className="text-[11px] font-mono text-industrial-400 flex items-center gap-3">
            <span>Cycle #{telemetry?.cycle_number?.toLocaleString() ?? 0}</span>
            <span>Program: {telemetry?.has_program ? 'LOADED' : 'NONE'}</span>
          </div>
        </div>

        {(shaHex || lastDeployInfo) && (
          <div className="text-[11px] font-mono text-industrial-400 flex flex-wrap gap-x-4 gap-y-1 border-t border-industrial-850 pt-2">
            {shaHex && (
              <span className="truncate">
                Active SHA-256: <span className="text-cyan-300">{shaHex}</span>
              </span>
            )}
            {lastDeployInfo && (
              <span>
                Last Deploy: <span className="text-industrial-200">{lastDeployInfo.byteLength} B</span>
              </span>
            )}
          </div>
        )}

        {lastCompileDiagnostics.length > 0 && (
          <div className="border-t border-industrial-850 pt-2 space-y-1">
            <div className="text-[10px] font-mono uppercase text-industrial-400">
              Bytecode Compiler Diagnostics ({lastCompileDiagnostics.length})
            </div>
            <div className="max-h-28 overflow-y-auto space-y-1">
              {lastCompileDiagnostics.map((d, idx) => (
                <div
                  key={idx}
                  className={`px-2 py-1 text-[11px] font-mono border ${
                    d.severity === 'Error'
                      ? 'bg-red-950/60 border-red-800 text-red-200'
                      : 'bg-amber-950/50 border-amber-800 text-amber-200'
                  }`}
                >
                  [{d.code}] {d.message}
                  {d.networkNumber ? ` (NW${d.networkNumber})` : ''}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* RT Timing & Modbus Diagnostics Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <div className="bg-industrial-950 border border-industrial-800 p-2.5">
          <div className="text-[10px] font-mono text-industrial-400 flex items-center gap-1">
            <Activity className="w-3 h-3 text-cyan-400" />
            <span>SCAN / WATCHDOG</span>
          </div>
          <div className="text-sm font-mono font-bold text-white mt-1">
            {telemetry?.scan_cycle_ms ?? 10} ms / {telemetry?.watchdog_ms ?? 150} ms
          </div>
          <div className="text-[10px] font-mono text-industrial-400 mt-0.5">
            Exec last/max: {telemetry?.last_exec_us ?? 0} / {telemetry?.max_exec_us ?? 0} µs
          </div>
        </div>

        <div className="bg-industrial-950 border border-industrial-800 p-2.5">
          <div className="text-[10px] font-mono text-industrial-400 flex items-center gap-1">
            <Cpu className="w-3 h-3 text-emerald-400" />
            <span>JITTER (LAST / AVG)</span>
          </div>
          <div className="text-sm font-mono font-bold text-white mt-1">
            {telemetry?.last_jitter_us ?? 0} µs / {(telemetry?.avg_jitter_us ?? 0).toFixed(1)} µs
          </div>
          <div className="text-[10px] font-mono text-industrial-400 mt-0.5">
            p99: {telemetry?.p99_jitter_us ?? 0} µs • max: {telemetry?.max_jitter_us ?? 0} µs
          </div>
        </div>

        <div className="bg-industrial-950 border border-industrial-800 p-2.5">
          <div className="text-[10px] font-mono text-industrial-400">OVERRUNS / MISSED</div>
          <div
            className={`text-sm font-mono font-bold mt-1 ${
              (telemetry?.overrun_count ?? 0) > 0 || (telemetry?.missed_cycles ?? 0) > 0
                ? 'text-amber-300'
                : 'text-emerald-300'
            }`}
          >
            {telemetry?.overrun_count ?? 0} / {telemetry?.missed_cycles ?? 0}
          </div>
          <div className="text-[10px] font-mono text-industrial-400 mt-0.5">
            Plant link lost: {telemetry?.plant_link_lost_count ?? 0}
          </div>
        </div>

        <div className="bg-industrial-950 border border-industrial-800 p-2.5">
          <div className="text-[10px] font-mono text-industrial-400">MODBUS TCP (PORT 502)</div>
          <div className="text-sm font-mono font-bold text-white mt-1">
            Clients: {statusMeta?.active_modbus_clients ?? 0} / 4
          </div>
          <div className="text-[10px] font-mono text-industrial-400 mt-0.5">
            Req: {statusMeta?.modbus_requests ?? 0} • Busy 0x06: {statusMeta?.writer_busy_rejections ?? 0} • Warn: {statusMeta?.reserved_coil_write_warnings ?? 0}
          </div>
        </div>
      </div>

      {/* Live Digital & Analog I/O Tables */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {/* Digital PII (%I0..%I7) */}
        <div className="bg-industrial-950 border border-industrial-800 p-3">
          <div className="text-[11px] font-mono font-semibold text-cyan-300 mb-2">
            Process Image Inputs (%I0..%I6 Modbus, %I7 Physical GPIO)
          </div>
          <div className="space-y-1 font-mono text-[11px]">
            {piiBytes.slice(0, 8).map((byteVal, byteIdx) => (
              <div key={byteIdx} className="flex items-center justify-between gap-2 py-0.5 border-b border-industrial-900">
                <span className="text-industrial-300 w-24">
                  %IB{byteIdx} {byteIdx === 7 ? '(GPIO)' : '(MB)'}
                </span>
                <div className="flex items-center gap-1">
                  {Array.from({ length: 8 }, (_, bit) => {
                    const active = ((byteVal >> bit) & 1) === 1
                    return (
                      <span
                        key={bit}
                        title={`%I${byteIdx}.${bit} = ${active ? 1 : 0}`}
                        className={`w-5 h-5 flex items-center justify-center text-[10px] border ${
                          active
                            ? 'bg-emerald-600/80 border-emerald-400 text-white font-bold'
                            : 'bg-industrial-900 border-industrial-800 text-industrial-500'
                        }`}
                      >
                        {bit}
                      </span>
                    )
                  })}
                </div>
                <span className="text-industrial-400 w-10 text-right">
                  0x{byteVal.toString(16).toUpperCase().padStart(2, '0')}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Digital PIQ (%Q0..%Q7) */}
        <div className="bg-industrial-950 border border-industrial-800 p-3">
          <div className="text-[11px] font-mono font-semibold text-amber-300 mb-2">
            Process Image Outputs (%Q0..%Q6 Modbus, %Q7 Physical GPIO)
          </div>
          <div className="space-y-1 font-mono text-[11px]">
            {piqBytes.slice(0, 8).map((byteVal, byteIdx) => (
              <div key={byteIdx} className="flex items-center justify-between gap-2 py-0.5 border-b border-industrial-900">
                <span className="text-industrial-300 w-24">
                  %QB{byteIdx} {byteIdx === 7 ? '(GPIO)' : '(MB)'}
                </span>
                <div className="flex items-center gap-1">
                  {Array.from({ length: 8 }, (_, bit) => {
                    const active = ((byteVal >> bit) & 1) === 1
                    return (
                      <span
                        key={bit}
                        title={`%Q${byteIdx}.${bit} = ${active ? 1 : 0}`}
                        className={`w-5 h-5 flex items-center justify-center text-[10px] border ${
                          active
                            ? 'bg-amber-600/80 border-amber-400 text-white font-bold'
                            : 'bg-industrial-900 border-industrial-800 text-industrial-500'
                        }`}
                      >
                        {bit}
                      </span>
                    )
                  })}
                </div>
                <span className="text-industrial-400 w-10 text-right">
                  0x{byteVal.toString(16).toUpperCase().padStart(2, '0')}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Analog Words %IW64..94 & %QW64..94 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="bg-industrial-950 border border-industrial-800 p-3">
          <div className="text-[11px] font-mono font-semibold text-cyan-300 mb-2">
            Analog Inputs (%IW64..%IW94 ↔ Modbus HR 0..15)
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-[11px]">
            {aiWords.slice(0, 16).map((w, idx) => (
              <div key={idx} className="p-1.5 bg-industrial-900 border border-industrial-850">
                <div className="text-[10px] text-industrial-400">%IW{64 + idx * 2} (HR{idx})</div>
                <div className="text-white font-bold">{toSigned16(w)}</div>
                <div className="text-[10px] text-industrial-500">
                  {formatHex4(w)} / {w}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-industrial-950 border border-industrial-800 p-3">
          <div className="text-[11px] font-mono font-semibold text-amber-300 mb-2">
            Analog Outputs (%QW64..%QW94 ↔ Modbus IR 0..15)
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-[11px]">
            {aqWords.slice(0, 16).map((w, idx) => (
              <div key={idx} className="p-1.5 bg-industrial-900 border border-industrial-850">
                <div className="text-[10px] text-industrial-400">%QW{64 + idx * 2} (IR{idx})</div>
                <div className="text-white font-bold">{toSigned16(w)}</div>
                <div className="text-[10px] text-industrial-500">
                  {formatHex4(w)} / {w}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
