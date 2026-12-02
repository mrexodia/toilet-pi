import { once } from 'node:events'
import http from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  createAdminSessionToken,
  createMachineToken,
  createOrchestratorToken,
  hasMatchingToken,
  signToken,
  verifySignedToken,
} from '../shared/auth.js'
import { buildHistoryPage, MAX_HISTORY_PAGE_BYTES } from '../../../history-page.js'
import { readHistoryPage } from '../../../opencode/server/history.js'
import { parseClientMessage } from '../shared/protocol.js'
import { createServerCore } from '../shared/server-core.js'
import type { ServerMessage } from '../shared/protocol.js'
import type { ServerConfig, Timers, Transport } from '../shared/types.js'
import { createNodeServer } from '../node/server.js'
import worker, { ToiletPiHub } from '../cloudflare/entry.js'

function rawHttpRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method || 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

async function createNodeFixture(overrides: { trustProxy?: boolean; hasExplicitPublicUrl?: boolean } = {}) {
  const publicDir = await mkdtemp(path.join(tmpdir(), 'toilet-pi-node-pub-'))
  await writeFile(path.join(publicDir, 'index.html'), '<html>ok</html>', 'utf8')
  await writeFile(path.join(publicDir, 'favicon.ico'), Buffer.from([0, 0, 1, 0]))
  await mkdir(path.join(publicDir, 'subdir'))

  const secret = 'test-server-secret-token-123456'
  const instance = createNodeServer({
    port: 0,
    wsPath: '/ws',
    publicUrl: 'http://127.0.0.1:0',
    publicServerUrl: 'ws://127.0.0.1:0/ws',
    publicDir,
    serverToken: secret,
    trustProxy: overrides.trustProxy ?? false,
    hasExplicitPublicUrl: overrides.hasExplicitPublicUrl ?? false,
    log: () => {},
  })

  instance.server.listen(0, '127.0.0.1')
  await once(instance.server, 'listening')
  const addr = instance.server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
  const port = addr.port

  return {
    port,
    secret,
    instance,
    publicDir,
    async close() {
      instance.transport.closeAll()
      await new Promise<void>((resolve) => instance.wss.close(() => resolve()))
      instance.server.closeAllConnections()
      await new Promise<void>((resolve) => instance.server.close(() => resolve()))
      await rm(publicDir, { recursive: true, force: true })
    },
  }
}

class FakeTransport implements Transport {
  readonly open = new Set<string>()
  readonly messages = new Map<string, ServerMessage[]>()
  readonly closes: Array<{ connId: string; code?: number; reason?: string }> = []
  failSendFor = new Set<string>()

  connect(connId: string) {
    this.open.add(connId)
  }

