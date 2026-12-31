import { permits, type ConnectionAuth, type OrchestratorScope } from './auth.js'
import { createControlRouter } from './control-router.js'
import { createInputReceipts } from './input-receipts.js'
import {
  parseClientMessage,
  type ClientMessage,
  type HelloHostSupervisorMessage,
  type HelloMessage,
  type HelloRunnerMessage,
  type NoticeMessage,
  type OverviewHost,
  type QueuedInput,
  type SanitizedMessage,
  type ServerMessage,
  type SessionEvent,
  type SessionSnapshot,
  type SessionRequest,
  type SessionResponse,
} from './protocol.js'
import type {
  ActiveTool,
  CatalogSession,
  ClientState,
  FoundCatalogSession,
  HostCatalog,
  HostState,
  PendingInput,
  ServerConfig,
  ServerCore,
  SessionState,
  SnapshotData,
  Timers,
  Transport,
  WebClientState,
} from './types.js'

interface EnsureBackgroundOptions {
  hostId?: string | null
  sessionFile?: string | null
  cwd?: string | null
  requestId?: string | null
}

const DEFAULT_MAX_SESSION_HISTORY_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_TOTAL_INACTIVE_HISTORY_BYTES = 32 * 1024 * 1024
// Runners cut their history to this size without saying so. Cutting happens at whole messages, so allow for one.
const RUNNER_HISTORY_BYTES = 4 * 1024 * 1024
const RUNNER_HISTORY_MARGIN_BYTES = 128 * 1024
const MAX_HOST_CATALOG_SESSIONS = 1000

