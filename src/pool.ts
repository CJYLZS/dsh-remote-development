/**
 * Per-machine SSH connection pool (one persistent client per remote identity)
 * with TOFU host-key verification, password/key/agent/keyboard-interactive
 * auth, optional proxy jump, exec with bounded output + timeout + one stale-
 * connection retry, an optional connection-age cap, and a timeout-guarded,
 * self-healing SFTP surface.
 *
 * The pool is testable without a network: the `clientFactory` option injects
 * fake ssh2 clients. Windows remote machines are detected and refused with a
 * clear error — the Git Bash adapter is a reserved follow-up.
 * @module dsh-remote-development/pool
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import ssh2 from 'ssh2'
import type { ClientChannel, SFTPWrapper } from 'ssh2'
import { keyFingerprint } from './hostkey.ts'
import type { KnownHostEntry } from './hostkey.ts'
import type { ProxyConfig } from './config.ts'
import type { RemotePlatform } from './paths.ts'
import { truncateHead } from './paths.ts'

const { Client } = ssh2

/** Connection + command tunables shared by every pool (from plugin Config). */
export interface PoolTunables {
  connectTimeoutMs: number
  commandTimeoutMs: number
  maxOutputChars: number
  maxFileBytes: number
  /** Retire a pooled connection after this many ms (0/omitted = never). */
  maxConnectionAgeMs?: number
}

/** Everything needed to open one SSH connection. */
export interface PoolTarget {
  host: string
  port: number
  username: string
  password: string
  privateKeyPath: string
  passphrase: string
  useAgent: boolean
  keyboardInteractive: boolean
  proxy?: ProxyConfig
  hostKeyMode: string
}

/**
 * True when two targets would open the same authenticated connection: a pooled
 * client is only reusable while the credentials, the jump host, and the host-key
 * policy it was built with still match the saved machine. A password swapped for
 * a key (or a rotated key) makes an existing pool unusable — it keeps the old
 * target forever, so every call would fail authentication until the host
 * restarted.
 * @param a - the target a pool was built from.
 * @param b - the target the registry holds now.
 * @returns true when the pool may keep its connection.
 */
export function samePoolTarget(a: PoolTarget, b: PoolTarget): boolean {
  const sameProxy = (x: ProxyConfig | undefined, y: ProxyConfig | undefined): boolean => {
    if (x === undefined || x.host === '') return y === undefined || y.host === ''
    if (y === undefined || y.host === '') return false
    return x.host === y.host
      && x.port === y.port
      && x.username === y.username
      && x.password === y.password
      && x.privateKeyPath === y.privateKeyPath
      && x.passphrase === y.passphrase
  }
  return a.host === b.host
    && a.port === b.port
    && a.username === b.username
    && a.password === b.password
    && a.privateKeyPath === b.privateKeyPath
    && a.passphrase === b.passphrase
    && a.useAgent === b.useAgent
    && a.keyboardInteractive === b.keyboardInteractive
    && a.hostKeyMode === b.hostKeyMode
    && sameProxy(a.proxy, b.proxy)
}

