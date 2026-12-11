import { create } from 'zustand'
import { BytecodeDiagnostic, compileProjectForTarget } from '@shared/bytecode'
import {
  cpuStateCodeToName,
  TargetConnectionConfig,
  TargetConnectionStatus,
  TargetControlAction,
  TargetStatusResponse,
  TargetTelemetrySnapshot
} from '@shared/types/targetPlc'
import { useBlockStore } from './useBlockStore'
import { useHardwareStore } from './useHardwareStore'
import { useTagStore } from './useTagStore'

const ENDPOINT_STORAGE_KEY = 'rungline.targetPlc.endpoint'

interface SavedEndpoint {
  host: string
  port: number
}

function loadSavedEndpoint(): SavedEndpoint {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(ENDPOINT_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SavedEndpoint>
        const host = typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : 'rungline-plc.local'
        const port = typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
          ? parsed.port
          : 8080
        return { host, port }
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return { host: 'rungline-plc.local', port: 8080 }
}

function persistEndpoint(host: string, port: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ENDPOINT_STORAGE_KEY, JSON.stringify({ host, port }))
    }
  } catch {
    // Ignore storage write errors
  }
}

export interface TargetDeployInfo {
  sha256: string
  byteLength: number
  timestamp: number
}

interface HardwareTargetStoreState {
  host: string
  port: number
  apiKey: string
  hasSavedKey: boolean
  initialized: boolean

  connectionStatus: TargetConnectionStatus
  connectionError: string | null
  telemetry: TargetTelemetrySnapshot | null
  statusMeta: TargetStatusResponse | null

  lastCompileDiagnostics: BytecodeDiagnostic[]
  lastDeployInfo: TargetDeployInfo | null
  isBusy: boolean
  lastActionMessage: string | null
  lastError: string | null

  init: () => Promise<void>
  setHost: (host: string) => void
  setPort: (port: number) => void
  setApiKey: (apiKey: string) => void
  saveApiKey: () => Promise<boolean>
  connect: () => Promise<void>
  disconnect: () => Promise<void>
  refreshStatus: () => Promise<void>
  compileAndDeploy: () => Promise<void>
  sendControl: (action: TargetControlAction) => Promise<void>
}

let telemetryUnsub: (() => void) | null = null
let stateUnsub: (() => void) | null = null

const initialEndpoint = loadSavedEndpoint()

