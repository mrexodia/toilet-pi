import {
  applySecurityHeaders,
  authorizeWebSocketCredentials,
  createMessageQueue,
  handleAuthEndpoint,
  MAX_AUTH_BODY_BYTES,
  safeGetOrigin,
  type AuthEndpoint,
} from '../shared/http.js'
import { createServerCore } from '../shared/server-core.js'
import type { ServerConfig, ServerCore, Timers } from '../shared/types.js'
import { createCloudflareTransport } from './transport.js'

const DEFAULT_WS_PATH = '/ws'
const DEFAULT_CF_HISTORY_BYTES = 768 * 1024
const MAX_CF_HISTORY_BYTES = 900 * 1024
const DEFAULT_CF_MAX_INACTIVE_HISTORY_BYTES = 16 * 1024 * 1024

const AUTH_SUFFIXES: ReadonlyArray<[string, AuthEndpoint]> = [
  ['/auth/login', 'login'],
  ['/auth/logout', 'logout'],
  ['/auth/status', 'status'],
  ['/auth/orchestrator-token', 'orchestrator-token'],
  ['/auth/machine-token', 'machine-token'],
]

interface AssetFetcher {
  fetch(request: Request): Promise<Response>
}

interface DurableObjectIdLike {}

interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike
  get(id: DurableObjectIdLike): DurableObjectStubLike
}

interface Env {
  ASSETS: AssetFetcher
  TOILET_PI_HUB: DurableObjectNamespaceLike
  TOILET_PI_SERVER_TOKEN: string
  TOILET_PI_SERVER_HISTORY_BYTES?: string
}

type AcceptedWebSocket = WebSocket & {
  accept(): void
}

declare const WebSocketPair: {
  new (): { 0: WebSocket; 1: WebSocket }
}

export class ToiletPiHub {
  private readonly core: ServerCore
  private readonly env: Env
  private readonly config: ServerConfig
  private readonly connections = new Map<string, WebSocket>()
  private readonly messages: ReturnType<typeof createMessageQueue>

  constructor(_state: unknown, env: Env) {
    this.env = env

    const timers: Timers = {
      setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
    }

    const parsedHistoryBytes = Number.parseInt(env.TOILET_PI_SERVER_HISTORY_BYTES || '', 10)
    const maxSessionHistoryBytes = Number.isFinite(parsedHistoryBytes) && parsedHistoryBytes > 0
      ? Math.min(MAX_CF_HISTORY_BYTES, Math.max(1, parsedHistoryBytes))
      : DEFAULT_CF_HISTORY_BYTES

    this.config = {
      serverToken: env.TOILET_PI_SERVER_TOKEN,
      publicUrl: '',
      publicServerUrl: '',
      wsPath: DEFAULT_WS_PATH,
      maxSessionHistoryBytes,
      maxTotalInactiveHistoryBytes: DEFAULT_CF_MAX_INACTIVE_HISTORY_BYTES,
      log: (message) => console.log(`[${new Date().toISOString()}] ${message}`),
    }

    this.core = createServerCore(createCloudflareTransport(this.connections), timers, this.config)
    this.messages = createMessageQueue(
      (connId, payload) => this.core.onMessage(connId, payload),
      (connId, error) =>
        console.log(
          `[${new Date().toISOString()}] message handling failed for ${connId}: ${error instanceof Error ? error.message : String(error)}`,
        ),
    )
  }

  async fetch(request: Request): Promise<Response> {
    this.updatePublicUrls(request.url)

    if (!isWebSocketRequest(request)) {
      return plainTextResponse('Expected WebSocket upgrade', 426)
    }

    const url = new URL(request.url)
    const auth = await authorizeWebSocketCredentials({
      serverToken: this.env.TOILET_PI_SERVER_TOKEN,
      authorization: request.headers.get('authorization'),
      queryToken: url.searchParams.get('token'),
      originAllowed: isAllowedWebSocketOrigin(request),
      cookieHeader: request.headers.get('cookie'),
    })
    if (!auth) {
      return plainTextResponse('Unauthorized', 401)
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1] as AcceptedWebSocket
    const connId = globalThis.crypto?.randomUUID?.() || `cf-${Date.now()}-${Math.random()}`

    server.accept()
    this.connections.set(connId, server)
    this.attachSocket(connId, server)
    this.core.onConnect(connId, request.headers.get('cf-connecting-ip') || 'unknown', auth)

    return new Response(null, {
      status: 101,
      webSocket: client,
    } as ResponseInit & { webSocket: WebSocket })
  }

