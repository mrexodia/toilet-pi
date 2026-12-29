import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import type { ConnectionAuth } from '../shared/auth.js'
import {
  authorizeWebSocketCredentials,
  createMessageQueue,
  getSecurityHeaders,
  handleAuthEndpoint,
  MAX_AUTH_BODY_BYTES,
  safeGetOrigin,
  type AuthEndpoint,
} from '../shared/http.js'
import { createServerCore } from '../shared/server-core.js'
import type { ServerConfig, Timers } from '../shared/types.js'
import { createNodeTransport, type NodeTransport } from './transport.js'

const AUTH_ENDPOINTS: Record<string, AuthEndpoint> = {
  '/auth/login': 'login',
  '/auth/logout': 'logout',
  '/auth/status': 'status',
  '/auth/machine-token': 'machine-token',
  '/auth/orchestrator-token': 'orchestrator-token',
}

export class HttpError extends Error {
  readonly statusCode: number

  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

export interface NodeServerOptions {
  port: number
  wsPath: string
  publicUrl: string
  publicServerUrl: string
  publicDir: string
  serverToken: string
  hasExplicitPublicUrl?: boolean
  trustProxy?: boolean
  maxSessionHistoryBytes?: number
  maxTotalInactiveHistoryBytes?: number
  /** Agent connections silent for two of these intervals are closed; browsers get six. */
  heartbeatMs?: number
  log?: (message: string) => void
}

export interface NodeServerInstance {
  server: Server
  wss: WebSocketServer
  transport: NodeTransport
  core: ReturnType<typeof createServerCore>
}

export function createNodeServer(options: NodeServerOptions): NodeServerInstance {
  const {
    port,
    wsPath,
    publicUrl,
    publicServerUrl,
    publicDir,
    serverToken,
    hasExplicitPublicUrl = false,
    trustProxy = false,
  } = options

  const log =
    options.log ??
    ((message: string) => {
      console.log(`[${new Date().toISOString()}] ${message}`)
    })

  const publicUrlProtocol = new URL(publicUrl).protocol.replace(/:$/, '') || 'http'
  const explicitPublicOrigin = hasExplicitPublicUrl ? new URL(publicUrl).origin : null
  const shouldTrustProxy = trustProxy || hasExplicitPublicUrl

  const transport = createNodeTransport()
  const timers: Timers = {
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as NodeJS.Timeout),
  }
  const config: ServerConfig = {
    serverToken,
    publicUrl,
    publicServerUrl,
    wsPath,
    maxSessionHistoryBytes: options.maxSessionHistoryBytes,
    maxTotalInactiveHistoryBytes: options.maxTotalInactiveHistoryBytes,
    log,
  }
  const core = createServerCore(transport, timers, config)
  const connectionIds = new WeakMap<WebSocket, string>()
  const connectionAuth = new WeakMap<WebSocket, ConnectionAuth>()
  const messages = createMessageQueue(
    (connId, payload) => core.onMessage(connId, payload),
    (connId, error) => log(`message handling failed for ${connId}: ${error instanceof Error ? error.message : String(error)}`),
  )

  const server = createServer(async (req, res) => {
    let isAuthPath = false
    try {
      const requestUrl = getRequestUrl(req)
      isAuthPath = requestUrl.pathname.startsWith('/auth/')

      const authEndpoint = AUTH_ENDPOINTS[requestUrl.pathname]
      if (authEndpoint) {
        const rawContentType = req.headers['content-type']
        const result = await handleAuthEndpoint(authEndpoint, {
          method: req.method || '',
          serverToken,
          cookieHeader: req.headers.cookie || null,
          originAllowed: isAllowedWebSocketOrigin(req),
          isSecure: isSecureRequest(req),
          contentType: Array.isArray(rawContentType) ? rawContentType[0] : rawContentType,
          readBody: () => readRequestBodyLimited(req),
          randomId: () => randomUUID(),
        })
        if (result.kind === 'method-not-allowed') {
          sendMethodNotAllowed(res, result.allow)
        } else {
          sendJson(res, result.status, result.data, {
            cacheControl: 'no-store',
            ...(result.setCookie ? { setCookie: result.setCookie } : {}),
          })
        }
        return
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET, HEAD')
        return
      }

      const filePath = resolvePublicPath(publicDir, requestUrl.pathname)
      if (!filePath) {
        sendText(res, 404, 'Not found')
        return
      }

      let fileStat
      try {
        fileStat = await stat(filePath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') {
          sendText(res, 404, 'Not found')
          return
        }
        throw error
      }

      if (!fileStat.isFile()) {
        sendText(res, 404, 'Not found')
        return
      }

      const contentType = getContentType(filePath)
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          ...getSecurityHeaders(contentType),
          'Content-Length': String(fileStat.size),
        })
        res.end()
        return
      }

