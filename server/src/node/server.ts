import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  ADMIN_COOKIE_MAX_AGE_SECONDS,
  ADMIN_COOKIE_NAME,
  clearCookie,
  createAdminSessionToken,
  createMachineToken,
  getConnectionAuthFromToken,
  hasMatchingToken,
  serializeCookie,
  verifyAdminSessionCookie,
  type ConnectionAuth,
} from '../shared/auth.js'
import { createServerCore } from '../shared/server-core.js'
import { authenticateOrchestratorHeader, issueOrchestratorToken } from '../shared/orchestrator-auth.js'
import type { ServerConfig, Timers } from '../shared/types.js'
import { createNodeTransport, type NodeTransport } from './transport.js'

const MAX_REQUEST_BODY_BYTES = 16 * 1024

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
  const messageQueues = new Map<string, Promise<void>>()

  const server = createServer(async (req, res) => {
    let isAuthPath = false
    try {
      const requestUrl = getRequestUrl(req)
      isAuthPath = requestUrl.pathname.startsWith('/auth/')

      if (requestUrl.pathname === '/auth/login') {
        await handleLoginRequest(req, res)
        return
      }

      if (requestUrl.pathname === '/auth/logout') {
        await handleLogoutRequest(req, res)
        return
      }

      if (requestUrl.pathname === '/auth/status') {
        await handleStatusRequest(req, res)
        return
      }

      if (requestUrl.pathname === '/auth/orchestrator-token') {
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST')
          return
        }
        const result = await issueOrchestratorToken(
          serverToken,
          req.headers.cookie || null,
          isAllowedWebSocketOrigin(req),
          await readRequestBody(req),
        )
        sendJson(res, result.status, result.data, { cacheControl: 'no-store' })
        return
      }

      if (requestUrl.pathname === '/auth/machine-token') {
        await handleMachineTokenRequest(req, res)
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

      const auth = await authorizeWebSocketRequest(req, requestUrl)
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

    ws.on('message', (data) => {
      const payload = data.toString()
      const previous = messageQueues.get(connId) || Promise.resolve()
      const next = previous
        .then(() => core.onMessage(connId, payload))
        .catch((error) => {
          log(`message handling failed for ${connId}: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          if (messageQueues.get(connId) === next) {
            messageQueues.delete(connId)
          }
        })
      messageQueues.set(connId, next)
    })

    ws.on('close', (code, reason) => {
      messageQueues.delete(connId)
      core.onClose(connId)
      transport.unregister(connId)
      log(`socket closed: ${connId} code=${code} reason=${reason.toString() || '(none)'}`)
    })

    ws.on('error', (error) => {
      log(`socket error: ${error.message}`)
    })
  })

  async function handleLoginRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }

    const body = await readRequestBody(req)
    const token = extractTokenFromBody(body, req.headers['content-type'])
    if (!hasMatchingToken(serverToken, token)) {
      sendJson(res, 401, { ok: false, message: 'Unauthorized' }, { cacheControl: 'no-store' })
      return
    }

    const sessionToken = await createAdminSessionToken(serverToken, {
      expiresInSeconds: ADMIN_COOKIE_MAX_AGE_SECONDS,
    })

    sendJson(
      res,
      200,
      { ok: true },
      {
        cacheControl: 'no-store',
        setCookie: serializeCookie(ADMIN_COOKIE_NAME, sessionToken, {
          path: '/',
          httpOnly: true,
          secure: isSecureRequest(req),
          sameSite: 'Strict',
          maxAge: ADMIN_COOKIE_MAX_AGE_SECONDS,
        }),
      },
    )
  }

  async function handleLogoutRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }

    if (!isAllowedWebSocketOrigin(req)) {
      sendJson(res, 403, { ok: false, message: 'Forbidden' }, { cacheControl: 'no-store' })
      return
    }

    sendJson(
      res,
      200,
      { ok: true },
      {
        cacheControl: 'no-store',
        setCookie: clearCookie(ADMIN_COOKIE_NAME, {
          path: '/',
          httpOnly: true,
          secure: isSecureRequest(req),
          sameSite: 'Strict',
        }),
      },
    )
  }

  async function handleStatusRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }

    const auth = await verifyAdminSessionCookie(
      serverToken,
      req.headers.cookie || null,
      ADMIN_COOKIE_NAME,
    )

    sendJson(
      res,
      200,
      {
        authenticated: auth?.kind === 'admin',
      },
      { cacheControl: 'no-store' },
    )
  }

  async function handleMachineTokenRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }

    if (!isAllowedWebSocketOrigin(req)) {
      sendJson(res, 403, { ok: false, message: 'Forbidden' }, { cacheControl: 'no-store' })
      return
    }

    const auth = await verifyAdminSessionCookie(
      serverToken,
      req.headers.cookie || null,
      ADMIN_COOKIE_NAME,
    )
    if (auth?.kind !== 'admin') {
      sendJson(res, 401, { ok: false, message: 'Unauthorized' }, { cacheControl: 'no-store' })
      return
    }

    const machineToken = await createMachineToken(serverToken, randomUUID())
    sendJson(
      res,
      200,
      {
        token: machineToken,
      },
      { cacheControl: 'no-store' },
    )
  }

  async function authorizeWebSocketRequest(req: IncomingMessage, requestUrl: URL) {
    if (req.headers.authorization) return authenticateOrchestratorHeader(serverToken, req.headers.authorization)
    const bearerAuth = await getConnectionAuthFromToken(serverToken, requestUrl.searchParams.get('token'))
    if (bearerAuth?.kind === 'machine') return bearerAuth
    if (bearerAuth) return null

    if (!isAllowedWebSocketOrigin(req)) return null
    return verifyAdminSessionCookie(serverToken, req.headers.cookie || null, ADMIN_COOKIE_NAME)
  }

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
    if (explicitPublicOrigin) {
      return explicitPublicOrigin
    }
    return getRequestBaseUrl(req)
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
  if (filePath.endsWith('.ico')) return 'image/x-icon'
  return 'text/plain; charset=utf-8'
}

function safeGetOrigin(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new HttpError(413, 'Payload too large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function extractTokenFromBody(body: string, contentType: string | string[] | undefined): string | null {
  const normalizedType = Array.isArray(contentType) ? contentType[0] : contentType || ''
  if (normalizedType.includes('application/json')) {
    try {
      const parsed = JSON.parse(body)
      return typeof parsed?.token === 'string' ? parsed.token : null
    } catch {
      return null
    }
  }

  if (normalizedType.includes('application/x-www-form-urlencoded')) {
    return new URLSearchParams(body).get('token')
  }

  try {
    const parsed = JSON.parse(body)
    return typeof parsed?.token === 'string' ? parsed.token : null
  } catch {
    return new URLSearchParams(body).get('token')
  }
}

function getSecurityHeaders(contentType: string, cacheControl?: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self' ws: wss:",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join('; '),
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
  }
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
