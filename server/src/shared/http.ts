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
} from './auth.js'
import { authenticateOrchestratorHeader, issueOrchestratorToken } from './orchestrator-auth.js'

export const MAX_AUTH_BODY_BYTES = 16 * 1024

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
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
})

export function getSecurityHeaders(contentType: string, cacheControl?: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    ...SECURITY_HEADERS,
    ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
  }
}

export function applySecurityHeaders(headers: Headers): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(key, value)
  }
}

export function safeGetOrigin(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

export function extractTokenFromBody(body: string, contentType?: string | null): string | null {
  const normalizedType = contentType || ''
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

export async function authorizeWebSocketCredentials(input: {
  serverToken: string
  authorization: string | null | undefined
  queryToken: string | null | undefined
  originAllowed: boolean
  cookieHeader: string | null | undefined
}): Promise<ConnectionAuth | null> {
  if (input.authorization) {
    return authenticateOrchestratorHeader(input.serverToken, input.authorization)
  }
  const bearerAuth = await getConnectionAuthFromToken(input.serverToken, input.queryToken)
  if (bearerAuth?.kind === 'machine') return bearerAuth
  if (bearerAuth) return null
  if (!input.originAllowed) return null
  return verifyAdminSessionCookie(input.serverToken, input.cookieHeader || null, ADMIN_COOKIE_NAME)
}

export type AuthEndpoint = 'login' | 'logout' | 'status' | 'machine-token' | 'orchestrator-token'

export type AuthEndpointResult =
  | { kind: 'json'; status: number; data: unknown; setCookie?: string }
  | { kind: 'method-not-allowed'; allow: string }

export async function handleAuthEndpoint(
  endpoint: AuthEndpoint,
  req: {
    method: string
    serverToken: string
    cookieHeader: string | null
    originAllowed: boolean
    isSecure: boolean
    contentType?: string | null
    readBody: () => Promise<{ ok: true; body: string } | { ok: false }>
    randomId: () => string
  },
): Promise<AuthEndpointResult> {
  const expectedMethod = endpoint === 'status' ? 'GET' : 'POST'
  if (req.method !== expectedMethod) {
    return { kind: 'method-not-allowed', allow: expectedMethod }
  }

  if (endpoint === 'status') {
    const auth = await verifyAdminSessionCookie(req.serverToken, req.cookieHeader, ADMIN_COOKIE_NAME)
    return { kind: 'json', status: 200, data: { authenticated: auth?.kind === 'admin' } }
  }

  if (endpoint === 'login') {
    const bodyResult = await req.readBody()
    if (bodyResult.ok === false) {
      return { kind: 'json', status: 413, data: { ok: false, message: 'Payload too large' } }
    }
    const token = extractTokenFromBody(bodyResult.body, req.contentType)
    if (!hasMatchingToken(req.serverToken, token)) {
      return { kind: 'json', status: 401, data: { ok: false, message: 'Unauthorized' } }
    }
    const sessionToken = await createAdminSessionToken(req.serverToken, {
      expiresInSeconds: ADMIN_COOKIE_MAX_AGE_SECONDS,
    })
    return {
      kind: 'json',
      status: 200,
      data: { ok: true },
      setCookie: serializeCookie(ADMIN_COOKIE_NAME, sessionToken, {
        path: '/',
        httpOnly: true,
        secure: req.isSecure,
        sameSite: 'Strict',
        maxAge: ADMIN_COOKIE_MAX_AGE_SECONDS,
      }),
    }
  }

  if (endpoint === 'logout') {
    if (!req.originAllowed) {
      return { kind: 'json', status: 403, data: { ok: false, message: 'Forbidden' } }
    }
    return {
      kind: 'json',
      status: 200,
      data: { ok: true },
      setCookie: clearCookie(ADMIN_COOKIE_NAME, {
        path: '/',
        httpOnly: true,
        secure: req.isSecure,
        sameSite: 'Strict',
      }),
    }
  }

  if (endpoint === 'orchestrator-token') {
    const bodyResult = await req.readBody()
    if (bodyResult.ok === false) {
      return { kind: 'json', status: 413, data: { ok: false, message: 'Payload too large' } }
    }
    const result = await issueOrchestratorToken(
      req.serverToken,
      req.cookieHeader,
      req.originAllowed,
      bodyResult.body,
    )
    return { kind: 'json', status: result.status, data: result.data }
  }

  if (!req.originAllowed) {
    return { kind: 'json', status: 403, data: { ok: false, message: 'Forbidden' } }
  }
  const auth = await verifyAdminSessionCookie(req.serverToken, req.cookieHeader, ADMIN_COOKIE_NAME)
  if (auth?.kind !== 'admin') {
    return { kind: 'json', status: 401, data: { ok: false, message: 'Unauthorized' } }
  }
  const machineToken = await createMachineToken(req.serverToken, req.randomId())
  return { kind: 'json', status: 200, data: { token: machineToken } }
}

export function createMessageQueue(
  onMessage: (connId: string, payload: string) => Promise<void>,
  onError: (connId: string, error: unknown) => void,
) {
  const queues = new Map<string, Promise<void>>()
  return {
    enqueue(connId: string, payload: string): void {
      const previous = queues.get(connId) || Promise.resolve()
      const next = previous
        .then(() => onMessage(connId, payload))
        .catch((error) => onError(connId, error))
        .finally(() => {
          if (queues.get(connId) === next) queues.delete(connId)
        })
      queues.set(connId, next)
    },
    clear(connId: string): void {
      queues.delete(connId)
    },
  }
}
