import type { InputReceipt, SanitizedMessage, SessionEvent } from './protocol.js'

type StoredState = Exclude<InputReceipt['state'], 'unknown'>
interface InputRecord {
  inputId: string
  sessionGuid: string
  fingerprint: string
  state: StoredState
  message?: string
  /** Runner connection it was written to; null until then. */
  runner: string | null
  /** Host-clock time of the newest message known when it was sent. null disables matching by text. */
  after: number | null
  /** The runner reports input_status, so queue removal alone says nothing about execution. */
  reportsStatus: boolean
}

const MAX_RECORDS = 1024
const MAX_FINGERPRINT_CHARS = 4096
export const DROPPED_BEFORE_CONFIRMING = 'The connection to the agent dropped before it confirmed this message. It may still arrive.'
export const REMOVED_WITHOUT_RUNNING = 'The agent removed this message from its queue without confirming that it ran.'

function fingerprint(text: string): string {
  return text.trim().slice(0, MAX_FINGERPRINT_CHARS)
}

/**
 * Follows web inputs from the server to the agent. A successful socket write proves nothing on a frozen
 * connection, so an input counts as delivered only once the runner reports it. Nothing is resent from here:
 * runners do not all de-duplicate, so only the user may decide to run a message again.
 */
export function createInputReceipts(publish: (receipt: InputReceipt) => void) {
  const records = new Map<string, InputRecord>()

  function toReceipt(record: InputRecord): InputReceipt {
    return {
      inputId: record.inputId, sessionGuid: record.sessionGuid, state: record.state,
      ...(record.message ? { message: record.message } : {}),
    }
  }

  function settle(inputId: string | null | undefined, state: StoredState, message?: string, deliveredAt?: number): void {
    const record = inputId ? records.get(inputId) : undefined
    if (!record || record.state === 'delivered' || record.state === state) return
    record.state = state
    record.message = message
    if (state === 'delivered') {
      // One transcript row must never confirm two inputs with the same text.
      for (const other of records.values()) {
        if (other === record || other.after === null || other.sessionGuid !== record.sessionGuid || other.fingerprint !== record.fingerprint) continue
        other.after = deliveredAt ? Math.max(other.after, deliveredAt) : null
      }
    }
    publish(toReceipt(record))
  }

  return {
    settle,
    get(inputId: string): InputReceipt | null {
      const record = records.get(inputId)
      return record ? toReceipt(record) : null
    },
    accept(inputId: string, sessionGuid: string, text: string): void {
      const record: InputRecord = { inputId, sessionGuid, fingerprint: fingerprint(text), state: 'accepted', runner: null, after: null, reportsStatus: false }
      records.set(inputId, record)
      if (records.size > MAX_RECORDS) records.delete(records.keys().next().value!)
      publish(toReceipt(record))
    },
    sent(inputId: string, runner: string, newestMessageAt: number): void {
      const record = records.get(inputId)
      if (!record) return
      record.runner = runner
      record.after = newestMessageAt
    },
    runnerEvent(event: SessionEvent | undefined): void {
      if (event?.type === 'message' && event.message?.role === 'user') {
        settle(event.message.remoteInputId, 'delivered', undefined, event.message.timestamp)
      } else if (event?.type === 'remote_input_failed') {
        settle(event.inputId, 'failed', 'The agent could not accept this message.')
      } else if (event?.type === 'input_status') {
        const record = records.get(event.input.inputId)
        if (!record || record.sessionGuid !== event.input.sessionGuid) return
        record.reportsStatus = true
        if (['running', 'settled', 'aborted'].includes(event.input.state)) settle(record.inputId, 'delivered')
        else if (event.input.state === 'failed') settle(record.inputId, 'failed', 'The agent could not accept this message.')
        else if (event.input.state === 'unknown') settle(record.inputId, 'unconfirmed', REMOVED_WITHOUT_RUNNING)
      } else if (event?.type === 'queued_input_remove') {
        const record = event.inputId ? records.get(event.inputId) : undefined
        if (!record || record.reportsStatus) return
        // pi acknowledges slash commands this way because they produce no user message.
        if (record.fingerprint.startsWith('/')) settle(record.inputId, 'delivered')
        else settle(record.inputId, 'unconfirmed', REMOVED_WITHOUT_RUNNING)
      }
    },
    /** Returns the inputs that were still waiting on this runner. */
    runnerClosed(runner: string): string[] {
      const waiting = [...records.values()].filter(r => r.runner === runner && r.state === 'accepted')
      for (const record of waiting) settle(record.inputId, 'unconfirmed', DROPPED_BEFORE_CONFIRMING)
      return waiting.map(r => r.inputId)
    },
    /** A runner can process an input while disconnected; its transcript then shows it. */
    reconcile(sessionGuid: string, history: SanitizedMessage[]): void {
      const open = [...records.values()].filter(r => r.sessionGuid === sessionGuid && r.state !== 'delivered' && r.runner)
      if (!open.length) return
      const rows = history.filter(row => row.role === 'user')
      for (const row of rows) if (row.remoteInputId) settle(row.remoteInputId, 'delivered', undefined, row.timestamp)
      for (const record of open) {
        const after = record.after
        if (records.get(record.inputId)?.state === 'delivered' || after === null) continue
        const row = rows.find(r => !r.remoteInputId && (r.timestamp || 0) > after && fingerprint(r.text || '') === record.fingerprint)
        if (row) settle(record.inputId, 'delivered', undefined, row.timestamp)
      }
    },
  }
}