      let content: Buffer
      try {
        content = await readFile(filePath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') {
          sendText(res, 404, 'Not found')
          return
        }
        throw error
      }

      sendBuffer(res, 200, content, contentType)
    } catch (error) {
      if (error instanceof HttpError) {
        if (isAuthPath) {
          sendJson(res, error.statusCode, { ok: false, message: error.message }, { cacheControl: 'no-store' })
        } else {
          sendText(res, error.statusCode, error.message, { cacheControl: 'no-store' })
        }
        return
      }
      log(`http request failed: ${error instanceof Error ? error.message : String(error)}`)
      sendText(res, 500, 'Internal server error', { cacheControl: 'no-store' })
    }
  })

  server.requestTimeout = 30_000
  server.headersTimeout = 15_000

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const requestUrl = getRequestUrl(req)
      if (requestUrl.pathname !== wsPath) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
        socket.destroy()
        return
      }

      const auth = await authorizeWebSocketCredentials({
        serverToken,
        authorization: req.headers.authorization,
        queryToken: requestUrl.searchParams.get('token'),
        originAllowed: isAllowedWebSocketOrigin(req),
        cookieHeader: req.headers.cookie,
      })
      if (!auth) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }

      const connId = randomUUID()
      wss.handleUpgrade(req, socket, head, (ws) => {
        connectionIds.set(ws, connId)
        connectionAuth.set(ws, auth)
        transport.register(connId, ws)
        wss.emit('connection', ws, req)
      })
    })().catch((error) => {
      if (error instanceof HttpError && error.statusCode === 400) {
        try {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        } catch {
          // Ignore.
        }
        socket.destroy()
        return
      }
      log(`upgrade failed: ${error instanceof Error ? error.message : String(error)}`)
      try {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n')
      } catch {
        // Ignore.
      }
      socket.destroy()
    })
  })

  wss.on('connection', (ws, req) => {
    const connId = connectionIds.get(ws)
    if (!connId) {
      try {
        ws.close(1011, 'Missing connection id')
      } catch {
        // Ignore.
      }
      return
    }

    const remote = req.socket.remoteAddress || 'unknown'
    const auth = connectionAuth.get(ws) || null
    core.onConnect(connId, remote, auth)

    // Without this, writes to a frozen peer appear to succeed until TCP gives up, many minutes later.
    // Count any received bytes: a pong can wait behind a large transcript on a slow link. Browsers get longer
    // because their pong waits behind transcripts we send them, and they detect a frozen connection themselves.
    const maxMissed = auth?.kind === 'machine' ? 2 : 6
    let missed = 0
    let bytesRead = req.socket.bytesRead
    const heartbeat = setInterval(() => {
      if (req.socket.bytesRead !== bytesRead) missed = 0
      bytesRead = req.socket.bytesRead
      if (missed >= maxMissed) {
        log(`heartbeat timed out: ${connId}`)
        ws.terminate()
        return
      }
      missed += 1
      if (ws.readyState === ws.OPEN) ws.ping()
    }, options.heartbeatMs ?? 10_000)
    heartbeat.unref()

    ws.on('message', (data) => {
      messages.enqueue(connId, data.toString())
    })

    ws.on('close', (code, reason) => {
      clearInterval(heartbeat)
      messages.clear(connId)
      core.onClose(connId)
      transport.unregister(connId)
      log(`socket closed: ${connId} code=${code} reason=${reason.toString() || '(none)'}`)
    })

    ws.on('error', (error) => {
      log(`socket error: ${error.message}`)
    })
  })

  function getRequestUrl(req: IncomingMessage): URL {
    const baseUrl = getRequestBaseUrl(req)
    try {
      return new URL(req.url || '/', baseUrl)
    } catch {
      throw new HttpError(400, 'Bad request')
    }
  }

  function getRequestBaseUrl(req: IncomingMessage): string {
    const rawHost = req.headers.host
    const host = rawHost === undefined ? `localhost:${port}` : String(rawHost).trim()
    if (!host || /[\s/?#@\\]/.test(host)) {
      throw new HttpError(400, 'Bad request')
    }

    let protocol = publicUrlProtocol
    const rawForwardedProto = req.headers['x-forwarded-proto']
    if (shouldTrustProxy && rawForwardedProto !== undefined) {
      const forwardedProto = String(Array.isArray(rawForwardedProto) ? rawForwardedProto[0] : rawForwardedProto)
        .split(',')[0]
        .trim()
        .toLowerCase()
      if (forwardedProto) {
        if (forwardedProto !== 'http' && forwardedProto !== 'https') {
          throw new HttpError(400, 'Bad request')
        }
        protocol = forwardedProto
      }
    }

    const candidate = `${protocol}://${host}`
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new HttpError(400, 'Bad request')
      }
      return parsed.origin
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, 'Bad request')
    }
  }

  function getExpectedBrowserOrigin(req: IncomingMessage): string {
    return explicitPublicOrigin || getRequestBaseUrl(req)
  }

  function isSecureRequest(req: IncomingMessage): boolean {
    return getExpectedBrowserOrigin(req).startsWith('https://')
  }

  function isAllowedWebSocketOrigin(req: IncomingMessage): boolean {
    const origin = String(req.headers.origin || '').trim()
    if (!origin) return false
    return safeGetOrigin(origin) === getExpectedBrowserOrigin(req)
  }

  return { server, wss, transport, core }
}

