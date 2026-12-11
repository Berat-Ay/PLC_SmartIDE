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

export interface ElectronApi {
  selectProjectDirectory: () => Promise<string | null>
  createProject: (targetDir: string, name: string) => Promise<ProjectLoadPayload>
  openProject: (projectDir: string) => Promise<ProjectLoadPayload>
  saveProjectFile: (projectDir: string, relativePath: string, content: string) => Promise<boolean>
  /** Moves a file from blocks, types or tags to the project's .trash folder. False if it was never saved. */
  trashProjectFile: (projectDir: string, relativePath: string) => Promise<boolean>
  saveAll: (payload: ProjectLoadPayload) => Promise<boolean>
  loadDemoProject: (customDir?: string) => Promise<ProjectLoadPayload>
  onFileChanged: (callback: (payload: FileChangeEventPayload) => void) => () => void
  /** Asks for a folder, writes the bundle there and returns its path. Null when cancelled. */
  exportTiaBundle: (projectName: string, files: { filename: string; folder: string; content: string }[]) => Promise<string | null>
  /** Asks for a folder and returns its TIA files. Null when cancelled. */
  pickTiaImportFolder: () => Promise<{ folder: string; files: { path: string; content: string }[] } | null>
  getSecret: (key: string) => Promise<string | null>
  setSecret: (key: string, value: string) => Promise<boolean>
  targetPlcStatus: (cfg: TargetConnectionConfig) => Promise<TargetApiResult<TargetStatusResponse>>
  targetPlcDeploy: (cfg: TargetConnectionConfig, rbcBytes: Uint8Array) => Promise<TargetApiResult<TargetDeployResponse>>
  targetPlcControl: (cfg: TargetConnectionConfig, action: TargetControlAction) => Promise<TargetApiResult<TargetControlResponse>>
  targetPlcConnectTelemetry: (cfg: TargetConnectionConfig) => Promise<TargetApiResult<{ connected: boolean }>>
  targetPlcDisconnectTelemetry: () => Promise<void>
  onTargetPlcTelemetry: (callback: (snapshot: TargetTelemetrySnapshot) => void) => () => void
  onTargetPlcState: (callback: (event: TargetTelemetryStateEvent) => void) => () => void
}

declare global {
  interface Window {
    electronApi: ElectronApi
  }
}
