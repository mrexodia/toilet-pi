import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { JSDOM } from 'jsdom'
import { openTurnStart } from '../../public/history-grouping.js'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { createServerCore } from '../shared/server-core.ts'
import { createNodeServer } from '../node/server.ts'

const SESSION = 'session-1'
const ID = 'input-0123456789abcdef'

async function createHub({ history = [], busy = false, maxSessionHistoryBytes } = {}) {
  const inboxes = new Map()
  const open = new Set()
  const core = createServerCore({
    isOpen: id => open.has(id),
    close: id => { open.delete(id) },
    send(id, payload) {
      if (!open.has(id)) return false
      inboxes.get(id).push(JSON.parse(JSON.stringify(payload)))
      return true
    },
  }, { setTimeout: () => 0, clearTimeout() {} }, { serverToken: 't', publicUrl: 'http://x', publicServerUrl: 'ws://x/ws', wsPath: '/ws', maxSessionHistoryBytes, log() {} })
  const hub = {
    core,
    send: (id, payload) => core.onMessage(id, JSON.stringify(payload)),
    async join(id, hello, auth = { kind: 'machine', machineId: 'host-1' }) {
      open.add(id); inboxes.set(id, [])
      core.onConnect(id, 'test', auth)
      await hub.send(id, { type: 'hello', ...hello })
    },
    drop(id) { open.delete(id); core.onClose(id) },
    runner: (id, extra = {}) => hub.join(id, { role: 'interactive', sessionGuid: SESSION, busy, history, ...extra }),
    event: (id, event) => hub.send(id, { type: 'session_event', sessionGuid: SESSION, event }),
    input: (text = 'hello', inputId = ID) => hub.send('web', { type: 'input', sessionGuid: SESSION, text, inputId }),
    received: id => inboxes.get(id),
    inputsAt: id => inboxes.get(id).filter(m => m.type === 'input').map(m => m.text),
    states: (inputId = ID) => inboxes.get('web').filter(m => m.type === 'input_receipt' && m.receipt.inputId === inputId).map(m => m.receipt.state),
    async check(...inputIds) {
      await hub.send('web', { type: 'input_check', inputIds })
      return inboxes.get('web').findLast(m => m.type === 'input_check_result')
    },
    snapshot: async () => {
      await hub.send('web', { type: 'attach', sessionGuid: SESSION })
      return inboxes.get('web').findLast(m => m.type === 'session_snapshot').session
    },
  }
  await hub.join('web', { role: 'web' }, { kind: 'admin' })
  await hub.runner('pi-1')
  return hub
}

describe('session names', () => {
  it('drops terminal-only icons from every source but keeps real characters and emoji', async () => {
    const icon = '\u{F0297}'
    const hub = await createHub()
    const name = async () => (await hub.snapshot()).sessionName
    await hub.runner('pi-2', { sessionName: `${icon} PPC: Add ELF support` })
    expect(await name()).toBe('PPC: Add ELF support')
    await hub.event('pi-2', { type: 'session_name', sessionName: `${icon} Größe 日本 🎲` })
    expect(await name()).toBe('Größe 日本 🎲')
    expect(hub.received('web').findLast(m => m.event?.type === 'session_name').event.sessionName).toBe('Größe 日本 🎲')
    await hub.join('host', { role: 'host-supervisor', hostId: 'host-1' })
    await hub.send('host', { type: 'host_sessions', hostId: 'host-1', sessions: [{ sessionGuid: 'old', sessionName: `${icon} Inactive one` }] })
    const sessions = hub.received('web').findLast(m => m.type === 'overview').hosts.flatMap(h => h.sessions)
    expect(sessions.find(s => s.sessionGuid === 'old').sessionName).toBe('Inactive one')
  })
})

