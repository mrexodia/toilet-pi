import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { createAskForm } from '../../public/ask-form.js'
import { groupCollapsedHistory, openTurnStart } from '../../public/history-grouping.js'

const html = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8')
const source = readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8')

function createUiFixture() {
  const dom = new JSDOM(html, { url: 'http://isolated/', runScripts: 'outside-only' })
  const w = dom.window
  w.matchMedia = () => ({ matches: false, addEventListener() {} })
  w.requestAnimationFrame = (fn) => { fn(); return 1 }
  w.createModelPicker = () => ({ receive() {}, sync() {} })
  w.groupCollapsedHistory = (h) => h.map((message) => ({ type: 'message', message }))
  w.openTurnStart = openTurnStart
  w.createAskForm = (content, onAnswer) => { globalThis.document = w.document; return createAskForm(content, onAnswer) }
  w.sanitizeForm = (html) => w.document.createRange().createContextualFragment(html)
  w.renderMarkdown = (text) => text
  w.__sent = []
  w.__fetchCalls = []
  w.fetch = async (url, opts) => {
    w.__fetchCalls.push({ url, opts })
    return { ok: true, status: 200, text: async () => '{"ok":true}' }
  }
  w.eval(
    source.replace(/^import .*;\n/gm, '').replace('void initializeAuth();', '') + `
    window.__test = {
      setup(hostsValue, open = true) {
        hosts = hostsValue;
        isAuthenticated = true;
        ws = open ? { readyState: WebSocket.OPEN, send(text) { window.__sent.push(JSON.parse(text)); }, close() {} } : null;
        currentSessionGuid = 's1';
        currentSession = createEmptySession('s1');
        currentSession.owner = 'interactive';
        updateControls();
      },
      handleMessage,
      flattenSessions,
      groupSubagents,
      buildProjects,
      renderSession,
      renderBrowserList,
      openConfirmModal,
      openInstallationModal,
      createNewBackgroundSession,
      setCollapseLiveTurnDetails,
      logoutOfServer,
      getCurrentSession: () => currentSession,
      getPendingLaunches: () => pendingLaunchRequests.size,
      getThinkingKey,
    };`,
  )
  return { dom, w }
}

describe('the folded running turn', () => {
  const user = (text) => ({ role: 'user', text })
  const step = (n, fields = {}) => [
    { entryId: `a${n}`, role: 'assistant', text: '', stopReason: 'toolUse' },
    { entryId: `t${n}`, role: 'toolResult', toolName: 'edit', toolCallId: `c${n}`, text: 'ok', ...fields },
  ]
  const answer = (text) => ({ role: 'assistant', text, stopReason: 'stop' })
  const running = (n) => ({ toolCallId: `c${n}`, toolName: 'task' })
  const open = (history, extra = {}) => {
    const { dom, w } = createUiFixture()
    w.groupCollapsedHistory = groupCollapsedHistory
    w.__test.setup([{ hostId: 'h1', connected: true, sessions: [{ sessionGuid: 's1', cwd: '/r', owner: 'interactive' }] }])
    w.__test.setCollapseLiveTurnDetails(true)
    w.__test.handleMessage({ type: 'session_snapshot', session: { sessionGuid: 's1', owner: 'interactive', busy: true, history, ...extra } })
    return {
      w, close: () => dom.window.close(),
      events: (...events) => { for (const event of events) w.__test.handleMessage({ type: 'session_event', sessionGuid: 's1', event }); w.__test.renderSession() },
      rows: () => [...w.document.querySelectorAll('#messages-history .message, #messages-live .message')].map(el => (el.querySelector('.tool-header') ?? el.querySelector('.message-text')).textContent),
    }
  }
  const messages = (...list) => list.flat().map(message => ({ type: 'message', message }))

  it('has the tools from before the page was opened', () => {
    const { events, rows, close } = open([user('go'), ...step(1), ...step(2, { isError: true })], { activeTools: [running(3)] })
    try {
      expect(rows()).toEqual(['go', '3 tools called • 1 running'])
      events({ type: 'tool_end', toolCallId: 'c3' }, ...messages(step(3)), { type: 'assistant_stream_start' }, { type: 'tool_start', ...running(4) })
      expect(rows()).toEqual(['go', '4 tools called • 1 running'])
      events({ type: 'tool_end', toolCallId: 'c4' }, ...messages(step(4), answer('Done')), { type: 'busy', busy: false })
      expect(rows()).toEqual(['go', '4 tools called • 1 error', 'Done'])
    } finally { close() }
  })

  it('continues after the agent stopped for a moment, such as to compact its context', () => {
    const { events, rows, close } = open([user('old'), answer('Yes')], { busy: false })
    try {
      events({ type: 'busy', busy: true }, ...messages(user('go')), { type: 'assistant_stream_start' }, { type: 'tool_start', ...running(1) }, { type: 'tool_end', toolCallId: 'c1' }, ...messages(step(1)))
      expect(rows()).toEqual(['old', 'Yes', 'go', '1 tool called'])
      events({ type: 'busy', busy: false }, { type: 'busy', busy: true })
      expect(rows()).toEqual(['old', 'Yes', 'go', '1 tool called'])
      events({ type: 'assistant_stream_start' }, { type: 'tool_start', ...running(2) })
      expect(rows()).toEqual(['old', 'Yes', 'go', '2 tools called • 1 running'])
    } finally { close() }
  })

  it('leaves an earlier turn that never got an answer alone', () => {
    const { events, rows, close } = open([user('old'), ...step(1)], { busy: false })
    try {
      events({ type: 'busy', busy: true }, ...messages(user('new')), { type: 'assistant_stream_start' }, { type: 'tool_start', ...running(2) })
      expect(rows()).toEqual(['old', '1 tool called', 'new', '1 tool running'])
    } finally { close() }
  })

  it('grows when its beginning is loaded later', () => {
    const { w, rows, close } = open([...step(2)], { historyTrimmed: true, earlierHistory: true })
    try {
      w.document.querySelector('button.load-older').click()
      const { requestId } = w.__sent.findLast(m => m.operation === 'history')
      w.__test.handleMessage({ type: 'control_response', requestId, success: true, data: { history: { hasMore: false, complete: true, messages: [{ ...user('go'), entryId: 'u' }, ...step(1)] } } })
      expect(rows()).toEqual(['go', '2 tools called'])
    } finally { close() }
  })
})