export function createServerCore(
  transport: Transport,
  timers: Timers,
  config: ServerConfig,
): ServerCore {
  const hosts = new Map<string, HostState>()
  const hostCatalogs = new Map<string, HostCatalog>()
  const sessions = new Map<string, SessionState>()
  const webClients = new Map<string, WebClientState>()
  const clients = new Map<string, ClientState>()
  const authContexts = new Map<string, ConnectionAuth>()
  const pendingSessionSnapshotLoads = new Map<string, unknown>()
  const runnerCapabilities = new Map<string, Set<string>>()
  const pendingInteractiveHellos = new Map<
    string,
    { connId: string; hostId: string; message: HelloRunnerMessage }
  >()
  const closingConnections = new Set<string>()
  const pendingRequests = new Map<string, {
    requester: string; runner: string; request: SessionRequest; timeout: unknown
  }>()
  const maxSessionHistoryBytes =
    typeof config.maxSessionHistoryBytes === 'number' &&
    Number.isFinite(config.maxSessionHistoryBytes) &&
    config.maxSessionHistoryBytes > 0
      ? Math.floor(config.maxSessionHistoryBytes)
      : DEFAULT_MAX_SESSION_HISTORY_BYTES
  const maxTotalInactiveHistoryBytes =
    typeof config.maxTotalInactiveHistoryBytes === 'number' &&
    Number.isFinite(config.maxTotalInactiveHistoryBytes) &&
    config.maxTotalInactiveHistoryBytes > 0
      ? Math.floor(config.maxTotalInactiveHistoryBytes)
      : DEFAULT_MAX_TOTAL_INACTIVE_HISTORY_BYTES

  const log =
    config.log ??
    ((message: string) => {
      console.log(`[${new Date().toISOString()}] ${message}`)
    })

  const control = createControlRouter({
    send, timers, session: getKnownSession, owner: getOwnerConnection,
    host: id => { const conn = hosts.get(id)?.conn; return conn && transport.isOpen(conn) ? conn : null },
    launcher: selectLauncher,
    isLauncher,
    capable: (id, cap) => runnerCapabilities.get(id)?.has(cap) || false,
    configuring: isConfiguring,
    authorized: (client, request) => {
      const session = getKnownSession(request.sessionGuid)
      const scope = ({ send: 'input', abort: 'abort', terminate: 'abort', resume: 'start', new: 'start', history: 'read', get_input: 'read' } as const)[request.operation]
      return transport.isOpen(client) && permits(authContexts.get(client), scope, request.hostId || session?.hostId, request.sessionGuid)
    },
    publish: (sessionGuid, event) => {
      const session = sessions.get(sessionGuid)
      const queuedBefore = session?.queuedInputs.length || 0
      if (session) applySessionEvent(session, event)
      sendToAttached(sessionGuid, { type: 'session_event', sessionGuid, event })
      if ((session?.queuedInputs.length || 0) !== queuedBefore) broadcastOverview()
    },
  })

  const receipts = createInputReceipts((receipt) => {
    for (const connId of webClients.keys()) {
      if (authContexts.get(connId)?.kind === 'admin') send(connId, { type: 'input_receipt', receipt })
    }
  })
  // Lets a browser tell "never received" apart from "this server restarted and forgot".
  let serverId = ''

  // Keep catalogue/history/resume on the supervisor. New sessions can also be launched by an active runner,
  // authenticated to the same machine, without discovering or publishing any inactive projects.
  function isLauncher(connId: string, hostId: string, createNew: boolean): boolean {
    if (!transport.isOpen(connId)) return false
    const client = clients.get(connId)
    if (!client || client.role === 'web' || client.hostId !== hostId) return false
    if (client.role === 'host-supervisor') return hosts.get(hostId)?.conn === connId
    return createNew && runnerCapabilities.get(connId)?.has('launch_new_v1') === true &&
      getOwnerConnection(sessions.get(client.sessionGuid) || null) === connId
  }

  function selectLauncher(hostId: string, createNew: boolean, preferredSession?: string): string | null {
    if (createNew && preferredSession) {
      const owner = getOwnerConnection(sessions.get(preferredSession) || null)
      if (owner && isLauncher(owner, hostId, true)) return owner
    }
    const supervisor = hosts.get(hostId)?.conn
    if (supervisor && isLauncher(supervisor, hostId, createNew)) return supervisor
    for (const [connId] of clients) if (isLauncher(connId, hostId, createNew)) return connId
    return null
  }

  function canRead(connId: string, sessionGuid: string): boolean {
    const session = getKnownSession(sessionGuid)
    return permits(authContexts.get(connId), 'read', session?.hostId, sessionGuid)
  }

  function closeConnection(connId: string, code?: number, reason?: string): void {
    if (closingConnections.has(connId)) return
    closingConnections.add(connId)
    try {
      try {
        transport.close(connId, code, reason)
      } catch {
        // Ignore.
      }
      onClose(connId)
    } finally {
      closingConnections.delete(connId)
    }
  }

  function failStaleRequestsForSession(session: SessionState): void {
    const owner = getOwnerConnection(session)
    for (const [id, pending] of pendingRequests) {
      if (pending.request.sessionGuid === session.sessionGuid && owner !== pending.runner) {
        failRequest(id, 'owner_changed', 'Session owner changed; inspect state before retrying')
      }
    }
  }

  function send(connId: string, payload: ServerMessage): boolean {
    const auth = authContexts.get(connId)
    if (auth?.kind === 'orchestrator') {
      if (auth.exp <= Math.floor(Date.now() / 1000)) { closeConnection(connId, 1008, 'Expired'); return false }
      if (payload.type === 'overview') {
        payload = { ...payload, hosts: payload.hosts.filter(h => !auth.hostIds || auth.hostIds.includes(h.hostId)).map(h => ({ ...h,
          sessions: h.sessions.filter(s => permits(auth, 'read', h.hostId, s.sessionGuid)),
        })).filter(h => !auth.sessionIds || h.sessions.length > 0) }
      } else if (payload.type === 'notice') return true
      else if (!((payload.type === 'session_response' || payload.type === 'control_response') && !payload.success)) {
        const sessionGuid = 'sessionGuid' in payload ? payload.sessionGuid : payload.type === 'session_snapshot' ? payload.session.sessionGuid :
          payload.type === 'control_response' ? payload.data?.sessionGuid || payload.data?.input?.sessionGuid : null
        if (sessionGuid && !canRead(connId, sessionGuid)) return true
      }
    }
    if (!transport.isOpen(connId)) return false
    const sent = transport.send(connId, payload)
    if (!sent) {
      log(`socket send failed for ${connId}`)
      closeConnection(connId)
    }
    return sent
  }

  function onConnect(connId: string, remoteAddr: string, auth?: ConnectionAuth | null): void {
    if (auth) authContexts.set(connId, auth)
    log(`client connected from ${remoteAddr}`)
  }

  async function onMessage(connId: string, data: string): Promise<void> {
    const auth = authContexts.get(connId)
    if (auth?.kind === 'orchestrator' && auth.exp <= Math.floor(Date.now() / 1000)) {
      closeConnection(connId, 1008, 'Expired'); return
    }
    if (data.length > 8 * 1024 * 1024) { closeConnection(connId, 1009, 'Message too large'); return }
    let raw: unknown
    try {
      raw = JSON.parse(data)
    } catch {
      send(connId, { type: 'error', message: 'Invalid JSON' })
      return
    }

    const message = parseClientMessage(raw)
    if (!clients.has(connId) && message.type !== 'hello') {
      send(connId, { type: 'error', message: 'Send hello first' })
      return
    }

    if (message.type === '__invalid__') {
      send(connId, { type: 'error', message: `Invalid message: ${message.message}` })
      return
    }

    if (message.type === '__unknown__') {
      return
    }

    if (message.type === 'hello') {
      handleHello(connId, message)
      return
    }

    const client = clients.get(connId)
    if (!client) return

    if (client.role === 'web') {
      await handleWebMessage(connId, message)
      return
    }

    if (client.role === 'host-supervisor') {
      await handleHostMessage(connId, message)
      return
    }

    handleRunnerMessage(connId, message, client)
  }

  function onClose(connId: string): void {
    if (!clients.has(connId) && !authContexts.has(connId) && !runnerCapabilities.has(connId)) {
      return
    }
    control.close(connId)
    runnerCapabilities.delete(connId)
    for (const [id, pending] of pendingRequests) {
      if (pending.requester === connId) {
        timers.clearTimeout(pending.timeout)
        pendingRequests.delete(id)
      } else if (pending.runner === connId) {
        failRequest(id, 'disconnected', 'Runner disconnected; command outcome may be unknown. Inspect state before retrying.')
      }
    }
    handleClose(connId)
  }

  function requestError(connId: string, request: SessionRequest, code: string, message: string): void {
    send(connId, { type: 'session_response', requestId: request.requestId,
      sessionGuid: request.sessionGuid, success: false, error: { code, message } })
  }

  function failRequest(id: string, code: string, message: string): void {
    const pending = pendingRequests.get(id)
    if (!pending) return
    timers.clearTimeout(pending.timeout)
    pendingRequests.delete(id)
    requestError(pending.requester, pending.request, code, message)
  }

  function isConfiguring(sessionGuid: string): boolean {
    return Array.from(pendingRequests.values()).some(p =>
      p.request.sessionGuid === sessionGuid && p.request.operation === 'configure')
  }

  function handleSessionRequest(connId: string, request: SessionRequest): void {
    const ownRequests = Array.from(pendingRequests.values()).filter(p => p.requester === connId)
    if (ownRequests.some(p => p.request.requestId === request.requestId)) {
      requestError(connId, request, 'duplicate_request', 'Request ID is already pending')
      return
    }
    if (ownRequests.length >= 32 || pendingRequests.size >= 256) {
      requestError(connId, request, 'overloaded', 'Too many pending requests')
      return
    }
    const session = getKnownSession(request.sessionGuid)
    const runner = getOwnerConnection(session)
    const runnerClient = runner ? clients.get(runner) : null
    const ownsSession = runnerClient && (runnerClient.role === 'interactive' || runnerClient.role === 'background') &&
      runnerClient.sessionGuid === request.sessionGuid
    if (!session || !runner || !ownsSession) {
      requestError(connId, request, session ? 'inactive' : 'unknown_session',
        session ? 'Session is inactive; resume it explicitly before querying runtime capabilities or configuration' : 'Unknown session')
      return
    }
    if (!runnerCapabilities.get(runner)?.has('model_control_v1')) {
      requestError(connId, request, 'unsupported', 'Runner does not support model control; update its extension when convenient')
      return
    }
    if (isConfiguring(session.sessionGuid) || (request.operation === 'configure' &&
        (session.busy || session.queuedInputs.length > 0 || session.pendingInputs.length > 0 || control.isDispatching(session.sessionGuid)))) {
      requestError(connId, request, 'busy', 'Session is busy, queued, or being configured; wait or abort first')
      return
    }
    // Broker-generated IDs prevent collisions between independent clients.
    const id = createId()
    const timeout = timers.setTimeout(() => failRequest(id, 'timeout',
      'Runner response timed out; command outcome may be unknown. Inspect state before retrying.'), 15000)
    pendingRequests.set(id, { requester: connId, runner, request, timeout })
    if (!send(runner, {
      type: 'session_request', requestId: id, sessionGuid: request.sessionGuid, operation: request.operation,
      ...(request.provider !== undefined ? { provider: request.provider, modelId: request.modelId } : {}),
      ...(request.thinkingLevel !== undefined ? { thinkingLevel: request.thinkingLevel } : {}),
    })) {
      failRequest(id, 'disconnected', 'Could not contact runner; inspect state before retrying')
    }
  }

  function handleSessionResponse(connId: string, response: SessionResponse): void {
    const pending = pendingRequests.get(response.requestId)
    if (!pending || pending.runner !== connId || pending.request.sessionGuid !== response.sessionGuid) return
    const session = sessions.get(response.sessionGuid)
    if (!session || getOwnerConnection(session) !== connId) {
      failRequest(response.requestId, 'owner_changed', 'Session owner changed; inspect state before retrying')
      return
    }
    if (response.success && pending.request.operation === 'get_models' && !response.data?.models) {
      failRequest(response.requestId, 'invalid_response', 'Runner omitted the model catalogue')
      return
    }
    timers.clearTimeout(pending.timeout)
    pendingRequests.delete(response.requestId)
    // Project onto the public schema; never forward arbitrary model/auth fields.
    const data = response.success ? response.data : undefined
    const configuration = data ? {
      provider: data.configuration.provider, modelId: data.configuration.modelId,
      thinkingLevel: data.configuration.thinkingLevel,
    } : undefined
    if (response.success && configuration) {
      session.configuration = configuration
      session.model = configuration.modelId
      sendToAttached(session.sessionGuid, { type: 'session_event', sessionGuid: session.sessionGuid,
        event: { type: 'configuration', configuration } })
    }
    send(pending.requester, {
      type: 'session_response', requestId: pending.request.requestId,
      sessionGuid: response.sessionGuid, success: response.success,
      ...(response.success && data && configuration ? { data: { configuration,
        ...(data.models ? { models: data.models.map(m => ({ provider: m.provider, id: m.id,
          name: m.name, thinkingLevels: m.thinkingLevels })) } : {}),
      } } : { error: { code: response.error!.code, message: response.error!.message } }),
    })
  }

  function handleHello(connId: string, message: HelloMessage): void {
    const auth = authContexts.get(connId)
    if (!auth) {
      send(connId, { type: 'error', message: 'Unauthorized connection' })
      closeConnection(connId, 1008, 'Unauthorized')
      return
    }

    const role = message.role
    if (role === 'web' ? auth.kind !== 'admin' && auth.kind !== 'orchestrator' : auth.kind !== 'machine') {
      send(connId, { type: 'error', message: 'Unauthorized role for this token' })
      closeConnection(connId, 1008, 'Unauthorized role')
      return
    }
    const previousClient = clients.get(connId)
    if (previousClient && (previousClient.role !== role ||
        ((previousClient.role === 'interactive' || previousClient.role === 'background') && previousClient.sessionGuid !== ('sessionGuid' in message ? message.sessionGuid : null)))) {
      send(connId, { type: 'error', message: 'Reconnect before changing connection identity' })
      closeConnection(connId, 1008, 'Identity changed')
      return
    }
    if (!['web', 'host-supervisor', 'interactive', 'background'].includes(role)) {
      send(connId, { type: 'error', message: `Unknown role: ${String(role)}` })
      closeConnection(connId, 1008, 'Unknown role')
      return
    }

    if (role === 'web') {
      clients.set(connId, { role: 'web' })
      webClients.set(connId, { attachedSessionGuid: null })
      sendOverview(connId)
      return
    }

    if (auth.kind !== 'machine') {
      send(connId, { type: 'error', message: 'Unauthorized role for this token' })
      closeConnection(connId, 1008, 'Unauthorized role')
      return
    }

    if (role === 'host-supervisor') {
      registerHostSupervisor(connId, message, auth.machineId)
      return
    }

    if (!message.sessionGuid) {
      send(connId, { type: 'error', message: 'Missing sessionGuid' })
      closeConnection(connId, 1008, 'Missing sessionGuid')
      return
    }

    const known = getKnownSession(message.sessionGuid)
    if (known?.hostId && known.hostId !== auth.machineId) {
      send(connId, { type: 'error', message: 'Session belongs to another host' })
      closeConnection(connId, 1008, 'Host mismatch')
      return
    }
    clients.set(connId, {
      role,
      hostId: auth.machineId,
      sessionGuid: message.sessionGuid,
    })
    registerRunner(connId, message, auth.machineId)
  }

  function registerHostSupervisor(
    connId: string,
    message: HelloHostSupervisorMessage,
    hostId: string,
  ): void {
    const previous = hosts.get(hostId)
    clients.set(connId, {
      role: 'host-supervisor',
      hostId,
    })
    runnerCapabilities.set(connId, new Set(message.capabilities || []))
    const hostname = message.hostname || hostId
    hosts.set(hostId, {
      hostId,
      hostname,
      platform: message.platform || null,
      pid: typeof message.pid === 'number' ? message.pid : null,
      conn: connId,
      connectedAt: Date.now(),
    })
    if (previous && previous.conn !== connId) {
      closeConnection(previous.conn, 1000, 'replaced')
    }
    for (const session of sessions.values()) {
      if (session.hostId === hostId) session.hostname = hostname
    }
    broadcastOverview()
    notifyHostViewers(hostId, {
      type: 'notice',
      level: 'info',
      message: `Host connected: ${message.hostname || hostId}`,
    })
  }

  async function handleWebMessage(connId: string, message: ClientMessage): Promise<void> {
    if (message.type === 'ping') {
      send(connId, { type: 'pong' })
      return
    }
    const auth = authContexts.get(connId)
    if (auth?.kind === 'orchestrator') {
      const sessionGuid = 'sessionGuid' in message ? message.sessionGuid : null
      const session = sessionGuid ? getKnownSession(sessionGuid) : null
      const hostId = message.type === 'control_request' && message.operation === 'new' ? message.hostId : session?.hostId
      let scope: OrchestratorScope | null = null
      if (message.type === 'attach') scope = 'read'
      if (message.type === 'session_request') scope = message.operation === 'configure' ? 'configure' : 'read'
      if (message.type === 'control_request') scope = ({ send: 'input', abort: 'abort', terminate: 'abort', resume: 'start', new: 'start', history: 'read', get_input: 'read' } as const)[message.operation]
      const allowed = scope !== null && ((message.type === 'attach' && message.sessionGuid === null) || permits(auth, scope, hostId, sessionGuid))
      log(JSON.stringify({ audit: 'orchestrator', subject: auth.sub, tokenId: auth.jti, operation: 'operation' in message ? message.operation : message.type,
        sessionGuid, hostId, allowed }))
      if (!allowed) {
        if (message.type === 'session_request') requestError(connId, message, 'forbidden', 'Operation outside token scope')
        else if (message.type === 'control_request') send(connId, { type: 'control_response', requestId: message.requestId, success: false, error: { code: 'forbidden', message: 'Operation outside token scope' } })
        else send(connId, { type: 'error', message: 'Operation outside token scope; use correlated control requests' })
        return
      }
    }
    if (message.type === 'control_request') {
      await control.request(connId, message)
      return
    }
    if (message.type === 'session_request') {
      handleSessionRequest(connId, message)
      return
    }
    if (message.type === 'attach') {
      const sessionGuid = typeof message.sessionGuid === 'string' ? message.sessionGuid : null
      const state = webClients.get(connId)
      if (state) state.attachedSessionGuid = sessionGuid
      enforceInactiveHistoryBudget()
      send(connId, {
        type: 'session_snapshot',
        session: buildSessionSnapshot(sessionGuid),
      })
      if (sessionGuid) {
        await requestSessionSnapshotFromHost(sessionGuid)
      }
      return
    }

    if (message.type === 'input_check') {
      serverId ||= createId()
      send(connId, {
        type: 'input_check_result',
        serverId,
        receipts: message.inputIds.map(inputId => receipts.get(inputId) || { inputId, sessionGuid: null, state: 'unknown' }),
      })
      return
    }

    if (message.type === 'input') {
      const text = String(message.text || '').trim()
      if (!message.sessionGuid || !text) return
      const sessionGuid = message.sessionGuid
      // The browser retried because it never saw the first receipt. Never run the message twice.
      const known = message.inputId ? receipts.get(message.inputId) : null
      if (known) {
        send(connId, { type: 'input_receipt', receipt: known })
        return
      }
      const reject = (reason: string) => {
        if (message.inputId) send(connId, { type: 'input_receipt', receipt: { inputId: message.inputId, sessionGuid, state: 'failed', message: reason } })
        else send(connId, { type: 'error', message: reason })
      }

      const session = getKnownSession(message.sessionGuid)
      if (!session) {
        reject(`Unknown session ${message.sessionGuid}`)
        return
      }

      if (isConfiguring(session.sessionGuid)) {
        reject('Session is being configured; retry input after configuration completes')
        return
      }
      const inputId = message.inputId || createId()
      const target = getOwnerConnection(session)
      const shouldQueueVisibly = !target || session.busy

      if (shouldQueueVisibly) {
        addQueuedInput(session, {
          inputId,
          text,
          timestamp: Date.now(),
        })
      }

      if (target) {
        receipts.accept(inputId, session.sessionGuid, text)
        const sent = sendInput(session, target, { inputId, text })
        if (!sent) {
          if (shouldQueueVisibly) removeQueuedInput(session, inputId)
          receipts.settle(inputId, 'failed', 'Failed to deliver input to active runner')
          if (!message.inputId) reject('Failed to deliver input to active runner')
        }
        return
      }

      session.pendingInputs.push({ inputId, text })
      const started = ensureBackgroundSession(session)
      if (!started) {
        session.pendingInputs.pop()
        if (shouldQueueVisibly) removeQueuedInput(session, inputId)
        reject('This session cannot be started in background right now')
        return
      }
      receipts.accept(inputId, session.sessionGuid, text)

      send(connId, {
        type: 'notice',
        level: 'info',
        message: `Starting background runner for ${formatSessionLabel(session)}`,
      })
      return
    }
  }

  async function handleHostMessage(connId: string, message: ClientMessage): Promise<void> {
    const client = clients.get(connId)
    if (!client || client.role !== 'host-supervisor') return
    if (hosts.get(client.hostId)?.conn !== connId) return

    if (message.type === 'control_response') {
      control.response(connId, message)
      return
    }
    if (message.type === 'host_sessions') {
      const rawSessions = Array.isArray(message.sessions) ? message.sessions : []
      const filtered: CatalogSession[] = []
      const seen = new Set<string>()
      for (const entry of rawSessions) {
        if (filtered.length >= MAX_HOST_CATALOG_SESSIONS) break
        const normalized = normalizeCatalogSession(entry)
        if (!normalized.sessionGuid || seen.has(normalized.sessionGuid)) continue
        const existingSession = sessions.get(normalized.sessionGuid)
        if (existingSession?.hostId && existingSession.hostId !== client.hostId) continue
        const existingCatalog = findCatalogSession(normalized.sessionGuid)
        if (existingCatalog && existingCatalog.hostId !== client.hostId && hosts.has(existingCatalog.hostId)) continue
        seen.add(normalized.sessionGuid)
        filtered.push(normalized)
      }
      hostCatalogs.set(client.hostId, {
        hostId: client.hostId,
        updatedAt: Date.now(),
        sessions: filtered,
      })
      broadcastOverview()
      return
    }

    if (message.type === 'session_snapshot_data') {
      mergeLoadedSessionSnapshot(client.hostId, normalizeSnapshot(message.session))
      return
    }

    if (message.type === 'session_snapshot_error') {
      if (getKnownSession(message.sessionGuid)?.hostId !== client.hostId) return
      clearPendingSessionSnapshotLoad(message.sessionGuid || null)
      sendToAttached(message.sessionGuid || null, {
        type: 'notice',
        level: 'error',
        message: message.message || 'Failed to load session history',
      })
      return
    }

    if (message.type === 'runner_status') {
      const isFailureOrExit = ['error', 'exited'].includes(message.status || '')
      if (message.requestId && isFailureOrExit) control.launchError(connId, message.requestId)
      if (message.sessionGuid) {
        const known = getKnownSession(message.sessionGuid)
        if (known?.hostId && known.hostId !== client.hostId) return
        const session = known || getOrCreateSession(message.sessionGuid)
        session.hostId = client.hostId
        session.runnerStatus = message.status || null
        session.updatedAt = Date.now()
        if (isFailureOrExit && !getOwnerConnection(session)) {
          clearPendingInputs(session)
        }
      }

      broadcastOverview()
      const notice: NoticeMessage = {
        type: 'notice',
        level: message.status === 'error' ? 'error' : 'info',
        message: formatRunnerStatus(message),
      }
      // Without a session there is no viewer to pick, so a failed launch still has to reach everyone.
      if (message.sessionGuid) sendToAttached(message.sessionGuid, notice)
      else broadcastNotice(notice)
    }
  }

  function handleRunnerMessage(
    connId: string,
    message: ClientMessage,
    client: Extract<ClientState, { role: 'interactive' | 'background' }>,
  ): void {
    const session = sessions.get(client.sessionGuid)
    if (!session) return

    if (message.type === 'runner_status') {
      // A launcher cannot mutate another session or publish arbitrary launch status. Only its correlated
      // errors affect pending launches; success still requires the authenticated child runner's hello.
      if (runnerCapabilities.get(connId)?.has('launch_new_v1') && message.requestId && ['error', 'exited'].includes(message.status || '')) {
        control.launchError(connId, message.requestId)
      }
      return
    }
    if (message.type === 'control_response') {
      control.response(connId, message)
      return
    }
    if (message.type === 'session_response') {
      if (message.sessionGuid !== client.sessionGuid) return
      handleSessionResponse(connId, message)
      return
    }

    if (message.type === 'released') {
      if (client.role === 'background' && session.backgroundConn === connId) {
        session.backgroundConn = null
        session.busy = false
        session.streamingText = null
        session.streamingThinkingText = null
        session.activeTools.clear()
        session.runnerStatus = 'released'
        const promotedWithHistory = promoteSessionOwner(session)
        control.ownerChanged(session.sessionGuid)
        failStaleRequestsForSession(session)
        closeConnection(connId, 1000, 'released')
        deliverPendingInputs(session)
        enforceInactiveHistoryBudget()
        broadcastOverview()
        if (promotedWithHistory) {
          sendToAttached(session.sessionGuid, {
            type: 'session_snapshot',
            session: buildSessionSnapshot(session.sessionGuid),
          })
        } else {
          notifySessionMeta(session.sessionGuid)
        }
      }
      return
    }

    if (message.type !== 'session_event') return
    if (getOwnerConnection(session) !== connId) return
    if (message.sessionGuid && message.sessionGuid !== client.sessionGuid) return

    receipts.runnerEvent(message.event)
    // Clean the event itself: it is also forwarded to browsers as is.
    if (message.event?.type === 'session_name') message.event.sessionName = cleanSessionName(message.event.sessionName)
    if (message.event?.type === 'input_status') {
      if (message.event.input.sessionGuid === session.sessionGuid) control.event(connId, message.event.input)
      return
    }
    applySessionEvent(session, message.event)
    sendToAttached(session.sessionGuid, {
      type: 'session_event',
      sessionGuid: session.sessionGuid,
      event: message.event,
    })

    if (
      [
        'message',
        'busy',
        'model',
        'configuration',
        'usage',
        'session_name',
        'queued_input_add',
        'queued_input_remove',
      ].includes(String(message.event?.type || ''))
    ) {
      broadcastOverview()
      notifySessionMeta(session.sessionGuid)
    }
  }

  function reconcileQueuedInputsFromHistory(session: SessionState, history: SanitizedMessage[]): void {
    if (!session.queuedInputs.length) return
    // A runner can deliver inputs while disconnected. Older mirrors also
    // queued by native entry ID, so reconcile both IDs, never prompt text.
    const delivered = new Set<string>()
    for (const row of history) {
      if (row.role !== 'user') continue
      if (row.entryId) delivered.add(row.entryId)
      if (row.remoteInputId) delivered.add(row.remoteInputId)
    }
    session.queuedInputs = session.queuedInputs.filter(input => !delivered.has(input.inputId))
  }

  function applyRunnerHelloState(session: SessionState, hostId: string, message: HelloRunnerMessage): boolean {
    session.configuration = message.configuration
    session.hostId = hostId || session.hostId
    session.hostname = message.hostname || session.hostname || hosts.get(hostId)?.hostname || null
    session.sessionFile = message.sessionFile || session.sessionFile
    session.sessionName = cleanSessionName(message.sessionName) || session.sessionName
    session.cwd = message.cwd || session.cwd
    session.preview =
      getSessionPreview({
        history: Array.isArray(message.history) ? message.history : [],
      }) || session.preview
    session.model = message.model || session.model
    session.contextWindowTokens =
      typeof message.contextWindowTokens === 'number' && Number.isFinite(message.contextWindowTokens)
        ? message.contextWindowTokens
        : session.contextWindowTokens
    session.contextTokens =
      typeof message.contextTokens === 'number' && Number.isFinite(message.contextTokens)
        ? message.contextTokens
        : session.contextTokens
    session.costUsd =
      typeof message.costUsd === 'number' && Number.isFinite(message.costUsd)
        ? message.costUsd
        : session.costUsd
    session.busy = !!message.busy
    const hasHistory = Array.isArray(message.history)
    if (hasHistory) {
      const limited = limitHistoryByBytes(message.history!, maxSessionHistoryBytes)
      session.historyTrimmed = wasTrimmed(limited) || message.historyPartial === true
      session.history = limited.history
      session.historyBytes = limited.bytes
      if (limited.dropped > 0) {
        log(`trimmed ${limited.dropped} history entries for ${session.sessionGuid}`)
      }
      reconcileQueuedInputsFromHistory(session, message.history!)
      receipts.reconcile(session.sessionGuid, message.history!)
    }
    session.streamingText =
      typeof message.streamingText === 'string' ? message.streamingText : null
    session.streamingThinkingText =
      typeof message.streamingThinkingText === 'string' ? message.streamingThinkingText : null
    session.runnerStatus = 'running'
    const historyTimestamp = newestMessageTimestamp(message.history || [])
    session.lastMessageAt = Math.max(session.lastMessageAt, historyTimestamp)
    session.updatedAt = Math.max(message.updatedAt || 0, session.lastMessageAt) || Date.now()
    clearFinishedTools(session)
    return hasHistory
  }

  function registerRunner(connId: string, message: HelloRunnerMessage, hostId: string): void {
    if (!message.sessionGuid) return
    const session = getOrCreateSession(message.sessionGuid)
    runnerCapabilities.set(connId, new Set(message.capabilities || []))
    if (!session.hostId && hostId) session.hostId = hostId
    if (!session.hostname) {
      session.hostname = message.hostname || hosts.get(hostId)?.hostname || null
    }

    let replacedConn: string | null = null
    let becameOwner = false

    if (message.role === 'interactive') {
      const previousInteractive = session.interactiveConn
      if (previousInteractive && previousInteractive !== connId) {
        replacedConn = previousInteractive
      }
      session.interactiveConn = connId
      if (session.backgroundConn && transport.isOpen(session.backgroundConn)) {
        session.pendingInteractiveConn = connId
        session.owner = 'background'
        pendingInteractiveHellos.set(session.sessionGuid, { connId, hostId, message })
        send(session.backgroundConn, { type: 'abort_and_release' })
      } else {
        session.pendingInteractiveConn = null
        pendingInteractiveHellos.delete(session.sessionGuid)
        session.owner = 'interactive'
        becameOwner = true
      }
    } else {
      const hasOpenInteractive =
        (session.interactiveConn && transport.isOpen(session.interactiveConn)) ||
        (session.pendingInteractiveConn && transport.isOpen(session.pendingInteractiveConn))
      if (hasOpenInteractive) {
        if (!session.backgroundConn || !transport.isOpen(session.backgroundConn)) {
          session.owner = 'interactive'
        }
        send(connId, { type: 'abort_and_release' })
      } else {
        const previousBackground = session.backgroundConn
        if (previousBackground && previousBackground !== connId) {
          replacedConn = previousBackground
        }
        session.backgroundConn = connId
        session.owner = 'background'
        becameOwner = true
      }
    }

    let refreshedHistory = false
    if (becameOwner) {
      refreshedHistory = applyRunnerHelloState(session, hostId, message)
      enforceInactiveHistoryBudget()
    }

    control.hello(connId, hostId, message)
    failStaleRequestsForSession(session)

    if (replacedConn && replacedConn !== connId) {
      closeConnection(replacedConn, 1000, 'replaced')
    }

    deliverPendingInputs(session)
    broadcastOverview()
    if (refreshedHistory) {
      sendToAttached(session.sessionGuid, { type: 'session_snapshot', session: buildSessionSnapshot(session.sessionGuid) })
    } else {
      notifySessionMeta(session.sessionGuid)
    }
  }

  function applySessionEvent(session: SessionState, event: SessionEvent | undefined): void {
    if (!event || typeof event !== 'object') return
    session.updatedAt = Date.now()

    switch (event.type) {
      case 'configuration':
        session.configuration = event.configuration
        session.model = event.configuration.modelId
        break
      case 'message':
        if (event.message) {
          session.lastMessageAt = Math.max(session.lastMessageAt, event.message.timestamp || 0)
          const fitted = fitMessageToByteBudget(event.message, maxSessionHistoryBytes)
          if (fitted) {
            session.history.push(fitted)
            session.historyBytes += serializedByteLength(fitted)
            trimSessionHistory(session, maxSessionHistoryBytes)
          }
        }
        if (event.message?.role === 'user' && event.message.remoteInputId) {
          removeQueuedInput(session, event.message.remoteInputId)
        }
        if (event.message?.role === 'assistant') {
          session.streamingText = null
          session.streamingThinkingText = null
        }
        break

      case 'assistant_stream_start':
        session.streamingText = ''
        session.streamingThinkingText = ''
        break

      case 'assistant_stream_update':
        session.streamingText = typeof event.text === 'string' ? event.text : ''
        session.streamingThinkingText =
          typeof event.thinkingText === 'string' ? event.thinkingText : ''
        break

      case 'assistant_stream_end':
        break

      case 'tool_start':
        if (event.toolCallId) {
          session.activeTools.set(event.toolCallId, {
            toolCallId: event.toolCallId,
            toolName: event.toolName || 'tool',
            args: event.args,
          })
        }
        break

      case 'tool_update':
        if (event.toolCallId) {
          const previous = session.activeTools.get(event.toolCallId)
          session.activeTools.set(event.toolCallId, {
            toolCallId: event.toolCallId,
            toolName: event.toolName || previous?.toolName || 'tool',
            args: event.args ?? previous?.args,
            text: typeof event.text === 'string' ? event.text : previous?.text,
            details: event.details ?? previous?.details,
          })
        }
        break

      case 'tool_end':
        if (event.toolCallId) session.activeTools.delete(event.toolCallId)
        break

      case 'busy':
        session.busy = !!event.busy
        if (!session.busy) {
          session.streamingText = null
          session.streamingThinkingText = null
          session.activeTools.clear()
        }
        break

      case 'model':
        session.model = event.modelId || null
        if (
          typeof event.contextWindowTokens === 'number' &&
          Number.isFinite(event.contextWindowTokens)
        ) {
          session.contextWindowTokens = event.contextWindowTokens
        }
        break

      case 'usage':
        if (typeof event.contextTokens === 'number' && Number.isFinite(event.contextTokens)) {
          session.contextTokens = event.contextTokens
        }
        if (typeof event.costUsd === 'number' && Number.isFinite(event.costUsd)) {
          session.costUsd = event.costUsd
        }
        break

      case 'session_name':
        session.sessionName = event.sessionName || null
        break

      case 'remote_input_failed':
        removeQueuedInput(session, event.inputId || null)
        break

      case 'queued_input_add':
        if (event.queuedInput?.inputId) {
          const existingIndex = session.queuedInputs.findIndex(
            (entry) => entry.inputId === event.queuedInput?.inputId,
          )
          if (existingIndex >= 0) session.queuedInputs[existingIndex] = event.queuedInput
          else session.queuedInputs.push(event.queuedInput)
        }
        break

      case 'queued_input_remove':
        if (event.inputId) {
          session.queuedInputs = session.queuedInputs.filter(
            (entry) => entry.inputId !== event.inputId,
          )
        } else {
          session.queuedInputs.shift()
        }
        break
    }
  }

  function promoteSessionOwner(session: SessionState): boolean {
    if (session.pendingInteractiveConn && transport.isOpen(session.pendingInteractiveConn)) {
      const promotedConn = session.pendingInteractiveConn
      session.interactiveConn = promotedConn
      session.pendingInteractiveConn = null
      session.owner = 'interactive'
      const pendingHello = pendingInteractiveHellos.get(session.sessionGuid)
      pendingInteractiveHellos.delete(session.sessionGuid)
      if (pendingHello && pendingHello.connId === promotedConn) {
        return applyRunnerHelloState(session, pendingHello.hostId, pendingHello.message)
      }
      return false
    }

    if (session.interactiveConn && transport.isOpen(session.interactiveConn)) {
      session.owner = 'interactive'
      return false
    }

    if (session.backgroundConn && transport.isOpen(session.backgroundConn)) {
      session.owner = 'background'
      return false
    }

    session.owner = null
    return false
  }

  function handleClose(connId: string): void {
    const client = clients.get(connId)
    clients.delete(connId)
    authContexts.delete(connId)

    if (!client) return

    if (client.role === 'web') {
      webClients.delete(connId)
      enforceInactiveHistoryBudget()
      return
    }

    if (client.role === 'host-supervisor') {
      const host = hosts.get(client.hostId)
      if (host?.conn !== connId) return
      // Before pruning, while viewers' sessions can still be matched to this host.
      notifyHostViewers(client.hostId, {
        type: 'notice',
        level: 'info',
        message: `Host disconnected: ${host.hostname || client.hostId}`,
      })
      hosts.delete(client.hostId)
      hostCatalogs.delete(client.hostId)
      for (const session of sessions.values()) {
        if (session.hostId !== client.hostId) continue
        if (!session.backgroundConn || !transport.isOpen(session.backgroundConn)) {
          session.runnerStatus = null
          clearPendingInputs(session)
        }
      }
      pruneInactiveSessionsForHost(client.hostId)
      broadcastOverview()
      return
    }

    const unconfirmed = receipts.runnerClosed(connId)
    const session = sessions.get(client.sessionGuid)
    if (!session) return
    // Otherwise a lost message would look queued, and block model changes, indefinitely.
    for (const inputId of unconfirmed) removeQueuedInput(session, inputId)
    const pendingHello = pendingInteractiveHellos.get(session.sessionGuid)
    if (pendingHello?.connId === connId) {
      pendingInteractiveHellos.delete(session.sessionGuid)
    }
    const isCurrentConnection =
      client.role === 'interactive'
        ? session.interactiveConn === connId || session.pendingInteractiveConn === connId
        : session.backgroundConn === connId
    if (!isCurrentConnection) return

    const previousOwner = session.owner
    const wasActiveOwner =
      (previousOwner === 'interactive' && session.interactiveConn === connId) ||
      (previousOwner === 'background' && session.backgroundConn === connId)

    if (client.role === 'interactive') {
      if (session.interactiveConn === connId) session.interactiveConn = null
      if (session.pendingInteractiveConn === connId) session.pendingInteractiveConn = null
    } else if (client.role === 'background') {
      if (session.backgroundConn === connId) session.backgroundConn = null
    }

    if (!session.interactiveConn && session.pendingInteractiveConn) {
      session.pendingInteractiveConn = null
    }

    if (wasActiveOwner) {
      session.busy = false
      session.streamingText = null
      session.streamingThinkingText = null
      session.activeTools.clear()
    }
    if (client.role === 'background') {
      session.runnerStatus = 'exited'
    } else if (wasActiveOwner) {
      session.runnerStatus = null
    }

    const promotedWithHistory = promoteSessionOwner(session)
    deliverPendingInputs(session)
    const removed = maybeRemoveSession(session)
    if (!removed) enforceInactiveHistoryBudget()
    broadcastOverview()
    if (!removed) {
      if (promotedWithHistory) {
        sendToAttached(session.sessionGuid, {
          type: 'session_snapshot',
          session: buildSessionSnapshot(session.sessionGuid),
        })
      } else {
        notifySessionMeta(session.sessionGuid)
      }
    }

    // Usually someone simply closed the session, so this is no error, and only matters to its viewers.
    if (wasActiveOwner && !session.owner) {
      sendToAttached(session.sessionGuid, {
        type: 'notice',
        level: 'info',
        message: `Session closed: ${formatSessionLabel(session)}`,
      })
    }
  }

  function getKnownSession(sessionGuid: string | null | undefined): SessionState | null {
    if (!sessionGuid) return null
    const existing = sessions.get(sessionGuid)
    if (existing) return existing

    const found = findCatalogSession(sessionGuid)
    if (!found) return null

    const session = createSessionState(sessionGuid)
    session.hostId = found.hostId
    session.hostname = hosts.get(found.hostId)?.hostname || session.hostname
    session.sessionFile = found.session.sessionFile || null
    session.sessionName = found.session.sessionName || null
    session.cwd = found.session.cwd || null
    session.preview = found.session.preview || null
    session.model = found.session.model || null
    session.busy = !!found.session.busy
    session.lastMessageAt = found.session.lastMessageAt
    session.updatedAt = found.session.updatedAt || Date.now()
    sessions.set(sessionGuid, session)
    return session
  }

  function getOrCreateSession(sessionGuid: string): SessionState {
    return sessions.get(sessionGuid) || createAndStoreSession(sessionGuid)
  }

  function createAndStoreSession(sessionGuid: string): SessionState {
    const session = createSessionState(sessionGuid)
    sessions.set(sessionGuid, session)
    return session
  }

  function createSessionState(sessionGuid: string): SessionState {
    return {
      sessionGuid,
      interactiveConn: null,
      backgroundConn: null,
      pendingInteractiveConn: null,
      owner: null,
      hostId: null,
      hostname: null,
      sessionFile: null,
      sessionName: null,
      cwd: null,
      model: null,
      contextWindowTokens: null,
      contextTokens: null,
      costUsd: null,
      preview: null,
      busy: false,
      history: [],
      historyBytes: 0,
      historyTrimmed: false,
      streamingText: null,
      streamingThinkingText: null,
      activeTools: new Map<string, ActiveTool>(),
      runnerStatus: null,
      pendingInputs: [],
      queuedInputs: [],
      lastMessageAt: 0,
      updatedAt: Date.now(),
    }
  }

  function buildEmptySessionSnapshot(sessionGuid: string | null): SessionSnapshot {
    return {
      sessionGuid: sessionGuid || null,
      owner: null,
      hostId: null,
      hostname: null,
      sessionFile: null,
      sessionName: null,
      cwd: null,
      model: null,
      contextWindowTokens: null,
      contextTokens: null,
      costUsd: null,
      busy: false,
      history: [],
      streamingText: null,
      streamingThinkingText: null,
      activeTools: [],
      queuedInputs: [],
    }
  }

  function buildSessionSnapshot(sessionGuid: string | null): SessionSnapshot {
    const session = getKnownSession(sessionGuid)
    if (!session) return buildEmptySessionSnapshot(sessionGuid)
    const owner = getOwnerConnection(session)

    return {
      sessionGuid: session.sessionGuid,
      owner: session.owner,
      hostId: session.hostId,
      hostname: session.hostname,
      sessionFile: session.sessionFile,
      sessionName: session.sessionName,
      cwd: session.cwd,
      model: session.model,
      contextWindowTokens: session.contextWindowTokens,
      contextTokens: session.contextTokens,
      costUsd: session.costUsd,
      busy: session.busy,
      history: session.history,
      ...(session.historyTrimmed ? { historyTrimmed: true } : {}),
      ...(session.historyTrimmed && owner && runnerCapabilities.get(owner)?.has('history_before_v1') ? { earlierHistory: true } : {}),
      ...(session.configuration ? { configuration: session.configuration } : {}),
      streamingText: session.streamingText,
      streamingThinkingText: session.streamingThinkingText,
      activeTools: Array.from(session.activeTools.values()),
      queuedInputs: session.queuedInputs,
    }
  }

  function hasConnectedSupervisor(hostId: string | null): boolean {
    if (!hostId) return false
    const host = hosts.get(hostId)
    return !!host?.conn && transport.isOpen(host.conn)
  }

  function maybeRemoveSession(session: SessionState | null | undefined): boolean {
    if (!session) return false
    if (session.owner) return false
    if (
      (session.interactiveConn && transport.isOpen(session.interactiveConn)) ||
      (session.backgroundConn && transport.isOpen(session.backgroundConn)) ||
      (session.pendingInteractiveConn && transport.isOpen(session.pendingInteractiveConn))
    ) {
      return false
    }
    if (hasConnectedSupervisor(session.hostId)) return false

    clearPendingSessionSnapshotLoad(session.sessionGuid)
    sessions.delete(session.sessionGuid)
    sendToAttached(session.sessionGuid, {
      type: 'session_snapshot',
      session: buildEmptySessionSnapshot(session.sessionGuid),
    })
    log(`pruned inactive session without supervisor: ${session.sessionGuid}`)
    return true
  }

  function pruneInactiveSessionsForHost(hostId: string | null): void {
    if (!hostId) return
    for (const session of Array.from(sessions.values())) {
      if (session.hostId !== hostId) continue
      maybeRemoveSession(session)
    }
  }

  function notifySessionMeta(sessionGuid: string): void {
    const session = sessions.get(sessionGuid)
    if (!session) return
    sendToAttached(sessionGuid, {
      type: 'session_meta',
      sessionGuid,
      owner: session.owner,
      hostId: session.hostId,
      hostname: session.hostname,
      sessionFile: session.sessionFile,
      sessionName: session.sessionName,
      cwd: session.cwd,
      model: session.model,
      contextWindowTokens: session.contextWindowTokens,
      contextTokens: session.contextTokens,
      costUsd: session.costUsd,
      busy: session.busy,
    })
  }

  async function requestSessionSnapshotFromHost(sessionGuid: string): Promise<boolean> {
    if (!sessionGuid) return false
    const session = getKnownSession(sessionGuid)
    if (!session || getOwnerConnection(session) || session.history.length > 0) return false
    if (pendingSessionSnapshotLoads.has(sessionGuid)) return true

    const found = findCatalogSession(sessionGuid)
    const hostId = session.hostId || found?.hostId || null
    const host = hostId ? hosts.get(hostId) : null
    if (!host?.conn || !transport.isOpen(host.conn)) return false

    const timeout = timers.setTimeout(() => {
      pendingSessionSnapshotLoads.delete(sessionGuid)
    }, 10000)
    pendingSessionSnapshotLoads.set(sessionGuid, timeout)

    send(host.conn, {
      type: 'read_session_snapshot',
      sessionGuid,
      sessionFile: session.sessionFile || found?.session?.sessionFile || null,
    })
    return true
  }

  function clearPendingSessionSnapshotLoad(sessionGuid: string | null | undefined): void {
    if (!sessionGuid) return
    const timeout = pendingSessionSnapshotLoads.get(sessionGuid)
    if (timeout) timers.clearTimeout(timeout)
    pendingSessionSnapshotLoads.delete(sessionGuid)
  }

  function mergeLoadedSessionSnapshot(
    hostId: string | null | undefined,
    snapshot: SnapshotData | null,
  ): void {
    const sessionGuid = snapshot?.sessionGuid
    if (!sessionGuid || !pendingSessionSnapshotLoads.has(sessionGuid)) return
    const session = getKnownSession(sessionGuid)
    if (!session || session.hostId !== hostId || getOwnerConnection(session)) return
    clearPendingSessionSnapshotLoad(sessionGuid)

    session.hostId = hostId || session.hostId
    session.sessionFile = snapshot.sessionFile || session.sessionFile
    session.sessionName = snapshot.sessionName || session.sessionName
    session.cwd = snapshot.cwd || session.cwd
    session.model = snapshot.model || session.model

    const loadedHistory = Array.isArray(snapshot.history) ? snapshot.history : []
    if (session.history.length === 0 || loadedHistory.length > session.history.length) {
      const limited = limitHistoryByBytes(loadedHistory, maxSessionHistoryBytes)
      session.historyTrimmed = wasTrimmed(limited)
      session.history = limited.history
      session.historyBytes = limited.bytes
      if (limited.dropped > 0) {
        log(`trimmed ${limited.dropped} snapshot history entries for ${sessionGuid}`)
      }
    }

    session.preview = getSessionPreview({ history: session.history }) || session.preview
    session.lastMessageAt = Math.max(session.lastMessageAt, newestMessageTimestamp(loadedHistory))
    session.updatedAt = Math.max(session.updatedAt || 0, snapshot.updatedAt || 0, Date.now())
    receipts.reconcile(sessionGuid, loadedHistory)
    enforceInactiveHistoryBudget()

    sendToAttached(sessionGuid, {
      type: 'session_snapshot',
      session: buildSessionSnapshot(sessionGuid),
    })
    broadcastOverview()
    notifySessionMeta(sessionGuid)
  }

  function sendToAttached(sessionGuid: string | null, payload: ServerMessage): void {
    for (const [connId, state] of webClients) {
      if (state.attachedSessionGuid === sessionGuid) send(connId, payload)
    }
  }

  /** Notices are toasts: show them only where they matter. The sidebar shows every state change anyway. */
  function notifyHostViewers(hostId: string, payload: NoticeMessage): void {
    for (const [connId, state] of webClients) {
      if (state.attachedSessionGuid && getKnownSession(state.attachedSessionGuid)?.hostId === hostId) send(connId, payload)
    }
  }

  function broadcastNotice(payload: NoticeMessage): void {
    for (const connId of webClients.keys()) {
      send(connId, payload)
    }
  }

  function broadcastWeb(payload: ServerMessage): void {
    for (const connId of webClients.keys()) {
      send(connId, payload)
    }
  }

  function sendOverview(connId: string): void {
    send(connId, {
      type: 'overview', capabilities: ['orchestration_v1', 'scoped_tokens_v1'],
      hosts: buildOverviewHosts(),
    })
  }

  function broadcastOverview(): void {
    const payload: ServerMessage = {
      type: 'overview', capabilities: ['orchestration_v1', 'scoped_tokens_v1'],
      hosts: buildOverviewHosts(),
    }
    for (const connId of webClients.keys()) {
      send(connId, payload)
    }
  }

  function buildOverviewHosts(): OverviewHost[] {
    const hostIds = new Set<string>([...hosts.keys(), ...hostCatalogs.keys()])
    for (const session of sessions.values()) {
      if (session.hostId) hostIds.add(session.hostId)
    }

    const list: OverviewHost[] = []
    for (const hostId of hostIds) {
      const host = hosts.get(hostId)
      const catalog = hostCatalogs.get(hostId)
      const merged = new Map<string, any>()

      for (const entry of catalog?.sessions || []) {
        merged.set(entry.sessionGuid, {
          sessionGuid: entry.sessionGuid,
          sessionFile: entry.sessionFile || null,
          sessionName: entry.sessionName || null,
          cwd: entry.cwd || null,
          preview: entry.preview || null,
          lastMessageAt: entry.lastMessageAt,
          updatedAt: entry.updatedAt || 0,
          owner: null,
          busy: false,
          model: null,
          contextWindowTokens: null,
          contextTokens: null,
          costUsd: null,
          runnerStatus: null,
          queuedInputCount: 0,
        })
      }

      for (const session of sessions.values()) {
        if (session.hostId !== hostId) continue
        const current =
          merged.get(session.sessionGuid) || {
            sessionGuid: session.sessionGuid,
          }
        merged.set(session.sessionGuid, {
          ...current,
          sessionGuid: session.sessionGuid,
          sessionFile: session.sessionFile || current.sessionFile || null,
          sessionName: session.sessionName || current.sessionName || null,
          cwd: session.cwd || current.cwd || null,
          preview: getSessionPreview(session) || session.preview || current.preview || null,
          lastMessageAt: Math.max(session.lastMessageAt, current.lastMessageAt || 0),
          updatedAt: Math.max(session.updatedAt || 0, current.updatedAt || 0),
          owner: session.owner,
          busy: session.busy,
          model: session.model,
          contextWindowTokens: session.contextWindowTokens,
          contextTokens: session.contextTokens,
          costUsd: session.costUsd,
          runnerStatus: session.runnerStatus || null,
          queuedInputCount: session.queuedInputs.length,
        })
      }

      const sessionsForHost = Array.from(merged.values()).sort(
        (a, b) => b.lastMessageAt - a.lastMessageAt || a.sessionGuid.localeCompare(b.sessionGuid),
      )
      const sessionHostname = Array.from(sessions.values()).find(
        (session) => session.hostId === hostId && session.hostname,
      )?.hostname
      list.push({
        hostId,
        hostname: host?.hostname || sessionHostname || hostId,
        platform: host?.platform || null,
        connected: !!host,
        canLaunch: selectLauncher(hostId, true) !== null,
        sessions: sessionsForHost,
      })
    }

    list.sort((a, b) => a.hostname.localeCompare(b.hostname))
    return list
  }

  function findCatalogSession(sessionGuid: string): FoundCatalogSession | null {
    for (const [hostId, catalog] of hostCatalogs) {
      for (const session of catalog.sessions || []) {
        if (session.sessionGuid === sessionGuid) {
          return { hostId, session }
        }
      }
    }
    return null
  }

  function getSessionPreview(session: { history: SanitizedMessage[] }): string | null {
    for (const message of session.history) {
      if (message.role === 'user' && message.text) return message.text
    }
    return null
  }

  function getOwnerConnection(session: SessionState | null): string | null {
    if (!session) return null
    if (session.owner === 'interactive' && session.interactiveConn && transport.isOpen(session.interactiveConn)) {
      return session.interactiveConn
    }
    if (session.owner === 'background' && session.backgroundConn && transport.isOpen(session.backgroundConn)) {
      return session.backgroundConn
    }
    return null
  }

  function isSessionAttached(sessionGuid: string): boolean {
    for (const state of webClients.values()) {
      if (state.attachedSessionGuid === sessionGuid) return true
    }
    return false
  }

  function enforceInactiveHistoryBudget(): void {
    let totalBytes = 0
    const evictable: SessionState[] = []
    for (const session of sessions.values()) {
      if (session.history.length === 0 || session.historyBytes <= 0) continue
      if (getOwnerConnection(session) || isSessionAttached(session.sessionGuid)) continue
      totalBytes += session.historyBytes
      evictable.push(session)
    }
    if (totalBytes <= maxTotalInactiveHistoryBytes) return
    evictable.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
    for (const session of evictable) {
      if (totalBytes <= maxTotalInactiveHistoryBytes) break
      totalBytes -= session.historyBytes
      session.history = []
      session.historyBytes = 0
    }
  }

  function clearPendingInputs(session: SessionState): void {
    if (session.pendingInputs.length === 0) return
    const pendingIds = session.pendingInputs.map((entry) => entry.inputId)
    session.pendingInputs = []
    for (const inputId of pendingIds) {
      removeQueuedInput(session, inputId)
      receipts.settle(inputId, 'failed', 'The agent did not start, so this message was not delivered.')
    }
  }

  function sendInput(session: SessionState, target: string, input: PendingInput): boolean {
    // Record first: a failing write closes the runner, which must find this input waiting on it.
    receipts.sent(input.inputId, target, session.lastMessageAt)
    return send(target, { type: 'input', text: input.text, inputId: input.inputId })
  }

  function deliverPendingInputs(session: SessionState): void {
    const target = getOwnerConnection(session)
    if (!target || session.pendingInputs.length === 0) return
    while (session.pendingInputs.length > 0) {
      const input = session.pendingInputs.shift()
      if (!input?.text) continue
      if (!sendInput(session, target, input)) {
        removeQueuedInput(session, input.inputId)
        receipts.settle(input.inputId, 'failed', 'Failed to deliver input to active runner')
        clearPendingInputs(session)
        return
      }
    }
  }

  function ensureBackgroundSession(
    session: SessionState,
    options: EnsureBackgroundOptions = {},
  ): boolean {
    const host = hosts.get(options.hostId || session.hostId || '')
    if (!host?.conn || !transport.isOpen(host.conn)) return false
    if (session.backgroundConn && transport.isOpen(session.backgroundConn)) return true
    if (session.runnerStatus === 'starting') return true

    session.runnerStatus = 'starting'
    session.updatedAt = Date.now()
    broadcastOverview()

    send(host.conn, {
      type: 'start_background_session',
      hostId: host.hostId,
      sessionGuid: session.sessionGuid,
      sessionFile: options.sessionFile || session.sessionFile || null,
      cwd: options.cwd || session.cwd || null,
      requestId: options.requestId || null,
      createNew: false,
    })

    sendToAttached(session.sessionGuid, {
      type: 'notice',
      level: 'info',
      message: `Starting background runner for ${formatSessionLabel(session)}`,
    })
    return true
  }

  function clearFinishedTools(session: SessionState): void {
    if (!(session.activeTools instanceof Map)) {
      session.activeTools = new Map<string, ActiveTool>()
    }
  }

  function newestMessageTimestamp(history: SanitizedMessage[]): number {
    return history.reduce((latest, message) => Math.max(latest, message.timestamp || 0), 0)
  }

  function formatSessionLabel(session: SessionState): string {
    return (
      session.sessionName ||
      getSessionPreview(session) ||
      session.preview ||
      session.sessionGuid.slice(0, 8)
    )
  }

  function addQueuedInput(session: SessionState, queuedInput: QueuedInput): void {
    if (!queuedInput?.inputId || !queuedInput.text) return
    session.queuedInputs.push(queuedInput)
    session.updatedAt = Date.now()
    sendToAttached(session.sessionGuid, {
      type: 'session_event',
      sessionGuid: session.sessionGuid,
      event: {
        type: 'queued_input_add',
        queuedInput,
      },
    })
    broadcastOverview()
  }

  function removeQueuedInput(session: SessionState, inputId: string | null = null): void {
    if (!Array.isArray(session.queuedInputs) || session.queuedInputs.length === 0) {
      return
    }

    const index = inputId
      ? session.queuedInputs.findIndex((entry) => entry.inputId === inputId)
      : 0
    if (index < 0) return

    const [queuedInput] = session.queuedInputs.splice(index, 1)
    session.updatedAt = Date.now()
    sendToAttached(session.sessionGuid, {
      type: 'session_event',
      sessionGuid: session.sessionGuid,
      event: {
        type: 'queued_input_remove',
        inputId: queuedInput?.inputId || inputId || null,
      },
    })
    broadcastOverview()
  }

  function createId(): string {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
    return `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }

  function formatRunnerStatus(message: {
    status?: string | null
    sessionGuid?: string | null
    error?: string | null
  }): string {
    if (message.status === 'starting') {
      return `Starting background runner${message.sessionGuid ? ` for ${message.sessionGuid}` : ''}`
    }
    if (message.status === 'already-running') {
      return `Background runner already active for ${message.sessionGuid}`
    }
    if (message.status === 'error') {
      return `Background runner error${message.sessionGuid ? ` for ${message.sessionGuid}` : ''}: ${message.error}`
    }
    if (message.status === 'exited') {
      return `Background runner exited${message.sessionGuid ? ` for ${message.sessionGuid}` : ''}`
    }
    if (message.status === 'released') {
      return `Background runner released${message.sessionGuid ? ` for ${message.sessionGuid}` : ''}`
    }
    return `Runner status${message.sessionGuid ? ` for ${message.sessionGuid}` : ''}: ${message.status}`
  }

  function normalizeCatalogSession(session: any): CatalogSession {
    return {
      sessionGuid: String(session?.sessionGuid || ''),
      sessionFile: session?.sessionFile || null,
      sessionName: cleanSessionName(session?.sessionName),
      cwd: session?.cwd || null,
      preview: session?.preview || null,
      lastMessageAt: session?.lastMessageAt || 0,
      updatedAt: typeof session?.updatedAt === 'number' ? session.updatedAt : 0,
      model: session?.model || null,
      busy: !!session?.busy,
    }
  }

  function normalizeSnapshot(snapshot: any): SnapshotData | null {
    if (!snapshot || typeof snapshot !== 'object') return null
    return {
      sessionGuid: String(snapshot.sessionGuid || ''),
      sessionFile: snapshot.sessionFile || null,
      sessionName: cleanSessionName(snapshot.sessionName),
      cwd: snapshot.cwd || null,
      model: snapshot.model || null,
      history: Array.isArray(snapshot.history) ? snapshot.history : [],
      updatedAt: typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : undefined,
    }
  }

  return {
    onConnect,
    onMessage,
    onClose,
  }
}

function serializedByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength
  } catch {
    return 0
  }
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const encoder = new TextEncoder()
  const bytes = encoder.encode(value)
  if (bytes.byteLength <= maxBytes) return value
  const decoder = new TextDecoder('utf-8', { fatal: false })
  return decoder.decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD+$/, '')
}

function fitMessageToByteBudget(
  message: SanitizedMessage,
  maxBytes: number,
): SanitizedMessage | null {
  if (serializedByteLength(message) <= maxBytes) return message

  const suffix = '\n…[truncated]'
  const buildCandidate = (text: string): SanitizedMessage => {
    const base = {
      ...(message.entryId !== undefined ? { entryId: message.entryId } : {}),
      ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
    }
    if (message.role === 'user') {
      return {
        ...base,
        role: 'user',
        text,
        ...(message.remoteInputId !== undefined ? { remoteInputId: message.remoteInputId } : {}),
      }
    }
    if (message.role === 'assistant') {
      return {
        ...base,
        role: 'assistant',
        text,
        ...(message.stopReason !== undefined ? { stopReason: message.stopReason } : {}),
      }
    }
    return {
      ...base,
      role: 'toolResult',
      toolName: message.toolName,
      isError: message.isError,
      ...(message.isNotification ? { isNotification: true } : {}),
      text,
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
    }
  }

  const overhead = serializedByteLength(buildCandidate(suffix))
  if (overhead <= maxBytes) {
    const budget = Math.max(0, maxBytes - overhead)
    let truncatedText = `${truncateUtf8ToBytes(message.text || '', budget)}${suffix}`
    let candidate = buildCandidate(truncatedText)
    while (serializedByteLength(candidate) > maxBytes && truncatedText.length > suffix.length) {
      const over = serializedByteLength(candidate) - maxBytes
      const nextLen = Math.max(0, truncatedText.length - suffix.length - Math.max(1, over))
      truncatedText = `${truncatedText.slice(0, nextLen)}${suffix}`
      candidate = buildCandidate(truncatedText)
    }
    if (serializedByteLength(candidate) <= maxBytes) return candidate
  }

  const minimal: SanitizedMessage =
    message.role === 'toolResult'
      ? { role: 'toolResult', toolName: message.toolName.slice(0, 32) || 'tool', isError: message.isError, text: '[truncated]' }
      : { role: message.role, text: '[truncated]' }
  return serializedByteLength(minimal) <= maxBytes ? minimal : null
}

function limitHistoryByBytes(
  history: SanitizedMessage[],
  maxBytes: number,
): { history: SanitizedMessage[]; bytes: number; dropped: number } {
  let bytes = 0
  let start = history.length

  while (start > 0) {
    const entryBytes = serializedByteLength(history[start - 1])
    if (bytes + entryBytes > maxBytes) break
    bytes += entryBytes
    start -= 1
  }

  if (start === history.length && history.length > 0) {
    const fitted = fitMessageToByteBudget(history[history.length - 1], maxBytes)
    if (fitted) {
      return {
        history: [fitted],
        bytes: serializedByteLength(fitted),
        dropped: history.length - 1,
      }
    }
  }

  return {
    history: history.slice(start),
    bytes,
    dropped: start,
  }
}

/** OMP starts some titles with a Nerd Font icon: a private-use character that browsers cannot draw. */
function cleanSessionName(name: string | null | undefined): string | null {
  return String(name || '').replace(/[\u{E000}-\u{F8FF}\u{F0000}-\u{10FFFD}]/gu, '').trim() || null
}

function wasTrimmed(limited: { bytes: number; dropped: number }): boolean {
  return limited.dropped > 0 || limited.bytes >= RUNNER_HISTORY_BYTES - RUNNER_HISTORY_MARGIN_BYTES
}

function trimSessionHistory(session: SessionState, maxBytes: number): void {
  while (session.history.length > 0 && session.historyBytes > maxBytes) {
    if (session.history.length === 1) {
      const fitted = fitMessageToByteBudget(session.history[0], maxBytes)
      if (fitted) {
        session.history[0] = fitted
        session.historyBytes = serializedByteLength(fitted)
        return
      }
    }
    const removed = session.history.shift()
    session.historyTrimmed = true
    session.historyBytes = Math.max(0, session.historyBytes - serializedByteLength(removed))
  }
}