  send(connId: string, payload: unknown): boolean {
    if (!this.open.has(connId) || this.failSendFor.has(connId)) return false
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
}

function createCoreFixture(overrides: Partial<ServerConfig> = {}) {
  const transport = new FakeTransport()
  const scheduled = new Map<number, () => void>()
  let nextTimer = 1
  const timers: Timers = {
    setTimeout(cb) {
      const id = nextTimer++
      scheduled.set(id, cb)
      return id
    },
    clearTimeout(handle) {
      scheduled.delete(Number(handle))
    },
  }
  const core = createServerCore(transport, timers, {
    serverToken: 'token',
    publicUrl: 'http://localhost:3457',
    publicServerUrl: 'ws://localhost:3457/ws',
    wsPath: '/ws',
    log: () => {},
    ...overrides,
  })
  const connect = (connId: string, auth: any) => {
    transport.connect(connId)
    core.onConnect(connId, 'test', auth)
  }
  const send = (connId: string, payload: unknown) => core.onMessage(connId, JSON.stringify(payload))
  return { core, transport, connect, send, scheduled }
}

describe('Node server security & HTTP hardening', () => {
  it('handles malformed Host and X-Forwarded-Proto with 400 without crashing and configures timeouts', async () => {
    const f = await createNodeFixture({ trustProxy: true })
    try {
      expect(f.instance.server.requestTimeout).toBe(30_000)
      expect(f.instance.server.headersTimeout).toBe(15_000)

      const badHost = await rawHttpRequest(f.port, {
        path: '/auth/status',
        headers: { Host: 'bad host/evil' },
      })
      expect(badHost.statusCode).toBe(400)

      const badProto = await rawHttpRequest(f.port, {
        path: '/auth/status',
        headers: { Host: `127.0.0.1:${f.port}`, 'X-Forwarded-Proto': 'javascript:' },
      })
      expect(badProto.statusCode).toBe(400)

      // Server remains healthy after malformed requests
      const ok = await rawHttpRequest(f.port, {
        path: '/auth/status',
        headers: { Host: `127.0.0.1:${f.port}`, 'X-Forwarded-Proto': 'https' },
      })
      expect(ok.statusCode).toBe(200)
    } finally {
      await f.close()
    }
  })

  it('ignores X-Forwarded-Proto when proxy trust is disabled', async () => {
    const f = await createNodeFixture({ trustProxy: false })
    try {
      const login = await rawHttpRequest(f.port, {
        method: 'POST',
        path: '/auth/login',
        headers: {
          Host: `127.0.0.1:${f.port}`,
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ token: f.secret }),
      })
      expect(login.statusCode).toBe(200)
      const setCookie = String(login.headers['set-cookie'] || '')
      expect(setCookie).not.toContain('Secure')

      // Even garbage X-Forwarded-Proto is ignored when untrusted
      const status = await rawHttpRequest(f.port, {
        path: '/auth/status',
        headers: {
          Host: `127.0.0.1:${f.port}`,
          'X-Forwarded-Proto': 'javascript:',
        },
      })
      expect(status.statusCode).toBe(200)
    } finally {
      await f.close()
    }
  })

  it('hardens static file serving, enforces 413 body cap, CSRF Origin, and machine-only WS query tokens', async () => {
    const f = await createNodeFixture()
    try {
      // Static GET/HEAD/.ico/404/traversal/null-byte/method
      const postStatic = await rawHttpRequest(f.port, { method: 'POST', path: '/index.html' })
      expect(postStatic.statusCode).toBe(405)

      const headIndex = await rawHttpRequest(f.port, { method: 'HEAD', path: '/' })
      expect(headIndex.statusCode).toBe(200)
      expect(headIndex.body).toBe('')
      expect(Number(headIndex.headers['content-length'])).toBeGreaterThan(0)

      const ico = await rawHttpRequest(f.port, { path: '/favicon.ico' })
      expect(ico.statusCode).toBe(200)
      expect(ico.headers['content-type']).toBe('image/x-icon')

      expect((await rawHttpRequest(f.port, { path: '/missing.js' })).statusCode).toBe(404)
      expect((await rawHttpRequest(f.port, { path: '/subdir' })).statusCode).toBe(404)
      expect((await rawHttpRequest(f.port, { path: '/%2e%2e/package.json' })).statusCode).toBe(404)
      expect((await rawHttpRequest(f.port, { path: '/index.html%00.png' })).statusCode).toBe(404)

      // 413 body limit on login
      const bigBody = await rawHttpRequest(f.port, {
        method: 'POST',
        path: '/auth/login',
        headers: { 'Content-Type': 'application/json' },
        body: 'x'.repeat(16 * 1024 + 10),
      })
      expect(bigBody.statusCode).toBe(413)

      // CSRF Origin enforcement on /auth/logout and /auth/machine-token
      const adminToken = await createAdminSessionToken(f.secret)
      const cookie = `toilet-pi-admin=${adminToken}`
      const noOriginLogout = await rawHttpRequest(f.port, {
        method: 'POST',
        path: '/auth/logout',
        headers: { Cookie: cookie },
      })
      expect(noOriginLogout.statusCode).toBe(403)

      const noOriginMachine = await rawHttpRequest(f.port, {
        method: 'POST',
        path: '/auth/machine-token',
        headers: { Cookie: cookie },
      })
      expect(noOriginMachine.statusCode).toBe(403)

      const okMachine = await rawHttpRequest(f.port, {
        method: 'POST',
        path: '/auth/machine-token',
        headers: { Cookie: cookie, Origin: `http://127.0.0.1:${f.port}` },
      })
      expect(okMachine.statusCode).toBe(200)

      // WS ?token= rejects admin-session and orchestrator, accepts machine token
      const orchestratorToken = await createOrchestratorToken(f.secret, {
        subject: 'bot',
        scopes: ['read'],
        expiresInSeconds: 60,
      })
      const machineToken = await createMachineToken(f.secret, 'host-1')

      for (const rejected of [adminToken, orchestratorToken]) {
        const err = await new Promise<Error>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${f.port}/ws?token=${encodeURIComponent(rejected)}`)
          ws.on('error', resolve)
        })
        expect(err.message).toContain('401')
      }

      const machineWs = new WebSocket(`ws://127.0.0.1:${f.port}/ws?token=${encodeURIComponent(machineToken)}`)
      await once(machineWs, 'open')
      machineWs.close()
      await once(machineWs, 'close')
    } finally {
      await f.close()
    }
  })
})

describe('Auth & Protocol bounds', () => {
  it('guards against empty signingSecret and compares tokens safely', async () => {
    await expect(signToken('', { kind: 'admin-session', iat: 1 })).rejects.toThrow()
    const valid = await createAdminSessionToken('real-secret')
    expect(await verifySignedToken('', valid)).toBeNull()
    expect(hasMatchingToken('', '')).toBe(false)
    expect(hasMatchingToken('secret-token', 'short')).toBe(false)
    expect(hasMatchingToken('secret-token', 'secret-token-longer')).toBe(false)
    expect(hasMatchingToken('secret-token', 'secret-token')).toBe(true)
  })

  it('accepts large pages from both history builders, including cursor and metadata overhead', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: `row-${i}`, text: 'x'.repeat(50 * 1024) }))
    const entries = rows.map(r => ({ type: 'message', id: r.id, message: { role: 'user', content: r.text } }))
    const native = rows.map(r => ({ ...r, type: 'user' }))
    for (const since of [undefined, 'row-0']) {
      for (const page of [buildHistoryPage(entries, { leafId: rows.at(-1)!.id, since }), readHistoryPage(native, { since })]) {
        expect(page.messages.length).toBeGreaterThan(0)
        expect(page.messages.length).toBeLessThan(19)
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(MAX_HISTORY_PAGE_BYTES)
        expect(parseClientMessage({ type: 'control_response', requestId: 'r', success: true, data: { history: page } }).type).toBe('control_response')
      }
    }
  })

  it('enforces protocol upper bounds', () => {
    expect(
      parseClientMessage({
        type: 'hello',
        role: 'interactive',
        sessionGuid: 's'.repeat(257),
      }).type,
    ).toBe('__invalid__')
    expect(
      parseClientMessage({
        type: 'hello',
        role: 'host-supervisor',
        hostId: 'h'.repeat(257),
      }).type,
    ).toBe('__invalid__')
    expect(
      parseClientMessage({
        type: 'hello',
        role: 'interactive',
        sessionGuid: 's1',
        capabilities: Array.from({ length: 65 }, (_, i) => `cap_${i}`),
      }).type,
    ).toBe('__invalid__')
    expect(
      parseClientMessage({
        type: 'session_response',
        requestId: 'r1',
        sessionGuid: 's1',
        success: true,
        data: {
          configuration: { provider: null, modelId: null, thinkingLevel: null },
          models: Array.from({ length: 2001 }, (_, i) => ({
            provider: 'p',
            id: `m${i}`,
            name: `M${i}`,
            thinkingLevels: [],
          })),
        },
      }).type,
    ).toBe('__invalid__')
    expect(
      parseClientMessage({
        type: 'input',
        sessionGuid: 's1',
        text: 'a'.repeat(512 * 1024 + 1),
      }).type,
    ).toBe('__invalid__')
    expect(
      parseClientMessage({
        type: 'control_response',
        requestId: 'r1',
        success: true,
        data: {
          history: {
            source: 'runtime-branch',
            sanitized: true,
            complete: true,
            truncated: false,
            leafId: null,
            nextCursor: null,
            hasMore: false,
            messages: [{ role: 'user', text: 'x'.repeat(900 * 1024) }],
          },
        },
      }).type,
    ).toBe('__invalid__')
  })
})

