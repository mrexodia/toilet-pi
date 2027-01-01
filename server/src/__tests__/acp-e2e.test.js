// Isolated E2E: the real ACP session and hub runner, a scripted agent process and the real server on a free port.
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HubRunner } from '../../../acp/hub.js'
import { AcpSession } from '../../../acp/session.js'
import { createAdminSessionToken, createMachineToken, serializeCookie } from '../shared/auth.js'
import { createNodeServer } from '../node/server.js'
import { groupCollapsedHistory } from '../../public/history-grouping.js'

const agent = fileURLToPath(new URL('../../../test/fixtures/acp-agent.js', import.meta.url))
const cleanups = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** A browser: keeps the snapshot current the way the web UI does, from the messages it receives. */
async function browser(origin, secret) {
  const cookie = serializeCookie('toilet-pi-admin', await createAdminSessionToken(secret, { expiresInSeconds: 60 }))
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws`, { headers: { cookie, origin } })
  const messages = []
  ws.on('message', data => messages.push(JSON.parse(String(data))))
  await once(ws, 'open')
  const send = message => ws.send(JSON.stringify(message))
  send({ type: 'hello', role: 'web' })
  cleanups.push(() => ws.close())
  const find = (check) => vi.waitFor(() => {
    const found = messages.findLast(check)
    if (!found) throw new Error(`Not seen; last messages: ${JSON.stringify(messages.slice(-4))}`)
    return found
  }, { timeout: 2000, interval: 10 })
  return {
    messages, send, find,
    event: (type, check = () => true) => find(m => m.type === 'session_event' && m.event.type === type && check(m.event)).then(m => m.event),
    text: part => find(m => m.type === 'session_event' && m.event.type === 'message' && m.event.message.text.includes(part)).then(m => m.event.message),
    async snapshot(sessionGuid) {
      messages.length = 0
      send({ type: 'attach', sessionGuid })
      return (await find(m => m.type === 'session_snapshot' && m.session.sessionGuid === sessionGuid)).session
    },
    async request(sessionGuid, operation, selection = {}) {
      const requestId = randomUUID()
      send({ type: 'session_request', requestId, sessionGuid, operation, ...selection })
      return find(m => m.type === 'session_response' && m.requestId === requestId)
    },
  }
}

async function fixture() {
  const secret = randomUUID()
  const { server, wss } = createNodeServer({
    port: 0, wsPath: '/ws', publicUrl: 'http://127.0.0.1', publicServerUrl: 'ws://127.0.0.1/ws', publicDir: tmpdir(), serverToken: secret, log: () => {},
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => new Promise(resolve => { for (const client of wss.clients) client.terminate(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const session = new AcpSession({ name: 'fake', command: process.execPath, args: [agent], cwd: process.cwd() })
  cleanups.push(() => session.close())
  await session.start()
  await session.open()
  const url = `${origin.replace('http', 'ws')}/ws?token=${await createMachineToken(secret, 'test-host')}`
  const hub = new HubRunner({ session, url })
  cleanups.push(() => hub.stop())
  await hub.start()
  await vi.waitFor(() => expect(hub.status).toBe('online'), { timeout: 2000 })
  const web = await browser(origin, secret)
  const guid = `acp-${session.sessionId}`
  await web.snapshot(guid)
  const input = (text, inputId = randomUUID()) => { web.send({ type: 'input', sessionGuid: guid, text, inputId }); return inputId }
  return { session, hub, url, web, guid, input }
}

describe('ACP agents on the hub', () => {
  it('shows messages from both sides and confirms the ones from the web', async () => {
    const { session, web, guid, input } = await fixture()
    await session.submit({ text: 'echo typed here' }).done
    expect(await web.text('You said: typed here')).toMatchObject({ role: 'assistant', stopReason: 'stop' })
    const inputId = input('echo from the web')
    expect(await web.text('You said: from the web')).toBeTruthy()
    expect(await web.find(m => m.type === 'input_receipt' && m.receipt.inputId === inputId && m.receipt.state === 'delivered')).toBeTruthy()
    await web.event('usage', event => event.contextTokens === 2000)
    const snapshot = await web.snapshot(guid)
    expect(snapshot).toMatchObject({ busy: false, sessionName: 'Chat: echo', contextWindowTokens: 100000, queuedInputs: [], streamingText: null })
    expect(snapshot.history.map(m => m.text)).toEqual(['echo typed here', 'You said: typed here', 'echo from the web', 'You said: from the web'])
    expect(session.items.filter(item => item.type === 'user').map(item => item.source)).toEqual(['local', 'remote'])
  })

  it('lets the web fold thinking and tools into one group per turn', async () => {
    const { session, web, guid } = await fixture()
    await session.submit({ text: 'work' }).done
    await web.text('All done.')
    await session.submit({ text: 'echo hi' }).done
    await web.text('You said: hi')
    const { history } = await web.snapshot(guid)
    expect(history.filter(m => m.role === 'assistant').map(m => m.stopReason)).toEqual(['toolUse', 'toolUse', 'toolUse', 'stop', 'stop'])
    expect(groupCollapsedHistory(history).map(group => group.messages?.length ?? group.message.text)).toEqual(['work', 6, 'All done.', 'echo hi', 'You said: hi'])
  })

  it('hands out what a reconnect leaves behind, page by page', async () => {
    const { session, hub, url, web, guid } = await fixture()
    await session.submit({ text: 'many' }).done
    hub.stop()
    const again = new HubRunner({ session, url })
    cleanups.push(() => again.stop())
    await again.start()
    await vi.waitFor(() => expect(again.status).toBe('online'), { timeout: 2000 })
    const snapshot = await web.snapshot(guid)
    expect(snapshot).toMatchObject({ historyTrimmed: true, earlierHistory: true })
    expect(snapshot.history).toHaveLength(300)
    const all = [...snapshot.history]
    for (let more = true; more;) {
      const requestId = randomUUID()
      web.send({ type: 'control_request', operation: 'history', requestId, sessionGuid: guid, before: all[0].entryId, last: 200 })
      const { data } = await web.find(m => m.type === 'control_response' && m.requestId === requestId)
      all.unshift(...data.history.messages)
      more = data.history.hasMore
    }
    expect(all.map(m => m.text)).toEqual(['many', ...Array.from({ length: 650 }, (_, i) => `line ${i + 1}`)])
  })

  it('answers questions from the web', async () => {
    const { session, web, guid, input } = await fixture()
    input('ask two')
    const question = await web.text('❓')
    expect(question.stopReason).toBe('permission')
    expect(question.text).toContain('**1. Which colours?** (several are fine)\n- `1` red\n- `2` blue\n- `3` yellow\n- or your own words')
    expect(question.text).toContain('such as `1: 1, 2: 1`')
    input('the blue one')
    await web.text("I can't tell which question that answers.")
    input('1: 2, teal')
    await web.text('Still open:\n- 2. Which pet?')
    const last = input('2: dog')
    await web.text('✅ Answered:\n- Which colours? → blue, teal\n- Which pet? → dog')
    await web.text('Got {"action":"accept","content":{"q1":["2"],"q1_other":"teal","q2":"2"}}')
    expect(await web.find(m => m.type === 'input_receipt' && m.receipt.inputId === last && m.receipt.state === 'delivered')).toBeTruthy()
    await web.event('busy', event => event.busy === false)
    expect(session.items.filter(item => item.type === 'user')).toHaveLength(1)
    expect(await web.snapshot(guid)).toMatchObject({ busy: false, activeTools: [], queuedInputs: [] })

    input('ask one')
    await web.text('**How should I do it?**\n- `1` careful\n- `2` fast\n\nReply with a number.')
    input('skip')
    await web.text('Got {"action":"decline"}')
  })

  it('answers a permission prompt from the web', async () => {
    const { session, web, guid, input } = await fixture()
    input('run echo hi')
    const prompt = await web.text('🔐')
    expect(prompt.stopReason).toBe('permission')
    expect(prompt.text).toContain('```\necho hi\n```')
    const [key] = session.permissions.keys()
    expect(prompt.text).toContain(`Reply \`yes ${key}\` or \`no ${key}\` or \`always ${key}\``)
    input('yes')
    await web.text(`✅ Allow (${key})`)
    await web.text('Ran it.')
    const { history, activeTools, queuedInputs } = await web.snapshot(guid)
    expect(activeTools).toEqual([])
    expect(queuedInputs).toEqual([])
    expect(history.find(m => m.role === 'toolResult')).toMatchObject({ toolName: 'bash', args: { command: 'echo hi' }, text: 'hi', isError: false })
    // The next prompt opens right after this one closed: a bare "yes" may still mean the old one.
    input('run rm -rf x')
    await vi.waitFor(() => expect(session.permissions.size).toBe(1), { timeout: 2000 })
    input('yes')
    await web.text('To avoid approving the wrong one')
    expect(session.permissions.size).toBe(1)
    session.answerPermission([...session.permissions.keys()][0], 'deny')
    await web.text('❌ Deny in the terminal')
    await web.text('Not run.')
  })

  it('queues, stops and reports failures', async () => {
    const { session, web, guid, input } = await fixture()
    input('slow')
    await web.event('assistant_stream_update', event => event.text === 'Working')
    session.submit({ text: 'echo typed while busy' })
    await web.event('queued_input_add', event => event.queuedInput.text === 'echo typed while busy')
    input('fail')
    await vi.waitFor(() => expect(session.queue.length).toBe(2), { timeout: 2000 })
    web.send({ type: 'control_request', requestId: 'stop', operation: 'abort', sessionGuid: guid })
    await web.text('Stopped.')
    await web.text('You said: typed while busy')
    expect(await web.text('Model exploded')).toMatchObject({ stopReason: 'error' })
    expect(await web.snapshot(guid)).toMatchObject({ busy: false, queuedInputs: [] })
  })

  it('lists and changes models', async () => {
    const { session, web, guid } = await fixture()
    const { data } = await web.request(guid, 'get_models')
    expect(data).toEqual({
      configuration: { provider: 'fake', modelId: 'alpha', thinkingLevel: 'low' },
      models: [{ provider: 'fake', id: 'alpha', name: 'ALPHA', thinkingLevels: ['low', 'high'] }, { provider: 'fake', id: 'beta', name: 'BETA', thinkingLevels: ['low'] }],
    })
    expect(await web.request(guid, 'configure', { provider: 'fake', modelId: 'alpha', thinkingLevel: 'high' })).toMatchObject({ success: true })
    expect(session.configuration().thinkingLevel).toBe('high')
    expect(await web.request(guid, 'configure', { provider: 'fake', modelId: 'beta', thinkingLevel: 'high' })).toMatchObject({ success: false, error: { code: 'unsupported_level' } })
    await session.configure({ model: 'beta' })
    await web.event('configuration', event => event.configuration.modelId === 'beta')
  })

  it('starts the same agent in another folder', async () => {
    const { session, web, guid } = await fixture()
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'toilet-acp-launch-')))
    // Windows keeps the folder locked until the process in it is gone.
    cleanups.push(() => vi.waitFor(() => rmSync(folder, { recursive: true, force: true }), { timeout: 8000, interval: 100 }))
    const { hostId } = (await web.find(m => m.type === 'overview')).hosts[0]
    const start = (fields) => {
      const requestId = randomUUID()
      web.send({ type: 'control_request', operation: 'new', requestId, hostId, launcherSessionGuid: guid, ...fields })
      return vi.waitFor(() => {
        const answer = web.messages.find(m => m.type === 'control_response' && m.requestId === requestId)
        if (!answer) throw new Error('No answer yet')
        return answer
      }, { timeout: 10_000, interval: 20 })
    }
    expect(await start({ cwd: join(folder, 'missing') })).toMatchObject({ success: false, error: { code: 'launch_failed' } })
    expect(await start({ cwd: folder, runtime: 'pi' })).toMatchObject({ success: false })
    const answer = await start({ cwd: folder })
    expect(answer).toMatchObject({ success: true, data: { status: 'running' } })
    const started = answer.data.sessionGuid
    const stop = () => {
      web.send({ type: 'control_request', operation: 'terminate', requestId: randomUUID(), sessionGuid: started })
      return web.find(m => m.type === 'overview' && !m.hosts.some(host => host.sessions.some(s => s.sessionGuid === started && s.owner)))
    }
    // Its process is not ours: whatever fails below, it must not stay behind.
    cleanups.push(stop)
    expect(started).not.toBe(guid)
    expect(await web.snapshot(started)).toMatchObject({ cwd: folder })
    // It lives on without the session it came from.
    await session.close()
    web.send({ type: 'input', sessionGuid: started, text: 'echo still here', inputId: randomUUID() })
    await web.text('You said: still here')
    await stop()
  }, 20_000)

  it('reports an agent that does not start', async () => {
    const { session, web, guid } = await fixture()
    const { hostId } = (await web.find(m => m.type === 'overview')).hosts[0]
    session.args = ['no-such-agent.js']
    const requestId = randomUUID()
    web.send({ type: 'control_request', operation: 'new', requestId, hostId, launcherSessionGuid: guid, cwd: tmpdir() })
    await vi.waitFor(() => expect(web.messages.find(m => m.type === 'control_response' && m.requestId === requestId)).toMatchObject({ success: false }), { timeout: 10_000 })
  }, 15_000)

  it('moves to another session when the terminal opens one', async () => {
    const { session, hub, web } = await fixture()
    await session.submit({ text: 'edit' }).done
    await web.text('Edited.')
    await session.open({ sessionId: 'old-1' })
    await vi.waitFor(() => expect(web.messages.findLast(m => m.type === 'overview')?.hosts.flatMap(h => h.sessions).find(s => s.sessionGuid === 'acp-old-1')?.owner).toBe('interactive'), { timeout: 2000 })
    const snapshot = await web.snapshot('acp-old-1')
    expect(snapshot).toMatchObject({ sessionName: 'Earlier chat' })
    expect(snapshot.history.map(m => m.text)).toEqual(['earlier question', 'earlier answer'])
    expect(hub.status).toBe('online')
  })
})
