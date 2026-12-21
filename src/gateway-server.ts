/**
 * The built-in loopback HTTP Remote Gateway.
 *
 * Listens exclusively on `127.0.0.1`, publishes a discovery document with a
 * fresh 32-byte hex Bearer token, and answers the `/v1/*` routes through
 * {@link RemoteGatewayOps}. Three loopback rules protect the listener:
 *
 * 1. The socket binds `127.0.0.1` only.
 * 2. The `Host` header must name loopback (refuses DNS-rebinding pages that
 *    resolve a hostile name to `127.0.0.1`).
 * 3. Every `/v1/*` request needs the discovery file's Bearer token, compared
 *    in constant time.
 *
 * Request bodies are capped at 2 MiB, and the discovery document is written
 * atomically (temp file + `0o600` + rename); `stop()` removes it only when it
 * still names this process and this token, so a replacement instance's file is
 * never deleted by an older server shutting down.
 *
 * Nothing here imports a `@deepseek-ai/*` package at runtime beyond types.
 *
 * @module dsh-remote-development/gateway-server
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { RemoteGatewayOps } from './gateway-ops.ts'
import {
  GatewayInputError,
  RemoteGatewayOps as RemoteGatewayOpsImpl,
  errorMessage,
  type GatewayDownloadResult,
  type GatewayEditItem,
  type GatewayRemoteRef,
} from './gateway-ops.ts'
import type { RoutingFileSystem } from './fs-router.ts'
import type { RemoteShellBranch } from './shell-router.ts'
import type { RemoteWorld } from './world.ts'

/** Version of the discovery document's shape. */
export const ENDPOINT_VERSION = 1

/** Largest request body this server will read, in bytes. */
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024

/**
 * The discovery document a client reads to find and authenticate this server.
 * Written atomically and replaced on every start, so a client never reads a
 * half-written file or a token from a previous process.
 */
export interface GatewayEndpoint {
  /** Shape version, so a client can refuse a file it does not understand. */
  readonly version: number
  /** Base URL, always loopback. */
  readonly url: string
  /** Bound port (the OS-assigned one when `0` was requested). */
  readonly port: number
  /** Process that wrote the file; a stop only removes a file this pid owns. */
  readonly pid: number
  /** Bearer token every `/v1/*` request must present. */
  readonly token: string
  /** ISO-8601 instant this server started listening. */
  readonly startedAt: string
}

/** Non-fatal problem reporting. */
export interface GatewayLogger {
  warn(message: string): void
}

/** Collaborators and knobs for one {@link GatewayHttpServer}. */
export interface GatewayHttpServerOptions {
  /** Shared operation layer. */
  readonly ops?: RemoteGatewayOps
  /** Alternative to `ops`: the shared collaborators, wrapped automatically. */
  readonly world?: RemoteWorld
  /** Alternative to `ops`: the routing filesystem. */
  readonly fs?: RoutingFileSystem
  /** Alternative to `ops`: the shared remote shell branch. */
  readonly shell?: RemoteShellBranch
  /**
   * Discovery file path, or a resolver read at each `start()`. An empty
   * string disables discovery (handy for tests that talk to the server
   * directly and must never touch the user's real `~/.dsh`).
   */
  readonly endpointFile?: string | (() => string)
  /** Non-fatal problem reporting; defaults to silent. */
  readonly logger?: GatewayLogger
  /** Request body cap in bytes; defaults to {@link DEFAULT_MAX_BODY_BYTES}. */
  readonly maxBodyBytes?: number
}

/** Observable server state returned by `status()` and `start()`. */
export interface GatewayHttpStatus {
  readonly listening: boolean
  readonly url: string | undefined
  readonly port: number | undefined
  readonly pid: number
  readonly startedAt: string | undefined
  readonly endpointFile: string
}

/** Hosts this server answers: loopback with an optional port. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/iu

/** One Bearer credential, whatever the scheme's capitalization. */
const BEARER = /^Bearer[ \t]+(.+)$/iu

/** A request body that did not become a JSON value. */
type BodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly error: string }