export function resolvePublicPath(publicDir: string, requestPath: string): string | null {
  if (requestPath.includes('\0')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(requestPath)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null
  const pathname = decoded === '/' ? '/index.html' : decoded
  const baseDir = path.resolve(publicDir)
  const fullPath = path.resolve(baseDir, pathname.replace(/^\/+/, ''))
  const rel = path.relative(baseDir, fullPath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return fullPath
}

export function getContentType(filePath: string): string {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8'
  if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8'
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8'
  if (filePath.endsWith('.json')) return 'application/json; charset=utf-8'
  if (filePath.endsWith('.webmanifest')) return 'application/manifest+json; charset=utf-8'
  if (filePath.endsWith('.svg')) return 'image/svg+xml'
  if (filePath.endsWith('.png')) return 'image/png'
  if (filePath.endsWith('.woff2')) return 'font/woff2'
  if (filePath.endsWith('.ico')) return 'image/x-icon'
  return 'text/plain; charset=utf-8'
}

async function readRequestBodyLimited(
  req: IncomingMessage,
): Promise<{ ok: true; body: string } | { ok: false }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_AUTH_BODY_BYTES) {
      return { ok: false }
    }
    chunks.push(buffer)
  }
  return { ok: true, body: Buffer.concat(chunks).toString('utf8') }
}

function sendBuffer(
  res: ServerResponse,
  statusCode: number,
  content: Buffer,
  contentType: string,
  options: { cacheControl?: string; setCookie?: string } = {},
): void {
  res.writeHead(statusCode, {
    ...getSecurityHeaders(contentType, options.cacheControl),
    'Content-Length': String(content.byteLength),
    ...(options.setCookie ? { 'Set-Cookie': options.setCookie } : {}),
  })
  res.end(content)
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  body: string,
  options: { cacheControl?: string; setCookie?: string } = {},
): void {
  const buffer = Buffer.from(body, 'utf8')
  res.writeHead(statusCode, {
    ...getSecurityHeaders('text/plain; charset=utf-8', options.cacheControl),
    'Content-Length': String(buffer.byteLength),
    ...(options.setCookie ? { 'Set-Cookie': options.setCookie } : {}),
  })
  res.end(buffer)
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  options: { cacheControl?: string; setCookie?: string } = {},
): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
  sendBuffer(res, statusCode, body, 'application/json; charset=utf-8', options)
}

function sendMethodNotAllowed(res: ServerResponse, allowedMethod: string): void {
  res.writeHead(405, {
    ...getSecurityHeaders('text/plain; charset=utf-8', 'no-store'),
    Allow: allowedMethod,
  })
  res.end('Method not allowed')
}