describe('earlier history', () => {
  const ask = async (hub, before) => {
    await hub.send('web', { type: 'control_request', operation: 'history', requestId: `r-${before}`, sessionGuid: SESSION, before, last: 5 })
    return hub.received('web').findLast(m => m.type === 'control_response')
  }
  const history = [{ entryId: 'm5', role: 'user', text: 'five' }]

  it('is offered and fetched, with tool details, when the runner can page backwards', async () => {
    const hub = await createHub()
    await hub.runner('pi-2', { history, historyPartial: true, capabilities: ['history_v1', 'history_before_v1'] })
    expect(await hub.snapshot()).toMatchObject({ historyTrimmed: true, earlierHistory: true })
    await ask(hub, 'm5')
    const command = hub.received('pi-2').findLast(m => m.type === 'control_command')
    expect(command).toMatchObject({ operation: 'history', before: 'm5', last: 5 })
    const messages = [{ entryId: 'm3', role: 'assistant', text: '', thinkingText: 'hm', stopReason: 'toolUse' }, { entryId: 'm4', role: 'toolResult', toolCallId: 't', toolName: 'read', text: 'x', isError: false, args: { path: 'a' }, durationMs: 3 }]
    await hub.send('pi-2', { type: 'control_response', requestId: command.requestId, success: true, data: { history: { source: 'runtime-branch', sanitized: true, complete: false, truncated: false, leafId: null, nextCursor: null, hasMore: true, messages } } })
    expect(hub.received('web').findLast(m => m.type === 'control_response').data.history).toMatchObject({ hasMore: true, messages })
    // Nothing of it stays on the server.
    expect((await hub.snapshot()).history).toHaveLength(1)
  })

  it('is refused for runners that would answer with their newest messages instead', async () => {
    const hub = await createHub()
    await hub.runner('pi-2', { history, historyPartial: true, capabilities: ['history_v1'] })
    const snapshot = await hub.snapshot()
    expect(snapshot.historyTrimmed).toBe(true)
    expect(snapshot.earlierHistory).toBeUndefined()
    expect(await ask(hub, 'm5')).toMatchObject({ success: false, error: { code: 'unsupported' } })
    expect(hub.received('pi-2').some(m => m.type === 'control_command')).toBe(false)
  })
})

describe('notices', () => {
  it('reach only pages viewing the affected session or host, and closing a session is not an error', async () => {
    const hub = await createHub()
    const notices = id => hub.received(id).filter(m => m.type === 'notice').map(m => [m.level, m.message])
    await hub.join('host', { role: 'host-supervisor', hostId: 'host-1', hostname: 'laptop' })
    await hub.join('elsewhere', { role: 'web' }, { kind: 'admin' })
    await hub.join('other-pi', { role: 'interactive', sessionGuid: 'session-2' }, { kind: 'machine', machineId: 'host-2' })
    await hub.send('elsewhere', { type: 'attach', sessionGuid: 'session-2' })
    await hub.send('web', { type: 'attach', sessionGuid: SESSION })
    hub.drop('pi-1')
    await hub.send('host', { type: 'runner_status', sessionGuid: SESSION, status: 'error', error: 'boom' })
    hub.drop('host')
    expect(notices('elsewhere')).toEqual([])
    expect(notices('web')).toEqual([
      ['info', 'Session closed: session-'],
      ['error', 'Background runner error for session-1: boom'],
      ['info', 'Host disconnected: laptop'],
    ])
  })
})