  private attachSocket(connId: string, ws: AcceptedWebSocket): void {
    ws.addEventListener('message', (event) => {
      this.messages.enqueue(connId, decodeWebSocketMessage((event as MessageEvent).data))
    })

    ws.addEventListener('close', (event) => {
      this.connections.delete(connId)
      this.messages.clear(connId)
      this.core.onClose(connId)
      const close = event as CloseEvent
      console.log(
        `[${new Date().toISOString()}] socket closed: ${connId} code=${close.code} reason=${close.reason || '(none)'}`,
      )
      try {
        ws.close(close.code, close.reason)
      } catch {
        // The runtime may already have completed the close handshake.
      }
    })

    ws.addEventListener('error', (event) => {
      const error = (event as ErrorEvent).error
      const message = error instanceof Error ? error.message : 'WebSocket error'
      console.log(`[${new Date().toISOString()}] socket error: ${message}`)
      this.connections.delete(connId)
      this.messages.clear(connId)
      this.core.onClose(connId)
    })
  }

  private updatePublicUrls(requestUrl: string): void {
    const inferred = inferPublicUrls(requestUrl)
    this.config.publicUrl = inferred.publicUrl
    this.config.publicServerUrl = inferred.publicServerUrl
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    for (const [suffix, endpoint] of AUTH_SUFFIXES) {
      if (url.pathname.endsWith(suffix)) {
        const result = await handleAuthEndpoint(endpoint, {
          method: request.method,
          serverToken: env.TOILET_PI_SERVER_TOKEN,
          cookieHeader: request.headers.get('cookie'),
          originAllowed: isAllowedWebSocketOrigin(request),
          isSecure: url.protocol === 'https:',
          contentType: request.headers.get('content-type'),
          readBody: () => readRequestBodyLimited(request, MAX_AUTH_BODY_BYTES),
          randomId: () => globalThis.crypto?.randomUUID?.() || `machine-${Date.now()}-${Math.random()}`,
        })
        if (result.kind === 'method-not-allowed') {
          return methodNotAllowedResponse(result.allow)
        }
        return jsonResponse(
          result.data,
          result.status,
          result.setCookie ? { 'Set-Cookie': result.setCookie } : {},
        )
      }
    }

    if (isWebSocketRequest(request) && url.pathname.endsWith(DEFAULT_WS_PATH)) {
      const id = env.TOILET_PI_HUB.idFromName('hub')
      return env.TOILET_PI_HUB.get(id).fetch(request)
    }

    const assetResponse = await env.ASSETS.fetch(request)
    return withSecurityHeaders(assetResponse)
  },
}

function isWebSocketRequest(request: Request): boolean {
  return request.headers.get('upgrade')?.toLowerCase() === 'websocket'
}

function inferPublicUrls(requestUrl: string): { publicUrl: string; publicServerUrl: string } {
  const url = new URL(requestUrl)
  const publicUrl = new URL(url.toString())
  const publicPathname = normalizePublicPathname(url.pathname)

  publicUrl.pathname = publicPathname
  publicUrl.search = ''
  publicUrl.hash = ''

  const publicServerUrl = new URL(publicUrl.toString())
  if (publicServerUrl.protocol === 'https:') publicServerUrl.protocol = 'wss:'
  else if (publicServerUrl.protocol === 'http:') publicServerUrl.protocol = 'ws:'
  publicServerUrl.pathname = getWebSocketPathname(publicPathname)

  return {
    publicUrl: publicUrl.toString(),
    publicServerUrl: publicServerUrl.toString(),
  }
}

function normalizePublicPathname(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  if (pathname.endsWith(DEFAULT_WS_PATH)) {
    return pathname.slice(0, -DEFAULT_WS_PATH.length) || '/'
  }
  if (pathname.endsWith('/index.html')) {
    return pathname.slice(0, -'/index.html'.length) || '/'
  }
  return pathname
}

function getWebSocketPathname(publicPathname: string): string {
  if (publicPathname === '/') return DEFAULT_WS_PATH
  return `${publicPathname.replace(/\/+$/, '')}${DEFAULT_WS_PATH}`
}

function decodeWebSocketMessage(message: unknown): string {
  if (typeof message === 'string') return message
  if (message instanceof ArrayBuffer) return new TextDecoder().decode(message)
  if (ArrayBuffer.isView(message)) {
    return new TextDecoder().decode(
      message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength),
    )
  }
  return String(message ?? '')
}

async function readRequestBodyLimited(
  request: Request,
  maxBytes = MAX_AUTH_BODY_BYTES,
): Promise<{ ok: true; body: string } | { ok: false }> {
  const reader = request.body?.getReader()
  if (!reader) return { ok: true, body: '' }

  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) {
      await reader.cancel()
      return { ok: false }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return { ok: true, body: new TextDecoder().decode(bytes) }
}

function isAllowedWebSocketOrigin(request: Request): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  return safeGetOrigin(origin) === new URL(request.url).origin
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  applySecurityHeaders(headers)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  applySecurityHeaders(headers)
  return new Response(`${JSON.stringify(payload)}\n`, { status, headers })
}

function plainTextResponse(body: string, status = 200): Response {
  const headers = new Headers({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  applySecurityHeaders(headers)
  return new Response(body, { status, headers })
}

function methodNotAllowedResponse(allowedMethod: string): Response {
  const headers = new Headers({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    Allow: allowedMethod,
  })
  applySecurityHeaders(headers)
  return new Response('Method not allowed', { status: 405, headers })
}
