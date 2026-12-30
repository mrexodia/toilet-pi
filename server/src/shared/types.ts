import type { ConnectionAuth } from './auth.js'
import type {
  QueuedInput,
  RunnerRole,
  SanitizedMessage,
  SessionConfiguration,
} from './protocol.js'

export interface Transport {
  send(connId: string, payload: unknown): boolean
  close(connId: string, code?: number, reason?: string): void
  isOpen(connId: string): boolean
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface ServerCore {
  onConnect(connId: string, remoteAddr: string, auth?: ConnectionAuth | null): void
  onMessage(connId: string, data: string): Promise<void>
  onClose(connId: string): void
}

export interface ServerConfig {
  serverToken: string
  publicUrl: string
  publicServerUrl: string
  wsPath: string
  maxSessionHistoryBytes?: number
  maxTotalInactiveHistoryBytes?: number
  log?: (message: string) => void
}

export interface ActiveTool {
  toolCallId: string
  toolName: string
  args?: unknown
  text?: string
  details?: unknown
}

export interface PendingInput {
  inputId: string
  text: string
}

export interface WebClientState {
  attachedSessionGuid: string | null
}

export interface HostCatalog {
  hostId: string
  updatedAt: number
  sessions: CatalogSession[]
}

export interface CatalogSession {
  sessionGuid: string
  sessionFile: string | null
  sessionName: string | null
  cwd: string | null
  preview: string | null
  updatedAt: number
  lastMessageAt: number
  model?: string | null
  busy?: boolean
}

export interface HostState {
  hostId: string
  hostname: string
  platform: string | null
  pid: number | null
  conn: string
  connectedAt: number
}

export type ClientState =
  | { role: 'web' }
  | { role: 'host-supervisor'; hostId: string }
  | {
      role: RunnerRole
      hostId: string | null
      sessionGuid: string
    }

export interface SessionState {
  configuration?: SessionConfiguration
  sessionGuid: string
  interactiveConn: string | null
  backgroundConn: string | null
  pendingInteractiveConn: string | null
  owner: RunnerRole | null
  hostId: string | null
  hostname: string | null
  sessionFile: string | null
  sessionName: string | null
  cwd: string | null
  model: string | null
  contextWindowTokens: number | null
  contextTokens: number | null
  costUsd: number | null
  preview: string | null
  busy: boolean
  history: SanitizedMessage[]
  historyBytes: number
  /** Older messages were cut to stay within a size limit. */
  historyTrimmed: boolean
  streamingText: string | null
  streamingThinkingText: string | null
  activeTools: Map<string, ActiveTool>
  runnerStatus: string | null
  pendingInputs: PendingInput[]
  queuedInputs: QueuedInput[]
  lastMessageAt: number
  updatedAt: number
}

export interface SnapshotData {
  sessionGuid: string
  sessionFile?: string | null
  sessionName?: string | null
  cwd?: string | null
  model?: string | null
  history?: SanitizedMessage[]
  updatedAt?: number
}

export interface FoundCatalogSession {
  hostId: string
  session: CatalogSession
}
