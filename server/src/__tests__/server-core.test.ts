import { describe, expect, it } from 'vitest'
import type { ConnectionAuth } from '../shared/auth.js'
import { createServerCore } from '../shared/server-core.js'
import type { ServerMessage } from '../shared/protocol.js'
import type { ServerConfig, Timers, Transport } from '../shared/types.js'

class FakeTransport implements Transport {
  readonly open = new Set<string>()
  readonly messages = new Map<string, ServerMessage[]>()
  readonly closes: Array<{ connId: string; code?: number; reason?: string }> = []

  connect(connId: string) {
    this.open.add(connId)
  }

  send(connId: string, payload: unknown): boolean {
    if (!this.open.has(connId)) return false
    const list = this.messages.get(connId) || []
    list.push(payload as ServerMessage)
    this.messages.set(connId, list)
    return true
  }

  close(connId: string, code?: number, reason?: string): void {
    this.closes.push({ connId, code, reason })
    this.open.delete(connId)
  }

  isOpen(connId: string): boolean {
    return this.open.has(connId)
  }

  drain(connId: string): ServerMessage[] {
    const list = this.messages.get(connId) || []
    this.messages.set(connId, [])
    return list
  }

  last(connId: string): ServerMessage | undefined {
    const list = this.messages.get(connId) || []
    return list[list.length - 1]
  }
}

class FakeTimers implements Timers {
  private nextId = 1
  readonly scheduled = new Map<number, () => void>()

  setTimeout(callback: () => void, _ms: number): unknown {
    const id = this.nextId
    this.nextId += 1
    this.scheduled.set(id, callback)
    return id
  }

  clearTimeout(handle: unknown): void {
    this.scheduled.delete(Number(handle))
  }

  run(handle: unknown): void {
    const id = Number(handle)
    const callback = this.scheduled.get(id)
    if (!callback) return
    this.scheduled.delete(id)
    callback()
  }

  runAll(): void {
    for (const id of Array.from(this.scheduled.keys())) {
      this.run(id)
    }
  }
}

function createTestServer(overrides: Partial<ServerConfig> = {}) {
  const transport = new FakeTransport()
  const timers = new FakeTimers()
  const config: ServerConfig = {
    serverToken: 'token',
    publicUrl: 'http://localhost:3457',
    publicServerUrl: 'ws://localhost:3457/ws',
    wsPath: '/ws',
    ...overrides,
  }
  const core = createServerCore(transport, timers, config)
  return { core, transport, timers }
}

function connect(
  transport: FakeTransport,
  core: ReturnType<typeof createServerCore>,
  connId: string,
  auth: ConnectionAuth = connId.startsWith('web')
    ? { kind: 'admin' }
    : { kind: 'machine', machineId: 'host-1' },
) {
  transport.connect(connId)
  core.onConnect(connId, 'test', auth)
}

async function send(core: ReturnType<typeof createServerCore>, connId: string, payload: unknown) {
  await core.onMessage(connId, JSON.stringify(payload))
}