describe('the question an OMP agent has open', () => {
  const ask = { toolCallId: 'q1', toolName: 'ask', args: { html: '<fieldset><legend>Which?</legend><label><input type="radio" name="w" value="a"> First</label><label><input type="radio" name="w" value="b"> Second</label></fieldset>' } }
  const fixture = () => {
    const { dom, w } = createUiFixture()
    w.__test.setup([{ hostId: 'h1', connected: true, sessions: [{ sessionGuid: 's1', cwd: '/r', owner: 'interactive' }] }])
    const snapshot = (sessionGuid, activeTools) => w.__test.handleMessage({ type: 'session_snapshot', session: { sessionGuid, owner: 'interactive', busy: true, history: [], activeTools } })
    return { dom, w, snapshot, event: event => { w.__test.handleMessage({ type: 'session_event', sessionGuid: 's1', event }); w.__test.renderSession() }, form: () => w.document.querySelector('.ask-form') }
  }

  for (const folded of [false, true]) {
    it(`can be answered, and keeps what was filled in, ${folded ? 'folded' : 'unfolded'}`, () => {
      const { dom, w, snapshot, event, form } = fixture()
      try {
        w.__test.setCollapseLiveTurnDetails(folded)
        snapshot('s1', [ask])
        const shown = form()
        const second = shown.querySelectorAll('[type=radio]')[1]
        second.checked = true
        event({ type: 'tool_start', toolCallId: 'other', toolName: 'read', args: {} })
        // Also after a reconnect.
        snapshot('s1', [ask])
        expect(form()).toBe(shown)
        expect(second.checked).toBe(true)
        shown.dispatchEvent(new w.Event('submit', { cancelable: true }))
        shown.dispatchEvent(new w.Event('submit', { cancelable: true }))
        const sent = w.__sent.filter(m => m.type === 'input')
        expect(sent).toMatchObject([{ sessionGuid: 's1', text: 'Answer to your question:\n\nWhich?\n→ Second' }])
        expect(shown.textContent).toContain('Sent')
        event({ type: 'tool_end', toolCallId: 'q1', toolName: 'ask', isError: true })
        event({ type: 'message', message: { role: 'toolResult', toolName: 'ask', toolCallId: 'q1', text: 'Ask interrupted by message', isError: true } })
        event({ type: 'message', message: { role: 'user', text: sent[0].text } })
        expect(form()).toBeNull()
        expect(w.document.querySelector('#messages-history').textContent).not.toMatch(/failed|error/i)
      } finally { dom.window.close() }
    })
  }

  it('can be sent again later when there is no connection, and other tools of that name stay tools', () => {
    const { dom, w, snapshot, form } = fixture()
    try {
      w.__test.setup([{ hostId: 'h1', connected: true, sessions: [{ sessionGuid: 's1', cwd: '/r', owner: 'interactive' }] }], false)
      snapshot('s1', [ask])
      form().dispatchEvent(new w.Event('submit', { cancelable: true }))
      expect(form().textContent).toContain('Send answer')
      expect(w.__sent.filter(m => m.type === 'input')).toEqual([])
      snapshot('s1', [{ ...ask, toolCallId: 'q2', args: { question: 'Hm?' } }])
      expect(form()).toBeNull()
      expect(w.document.querySelector('#messages-live .tool-header').textContent).toBe('ask')
    } finally { dom.window.close() }
  })
})