describe('server delivery receipts', () => {
  it('calls an input delivered only once the agent reports it, and never dispatches a repeated ID twice', async () => {
    const hub = await createHub()
    await hub.input()
    await hub.input()
    expect(hub.inputsAt('pi-1')).toEqual(['hello'])
    expect(hub.states()).toEqual(['accepted', 'accepted'])
    await hub.event('pi-1', { type: 'message', message: { role: 'user', text: 'hello', remoteInputId: ID, timestamp: 5 } })
    expect(hub.states().at(-1)).toBe('delivered')
    await hub.input()
    expect(hub.inputsAt('pi-1')).toEqual(['hello'])
  })

  it('reports an input the agent never confirmed before disconnecting, and unblocks the queue', async () => {
    const hub = await createHub({ busy: true })
    await hub.join('supervisor', { role: 'host-supervisor', hostId: 'host-1' })
    await hub.input()
    expect((await hub.snapshot()).queuedInputs).toHaveLength(1)
    hub.drop('pi-1')
    expect(hub.states()).toEqual(['accepted', 'unconfirmed'])
    expect((await hub.snapshot()).queuedInputs).toEqual([])
    // pi may have received it after all and run it later: its own report wins.
    await hub.runner('pi-2')
    await hub.event('pi-2', { type: 'message', message: { role: 'user', text: 'hello', remoteInputId: ID, timestamp: 5 } })
    expect(hub.states().at(-1)).toBe('delivered')
  })

  it('confirms from the transcript when the report itself was lost, one row per input', async () => {
    const old = { role: 'user', text: 'continue', timestamp: 10 }
    const hub = await createHub({ history: [old] })
    const second = 'input-fedcba9876543210'
    await hub.input('continue')
    await hub.input('continue', second)
    hub.drop('pi-1')
    await hub.runner('pi-2', { history: [old] })
    expect(hub.states().at(-1)).toBe('unconfirmed')
    hub.drop('pi-2')
    await hub.runner('pi-3', { history: [old, { role: 'user', text: 'continue', timestamp: 20 }] })
    expect([hub.states().at(-1), hub.states(second).at(-1)]).toEqual(['delivered', 'unconfirmed'])
  })

  it('distinguishes slash commands, dropped messages, failures and runners that report status', async () => {
    const hub = await createHub()
    const ids = ['a', 'b', 'c', 'd'].map(x => `input-0123456789-${x}`)
    await hub.input('/compact', ids[0])
    await hub.event('pi-1', { type: 'queued_input_remove', inputId: ids[0] })
    await hub.input('dropped by an abort', ids[1])
    await hub.event('pi-1', { type: 'queued_input_remove', inputId: ids[1] })
    await hub.input('refused', ids[2])
    await hub.event('pi-1', { type: 'remote_input_failed', inputId: ids[2] })
    await hub.input('tracked', ids[3])
    const status = state => ({ type: 'input_status', input: { inputId: ids[3], sessionGuid: SESSION, state, updatedAt: 1 } })
    await hub.event('pi-1', status('submitted'))
    await hub.event('pi-1', { type: 'queued_input_remove', inputId: ids[3] })
    expect(ids.map(id => hub.states(id).at(-1))).toEqual(['delivered', 'unconfirmed', 'failed', 'accepted'])
    await hub.event('pi-1', status('running'))
    expect(hub.states(ids[3]).at(-1)).toBe('delivered')
  })

  it('tells a browser which inputs never arrived and rejects unknown sessions by ID', async () => {
    const hub = await createHub()
    await hub.input()
    const missing = 'input-never-received-1'
    const result = await hub.check(ID, missing)
    expect(result.receipts.map(r => r.state)).toEqual(['accepted', 'unknown'])
    expect(result.serverId).toBe((await hub.check()).serverId)
    await hub.send('web', { type: 'input', sessionGuid: 'nope', text: 'x', inputId: missing })
    expect(hub.states(missing)).toEqual(['failed'])
  })
})

describe('node heartbeat', () => {
  it('closes a peer that stops answering and keeps one that answers', async () => {
    const instance = createNodeServer({ port: 0, wsPath: '/ws', publicUrl: 'http://localhost', publicServerUrl: 'ws://localhost/ws',
      publicDir: '.', serverToken: 'test-server-token', heartbeatMs: 60, log() {} })
    instance.server.listen(0, '127.0.0.1')
    await once(instance.server, 'listening')
    const base = `127.0.0.1:${instance.server.address().port}`
    const headers = { Origin: `http://${base}`, 'Content-Type': 'application/json' }
    const login = await fetch(`http://${base}/auth/login`, { method: 'POST', headers, body: JSON.stringify({ token: 'test-server-token' }) })
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const { token } = await (await fetch(`http://${base}/auth/machine-token`, { method: 'POST', headers: { ...headers, Cookie: cookie } })).json()
    const url = `ws://${base}/ws?token=${token}`
    const alive = new WebSocket(url)
    const frozen = new WebSocket(url, { autoPong: false })
    try {
      await Promise.all([once(alive, 'open'), once(frozen, 'open')])
      await once(frozen, 'close')
      expect(alive.readyState).toBe(WebSocket.OPEN)
    } finally {
      alive.terminate(); frozen.terminate()
      instance.transport.closeAll()
      instance.wss.close()
      instance.server.closeAllConnections()
      await new Promise(resolve => instance.server.close(resolve))
    }
  })
})

