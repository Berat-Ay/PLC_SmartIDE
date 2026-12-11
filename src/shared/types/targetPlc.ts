export type TargetCpuStateName = 'STOP' | 'RUN' | 'ESTOP' | 'ERROR'

export interface TargetConnectionConfig {
  host: string
  port: number
  apiKey?: string
}

export interface TargetTelemetrySnapshot {
  cpu_state: number
  cycle_number: number
  scan_cycle_ms: number
  watchdog_ms: number
  last_exec_us: number
  max_exec_us: number
  last_jitter_us: number
  avg_jitter_us: number
  p99_jitter_us: number
  max_jitter_us: number
  overrun_count: number
  missed_cycles: number
  estop_active: boolean
  watchdog_fault: boolean
  plant_link_alive: boolean
  plant_link_lost_count: number
  pii_digital: number[]
  piq_digital: number[]
  ai_words: number[]
  aq_words: number[]
  has_program: boolean
  program_sha256: number[]
}

export interface TargetStatusResponse extends TargetTelemetrySnapshot {
  cpu_state_name: TargetCpuStateName
  program_sha256_hex: string
  active_modbus_clients: number
  modbus_requests: number
  writer_busy_rejections: number
  reserved_coil_write_warnings: number
}

export interface TargetDeployResponse {
  status: string
  cpu_state: TargetCpuStateName
  sha256: string
}

export type TargetControlAction = 'run' | 'stop' | 'ack-fault' | 'reset-memory'

export interface TargetControlResponse {
  status: string
  cpu_state: TargetCpuStateName
}

export type TargetApiResult<T> =
  | { ok: true; statusCode: number; data: T }
  | { ok: false; statusCode: number; error: string; details?: string[] }

export type TargetConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface TargetTelemetryStateEvent {
  status: TargetConnectionStatus
  message?: string
}

export function cpuStateCodeToName(code: number): TargetCpuStateName {
  switch (code) {
    case 1:
      return 'RUN'
    case 2:
      return 'ESTOP'
    case 3:
      return 'ERROR'
    default:
      return 'STOP'
  }
}