describe('earlier messages', () => {
  const message = (n) => ({ entryId: `m${n}`, role: 'assistant', text: `text ${n}`, stopReason: 'stop' })
  const button = (w) => [...w.document.querySelectorAll('button.load-older')].map(b => [b.textContent, b.disabled])
  const texts = (w) => w.__test.getCurrentSession().history.map(m => m.entryId)
  const open = (history, extra = {}) => {
    const { dom, w } = createUiFixture()
    w.__test.setup([{ hostId: 'h1', connected: true, sessions: [{ sessionGuid: 's1', cwd: '/r', owner: 'interactive' }] }])
    const snapshot = (history, extra) => w.__test.handleMessage({ type: 'session_snapshot', session: { sessionGuid: 's1', owner: 'interactive', history, ...extra } })
    snapshot(history, { historyTrimmed: true, earlierHistory: true, ...extra })
    const answer = (fields) => w.__test.handleMessage({ type: 'control_response', requestId: w.__sent.findLast(m => m.operation === 'history').requestId, ...fields })
    return { dom, w, snapshot, answer, click: () => w.document.querySelector('button.load-older').click() }
  }

  it('are fetched on demand, put in front, and survive a new snapshot', () => {
    const { dom, w, snapshot, answer, click } = open([message(5), message(6)])
    try {
      expect(button(w)).toEqual([['Load earlier messages', false]])
      click(); click()
      expect(button(w)).toEqual([['Loading…', true]])
      expect(w.__sent.filter(m => m.operation === 'history')).toMatchObject([{ sessionGuid: 's1', before: 'm5' }])
      answer({ success: true, data: { history: { hasMore: true, messages: [message(3), message(4)] } } })
      expect(texts(w)).toEqual(['m3', 'm4', 'm5', 'm6'])
      expect(button(w)).toEqual([['Load earlier messages', false]])
      // Such as after a reconnect.
      snapshot([message(6), message(7)], { historyTrimmed: true, earlierHistory: true })
      expect(texts(w)).toEqual(['m3', 'm4', 'm5', 'm6', 'm7'])
      click()
      answer({ success: true, data: { history: { hasMore: false, complete: true, messages: [message(1), message(2)] } } })
      expect(texts(w)).toHaveLength(7)
      expect(button(w)).toEqual([])
      expect(w.document.querySelector('.history-trimmed')).toBeNull()
      // An agent that restarted has other IDs: start over.
      snapshot([{ ...message(1), entryId: 'other' }])
      expect(texts(w)).toEqual(['other'])
    } finally { dom.window.close() }
  })

  it('never show a message twice, and keep the note when the session itself starts later', () => {
    const { dom, w, snapshot, answer, click } = open([
      { role: 'user', text: 'without an ID' }, { ...message(9), entryId: 'toilet-pi-notice' }, message(5), message(4)])
    try {
      click()
      expect(w.__sent.findLast(m => m.operation === 'history').before).toBe('m5')
      const first = { entryId: 'm3', role: 'user', text: 'without an ID' }
      answer({ success: true, data: { history: { hasMore: false, complete: false, truncated: false, messages: [message(2), first, message(4)] } } })
      expect(texts(w)).toEqual(['m2', 'm3', 'm5', 'm4'])
      expect(button(w)).toEqual([])
      expect(w.document.querySelector('.history-trimmed')).not.toBeNull()
      snapshot([message(5), message(4)], { historyTrimmed: true, earlierHistory: true })
      expect(texts(w)).toEqual(['m2', 'm3', 'm5', 'm4'])
      expect(button(w)).toEqual([])
    } finally { dom.window.close() }
  })

  it('can be asked for again after a failure, and keep the note when nobody can answer', () => {
    const { dom, w, snapshot, answer, click } = open([message(5)])
    try {
      click()
      answer({ success: false, error: { code: 'timeout', message: 'Too slow' } })
      expect(button(w)).toEqual([['Load earlier messages', false]])
      expect(texts(w)).toEqual(['m5'])
      snapshot([message(5)], { historyTrimmed: true })
      expect(button(w)).toEqual([])
      expect(w.document.querySelector('.history-trimmed')).not.toBeNull()
    } finally { dom.window.close() }
  })
})