export const useHardwareTargetStore = create<HardwareTargetStoreState>((set, get) => {
  const buildConfig = (): TargetConnectionConfig => ({
    host: get().host.trim(),
    port: get().port,
    apiKey: get().apiKey.trim() || undefined
  })

  const formatApiError = (error: string, details?: string[]): string =>
    details && details.length > 0 ? `${error}: ${details.join('; ')}` : error

  return {
    host: initialEndpoint.host,
    port: initialEndpoint.port,
    apiKey: '',
    hasSavedKey: false,
    initialized: false,

    connectionStatus: 'disconnected',
    connectionError: null,
    telemetry: null,
    statusMeta: null,

    lastCompileDiagnostics: [],
    lastDeployInfo: null,
    isBusy: false,
    lastActionMessage: null,
    lastError: null,

    init: async () => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) {
        set({ initialized: true })
        return
      }

      if (!telemetryUnsub && api.onTargetPlcTelemetry) {
        telemetryUnsub = api.onTargetPlcTelemetry((snapshot) => {
          set({ telemetry: snapshot })
        })
      }
      if (!stateUnsub && api.onTargetPlcState) {
        stateUnsub = api.onTargetPlcState((event) => {
          set({
            connectionStatus: event.status,
            connectionError: event.status === 'error' ? (event.message || 'Connection error') : event.message || null
          })
        })
      }

      if (!get().initialized) {
        try {
          const saved = await api.getSecret('tinkerPlcApiKey')
          if (saved) {
            set({ apiKey: saved, hasSavedKey: true })
          }
        } catch {
          // Ignore secret store errors in environments without OS encryption
        }
        set({ initialized: true })
      }
    },

    setHost: (host) => {
      persistEndpoint(host, get().port)
      set({ host })
    },

    setPort: (port) => {
      const clamped = Number.isFinite(port) ? Math.max(1, Math.min(65535, Math.round(port))) : 8080
      persistEndpoint(get().host, clamped)
      set({ port: clamped })
    },

    setApiKey: (apiKey) => set({ apiKey }),

    saveApiKey: async () => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) return false
      try {
        const saved = await api.setSecret('tinkerPlcApiKey', get().apiKey.trim())
        set({
          hasSavedKey: saved && Boolean(get().apiKey.trim()),
          lastActionMessage: saved ? 'API key stored in encrypted system keychain.' : 'Encrypted keychain unavailable; key kept for this session only.',
          lastError: null
        })
        return saved
      } catch (err) {
        set({ lastError: err instanceof Error ? err.message : String(err) })
        return false
      }
    },

    refreshStatus: async () => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) {
        set({ lastError: 'Electron IPC unavailable.' })
        return
      }
      const res = await api.targetPlcStatus(buildConfig())
      if (res.ok) {
        set({
          statusMeta: res.data,
          telemetry: res.data,
          lastError: null
        })
      } else {
        set({ lastError: formatApiError(res.error, res.details) })
      }
    },

    connect: async () => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) {
        set({ connectionStatus: 'error', connectionError: 'Electron IPC unavailable.' })
        return
      }
      set({
        isBusy: true,
        connectionStatus: 'connecting',
        connectionError: null,
        lastError: null,
        lastActionMessage: null
      })
      try {
        const cfg = buildConfig()
        const statusRes = await api.targetPlcStatus(cfg)
        if (!statusRes.ok) {
          const msg = formatApiError(statusRes.error, statusRes.details)
          set({
            isBusy: false,
            connectionStatus: 'error',
            connectionError: msg,
            lastError: msg
          })
          return
        }
        set({ statusMeta: statusRes.data, telemetry: statusRes.data })

        const wsRes = await api.targetPlcConnectTelemetry(cfg)
        if (!wsRes.ok) {
          const msg = formatApiError(wsRes.error, wsRes.details)
          set({
            isBusy: false,
            connectionStatus: 'error',
            connectionError: msg,
            lastError: msg
          })
          return
        }
        set({
          isBusy: false,
          connectionStatus: 'connected',
          connectionError: null,
          lastActionMessage: `Connected to ${cfg.host}:${cfg.port} (${statusRes.data.cpu_state_name})`
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        set({
          isBusy: false,
          connectionStatus: 'error',
          connectionError: msg,
          lastError: msg
        })
      }
    },

    disconnect: async () => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) return
      await api.targetPlcDisconnectTelemetry()
      set({
        connectionStatus: 'disconnected',
        connectionError: null,
        lastActionMessage: 'Telemetry stream disconnected.'
      })
    },

    compileAndDeploy: async () => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) {
        set({ lastError: 'Electron IPC unavailable.' })
        return
      }
      const { ladBlocks, sclBlocks } = useBlockStore.getState()
      const { tagTables } = useTagStore.getState()
      const { config: hardware } = useHardwareStore.getState()

      const compiled = compileProjectForTarget({
        ladBlocks,
        sclBlocks,
        tagTables,
        hardware
      })

      set({ lastCompileDiagnostics: compiled.diagnostics })

      if (!compiled.ok || !compiled.bytes) {
        const firstErr = compiled.diagnostics.find((d) => d.severity === 'Error')
        set({
          lastError: firstErr ? `${firstErr.code}: ${firstErr.message}` : 'Bytecode compilation failed.',
          lastActionMessage: null
        })
        return
      }

      set({ isBusy: true, lastError: null, lastActionMessage: null })
      try {
        const cfg = buildConfig()
        const deployRes = await api.targetPlcDeploy(cfg, compiled.bytes)
        if (!deployRes.ok) {
          set({
            isBusy: false,
            lastError: formatApiError(deployRes.error, deployRes.details)
          })
          return
        }

        set({
          lastDeployInfo: {
            sha256: deployRes.data.sha256,
            byteLength: compiled.bytes.byteLength,
            timestamp: Date.now()
          },
          lastActionMessage: `Deployed ${compiled.bytes.byteLength} B (.rbc) — CPU in ${deployRes.data.cpu_state}`,
          lastError: null
        })

        await get().refreshStatus()
      } finally {
        set({ isBusy: false })
      }
    },

    sendControl: async (action) => {
      const api = typeof window !== 'undefined' ? window.electronApi : undefined
      if (!api) {
        set({ lastError: 'Electron IPC unavailable.' })
        return
      }
      set({ isBusy: true, lastError: null })
      try {
        const res = await api.targetPlcControl(buildConfig(), action)
        if (!res.ok) {
          set({
            lastError: formatApiError(res.error, res.details)
          })
          return
        }
        set({
          lastActionMessage: `Command '${action.toUpperCase()}' accepted — CPU ${res.data.cpu_state}`,
          lastError: null
        })
        await get().refreshStatus()
      } finally {
        set({ isBusy: false })
      }
    }
  }
})

export function getTargetCpuStateLabel(snapshot: TargetTelemetrySnapshot | null): string {
  if (!snapshot) return 'OFFLINE'
  return cpuStateCodeToName(snapshot.cpu_state)
}
