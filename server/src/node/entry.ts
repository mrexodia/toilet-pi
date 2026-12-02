import { randomBytes } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import path from 'node:path'
import { createNodeServer } from './server.js'

const PORT = Number.parseInt(process.env.PORT || '3457', 10)
const HOST = process.env.HOST?.trim() || undefined
const WS_PATH = process.env.TOILET_PI_WS_PATH || '/ws'
const HAS_EXPLICIT_PUBLIC_URL = Boolean(process.env.TOILET_PI_PUBLIC_URL)
const PUBLIC_URL = process.env.TOILET_PI_PUBLIC_URL || `http://localhost:${PORT}`
const PUBLIC_SERVER_URL = getPublicServerUrl(PUBLIC_URL, WS_PATH)
const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url))
const TRUST_PROXY = process.env.TOILET_PI_TRUST_PROXY === '1'
const SERVER_TOKEN = await ensureServerToken()

const { server, wss, transport } = createNodeServer({
  port: PORT,
  wsPath: WS_PATH,
  publicUrl: PUBLIC_URL,
  publicServerUrl: PUBLIC_SERVER_URL,
  publicDir: PUBLIC_DIR,
  serverToken: SERVER_TOKEN,
  hasExplicitPublicUrl: HAS_EXPLICIT_PUBLIC_URL,
  trustProxy: TRUST_PROXY,
  maxSessionHistoryBytes: Math.max(
    1,
    Number.parseInt(process.env.TOILET_PI_SERVER_HISTORY_BYTES || '', 10) || 4 * 1024 * 1024,
  ),
  log,
})

const onListening = () => {
  const isLocalhostBinding = HOST
    ? ['127.0.0.1', 'localhost', '::1'].includes(HOST)
    : ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(PUBLIC_URL).hostname)
  const shouldPrintAdminUrl =
    process.env.TOILET_PI_PRINT_ADMIN_URL === '1' ||
    (Boolean(process.stdout.isTTY) && isLocalhostBinding)

  console.log('='.repeat(60))
  console.log('toilet-pi server')
  console.log('='.repeat(60))
  console.log(`Web UI: ${PUBLIC_URL}`)
  console.log(`WebSocket: ${PUBLIC_SERVER_URL}`)
  if (shouldPrintAdminUrl) {
    console.log(`Admin login URL: ${buildAdminUrl(PUBLIC_SERVER_URL, SERVER_TOKEN)}`)
  } else {
    console.log(`Admin token: stored in ${getServerStatePath()} (set TOILET_PI_PRINT_ADMIN_URL=1 to print login URL)`)
  }
  console.log('Machine connect URLs are minted from the web UI after admin login')
  console.log('State: in-memory only')
  console.log('='.repeat(60))
}

if (HOST) {
  server.listen(PORT, HOST, onListening)
} else {
  server.listen(PORT, onListening)
}

function getPublicServerUrl(publicUrl: string, wsPath: string): string {
  const url = new URL(publicUrl)
  if (url.protocol === 'http:') url.protocol = 'ws:'
  else if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('TOILET_PI_PUBLIC_URL must use http://, https://, ws://, or wss://')
  }
  url.pathname = wsPath
  url.search = ''
  url.hash = ''
  return url.toString()
}

function buildAdminUrl(serverUrl: string, token: string): string {
  const url = new URL(serverUrl)
  if (url.protocol === 'ws:') url.protocol = 'http:'
  if (url.protocol === 'wss:') url.protocol = 'https:'
  if (url.pathname === WS_PATH) {
    url.pathname = '/'
  } else if (url.pathname.endsWith(WS_PATH)) {
    url.pathname = url.pathname.slice(0, -WS_PATH.length) || '/'
  }
  url.search = ''
  url.hash = new URLSearchParams({ token }).toString()
  return url.toString()
}

function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR
  if (envDir) {
    if (envDir === '~') return homedir()
    if (envDir.startsWith('~/')) return path.join(homedir(), envDir.slice(2))
    return envDir
  }
  return path.join(homedir(), '.pi', 'agent')
}

function getServerStatePath(): string {
  return path.join(getAgentDir(), 'toilet-pi-server.json')
}

async function ensureServerToken(): Promise<string> {
  const envToken = String(process.env.TOILET_PI_SERVER_TOKEN || '').trim()
  if (envToken) return envToken

  try {
    const raw = await readFile(getServerStatePath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed?.token === 'string' && parsed.token.trim()) {
      return parsed.token.trim()
    }
  } catch {
    // Ignore.
  }

  const token = randomBytes(32).toString('base64url')
  await mkdir(getAgentDir(), { recursive: true })
  await writeFile(getServerStatePath(), `${JSON.stringify({ token }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  return token
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

let shuttingDown = false

function shutdown(signal: string): void {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`${signal} received, shutting down server...`)
  transport.closeAll()
  wss.close(() => {
    server.close(() => {
      console.log('Server closed')
      process.exit(0)
    })
  })
  setTimeout(() => process.exit(1), 1000)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