function hostAllowed(host: string | undefined): boolean {
  return typeof host === 'string' && LOOPBACK_HOST.test(host.trim())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text)),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

function sendError(res: ServerResponse, status: number, code: string, error: string): void {
  sendJson(res, status, { ok: false, code, error })
}

function methodAllowed(res: ServerResponse, method: string, allowed: readonly string[]): boolean {
  if (allowed.includes(method)) return true
  res.setHeader('Allow', allowed.join(', '))
  sendError(res, 405, 'method_not_allowed', `method ${method} is not allowed for this route`)
  return false
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`port must be an integer from 0 to 65535, got ${String(port)}`)
  }
}

async function listen(server: Server, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  })
}

function fsErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** Parse one optional boolean upload query flag (`1`/`true` or `0`/`false`). */
function parseUploadFlag(raw: string | null, name: string): boolean | undefined {
  if (raw === null || raw === '') return undefined
  const lower = raw.toLowerCase()
  if (lower === '1' || lower === 'true') return true
  if (lower === '0' || lower === 'false') return false
  throw new GatewayInputError(`query parameter "${name}" must be 1, true, 0, or false`)
}

/**
 * Raw request body as a byte iterable. Early return (an upload cap or guard
 * rejecting mid-body) leaves the socket intact so the error response can be
 * delivered; the route drains any remaining bytes afterward.
 */
function uploadBodySource(req: IncomingMessage): AsyncIterable<Uint8Array> {
  return req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>
}

/** One loopback HTTP server over {@link RemoteGatewayOps}. */
export class GatewayHttpServer {
  private readonly options: GatewayHttpServerOptions
  private readonly ops: RemoteGatewayOps
  private readonly logger: GatewayLogger
  private readonly maxBodyBytes: number
  private server: Server | undefined
  private token: string | undefined
  private boundPort: number | undefined
  private startedAt: string | undefined
  private url: string | undefined
  private endpointFile = ''
  private lifetime: AbortController | undefined

  /** @param options - ops (or shared collaborators), endpoint file, logger, body cap. */
  constructor(options: GatewayHttpServerOptions) {
    this.options = options
    if (options.ops !== undefined) {
      this.ops = options.ops
    } else if (options.world !== undefined && options.fs !== undefined && options.shell !== undefined) {
      this.ops = new RemoteGatewayOpsImpl({ world: options.world, fs: options.fs, shell: options.shell })
    } else {
      throw new Error('GatewayHttpServer requires ops (or world, fs, and shell)')
    }
    this.logger = options.logger ?? { warn: () => {} }
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  }

  /** Resolve the configured discovery file (empty disables discovery). */
  private resolveEndpointFile(): string {
    const source = this.options.endpointFile
    const raw = typeof source === 'function' ? source() : source ?? ''
    return raw.trim()
  }