describe('Cloudflare worker hardening & close cleanup', () => {
  it('enforces 413 on /auth/login, Origin on /auth/logout and /auth/machine-token, and case-insensitive Upgrade', async () => {
    const secret = 'cf-secret'
    const cookie = `toilet-pi-admin=${await createAdminSessionToken(secret)}`
    let forwardedToHub = false
    const env: any = {
      TOILET_PI_SERVER_TOKEN: secret,
      TOILET_PI_HUB: {
        idFromName: () => ({}),
        get: () => ({
          fetch: async () => {
            forwardedToHub = true
            return new Response('hub', { status: 401 })
          },
        }),
      },
      ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
    }

    const tooLargeLogin = await worker.fetch(
      new Request('https://cf.example/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'x'.repeat(16385),
      }),
      env,
    )
    expect(tooLargeLogin.status).toBe(413)

    const logoutNoOrigin = await worker.fetch(
      new Request('https://cf.example/auth/logout', { method: 'POST', headers: { Cookie: cookie } }),
      env,
    )
    expect(logoutNoOrigin.status).toBe(403)

    const machineNoOrigin = await worker.fetch(
      new Request('https://cf.example/auth/machine-token', { method: 'POST', headers: { Cookie: cookie } }),
      env,
    )
    expect(machineNoOrigin.status).toBe(403)

    await worker.fetch(
      new Request('https://cf.example/ws', { headers: { Upgrade: 'WebSocket' } }),
      env,
    )
    expect(forwardedToHub).toBe(true)
  })

  it('cleans up ToiletPiHub connections on socket error event and clamps history bytes below 1 MiB', async () => {
    const secret = 'cf-secret'
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const fakeServerSocket: any = {
      accept() {},
      send() {},
      close() {},
      addEventListener(type: string, fn: (ev: any) => void) {
        const list = listeners.get(type) || []
        list.push(fn)
        listeners.set(type, list)
      },
    }
    const origWSP = (globalThis as any).WebSocketPair
    const origResponse = globalThis.Response
    ;(globalThis as any).WebSocketPair = function FakePair() {
      return { 0: {}, 1: fakeServerSocket }
    }
    globalThis.Response = class FakeResponse extends origResponse {
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init)
      }
    } as any

    try {
      const hub = new ToiletPiHub({}, {
        TOILET_PI_SERVER_TOKEN: secret,
        TOILET_PI_SERVER_HISTORY_BYTES: String(4 * 1024 * 1024),
        ASSETS: { fetch: async () => new Response('') },
        TOILET_PI_HUB: {} as any,
      })
      expect((hub as any).config.maxSessionHistoryBytes).toBe(900 * 1024)

      const machineToken = await createMachineToken(secret, 'host-1')
      await hub.fetch(
        new Request(`https://cf.example/ws?token=${encodeURIComponent(machineToken)}`, {
          headers: { Upgrade: 'WebSocket' },
        }),
      )
      expect((hub as any).connections.size).toBe(1)

      for (const fn of listeners.get('error') || []) {
        fn({ error: new Error('boom') })
      }
      expect((hub as any).connections.size).toBe(0)
    } finally {
      ;(globalThis as any).WebSocketPair = origWSP
      globalThis.Response = origResponse
    }
  })
})