const html = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8')
const source = readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8')
const pages = []
afterEach(() => { for (const dom of pages.splice(0)) dom.window.close() })

function openPage({ stored = {}, fetch, start = false } = {}) {
  const dom = new JSDOM(html, { url: 'http://isolated/', runScripts: 'outside-only' })
  pages.push(dom)
  const w = dom.window
  for (const [key, value] of Object.entries(stored)) w.localStorage.setItem(key, value)
  const sockets = []
  w.WebSocket = class {
    static CONNECTING = 0
    static OPEN = 1
    constructor() { this.readyState = 0; this.sent = []; sockets.push(this) }
    send(text) { this.sent.push(JSON.parse(text)) }
    close() { this.readyState = 3 }
    open() { this.readyState = 1; this.onopen() }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }) }
    get inputs() { return this.sent.filter(m => m.type === 'input') }
  }
  w.matchMedia = () => ({ matches: false, addEventListener() {} })
  w.requestAnimationFrame = fn => { fn(); return 1 }
  w.createModelPicker = () => ({ receive() {}, sync() {} })
  w.openTurnStart = openTurnStart
  w.groupCollapsedHistory = h => h.map(message => ({ type: 'message', message }))
  w.renderMarkdown = text => text
  w.fetch = fetch || (async () => ({ ok: true, status: 200, text: async () => '{"authenticated":true}' }))
  const script = source.replace(/^import .*;\n/gm, '')
  w.eval(`${start ? script : script.replace('void initializeAuth();', '')}
    window.__test = { connect() { isAuthenticated = true; connect(); }, attachSession, dropConnection, flush: () => renderSession(), outbox: () => outbox };`)
  const overview = { type: 'overview', hosts: [{ hostId: 'h', connected: true, sessions: ['s1', 's2'].map(sessionGuid => ({ sessionGuid, sessionName: sessionGuid, cwd: '/r', owner: 'interactive' })) }] }
  return {
    w, sockets, dom,
    connect(serverId = 'server-a') {
      if (!sockets.length || sockets.at(-1).readyState === 3) w.__test.connect()
      const socket = sockets.at(-1)
      socket.open()
      const asked = socket.sent.find(m => m.type === 'input_check').inputIds
      socket.receive(overview)
      return { socket, asked, answer: (state = 'unknown') => socket.receive({ type: 'input_check_result', serverId, receipts: asked.map(inputId => ({ inputId, sessionGuid: 's1', state })) }) }
    },
    type(text) {
      const box = w.document.getElementById('message-input')
      box.value = text
      box.dispatchEvent(new w.Event('input'))
    },
    say(text) { this.type(text); w.document.getElementById('send-btn').onclick() },
    box: () => w.document.getElementById('message-input').value,
    live() { w.__test.flush(); return w.document.getElementById('messages-live').textContent },
    click(label) { w.__test.flush(); [...w.document.querySelectorAll('.delivery-problem button')].find(b => b.textContent === label).click() },
    stored: () => ({ ...w.localStorage }),
  }
}