  /**
   * Start listening on loopback, publishing a fresh discovery file.
   * A second call replaces the running listener (its connections are aborted
   * and its discovery file removed when still owned by it).
   * @param portOverride - port to bind; defaults to `0` (ephemeral).
   * @returns the state after listening.
   */
  async start(portOverride?: number): Promise<GatewayHttpStatus> {
    const requested = portOverride ?? 0
    assertPort(requested)
    if (this.server !== undefined) await this.stop()

    const token = randomBytes(32).toString('hex')
    const startedAt = new Date().toISOString()
    const lifetime = new AbortController()
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        this.logger.warn(
          `dsh-remote-development gateway: cannot answer ${req.method ?? 'GET'} ${req.url ?? '/'}: ${errorMessage(error)}`,
        )
        if (res.headersSent) res.destroy()
        else sendError(res, 500, 'internal_error', 'internal server error')
      })
    })
    this.token = token
    this.startedAt = startedAt
    this.lifetime = lifetime
    this.server = server
    this.endpointFile = this.resolveEndpointFile()

    try {
      this.boundPort = await listen(server, requested)
    } catch (error) {
      this.reset()
      throw error
    }
    this.url = `http://127.0.0.1:${String(this.boundPort)}`
    try {
      await this.publishEndpoint()
    } catch (error) {
      await closeServer(server)
      this.reset()
      throw error
    }
    return this.status()
  }

  /**
   * Stop the listener, abort in-flight requests, and remove the discovery
   * file only if it still describes this process and this token.
   */
  async stop(): Promise<void> {
    const server = this.server
    const lifetime = this.lifetime
    const endpointFile = this.endpointFile
    const token = this.token
    this.reset()
    lifetime?.abort()
    if (server !== undefined) await closeServer(server)
    if (endpointFile !== '' && token !== undefined) await this.removeEndpoint(endpointFile, token)
  }

  /**
   * Read the server's observable state.
   * @returns listening facts and the discovery file path.
   */
  status(): GatewayHttpStatus {
    return {
      listening: this.server !== undefined,
      url: this.url,
      port: this.boundPort,
      pid: process.pid,
      startedAt: this.startedAt,
      endpointFile: this.endpointFile !== '' ? this.endpointFile : this.resolveEndpointFile(),
    }
  }

  private reset(): void {
    this.server = undefined
    this.token = undefined
    this.boundPort = undefined
    this.startedAt = undefined
    this.url = undefined
    this.lifetime = undefined
    this.endpointFile = ''
  }

  /** Read the discovery document this server is publishing. */
  private endpoint(): GatewayEndpoint {
    const url = this.url
    const port = this.boundPort
    const token = this.token
    const startedAt = this.startedAt
    if (url === undefined || port === undefined || token === undefined || startedAt === undefined) {
      throw new Error('dsh-remote-development Remote Gateway is not listening')
    }
    return { version: ENDPOINT_VERSION, url, port, pid: process.pid, token, startedAt }
  }

  /**
   * Write the discovery file atomically: a same-directory temp file with mode
   * `0o600` is written and renamed onto the target.
   */
  private async publishEndpoint(): Promise<void> {
    if (this.endpointFile === '') return
    const endpoint = this.endpoint()
    await mkdir(dirname(this.endpointFile), { recursive: true })
    const temporary = `${this.endpointFile}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(endpoint, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      try {
        await chmod(temporary, 0o600)
      } catch {
        // Windows has no POSIX mode to set; the file still sits in the user's profile.
      }
      await rename(temporary, this.endpointFile)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  /** Remove the discovery file only while it still names this pid and token. */
  private async removeEndpoint(path: string, token: string): Promise<void> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(parsed) || parsed.pid !== process.pid || parsed.token !== token) return
    try {
      await rm(path, { force: true })
    } catch (error) {
      this.logger.warn(`dsh-remote-development gateway: cannot remove ${path}: ${errorMessage(error)}`)
    }
  }

  /**
   * Answer one HTTP request: Host check, then route namespace, then Bearer
   * auth, then dispatch with a request-scoped abort signal.
   */
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req.headers.host)) {
      sendError(res, 403, 'forbidden_host', 'this server only answers requests addressed to 127.0.0.1 or localhost')
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/v1' && !url.pathname.startsWith('/v1/')) {
      sendError(res, 404, 'not_found', `no route for ${req.method ?? 'GET'} ${url.pathname}`)
      return
    }
    if (!this.authorized(req.headers.authorization)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="dsh-remote-development"')
      sendError(res, 401, 'unauthorized', 'missing or invalid bearer token')
      return
    }
    if (this.server === undefined) {
      sendError(res, 503, 'unavailable', 'the gateway is stopping')
      return
    }
    const abort = new AbortController()
    const lifetime = this.lifetime
    const onLifetimeAbort = (): void => { abort.abort() }
    lifetime?.signal.addEventListener('abort', onLifetimeAbort, { once: true })
    if (lifetime?.signal.aborted === true) abort.abort()
    res.on('close', () => {
      lifetime?.signal.removeEventListener('abort', onLifetimeAbort)
      abort.abort()
    })
    await this.route(req, res, url, abort.signal)
  }

  /** Test one Authorization header against the current token (constant time). */
  private authorized(header: string | undefined): boolean {
    const token = this.token
    if (token === undefined || typeof header !== 'string') return false
    const match = BEARER.exec(header.trim())
    if (match === null) return false
    const given = Buffer.from(match[1] ?? '', 'utf8')
    const expected = Buffer.from(token, 'utf8')
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  /** Dispatch one authenticated request to its route. */
  private async route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    signal: AbortSignal,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const segments = url.pathname.split('/').filter(segment => segment !== '')
    switch (segments[1]) {
      case 'status':
        if (segments.length !== 2) break
        if (!methodAllowed(res, method, ['GET'])) return
        sendJson(res, 200, this.statusPayload())
        return
      case 'remotes':
        if (segments.length !== 2) break
        if (!methodAllowed(res, method, ['GET'])) return
        sendJson(res, 200, this.ops.listRemotes())
        return
      case 'exec':
        if (segments.length !== 2) break
        if (!methodAllowed(res, method, ['POST'])) return
        await this.execRoute(req, res, signal)
        return
      case 'fs':
        await this.fsRoute(req, res, segments, url, signal)
        return
      default:
        break
    }
    sendError(res, 404, 'not_found', `no route for ${method} ${url.pathname}`)
  }

  /** `GET /v1/status` payload. */
  private statusPayload(): Record<string, unknown> {
    const remotes = this.ops.listRemotes()
    return {
      ok: true,
      version: ENDPOINT_VERSION,
      url: this.url,
      port: this.boundPort,
      pid: process.pid,
      startedAt: this.startedAt,
      machineCount: remotes.machines.length,
      anchorCount: remotes.anchors.length,
    }
  }

  /**
   * Read and parse one JSON request body, capped at {@link maxBodyBytes}.
   * Oversized bodies are drained (so the client can read the 413) without
   * being retained in memory.
   */
  private async readJson(req: IncomingMessage): Promise<BodyResult> {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    await new Promise<void>((resolve) => {
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > this.maxBodyBytes) {
          tooLarge = true
          chunks.length = 0
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => { resolve() })
      req.on('close', () => { resolve() })
      req.on('error', () => { resolve() })
    })
    if (tooLarge) {
      return {
        ok: false,
        status: 413,
        code: 'payload_too_large',
        error: `request body exceeds ${String(this.maxBodyBytes)} bytes`,
      }
    }
    if (!req.complete) {
      return { ok: false, status: 400, code: 'invalid_request', error: 'client disconnected before the body was complete' }
    }
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (text === '') return { ok: true, value: {} }
    try {
      return { ok: true, value: JSON.parse(text) }
    } catch {
      return { ok: false, status: 400, code: 'invalid_request', error: 'request body is not valid JSON' }
    }
  }

  /** Shared guard for request fields this gateway deliberately does not support. */
  private rejectUnsupported(res: ServerResponse, value: Record<string, unknown>): boolean {
    if (value.cwd !== undefined) {
      sendError(
        res,
        400,
        'invalid_request',
        '"cwd" is not supported: this gateway targets remote machines only, pass "remote"',
      )
      return true
    }
    if (value.mode !== undefined) {
      sendError(res, 400, 'invalid_request', '"mode" is not a parameter of the remote gateway')
      return true
    }
    return false
  }

  /** `POST /v1/exec`. */
  private async execRoute(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
    const body = await this.readJson(req)
    if (!body.ok) {
      sendError(res, body.status, body.code, body.error)
      return
    }
    if (!isRecord(body.value)) {
      sendError(res, 400, 'invalid_request', 'body must be a JSON object describing a command execution')
      return
    }
    const value = body.value
    if (this.rejectUnsupported(res, value)) return
    try {
      const result = await this.ops.exec({
        remote: value.remote as GatewayRemoteRef,
        command: value.command as string,
        ...(value.timeoutMs === undefined ? {} : { timeoutMs: value.timeoutMs as number }),
        ...(value.rawEol === undefined ? {} : { rawEol: value.rawEol as boolean }),
        signal,
      })
      if (res.writableEnded || res.destroyed) return
      sendJson(res, 200, result)
    } catch (error) {
      if (error instanceof GatewayInputError) {
        if (res.writableEnded || res.destroyed) return
        sendError(res, 400, 'invalid_request', errorMessage(error))
        return
      }
      if (res.writableEnded || res.destroyed) return
      this.logger.warn(`dsh-remote-development gateway: exec failed: ${errorMessage(error)}`)
      sendError(res, 502, 'exec_failed', errorMessage(error))
    }
  }

  /** `POST /v1/fs/{read,edit,write,list,search,download,upload}`. */
  private async fsRoute(
    req: IncomingMessage,
    res: ServerResponse,
    segments: readonly string[],
    url: URL,
    signal: AbortSignal,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const action = segments[2]
    const actions = ['read', 'edit', 'write', 'list', 'search', 'download', 'upload'] as const
    if (segments.length !== 3 || action === undefined || !(actions as readonly string[]).includes(action)) {
      sendError(res, 404, 'not_found', `no route for ${method} /${segments.join('/')}`)
      return
    }
    if (!methodAllowed(res, method, ['POST'])) return
    if (action === 'upload') {
      await this.uploadRoute(req, res, url, signal)
      return
    }
    const body = await this.readJson(req)
    if (!body.ok) {
      sendError(res, body.status, body.code, body.error)
      return
    }
    if (!isRecord(body.value)) {
      sendError(res, 400, 'invalid_request', 'body must be a JSON object describing a remote file operation')
      return
    }
    const value = body.value
    if (this.rejectUnsupported(res, value)) return
    const remote = value.remote as GatewayRemoteRef
    const relativePath = value.path
    try {
      if (action === 'download') {
        const result = await this.ops.downloadFile({
          remote,
          ...(relativePath === undefined ? {} : { path: relativePath as string }),
          signal,
        })
        if (res.writableEnded || res.destroyed) {
          result.stream.destroy()
          return
        }
        this.sendDownload(res, result)
        return
      }
      let result: unknown
      if (action === 'read') {
        result = await this.ops.readFile({
          remote,
          ...(relativePath === undefined ? {} : { path: relativePath as string }),
          ...(value.startLine === undefined ? {} : { startLine: value.startLine as number }),
          ...(value.endLine === undefined ? {} : { endLine: value.endLine as number }),
          ...(value.maxChars === undefined ? {} : { maxChars: value.maxChars as number }),
          signal,
        })
      } else if (action === 'edit') {
        result = await this.ops.editFile({
          remote,
          ...(relativePath === undefined ? {} : { path: relativePath as string }),
          edits: value.edits as GatewayEditItem[],
          ...(value.expectedVersion === undefined ? {} : { expectedVersion: value.expectedVersion as string }),
          signal,
        })
      } else if (action === 'write') {
        result = await this.ops.writeFile({
          remote,
          ...(relativePath === undefined ? {} : { path: relativePath as string }),
          content: value.content as string,
          ...(value.createOnly === undefined ? {} : { createOnly: value.createOnly as boolean }),
          ...(value.expectedVersion === undefined ? {} : { expectedVersion: value.expectedVersion as string }),
          ...(value.rawEol === undefined ? {} : { rawEol: value.rawEol as boolean }),
          signal,
        })
      } else if (action === 'list') {
        result = await this.ops.listDir({
          remote,
          ...(relativePath === undefined ? {} : { path: relativePath as string }),
          ...(value.showHidden === undefined ? {} : { showHidden: value.showHidden as boolean }),
          ...(value.limit === undefined ? {} : { limit: value.limit as number }),
          signal,
        })
      } else {
        result = await this.ops.search({
          remote,
          ...(relativePath === undefined ? {} : { path: relativePath as string }),
          pattern: value.pattern as string,
          ...(value.glob === undefined ? {} : { glob: value.glob as string }),
          ...(value.fixedStrings === undefined ? {} : { fixedStrings: value.fixedStrings as boolean }),
          ...(value.ignoreCase === undefined ? {} : { ignoreCase: value.ignoreCase as boolean }),
          ...(value.maxResults === undefined ? {} : { maxResults: value.maxResults as number }),
          ...(value.timeoutMs === undefined ? {} : { timeoutMs: value.timeoutMs as number }),
          signal,
        })
      }
      if (res.writableEnded || res.destroyed) return
      sendJson(res, 200, result)
    } catch (error) {
      this.failFs(res, error, action)
    }
  }

  /** Pipe one opened remote download stream onto the response. */
  private sendDownload(res: ServerResponse, result: GatewayDownloadResult): void {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Remote-Path': encodeURIComponent(result.path),
    }
    if (result.size !== undefined) headers['Content-Length'] = String(result.size)
    if (result.version !== undefined) headers['X-File-Version'] = result.version
    res.writeHead(200, headers)
    const stream = result.stream
    res.on('close', () => {
      if (!res.writableFinished) stream.destroy()
    })
    stream.on('error', (error: unknown) => {
      this.logger.warn(`dsh-remote-development gateway: download stream failed: ${errorMessage(error)}`)
      if (!res.destroyed) res.destroy(error instanceof Error ? error : new Error(errorMessage(error)))
    })
    stream.pipe(res)
  }

  /**
   * `POST /v1/fs/upload?machine=…&path=…&createOnly=…&expectedVersion=…&mkdirp=…`:
   * streams the raw request body into the remote file without the JSON body cap.
   */
  private async uploadRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    signal: AbortSignal,
  ): Promise<void> {
    const params = url.searchParams
    try {
      const machine = (params.get('machine') ?? '').trim()
      if (machine === '') throw new GatewayInputError('query parameter "machine" is required')
      const remotePath = params.get('path') ?? ''
      if (!remotePath.startsWith('/')) {
        throw new GatewayInputError('query parameter "path" must be an absolute remote path starting with "/"')
      }
      const createOnly = parseUploadFlag(params.get('createOnly'), 'createOnly')
      const mkdirp = parseUploadFlag(params.get('mkdirp'), 'mkdirp')
      const expectedVersionRaw = params.get('expectedVersion')
      const expectedVersion = expectedVersionRaw === null || expectedVersionRaw === ''
        ? undefined
        : expectedVersionRaw
      const result = await this.ops.uploadFile({
        remote: { machine, path: remotePath },
        source: uploadBodySource(req),
        ...(createOnly === undefined ? {} : { createOnly }),
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        ...(mkdirp === undefined ? {} : { mkdirp }),
        signal,
      })
      if (res.writableEnded || res.destroyed) return
      sendJson(res, 200, result)
    } catch (error) {
      if (!req.complete) req.resume()
      this.failFs(res, error, 'upload', true)
    }
  }

  /** Map one fs-action failure onto its documented HTTP status. */
  private failFs(res: ServerResponse, error: unknown, action: string, tooLargeAs413 = false): void {
    if (res.writableEnded || res.destroyed) return
    if (error instanceof GatewayInputError) {
      sendError(res, 400, 'invalid_request', errorMessage(error))
      return
    }
    const code = fsErrorCode(error)
    if (code === 'FS_PERMISSION_DENIED' || code === 'FS_SANDBOX_DENIED') {
      sendError(res, 403, code, errorMessage(error))
      return
    }
    if (code === 'FS_NOT_FOUND') {
      sendError(res, 404, code, errorMessage(error))
      return
    }
    if (code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED' || code === 'FS_ALREADY_EXISTS') {
      sendError(res, 409, code, errorMessage(error))
      return
    }
    if (code === 'FS_TOO_LARGE' && tooLargeAs413) {
      sendError(res, 413, 'payload_too_large', errorMessage(error))
      return
    }
    if (
      code === 'FS_NOT_TEXT'
      || code === 'FS_NOT_REGULAR_FILE'
      || code === 'FS_TOO_LARGE'
      || code === 'FS_EDIT_NOT_FOUND'
      || code === 'FS_AMBIGUOUS_EDIT'
      || code === 'FS_NOT_DIRECTORY'
    ) {
      sendError(res, 400, code, errorMessage(error))
      return
    }
    this.logger.warn(`dsh-remote-development gateway: fs ${action} failed: ${errorMessage(error)}`)
    sendError(res, 502, 'fs_failed', errorMessage(error))
  }
}
