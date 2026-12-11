import { ProjectMetadata } from './project'
import { CpuConfig } from './hardware'
import { TagTable } from './tags'
import { UdtDefinition } from './types'
import { DataBlockDefinition, LadBlockDefinition, SclBlockDefinition } from './blocks'
import {
  TargetApiResult,
  TargetConnectionConfig,
  TargetControlAction,
  TargetControlResponse,
  TargetDeployResponse,
  TargetStatusResponse,
  TargetTelemetrySnapshot,
  TargetTelemetryStateEvent
} from './targetPlc'

export interface ProjectLoadPayload {
  projectPath: string
  metadata: ProjectMetadata
  hardware: CpuConfig
  tagTables: TagTable[]
  udts: UdtDefinition[]
  dataBlocks: DataBlockDefinition[]
  ladBlocks: LadBlockDefinition[]
  sclBlocks: SclBlockDefinition[]
  simulationScripts?: { fileName: string; code: string }[]
  /** Files that could not be read when the project was opened. They stay untouched on disk. */
  loadErrors?: { file: string; message: string }[]
}

export interface FileChangeEventPayload {
  projectPath: string
  relativePath: string
  eventType: 'add' | 'change' | 'unlink'
  content?: string
}

export interface CreateProjectRequest {
  name: string
  targetPath: string
  cpuProfileId: string
  defaultLanguage: 'LAD' | 'SCL'
}

export interface SecretStatus {
  geminiApiKey: boolean
  openaiApiKey: boolean
  tinkerPlcApiKey?: boolean
  encryptionAvailable: boolean
}

export interface ElectronApi {
  selectProjectDirectory: () => Promise<string | null>
  selectDirectory: () => Promise<string | null>
  getDefaultProjectsRoot: () => Promise<string>
  createProject: (options: CreateProjectRequest) => Promise<ProjectLoadPayload>
  openProject: (projectDir: string) => Promise<ProjectLoadPayload>
  saveProjectFile: (projectDir: string, relativePath: string, content: string) => Promise<boolean>
  /** Moves a file from blocks, types or tags to the project's .trash folder. False if it was never saved. */
  trashProjectFile: (projectDir: string, relativePath: string) => Promise<boolean>
  saveAll: (payload: ProjectLoadPayload) => Promise<boolean>
  onFileChanged: (callback: (payload: FileChangeEventPayload) => void) => () => void
  /** Asks for a folder, writes the bundle there and returns its path. Null when cancelled. */
  exportTiaBundle: (projectName: string, files: { filename: string; folder: string; content: string }[]) => Promise<string | null>
  /** Asks for a folder and returns its TIA files. Null when cancelled. */
  pickTiaImportFolder: () => Promise<{ folder: string; files: { path: string; content: string }[] } | null>
  getSecretStatus: () => Promise<SecretStatus>
  setSecret: (key: string, value: string) => Promise<boolean>
  targetPlcStatus: (cfg: TargetConnectionConfig) => Promise<TargetApiResult<TargetStatusResponse>>
  targetPlcDeploy: (cfg: TargetConnectionConfig, rbcBytes: Uint8Array) => Promise<TargetApiResult<TargetDeployResponse>>
  targetPlcControl: (cfg: TargetConnectionConfig, action: TargetControlAction) => Promise<TargetApiResult<TargetControlResponse>>
  targetPlcConnectTelemetry: (cfg: TargetConnectionConfig) => Promise<TargetApiResult<{ connected: boolean }>>
  targetPlcDisconnectTelemetry: () => Promise<void>
  onTargetPlcTelemetry: (callback: (snapshot: TargetTelemetrySnapshot) => void) => () => void
  onTargetPlcState: (callback: (event: TargetTelemetryStateEvent) => void) => () => void
  /** An AI API request sent by the main process, where a server without CORS headers can still answer */
  aiHttpRequest: (request: AiHttpRequest) => Promise<AiHttpResponse>
  /** Aborts a request started with aiHttpRequest */
  aiHttpCancel: (id: string) => Promise<void>
  /** True only when Electron was started under NODE_ENV=test (e.g. Playwright GUI audit) */
  isTestMode?: boolean
}

export interface AiHttpRequest {
  id: string
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  timeoutMs: number
  authSecret?: 'geminiApiKey' | 'openaiApiKey'
  allowPrivateNetwork?: boolean
}

/** status is 0 when no HTTP answer came: error says why (network, timeout or cancelled) */
export interface AiHttpResponse {
  status: number
  statusText: string
  body: string
  error?: 'network' | 'timeout' | 'cancelled'
  message?: string
}

declare global {
  interface Window {
    electronApi: ElectronApi
  }
}