describe('frontend UI & PWA regressions', () => {
  it('orders chats across hosts and groups projects by their newest message', () => {
    const { dom, w } = createUiFixture()
    try {
      w.__test.setup([
        { hostId: 'h1', sessions: [{ sessionGuid: 'old', cwd: '/repo', lastMessageAt: 1, updatedAt: 100 }] },
        { hostId: 'h2', sessions: [
          { sessionGuid: 'empty', cwd: '/repo', updatedAt: 101 },
          { sessionGuid: 'new', cwd: '/repo', lastMessageAt: 2 },
        ] },
      ])
      const ids = sessions => sessions.map(s => s.sessionGuid)
      expect(ids(w.__test.flattenSessions())).toEqual(['new', 'old', 'empty'])
      expect(w.__test.buildProjects().map(p => ids(p.sessions))).toEqual([['new', 'empty'], ['old']])
    } finally { dom.window.close() }
  })

  it('keeps subagents under the session that started them', () => {
    const { dom, w } = createUiFixture()
    try {
      const at = (sessionGuid, sessionFile, lastMessageAt, fields) => ({ sessionGuid, sessionFile, lastMessageAt, cwd: 'C:\\repo', owner: 'interactive', ...fields })
      const sessions = [
        at('main', 'C:\\s\\--repo--\\1_main.jsonl', 5, { sessionName: 'Main work' }),
        at('other', 'C:\\s\\--repo--\\2_other.jsonl', 8),
        at('zed', 'c:/s/--repo--/1_main/Zed.jsonl', 9, { busy: true }),
        at('amy', 'C:\\s\\--repo--\\1_main\\Amy.jsonl', 7, { cwd: 'C:\\worktree' }),
        at('deep', 'C:\\s\\--repo--\\1_main\\Zed\\Zed.Deep.jsonl', 6),
        at('done', 'C:\\s\\--repo--\\1_main\\Able.jsonl', 2, { owner: null }),
        at('orphan', 'C:\\s\\--repo--\\0_gone\\Orphan.jsonl', 1),
        at('nofile', null, 0),
      ]
      w.__test.setup([
        { hostId: 'h1', connected: true, sessions },
        // The same path on another machine is another session.
        { hostId: 'h2', sessions: [at('elsewhere', 'C:\\s\\--repo--\\1_main\\Amy.jsonl', 0)] },
      ])
      const tree = () => w.__test.groupSubagents().map(s => [s.sessionGuid, ...s.subagents.map(a => a.sessionGuid)])
      expect(tree()).toEqual([['main', 'amy', 'zed', 'deep', 'done'], ['other'], ['orphan'], ['elsewhere'], ['nofile']])
      // Activity moves the session, not the subagents in it.
      sessions[3].lastMessageAt = 20
      expect(tree()[0]).toEqual(['main', 'amy', 'zed', 'deep', 'done'])
      expect(w.__test.buildProjects().map(p => [p.cwd, p.sessions.length])).toEqual([['C:\\repo', 4], ['C:\\repo', 1]])

      const list = w.document.querySelector('#browser-list')
      const toggle = () => list.querySelector('.subagents-toggle')
      const rows = () => [...list.querySelectorAll('.subagent .row-title')].map(el => el.textContent)
      w.__test.renderBrowserList()
      expect(toggle().textContent).toBe('4 subagents1 working')
      expect(rows()).toEqual([])
      toggle().click()
      expect(rows()).toEqual(['Amy', 'Zed', 'Zed.Deep', 'Able'])
      expect(toggle().getAttribute('aria-expanded')).toBe('true')
      // They open like any other session, and the open one stays in the list.
      list.querySelector('.subagent').click()
      expect(w.__sent.at(-1)).toEqual({ type: 'attach', sessionGuid: 'amy' })
      toggle().click()
      expect(rows()).toEqual(['Amy'])
      w.__test.handleMessage({ type: 'session_snapshot', session: { sessionGuid: 'amy', owner: 'interactive', cwd: 'C:\\worktree', history: [] } })
      expect(w.document.querySelector('#session-title').textContent).toBe('Amy')
      expect(w.document.querySelector('#session-subtitle').textContent).toContain('Subagent of Main work')
      const input = w.document.querySelector('#message-input')
      input.value = 'stop that'
      input.dispatchEvent(new w.Event('input'))
      w.document.querySelector('#send-btn').click()
      expect(w.__sent.findLast(m => m.type === 'input')).toMatchObject({ sessionGuid: 'amy', text: 'stop that' })
    } finally { dom.window.close() }
  })

  it('preserves history DOM nodes while streaming updates re-render only the live container', () => {
    const { dom, w } = createUiFixture()
    try {
      const host = {
        hostId: 'h1',
        hostname: 'box',
        connected: true,
        sessions: [{ sessionGuid: 's1', cwd: '/repo', owner: 'interactive', busy: true }],
      }
      w.__test.setup([host])
      w.__test.handleMessage({
        type: 'session_snapshot',
        session: {
          sessionGuid: 's1',
          owner: 'interactive',
          busy: true,
          history: [{ role: 'assistant', text: 'Completed reply', entryId: 'e1' }],
          streamingText: 'Stream 1',
          activeTools: [],
          queuedInputs: [],
        },
      })
      const historyEl = w.document.getElementById('messages-history')
      const firstHistoryNode = historyEl.firstElementChild
      const copyBtn = firstHistoryNode.querySelector('.message-copy')
      copyBtn.classList.add('copied')

      // Streaming update arrives and triggers renderSession
      w.__test.handleMessage({
        type: 'session_event',
        sessionGuid: 's1',
        event: { type: 'assistant_stream_update', text: 'Stream 1 + more' },
      })
      w.__test.renderSession()

      expect(historyEl.firstElementChild).toBe(firstHistoryNode)
      expect(copyBtn.classList.contains('copied')).toBe(true)
      expect(w.document.getElementById('messages-live').textContent).toContain('Stream 1 + more')
    } finally {
      dom.window.close()
    }
  })

  it('clears sticky owner and busy state on authoritative overview updates', () => {
    const { dom, w } = createUiFixture()
    try {
      w.__test.setup([
        {
          hostId: 'h1',
          hostname: 'box',
          connected: true,
          sessions: [{ sessionGuid: 's1', cwd: '/repo', owner: 'interactive', busy: true }],
        },
      ])
      w.__test.getCurrentSession().busy = true
      w.__test.handleMessage({
        type: 'overview',
        hosts: [
          {
            hostId: 'h1',
            hostname: 'box',
            connected: true,
            sessions: [{ sessionGuid: 's1', cwd: '/repo', owner: null, busy: false }],
          },
        ],
      })
      expect(w.__test.getCurrentSession().owner).toBeNull()
      expect(w.__test.getCurrentSession().busy).toBe(false)
    } finally {
      dom.window.close()
    }
  })

  it('shows Working instead of 0 tools called and avoids duplicate working placeholder in collapsed live mode', () => {
    const { dom, w } = createUiFixture()
    try {
      w.__test.setup([
        {
          hostId: 'h1',
          hostname: 'box',
          connected: true,
          sessions: [{ sessionGuid: 's1', cwd: '/repo', owner: 'interactive', busy: true }],
        },
      ])
      w.__test.getCurrentSession().busy = true
      w.__test.setCollapseLiveTurnDetails(true)
      const liveText = w.document.getElementById('messages-live').textContent
      expect(liveText).toContain('Working')
      expect(liveText).not.toContain('0 tools called')
      expect(w.document.getElementById('working-placeholder-row').hidden).toBe(true)
    } finally {
      dom.window.close()
    }
  })

  it('focuses Cancel in confirm modal, does not auto-mint on install modal, and cleans pending launch on send failure', () => {
    const { dom, w } = createUiFixture()
    try {
      w.__test.setup([], false)
      w.__test.openConfirmModal('Kill?')
      expect(w.document.activeElement).toBe(w.document.getElementById('confirm-cancel-btn'))

      w.__test.openInstallationModal()
      expect(w.__fetchCalls).toEqual([])

      w.__test.createNewBackgroundSession({ hostId: 'h1', hostname: 'box', cwd: '/repo' })
      expect(w.__test.getPendingLaunches()).toBe(0)
    } finally {
      dom.window.close()
    }
  })

  it('does not overwrite logout error notice with Logged out on failure and guards composer Enter key', async () => {
    const { dom, w } = createUiFixture()
    try {
      w.__test.setup([
        {
          hostId: 'h1',
          hostname: 'box',
          connected: true,
          sessions: [{ sessionGuid: 's1', cwd: '/repo', owner: 'interactive', busy: false }],
        },
      ])

      // Enter key ignored when composing or send disabled
      const input = w.document.getElementById('message-input')
      const sendBtn = w.document.getElementById('send-btn')
      input.value = 'hello'
      input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
      expect(w.__sent).toHaveLength(0)
      sendBtn.disabled = true
      input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }))
      expect(w.__sent).toHaveLength(0)

      // Failed logout keeps error notice
      w.fetch = async () => ({ ok: false, status: 500, text: async () => '{"message":"Server error"}' })
      const forgetBtn = w.document.getElementById('auth-forget-btn')
      await forgetBtn.onclick()
      expect(w.document.getElementById('notice-bar').textContent).toBe('Server error')
    } finally {
      dom.window.close()
    }
  })

  it('summarizes each session in its sidebar row and labels only noteworthy states', () => {
    const { dom, w } = createUiFixture()
    try {
      const row = (sessionGuid, fields) => ({ sessionGuid, cwd: `/work/${sessionGuid}`, sessionName: `Name ${sessionGuid}`, owner: 'interactive', ...fields })
      w.__test.setup([{ hostId: 'h1', hostname: 'box', connected: true, sessions: [
        row('idle', { lastMessageAt: Date.now() - 5 * 60_000 }), row('busy', { busy: true }), row('queued', { busy: true, queuedInputCount: 2 }),
        row('detached', { owner: 'background' }), row('closed', { owner: null }),
      ] }])
      w.document.getElementById('view-sessions-btn').click()
      const rows = Object.fromEntries([...w.document.querySelectorAll('.list-item')].map((el) => [
        el.querySelector('.row-title').textContent, [...el.querySelectorAll('.row-meta, .row-state')].map((part) => part.textContent)]))
      expect(rows).toEqual({
        'Name idle': ['5m', 'idle • box'], 'Name busy': ['busy • box', 'Working'], 'Name queued': ['queued • box', '2 queued'],
        'Name detached': ['detached • box', 'Background'], 'Name closed': ['closed • box', 'Inactive'],
      })
    } finally { dom.window.close() }
  })

  it('offers a new session in the main area after selecting a project', () => {
    const { dom, w } = createUiFixture()
    try {
      w.__test.setup([{ hostId: 'h1', hostname: 'box', canLaunch: true, sessions: [{ sessionGuid: 's1', cwd: '/repo', owner: 'interactive' }] }])
      w.document.getElementById('view-projects-btn').click()
      w.document.querySelector('.project-select').click()
      expect(w.__sent.at(-1)).toEqual({ type: 'attach', sessionGuid: null })
      const action = w.document.getElementById('empty-action-btn')
      expect([action.hidden, action.disabled, action.textContent]).toEqual([false, false, 'New session'])
      w.prompt = () => '/repo'
      action.click()
      expect(w.__sent.at(-1)).toMatchObject({ type: 'control_request', operation: 'new', cwd: '/repo' })
    } finally { dom.window.close() }
  })

  it('uses compact thinking keys instead of full message text', () => {
    const { dom, w } = createUiFixture()
    try {
      const longText = 'X'.repeat(50000)
      const key = w.__test.getThinkingKey({ role: 'assistant', timestamp: 123, text: longText, thinkingText: longText })
      expect(key.length).toBeLessThan(200)
      const entryKey = w.__test.getThinkingKey({ entryId: 'entry-42', role: 'assistant', text: longText })
      expect(entryKey).toContain('entry-42')
    } finally {
      dom.window.close()
    }
  })
})