describe('older messages', () => {
  it('marks a history that was cut by the server, by live growth, or by the runner itself', async () => {
    const rows = (count, size) => Array.from({ length: count }, (_, i) => ({ role: 'user', text: 'x'.repeat(size), timestamp: i + 1 }))
    const trimmed = async options => (await (await createHub(options)).snapshot()).historyTrimmed
    expect(await trimmed({ history: rows(5, 100), maxSessionHistoryBytes: 2000 })).toBeUndefined()
    expect(await trimmed({ history: rows(50, 100), maxSessionHistoryBytes: 2000 })).toBe(true)
    expect(await trimmed({ history: rows(85, 49_000) })).toBe(true)
    const hub = await createHub({ history: rows(10, 100), maxSessionHistoryBytes: 2000 })
    for (const message of rows(10, 100)) await hub.event('pi-1', { type: 'message', message })
    expect((await hub.snapshot()).historyTrimmed).toBe(true)
  })

  it('says so only once everything available is on screen', () => {
    const page = openPage()
    const { socket } = page.connect()
    page.w.__test.attachSession('s1')
    const show = (count, historyTrimmed) => {
      socket.receive({ type: 'session_snapshot', session: { sessionGuid: 's1', historyTrimmed, queuedInputs: [], activeTools: [],
        history: Array.from({ length: count }, (_, i) => ({ role: 'user', text: 'm', timestamp: i + 1 })) } })
      return !!page.w.document.querySelector('.history-trimmed')
    }
    expect([show(3, false), show(3, true), show(250, true)]).toEqual([false, true, false])
    page.w.document.querySelector('button.load-older').click()
    expect(page.w.document.querySelectorAll('.history-trimmed')).toHaveLength(1)
  })

  it('offers a visible button until the whole transcript is loaded', () => {
    const page = openPage()
    const { socket } = page.connect()
    page.w.__test.attachSession('s1')
    const history = Array.from({ length: 450 }, (_, i) => ({ role: 'user', text: `message ${i + 1}`, timestamp: i + 1 }))
    socket.receive({ type: 'session_snapshot', session: { sessionGuid: 's1', history, queuedInputs: [], activeTools: [] } })
    const rows = () => page.w.document.querySelectorAll('#messages-history .message.user').length
    const button = () => page.w.document.querySelector('#messages-history button.load-older')
    const counts = [rows()]
    while (button()) { button().click(); counts.push(rows()) }
    expect(counts).toEqual([200, 400, 450])
  })
})

describe('browser outbox and drafts', () => {
  it('keeps a message lost on a frozen connection and retries it under the same ID', () => {
    const page = openPage()
    page.connect().answer()
    page.w.__test.attachSession('s1')
    page.say('important')
    const [first] = page.sockets[0].inputs
    expect(page.box()).toBe('')
    expect(page.live()).toContain('Sending')
    page.w.__test.dropConnection()
    const { socket, asked, answer } = page.connect()
    expect(asked).toEqual([first.inputId])
    answer('unknown')
    expect(page.live()).toContain('important')
    expect(page.live()).toContain('Not delivered')
    page.click('Retry')
    expect(socket.inputs).toEqual([first])
    socket.receive({ type: 'input_receipt', receipt: { inputId: first.inputId, sessionGuid: 's1', state: 'delivered' } })
    expect(page.live()).toBe('')
    expect(Object.keys(page.stored()).filter(k => k.startsWith('toilet-pi-outbox'))).toEqual([])
  })

  it('restores unconfirmed messages after a reload and never claims certainty after a server restart', () => {
    const before = openPage()
    before.connect().answer()
    before.w.__test.attachSession('s1')
    before.say('survives a reload')
    const after = openPage({ stored: before.stored() })
    const { socket, answer } = after.connect('server-b')
    answer('unknown')
    after.w.__test.attachSession('s1')
    expect(after.live()).toContain('Not confirmed')
    after.click('Send again')
    expect(socket.inputs[0].text).toBe('survives a reload')
    expect(socket.inputs[0].inputId).not.toBe(before.sockets[0].inputs[0].inputId)
    expect(after.w.__test.outbox()).toHaveLength(1)
  })

  it('saves drafts per session', () => {
    const page = openPage()
    page.connect().answer()
    page.w.__test.attachSession('s1')
    page.type('half-written')
    page.w.__test.attachSession('s2')
    expect(page.box()).toBe('')
    const reopened = openPage({ stored: page.stored() })
    reopened.connect().answer()
    reopened.w.__test.attachSession('s1')
    expect(reopened.box()).toBe('half-written')
    reopened.say('half-written')
    reopened.w.__test.attachSession('s2')
    reopened.w.__test.attachSession('s1')
    expect(reopened.box()).toBe('')
  })

  it('stays signed in when opened offline, but obeys the server', async () => {
    const signedIn = { 'toilet-pi-signed-in': '1' }
    const offline = openPage({ stored: signedIn, start: true, fetch: async () => { throw new TypeError('offline') } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(offline.sockets).toHaveLength(1)
    expect(offline.w.document.getElementById('messages-empty-state').textContent).toContain('Connecting')
    const expired = openPage({ stored: signedIn, start: true, fetch: async () => ({ ok: true, text: async () => '{"authenticated":false}' }) })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(expired.sockets).toHaveLength(0)
    expect(expired.w.document.getElementById('empty-action-btn').textContent).toBe('Sign in')
  })
})