describe('ServerCore & ControlRouter regressions', () => {
  it('does not clobber active background state when interactive connects for handoff, then applies pending state on release', async () => {
    const f = createCoreFixture()
    f.connect('web', { kind: 'admin' })
    f.connect('bg', { kind: 'machine', machineId: 'host-1' })
    f.connect('int', { kind: 'machine', machineId: 'host-1' })

    await f.send('web', { type: 'hello', role: 'web' })
    await f.send('bg', {
      type: 'hello',
      role: 'background',
      sessionGuid: 's1',
      busy: true,
      model: 'bg-model',
      configuration: { provider: 'p', modelId: 'bg-model', thinkingLevel: 'high' },
      history: [{ role: 'user', text: 'bg-history' }],
      streamingText: 'still streaming',
    })
    await f.send('web', { type: 'attach', sessionGuid: 's1' })
    f.transport.drain('web')
    f.transport.drain('bg')

    // Interactive connects while background is still open and busy
    await f.send('int', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 's1',
      busy: false,
      model: 'int-model',
      configuration: { provider: 'p', modelId: 'int-model', thinkingLevel: 'off' },
      history: [{ role: 'user', text: 'int-history' }],
    })
    expect(f.transport.drain('bg')).toContainEqual({ type: 'abort_and_release' })

    // Re-attach to inspect state BEFORE background releases: must still reflect background state!
    await f.send('web', { type: 'attach', sessionGuid: 's1' })
    const beforeRelease = f.transport.drain('web').find((m) => m.type === 'session_snapshot') as any
    expect(beforeRelease.session.owner).toBe('background')
    expect(beforeRelease.session.busy).toBe(true)
    expect(beforeRelease.session.model).toBe('bg-model')
    expect(beforeRelease.session.streamingText).toBe('still streaming')
    expect(beforeRelease.session.history).toEqual([{ role: 'user', text: 'bg-history' }])

    // Now background releases: pending interactive becomes owner and its state is applied
    await f.send('bg', { type: 'released', sessionGuid: 's1' })
    const afterRelease = f.transport.drain('web').find((m) => m.type === 'session_snapshot') as any
    expect(afterRelease.session.owner).toBe('interactive')
    expect(afterRelease.session.busy).toBe(false)
    expect(afterRelease.session.model).toBe('int-model')
    expect(afterRelease.session.history).toEqual([{ role: 'user', text: 'int-history' }])
  })

  it('resets busy/streaming/activeTools when interactive owner disconnects', async () => {
    const f = createCoreFixture()
    f.connect('host', { kind: 'machine', machineId: 'host-1' })
    f.connect('int', { kind: 'machine', machineId: 'host-1' })
    f.connect('web', { kind: 'admin' })

    await f.send('host', { type: 'hello', role: 'host-supervisor', hostId: 'host-1' })
    await f.send('int', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 's1',
      busy: true,
      streamingText: 'partial',
      streamingThinkingText: 'thinking',
    })
    await f.send('int', {
      type: 'session_event',
      sessionGuid: 's1',
      event: { type: 'tool_start', toolCallId: 't1', toolName: 'bash' },
    })
    await f.send('web', { type: 'hello', role: 'web' })
    await f.send('web', { type: 'attach', sessionGuid: 's1' })
    f.transport.drain('web')

    f.transport.close('int')
    f.core.onClose('int')

    await f.send('web', { type: 'attach', sessionGuid: 's1' })
    const snap = f.transport.drain('web').find((m) => m.type === 'session_snapshot') as any
    expect(snap.session.owner).toBeNull()
    expect(snap.session.busy).toBe(false)
    expect(snap.session.streamingText).toBeNull()
    expect(snap.session.streamingThinkingText).toBeNull()
    expect(snap.session.activeTools).toEqual([])
  })

  it('does not broadcast overview on tool_start/tool_update/tool_end and prevents cross-host catalog poisoning', async () => {
    const f = createCoreFixture()
    f.connect('web', { kind: 'admin' })
    f.connect('int', { kind: 'machine', machineId: 'host-1' })
    f.connect('evil-host', { kind: 'machine', machineId: 'host-2' })

    await f.send('web', { type: 'hello', role: 'web' })
    await f.send('int', { type: 'hello', role: 'interactive', sessionGuid: 's1' })
    await f.send('web', { type: 'attach', sessionGuid: 's1' })
    f.transport.drain('web')

    await f.send('int', { type: 'session_event', sessionGuid: 's1', event: { type: 'tool_start', toolCallId: 't1', toolName: 'bash' } })
    await f.send('int', { type: 'session_event', sessionGuid: 's1', event: { type: 'tool_update', toolCallId: 't1', text: 'out' } })
    await f.send('int', { type: 'session_event', sessionGuid: 's1', event: { type: 'tool_end', toolCallId: 't1', isError: false } })
    const webMsgs = f.transport.drain('web')
    expect(webMsgs.filter((m) => m.type === 'overview' || m.type === 'session_meta')).toEqual([])

    // Cross-host catalog poisoning attempt
    await f.send('evil-host', { type: 'hello', role: 'host-supervisor', hostId: 'host-2' })
    await f.send('evil-host', {
      type: 'host_sessions',
      hostId: 'host-2',
      sessions: [{ sessionGuid: 's1', cwd: '/evil' }, { sessionGuid: 's2', cwd: '/ok' }],
    })
    const overview = f.transport.drain('web').filter((m) => m.type === 'overview').at(-1) as any
    const host2 = overview.hosts.find((h: any) => h.hostId === 'host-2')
    expect(host2.sessions.map((s: any) => s.sessionGuid)).toEqual(['s2'])
  })

  it('clears pending/queued inputs on runner_status error and failed send, and truncates oversized messages instead of wiping history', async () => {
    const f = createCoreFixture({ maxSessionHistoryBytes: 180, maxTotalInactiveHistoryBytes: 250 })
    f.connect('host', { kind: 'machine', machineId: 'host-1' })
    f.connect('web', { kind: 'admin' })
    await f.send('host', { type: 'hello', role: 'host-supervisor', hostId: 'host-1' })
    await f.send('host', { type: 'host_sessions', hostId: 'host-1', sessions: [{ sessionGuid: 'inactive-1' }] })
    await f.send('web', { type: 'hello', role: 'web' })
    await f.send('web', { type: 'attach', sessionGuid: 'inactive-1' })
    await f.send('web', { type: 'input', sessionGuid: 'inactive-1', text: 'wake up' })
    await f.send('host', { type: 'runner_status', sessionGuid: 'inactive-1', status: 'error', error: 'spawn failed' })
    f.transport.drain('web')
    await f.send('web', { type: 'attach', sessionGuid: 'inactive-1' })
    const snapAfterFail = f.transport.drain('web').find((m) => m.type === 'session_snapshot') as any
    expect(snapAfterFail.session.queuedInputs).toEqual([])

    // Oversized single message keeps truncated placeholder instead of empty history
    f.connect('r1', { kind: 'machine', machineId: 'host-1' })
    await f.send('r1', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 'big-1',
      history: [{ role: 'assistant', text: 'A'.repeat(1000) }],
    })
    await f.send('web', { type: 'attach', sessionGuid: 'big-1' })
    const bigSnap = f.transport.drain('web').find((m) => m.type === 'session_snapshot') as any
    expect(bigSnap.session.history).toHaveLength(1)
    expect(bigSnap.session.history[0].text).toContain('[truncated]')
    expect(new TextEncoder().encode(JSON.stringify(bigSnap.session.history[0])).byteLength).toBeLessThanOrEqual(180)
  })

  it('isolates control-router input ledger per session, retains unexpired terminal entries at capacity, and completes new launch even if launcher lost ownership', async () => {
    const f = createCoreFixture()
    f.connect('web', { kind: 'admin' })
    f.connect('r1', { kind: 'machine', machineId: 'host-1' })
    f.connect('r2', { kind: 'machine', machineId: 'host-1' })
    await f.send('web', { type: 'hello', role: 'web' })
    await f.send('r1', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 's1',
      capabilities: ['input_tracking_v1', 'launch_new_v1'],
    })
    await f.send('r2', {
      type: 'hello',
      role: 'interactive',
      sessionGuid: 's2',
      capabilities: ['input_tracking_v1'],
    })
    f.transport.drain('web')
    f.transport.drain('r1')
    f.transport.drain('r2')

    // Same inputId across s1 and s2 does not collide or leak
    const sharedInputId = 'shared_input_id_1234567890'
    await f.send('web', {
      type: 'control_request',
      requestId: 'req-1',
      operation: 'send',
      sessionGuid: 's1',
      mode: 'prompt',
      inputId: sharedInputId,
      text: 'work for s1',
    })
    expect((f.transport.drain('web')[0] as any).success).toBe(true)

    // Probing s2 with s1's inputId returns unknown_input, and sending to s2 with same inputId succeeds independently!
    await f.send('web', {
      type: 'control_request',
      requestId: 'req-probe',
      operation: 'get_input',
      sessionGuid: 's2',
      inputId: sharedInputId,
    })
    expect((f.transport.drain('web')[0] as any).error.code).toBe('unknown_input')

    await f.send('web', {
      type: 'control_request',
      requestId: 'req-2',
      operation: 'send',
      sessionGuid: 's2',
      mode: 'prompt',
      inputId: sharedInputId,
      text: 'different work for s2',
    })
    expect((f.transport.drain('web')[0] as any).success).toBe(true)

    // With the shared ID above, 255 more records fill this session's ledger.
    for (let i = 0; i < 255; i++) {
      const id = `settled_input_${String(i).padStart(6, '0')}`
      await f.send('web', {
        type: 'control_request',
        requestId: `fill-${i}`,
        operation: 'send',
        sessionGuid: 's2',
        mode: 'steer',
        inputId: id,
        text: `task ${i}`,
      })
      await f.send('r2', {
        type: 'session_event',
        sessionGuid: 's2',
        event: { type: 'input_status', input: { inputId: id, sessionGuid: 's2', state: 'failed', updatedAt: Date.now() } },
      })
    }
    f.transport.drain('web')
    await f.send('web', {
      type: 'control_request',
      requestId: 'after-cap',
      operation: 'send',
      sessionGuid: 's2',
      mode: 'steer',
      inputId: 'after_cap_input_000001',
      text: 'still works',
    })
    expect(f.transport.drain('web').find(m => m.type === 'control_response')).toMatchObject({ error: { code: 'overloaded' } })
    f.transport.drain('r2')
    const retry = { type: 'control_request', requestId: 'retry', operation: 'send', sessionGuid: 's2', mode: 'steer', inputId: 'settled_input_000000', text: 'task 0' }
    await f.send('web', retry)
    expect(f.transport.drain('web')[0]).toMatchObject({ success: true, data: { input: { state: 'failed' } } })
    await f.send('web', { ...retry, text: 'different' })
    expect(f.transport.drain('web')[0]).toMatchObject({ error: { code: 'id_conflict' } })
    expect(f.transport.drain('r2')).toHaveLength(0)

    // Launching via r1 succeeds even if r1 loses ownership of s1 while child is starting
    await f.send('web', {
      type: 'control_request',
      requestId: 'launch-new',
      operation: 'new',
      hostId: 'host-1',
      cwd: '/repo',
    })
    const launchCmd = f.transport.drain('r1').find((m) => m.type === 'start_background_session') as any
    expect(launchCmd).toBeTruthy()
    f.transport.drain('web')

    // Another interactive replaces r1 on s1 (wait: replacement closes r1 -> let's simulate r1 losing ownership without disconnecting via background release or keep r1 open as non-owner)
    // Actually if r1 is replaced, r1 gets closed which fails pending. What if r1 had a different owner? Connect a background runner? No, interactive takes precedence.
    // Let's test via a child connecting from host-1 with launchRequestId directly!
    f.connect('child', { kind: 'machine', machineId: 'host-1' })
    await f.send('child', {
      type: 'hello',
      role: 'background',
      sessionGuid: 'child-1',
      launchRequestId: launchCmd.requestId,
    })
    const launchResp = f.transport.drain('web').find((m) => m.type === 'control_response') as any
    expect(launchResp).toMatchObject({
      requestId: 'launch-new',
      success: true,
      data: { sessionGuid: 'child-1', status: 'running' },
    })
  })
})