describe('createServerCore', () => {
  it('reconciles delivered queue IDs and refreshes attached browsers on runner reconnect', async () => {
    const { core, transport } = createTestServer()
    const sessionGuid = 'session-1'
    const hello = { type: 'hello', role: 'interactive', sessionGuid, busy: true }
    connect(transport, core, 'interactive-1')
    await send(core, 'interactive-1', hello)
    connect(transport, core, 'web-1')
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    await send(core, 'web-1', { type: 'attach', sessionGuid })
    for (const inputId of ['sent', 'msg_toilet_pi_sent', 'still-pending']) {
      await send(core, 'interactive-1', { type: 'session_event', sessionGuid,
        event: { type: 'queued_input_add', queuedInput: { inputId, text: 'same text', timestamp: 1 } } })
    }
    transport.drain('web-1')
    const history = [{ role: 'user', entryId: 'msg_toilet_pi_sent', remoteInputId: 'sent', text: 'same text' }]
    connect(transport, core, 'interactive-2')
    await send(core, 'interactive-2', { ...hello, history })
    const snapshot = transport.drain('web-1').find(message => message.type === 'session_snapshot')
    expect(snapshot?.session?.history).toEqual(history)
    expect(snapshot?.session?.queuedInputs.map(input => input.inputId)).toEqual(['still-pending'])
  })
  it('ranks chats by message time, not snapshot loads, reconnects or status changes', async () => {
    const { core, transport } = createTestServer()
    for (const id of ['host', 'web', 'runner']) connect(transport, core, id)
    await send(core, 'host', { type: 'hello', role: 'host-supervisor', hostId: 'host-1' })
    await send(core, 'host', { type: 'host_sessions', hostId: 'host-1', sessions: [
      { sessionGuid: 'old', lastMessageAt: 10, updatedAt: 100 },
      { sessionGuid: 'recent', lastMessageAt: 20 },
      { sessionGuid: 'empty', updatedAt: 200 },
    ] })
    await send(core, 'web', { type: 'hello', role: 'web' })
    function ranks() {
      const overview = transport.drain('web').reverse().find(m => m.type === 'overview')
      return overview?.hosts[0].sessions.map(s => [s.sessionGuid, s.lastMessageAt])
    }
    const initial = [['recent', 20], ['old', 10], ['empty', 0]]
    expect(ranks()).toEqual(initial)
    await send(core, 'web', { type: 'attach', sessionGuid: 'old' })
    const message = { role: 'user', text: 'old prompt', timestamp: 10 }
    await send(core, 'host', { type: 'session_snapshot_data', session: { sessionGuid: 'old', history: [message], updatedAt: 100 } })
    expect(ranks()).toEqual(initial)
    await send(core, 'runner', { type: 'hello', role: 'interactive', hostId: 'host-1', sessionGuid: 'old', history: [message], updatedAt: 300 })
    await send(core, 'runner', { type: 'session_event', sessionGuid: 'old', event: { type: 'busy', busy: true } })
    expect(ranks()).toEqual(initial)
    await send(core, 'runner', { type: 'session_event', sessionGuid: 'old', event: { type: 'message', message: { role: 'assistant', text: 'reply', timestamp: 30 } } })
    expect(ranks()).toEqual([['old', 30], ['recent', 20], ['empty', 0]])
  })

  it('requires hello before other messages', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'web-1')

    await send(core, 'web-1', { type: 'attach', sessionGuid: 'session-1' })

    expect(transport.drain('web-1')).toEqual([
      { type: 'error', message: 'Send hello first' },
    ])
  })

  it('registers a web client and sends overview on hello', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'web-1')

    await send(core, 'web-1', { type: 'hello', role: 'web' })

    expect(transport.last('web-1')).toEqual({
      type: 'overview',
      capabilities: ['orchestration_v1', 'scoped_tokens_v1'],
      hosts: [],
    })
  })

  it('rejects malformed messages without changing session state', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'web-1')
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    transport.drain('web-1')

    await send(core, 'web-1', {
      type: 'input',
      sessionGuid: 'session-1',
      text: { unexpected: true },
    })

    expect(transport.drain('web-1')).toEqual([
      {
        type: 'error',
        message: 'Invalid message: input requires string sessionGuid and text fields',
      },
    ])
  })

  it('rejects malformed nested session events', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'interactive-1')
    await send(core, 'interactive-1', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 'session-1',
      history: [],
      busy: false,
    })

    await send(core, 'interactive-1', {
      type: 'session_event',
      sessionGuid: 'session-1',
      event: { type: 'busy', busy: 'yes' },
    })

    expect(transport.last('interactive-1')).toEqual({
      type: 'error',
      message: 'Invalid message: session_event contains an invalid session event',
    })
  })

  it('keeps recent history within the configured byte budget', async () => {
    const { core, transport } = createTestServer({ maxSessionHistoryBytes: 150 })
    connect(transport, core, 'interactive-1')
    connect(transport, core, 'web-1')

    const recent = { role: 'user', text: 'c'.repeat(80) }
    await send(core, 'interactive-1', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 'session-1',
      history: [
        { role: 'user', text: 'a'.repeat(80) },
        { role: 'assistant', text: 'b'.repeat(80) },
        recent,
      ],
      busy: false,
    })
    const latest = { role: 'assistant', text: 'd'.repeat(80) }
    await send(core, 'interactive-1', {
      type: 'session_event',
      sessionGuid: 'session-1',
      event: { type: 'message', message: latest },
    })
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    await send(core, 'web-1', { type: 'attach', sessionGuid: 'session-1' })

    expect(transport.last('web-1')).toEqual(
      expect.objectContaining({
        type: 'session_snapshot',
        session: expect.objectContaining({ history: [latest] }),
      }),
    )
  })

  it('ignores the stale close after replacing a duplicate runner', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'web-1')
    connect(transport, core, 'interactive-1')
    connect(transport, core, 'interactive-2')
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    await send(core, 'interactive-1', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 'session-1',
      history: [],
      busy: false,
    })
    transport.drain('web-1')

    await send(core, 'interactive-2', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 'session-1',
      history: [],
      busy: false,
    })
    expect(transport.closes).toContainEqual({
      connId: 'interactive-1',
      code: 1000,
      reason: 'replaced',
    })
    transport.drain('web-1')

    core.onClose('interactive-1')

    expect(transport.drain('web-1')).toEqual([])
  })

  it('safely replaces a duplicate host supervisor', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'host-old')
    await send(core, 'host-old', {
      type: 'hello',
      role: 'host-supervisor',
      hostId: 'claimed-host',
      hostname: 'old-hostname',
    })
    await send(core, 'host-old', {
      type: 'host_sessions',
      hostId: 'claimed-host',
      sessions: [{ sessionGuid: 'session-1', updatedAt: 1 }],
    })

    connect(transport, core, 'host-new')
    await send(core, 'host-new', {
      type: 'hello',
      role: 'host-supervisor',
      hostId: 'claimed-host',
      hostname: 'new-hostname',
    })

    expect(transport.closes).toContainEqual({
      connId: 'host-old',
      code: 1000,
      reason: 'replaced',
    })

    core.onClose('host-old')
    connect(transport, core, 'web-1', { kind: 'admin' })
    await send(core, 'web-1', { type: 'hello', role: 'web' })

    expect(transport.last('web-1')).toEqual({
      type: 'overview',
      capabilities: ['orchestration_v1', 'scoped_tokens_v1'],
      hosts: [
        expect.objectContaining({
          hostId: 'host-1',
          hostname: 'new-hostname',
          connected: true,
          sessions: [expect.objectContaining({ sessionGuid: 'session-1' })],
        }),
      ],
    })
  })

  it('lets interactive take ownership over background', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'background-1')
    connect(transport, core, 'interactive-1')

    await send(core, 'background-1', {
      type: 'hello',
      role: 'background',
      hostId: 'host-1',
      sessionGuid: 'session-1',
      history: [],
      busy: false,
    })
    await send(core, 'interactive-1', {
      type: 'hello',
      role: 'interactive',
      hostId: 'host-1',
      sessionGuid: 'session-1',
      history: [],
      busy: false,
    })

    expect(transport.last('background-1')).toEqual({
      type: 'abort_and_release',
    })
  })

  it('queues input for inactive sessions and delivers it when a background runner connects', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'host-conn')
    connect(transport, core, 'web-1')

    await send(core, 'host-conn', {
      type: 'hello',
      role: 'host-supervisor',
      hostId: 'host-1',
      hostname: 'host-1',
    })
    await send(core, 'host-conn', {
      type: 'host_sessions',
      hostId: 'host-1',
      sessions: [
        {
          sessionGuid: 'session-1',
          sessionFile: '/tmp/session-1.jsonl',
          cwd: '/tmp',
          updatedAt: 1,
        },
      ],
    })
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    await send(core, 'web-1', { type: 'attach', sessionGuid: 'session-1' })
    transport.drain('host-conn')
    transport.drain('web-1')

    await send(core, 'web-1', {
      type: 'input',
      sessionGuid: 'session-1',
      text: 'hello from web',
    })

    expect(transport.messages.get('host-conn')).toContainEqual({
      type: 'start_background_session',
      hostId: 'host-1',
      sessionGuid: 'session-1',
      sessionFile: '/tmp/session-1.jsonl',
      cwd: '/tmp',
      requestId: null,
      createNew: false,
    })

    connect(transport, core, 'background-1')
    await send(core, 'background-1', {
      type: 'hello',
      role: 'background',
      hostId: 'host-1',
      sessionGuid: 'session-1',
      history: [],
      busy: false,
    })

    expect(transport.messages.get('background-1')).toContainEqual(
      expect.objectContaining({ type: 'input', text: 'hello from web' }),
    )
  })

  it('requests session snapshots from the host when a web client attaches', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'host-conn')
    connect(transport, core, 'web-1')

    await send(core, 'host-conn', {
      type: 'hello',
      role: 'host-supervisor',
      hostId: 'host-1',
      hostname: 'host-1',
    })
    await send(core, 'host-conn', {
      type: 'host_sessions',
      hostId: 'host-1',
      sessions: [
        {
          sessionGuid: 'session-1',
          sessionFile: '/tmp/session-1.jsonl',
          updatedAt: 1,
        },
      ],
    })
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    transport.drain('host-conn')
    transport.drain('web-1')

    await send(core, 'web-1', { type: 'attach', sessionGuid: 'session-1' })

    expect(transport.messages.get('host-conn')).toContainEqual({
      type: 'read_session_snapshot',
      sessionGuid: 'session-1',
      sessionFile: '/tmp/session-1.jsonl',
    })
  })

  it('prunes unattached sessions when the host disconnects', async () => {
    const { core, transport } = createTestServer()
    connect(transport, core, 'host-conn')
    connect(transport, core, 'web-1')

    await send(core, 'host-conn', {
      type: 'hello',
      role: 'host-supervisor',
      hostId: 'host-1',
      hostname: 'host-1',
    })
    await send(core, 'host-conn', {
      type: 'host_sessions',
      hostId: 'host-1',
      sessions: [
        {
          sessionGuid: 'session-1',
          sessionFile: '/tmp/session-1.jsonl',
          updatedAt: 1,
        },
      ],
    })
    await send(core, 'web-1', { type: 'hello', role: 'web' })
    await send(core, 'web-1', { type: 'attach', sessionGuid: 'session-1' })
    transport.drain('web-1')

    transport.close('host-conn')
    core.onClose('host-conn')

    expect(transport.messages.get('web-1')).toContainEqual({
      type: 'session_snapshot',
      session: {
        sessionGuid: 'session-1',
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
      },
    })
  })
})