/** One completed remote command. `signal` is non-null only when the command was killed. */
export interface RemoteExecResult {
  code: number | null
  signal: 'SIGTERM' | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Raised when the remote machine is a Windows host (unsupported in v1). */
export class UnsupportedRemoteError extends Error {
  constructor() {
    super(
      'the remote machine runs Windows, which dsh-remote-development does not support yet '
      + '(POSIX remotes only in v1)',
    )
    this.name = 'UnsupportedRemoteError'
  }
}

/** Result of one `exec` channel opened by the factory (test seam). */
export interface OpenedChannel {
  stream: ClientChannel
}

/** Minimal shape of an ssh2 client the pool drives (real or fake). */
export interface SshClientLike {
  on(event: 'ready', listener: () => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'keyboard-interactive', listener: (name: string, instructions: string, lang: string, prompts: unknown[], finish: (answers: string[]) => void) => void): unknown
  connect(options: Record<string, unknown>): void
  exec(command: string, opts: Record<string, unknown>, cb: (err: Error | undefined, stream: ClientChannel) => void): void
  sftp(cb: (err: Error | undefined, sftp: SFTPWrapper) => void): void
  forwardOut(srcIP: string, srcPort: number, dstIP: string, dstPort: number, cb: (err: Error | undefined, channel: ClientChannel) => void): void
  end(): void
}

/** Creates one unconnected ssh2 client (injectable for tests). */
export type ClientFactory = () => SshClientLike

/** Durable known-hosts storage the pool's guard reads and writes. */
export interface HostKeyStore {
  read: () => Record<string, KnownHostEntry>
  write: (entries: Record<string, KnownHostEntry>) => void
}

/**
 * Messages that mean the pooled connection is gone, so the call may be retried
 * once on a fresh one. "Not connected" is ssh2's own throw when `exec` runs on
 * a client whose socket is no longer writable — the shape a corpse takes when
 * a death notice was missed, and not a channel-specific failure. The tail of
 * the list is what a host that hard-resets every session (~60-70 s on shared
 * hosting) leaves behind: the socket dies without a clean close notice, so the
 * cached client keeps looking alive while its channel answers nothing.
 */
const CHANNEL_DEAD_PATTERN =
  /channel open failure|open failed|unexpected .*session termination|session termination|disconnect|not connected|no response from server|broken pipe|econnreset|epipe|keepalive timeout/i

/** How many `cause` links {@link isDeadChannelError} follows before giving up. */
const MAX_CAUSE_DEPTH = 4

/**
 * True when an error means the pooled SSH connection (or its SFTP channel) is
 * dead, so retiring it and retrying once may succeed.
 *
 * The `cause` walk matters because the io layer's `mapSftpError` wraps a raw
 * SFTP error in an `FsError` whose own message names the operation
 * ("stat failed: …") and whose `cause` carries the wire text; ssh2 sometimes
 * nests one level deeper.
 * @param err - the thrown value, of any shape.
 * @returns true when the message or a nested cause names a dead connection.
 */
export function isDeadChannelError(err: unknown): boolean {
  let current: unknown = err
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === null || current === undefined) return false
    const message = typeof current === 'string'
      ? current
      : typeof (current as { message?: unknown }).message === 'string'
        ? (current as { message: string }).message
        : String(current)
    if (CHANNEL_DEAD_PATTERN.test(message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/**
 * One persistent SSH connection to a single remote identity. Concurrent calls
 * share the connection; a dead pooled connection is invalidated and retried
 * once on a fresh one. An epoch token orphans in-flight connects after a
 * target change or close.
 */
export class SshPool {
  private target: PoolTarget
  private tunablesSnapshot: PoolTunables
  private readonly hostKeys: HostKeyStore
  private readonly newClient: ClientFactory
  private client: SshClientLike | null = null
  private connecting: Promise<SshClientLike> | null = null
  private sftpSession: SFTPWrapper | null = null
  private proxyPool: SshPool | null = null
  private epoch = 0
  private platform: RemotePlatform = 'unknown'
  private detecting: Promise<void> | null = null
  /** Armed while the age cap will retire the current client (see {@link armAgeCap}). */
  private ageTimer: NodeJS.Timeout | null = null
  /** When the current client became ready; the age cap counts from here. */
  private connectedAt: number | null = null

  /**
   * @param target - connection identity and credentials.
   * @param tunables - timeouts and output caps (live plugin config).
   * @param hostKeys - durable TOFU storage.
   * @param newClient - client factory (tests inject fakes).
   */
  constructor(target: PoolTarget, tunables: PoolTunables, hostKeys: HostKeyStore, newClient: ClientFactory = () => new Client() as unknown as SshClientLike) {
    this.target = { ...target }
    this.tunablesSnapshot = { ...tunables }
    this.hostKeys = hostKeys
    this.newClient = newClient
  }

  /** The identity this pool is pinned to. */
  get targetInfo(): Readonly<PoolTarget> {
    return this.target
  }

  /** The live tunables (output caps, timeouts) this pool applies. */
  get tunables(): Readonly<PoolTunables> {
    return this.tunablesSnapshot
  }

  /** Detected remote platform ('unknown' before the first command). */
  get platformInfo(): RemotePlatform {
    return this.platform
  }

  /** Replace connection tunables (a settings change reaches live pools). */
  retune(tunables: PoolTunables): void {
    this.tunablesSnapshot = { ...tunables }
    // A changed cap must reach the connection that is already pooled, or
    // lowering it (or disabling it) would wait for the next reconnect.
    if (this.client) this.armAgeCap(this.client)
  }

  /**
   * Drop the cached connection so the next call opens a fresh one. Called when
   * a channel error shows the pooled connection died server-side.
   */
  invalidate(): void {
    this.clearAgeCap()
    this.connectedAt = null
    this.epoch++
    const client = this.client
    this.client = null
    const sftp = this.sftpSession
    this.sftpSession = null
    if (sftp) {
      try { sftp.end() } catch { /* already dead */ }
    }
    const pending = this.connecting
    this.connecting = null
    pending?.catch(() => {})
    if (this.proxyPool) {
      try { this.proxyPool.close() } catch { /* already closing */ }
      this.proxyPool = null
    }
    if (client) {
      try { client.end() } catch { /* already dead */ }
    }
  }

  /** Close the connection and orphan every in-flight connect. */
  close(): void {
    this.invalidate()
  }

  /**
   * Arm the timer that proactively retires one ready client once it reaches
   * `maxConnectionAgeMs`. Some hosts (shared hosting is the field report) reset
   * every SSH session after ~60-70 s no matter what keepalive or traffic says,
   * so the connection dies mid-call and the call fails; retiring it slightly
   * before that turns the surprise into an ordinary reconnect between calls.
   * The timer is unref'd: a pending retirement must never keep the host alive.
   * @param client - the client that is now (or still) the pooled connection.
   */
  private armAgeCap(client: SshClientLike): void {
    this.clearAgeCap()
    const maxAgeMs = this.tunablesSnapshot.maxConnectionAgeMs ?? 0
    if (maxAgeMs <= 0) return
    const elapsed = this.connectedAt === null ? 0 : Date.now() - this.connectedAt
    const timer = setTimeout(() => {
      this.ageTimer = null
      // Only the connection the cap was armed for may be retired: by the time
      // it fires, invalidation or a fresh connect may already have replaced it.
      if (this.client === client) this.invalidate()
    }, Math.max(0, maxAgeMs - elapsed))
    timer.unref?.()
    this.ageTimer = timer
  }

  /** Disarm the age timer (never touches the connection itself). */
  private clearAgeCap(): void {
    if (this.ageTimer === null) return
    clearTimeout(this.ageTimer)
    this.ageTimer = null
  }

  /** Connect (or return the live client). */
  connect(): Promise<SshClientLike> {
    if (this.client) return Promise.resolve(this.client)
    if (this.connecting) return this.connecting
    const epoch = this.epoch
    const pending = this.doConnect(epoch)
    this.connecting = pending
    const clear = (): void => {
      if (this.epoch === epoch && this.connecting === pending) this.connecting = null
    }
    pending.then(clear, clear)
    return pending
  }

  private async doConnect(epoch: number): Promise<SshClientLike> {
    const isCurrent = (): boolean => this.epoch === epoch
    const client = this.newClient()
    let settled = false
    const fail = (err: Error): never => {
      if (settled) throw err
      settled = true
      if (isCurrent() && this.client === client) this.client = null
      throw err
    }

    // Proxy jump: tunnel the target connection through the bastion.
    let sock: ClientChannel | undefined
    const proxy = this.target.proxy
    if (proxy && proxy.host) {
      try {
        this.proxyPool = new SshPool(
          {
            host: proxy.host,
            port: proxy.port || 22,
            username: proxy.username || this.target.username || 'root',
            password: proxy.password,
            privateKeyPath: proxy.privateKeyPath,
            passphrase: proxy.passphrase,
            useAgent: false,
            keyboardInteractive: false,
            hostKeyMode: this.target.hostKeyMode,
          },
          this.tunablesSnapshot,
          this.hostKeys,
          this.newClient,
        )
        const bastion = await this.proxyPool.connect()
        if (!isCurrent()) throw new Error('ssh target changed during proxy connect')
        sock = await new Promise<ClientChannel>((resolve, reject) => {
          bastion.forwardOut('127.0.0.1', 0, this.target.host, this.target.port, (err, channel) => {
            if (err) reject(new Error(`proxy forward to target failed: ${err.message}`))
            else resolve(channel)
          })
        })
      } catch (err) {
        return fail(err as Error)
      }
    }

    return new Promise<SshClientLike>((resolve, reject) => {
      const rejectOnce = (err: Error): void => {
        if (settled) return
        settled = true
        if (isCurrent() && this.client === client) this.client = null
        reject(err)
      }
      client.on('ready', () => {
        if (settled) return
        settled = true
        if (!isCurrent()) {
          try { client.end() } catch { /* tearing down anyway */ }
          reject(new Error('ssh target changed during connect'))
          return
        }
        this.client = client
        this.connectedAt = Date.now()
        this.armAgeCap(client)
        resolve(client)
      })
      client.on('error', (err) => rejectOnce(err))
      client.on('close', () => rejectOnce(new Error('ssh connection closed')))
      // A live connection dies whenever the server restarts, a middlebox drops
      // the idle session, or keepalive gives up — long after `ready` settled
      // this promise, so `rejectOnce` is a no-op by then and the pooled client
      // would stay cached as a corpse. Every later call would hand that corpse
      // to ssh2's `exec`, which throws a bare "Not connected" that names no
      // connection, leaving the pool broken until the host process restarts
      // (the field report: one machine "Not connected" forever while every
      // other machine and a fresh client work). Drop the corpse instead, so
      // the next call opens a new connection.
      const dropIfLive = (): void => {
        if (this.client === client) this.invalidate()
      }
      client.on('error', dropIfLive)
      client.on('close', dropIfLive)

      const buildOpts = (): Record<string, unknown> => {
        const opts: Record<string, unknown> = {
          host: this.target.host,
          port: this.target.port,
          username: this.target.username,
          readyTimeout: this.tunablesSnapshot.connectTimeoutMs,
          keepaliveInterval: 15000,
          keepaliveCountMax: 3,
          hostVerifier: (key: unknown): boolean => {
            if (this.target.hostKeyMode === 'off') return true
            let fingerprint: string
            try {
              fingerprint = keyFingerprint(key)
            } catch {
              return false
            }
            const hostId = `${this.target.host}:${this.target.port}`
            const stored = this.hostKeys.read()[hostId]
            if (stored) return stored.fingerprint === fingerprint
            if (this.target.hostKeyMode === 'verify') return false
            this.hostKeys.write({
              ...this.hostKeys.read(),
              [hostId]: { algo: 'unknown', fingerprint, firstSeen: new Date().toISOString() },
            })
            return true
          },
        }
        if (sock) opts.sock = sock
        if (this.target.useAgent && process.env.SSH_AUTH_SOCK) opts.agent = process.env.SSH_AUTH_SOCK
        if (this.target.password) {
          opts.password = this.target.password
          opts.tryKeyboard = true
        } else if (this.target.keyboardInteractive && !this.target.privateKeyPath) {
          opts.tryKeyboard = true
        }
        if (this.target.privateKeyPath) {
          const keyPath = this.target.privateKeyPath.startsWith('~/')
            ? path.join(homedir(), this.target.privateKeyPath.slice(1))
            : this.target.privateKeyPath
          let key: Buffer
          try {
            key = readFileSync(keyPath)
          } catch (err) {
            throw new Error(`cannot read private key "${keyPath}": ${(err as Error).message}`)
          }
          opts.privateKey = key
          if (this.target.passphrase) opts.passphrase = this.target.passphrase
        } else if (!this.target.password && !opts.agent) {
          throw new Error('no credentials: set a password or a private key path to connect')
        }
        return opts
      }

      let opts: Record<string, unknown>
      try {
        opts = buildOpts()
      } catch (err) {
        rejectOnce(err as Error)
        return
      }
      if (opts.tryKeyboard === true) {
        client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
          finish(prompts.map(() => this.target.password))
        })
      }
      client.connect(opts)
    })
  }

  /**
   * Detect the remote platform once per target. Windows remotes are refused in
   * v1; detection failures land on 'posix' (the overwhelmingly common case).
   */
  async detectPlatform(): Promise<RemotePlatform> {
    if (this.platform !== 'unknown') return this.platform
    if (this.detecting) return this.detecting.then(() => this.platform)
    this.detecting = (async () => {
      try {
        // execOnce, not exec: exec() re-enters detectPlatform() first, and the
        // `detecting` assignment lands only after that call chain returns — a
        // self-recursion that runs to stack overflow, then "heals" through this
        // catch by firing the whole descent's uname channels at the real server.
        const res = await this.execOnce('uname -s', Math.min(this.tunablesSnapshot.commandTimeoutMs, 8000), {})
        if (/mingw|msys|cygwin|windows/i.test(res.stdout) || /mingw|msys|cygwin|windows/i.test(res.stderr)) {
          this.platform = 'windows'
          return
        }
        this.platform = 'posix'
      } catch {
        // No uname (unusual for a POSIX host) — assume POSIX; commands will
        // fail naturally if the machine is exotic.
        this.platform = 'posix'
      }
    })()
    try {
      await this.detecting
    } finally {
      this.detecting = null
    }
    return this.platform
  }

  /**
   * Run one remote command with bounded output, timeout kill, and one
   * stale-connection retry. Windows remotes fail loud before anything runs.
   * @param command - remote command line (run under the login shell).
   * @param opts - timeout override, stdin payload, and abort signal.
   * @returns exit facts and collected output.
   */
  async exec(command: string, opts: { timeoutMs?: number; stdin?: string; signal?: AbortSignal } = {}): Promise<RemoteExecResult> {
    const platform = await this.detectPlatform()
    if (platform === 'windows') throw new UnsupportedRemoteError()
    const timeoutMs = opts.timeoutMs ?? this.tunablesSnapshot.commandTimeoutMs
    let retried = false
    const attempt = (): Promise<RemoteExecResult> => this.execOnce(command, timeoutMs, opts)
    try {
      return await attempt()
    } catch (err) {
      if (retried || !isDeadChannelError(err)) throw err
      retried = true
      this.invalidate()
      return attempt()
    }
  }

  private execOnce(command: string, timeoutMs: number, opts: { stdin?: string; signal?: AbortSignal }): Promise<RemoteExecResult> {
    return this.connect().then(
      (client) =>
        new Promise<RemoteExecResult>((resolve, reject) => {
          client.exec(command, {}, (err, stream) => {
            if (err) {
              reject(new Error(`ssh exec failed: ${err.message}`))
              return
            }
            let stdout = ''
            let stderr = ''
            let settled = false
            let code: number | null = null
            let sig: 'SIGTERM' | null = null
            let timedOut = false
            const hardCap = Math.max(this.tunablesSnapshot.maxOutputChars * 4, 1024 * 1024)
            const settle = (): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              offAbort()
              resolve({
                code,
                signal: sig,
                stdout: truncateHead(stdout, this.tunablesSnapshot.maxOutputChars),
                stderr: truncateHead(stderr, this.tunablesSnapshot.maxOutputChars),
                timedOut,
              })
            }
            const timer = setTimeout(() => {
              if (settled) return
              timedOut = true
              sig = 'SIGTERM'
              code = null
              try {
                stream.signal('SIGTERM')
              } catch { /* older ssh2 without signal support */ }
              const hardClose = setTimeout(() => {
                try { stream.close() } catch { /* already closed */ }
              }, 800)
              hardClose.unref()
              settle()
            }, timeoutMs)
            const onAbort = (): void => {
              if (settled) return
              timedOut = false
              sig = 'SIGTERM'
              code = null
              try {
                stream.signal('SIGTERM')
              } catch { /* older ssh2 without signal support */ }
              settle()
            }
            const offAbort = attachAbort(opts.signal, onAbort)
            stream.on('close', (c: number | undefined, s: string | undefined) => {
              if (settled) return
              code = typeof c === 'number' ? c : null
              sig = s === 'SIGTERM' ? 'SIGTERM' : sig
              settle()
            })
            stream.on('data', (d: Buffer) => {
              if (stdout.length < hardCap) stdout += d.toString('utf8')
            })
            stream.stderr?.on('data', (d: Buffer) => {
              if (stderr.length < hardCap) stderr += d.toString('utf8')
            })
            stream.on('error', (e: Error) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              offAbort()
              reject(new Error(`ssh stream error: ${e.message}`))
            })
            if (opts.stdin !== undefined) {
              stream.end(opts.stdin)
            }
          })
        }),
    )
  }

  /**
   * Resolve the pool's one shared SFTP session. The SFTP protocol multiplexes
   * every request over its single subsystem channel, so one session serves all
   * concurrent file operations; opening a channel per call would leak sessions
   * until the server's MaxSessions cap answers every open with a channel
   * failure. The cache drops on session death, so the next call reopens.
   *
   * A host that hard-resets sessions leaves the cached client object looking
   * alive while its subsystem request dies, so one dead-channel failure skips
   * the corpse and reopens on a fresh connection.
   */
  async sftp(): Promise<SFTPWrapper> {
    try {
      return await this.openSftp()
    } catch (err) {
      if (!isDeadChannelError(err)) throw err
      this.invalidate()
      return this.openSftp()
    }
  }

  /** Open (or reuse) the shared SFTP session on the current connection. */
  private async openSftp(): Promise<SFTPWrapper> {
    if (this.sftpSession) return this.sftpSession
    const client = await this.connectWithRetry()
    return new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) {
          reject(new Error(`ssh sftp failed: ${err.message}`))
          return
        }
        // Session death (channel close, protocol error) clears the cache; an
        // 'error' listener here also keeps the event from crashing the process.
        const drop = (): void => {
          if (this.sftpSession === sftp) this.sftpSession = null
        }
        sftp.on('close', drop)
        sftp.on('error', drop)
        this.sftpSession = sftp
        resolve(sftp)
      })
    })
  }

  /**
   * Run one SFTP operation against a live session, healing a dead channel.
   * The pooled client can die server-side without any 'close' event (a host
   * that resets every session, a middlebox dropping the flow), so the session
   * object survives while its requests answer nothing. A dead-channel failure
   * retires the connection and runs the operation once more on a fresh
   * session; an aborted call is never retried.
   * @param op - the operation, handed the live session.
   * @param signal - per-call abort signal.
   * @returns the operation's value.
   */
  async withSftp<T>(op: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let retried = false
    for (;;) {
      const sftp = await this.sftp()
      try {
        return await op(sftp)
      } catch (err) {
        if (retried || signal?.aborted === true || !isDeadChannelError(err)) throw err
        retried = true
        this.invalidate()
      }
    }
  }

  private async connectWithRetry(): Promise<SshClientLike> {
    try {
      return await this.connect()
    } catch (err) {
      if (!isDeadChannelError(err)) throw err
      this.invalidate()
      return this.connect()
    }
  }
}

/**
 * Attach an abort listener that runs `fn` once; returns the detach function.
 * @param signal - optional abort signal.
 * @param fn - listener to run on abort.
 * @returns a detacher safe to call unconditionally.
 */
function attachAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return () => {}
  if (signal.aborted) {
    fn()
    return () => {}
  }
  const listener = (): void => fn()
  signal.addEventListener('abort', listener, { once: true })
  return () => signal.removeEventListener('abort', listener)
}

export type { ClientChannel, SFTPWrapper }
