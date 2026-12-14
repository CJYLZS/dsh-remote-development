import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { Stats, SFTPWrapper } from 'ssh2'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { RoutingFileSystem } from '../src/fs-router.ts'
import type { MachineRef, RemoteWorld } from '../src/world.ts'
import { SshPool } from '../src/pool.ts'
import type { PoolTarget, SshClientLike } from '../src/pool.ts'

/** The remote path the stub world routes to the stub machine. */
const REMOTE_FILE = '/remote/a.txt'

/** The machine record the stub world resolves anchors to. */
const MACHINE = { source: 'registry', machine: { id: 'host|22|dev' } } as unknown as MachineRef

/** The connection identity and tunables a scripted pool is built with. */
const TARGET: PoolTarget = {
  host: 'host', port: 22, username: 'dev', password: 'p', privateKeyPath: '', passphrase: '',
  useAgent: false, keyboardInteractive: false, hostKeyMode: 'accept-new',
}
const TUNABLES = { connectTimeoutMs: 1000, commandTimeoutMs: 1000, maxOutputChars: 1000, maxFileBytes: 0 }

/** A stats-shaped value carrying the accessors the io layer calls. */
function statsOf(size: number): Stats {
  return {
    mtime: 1,
    size,
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
  } as unknown as Stats
}

/**
 * One-channel SFTP fake: serves the window bytes from one in-memory buffer
 * through a createReadStream with ssh2's inclusive start/end semantics, and
 * reports it as a regular file of that length. It carries the session-death
 * hooks (`on`/`end`) the pool attaches when it caches a session.
 */
class WindowSftp {
  private readonly listeners = new Map<string, () => void>()

  constructor(private readonly data: Buffer) {}

  on(event: string, fn: () => void): void {
    this.listeners.set(event, fn)
  }

  end(): void {
    this.listeners.get('close')?.()
  }

  stat(_p: string, cb: (err: Error | null, stats?: Stats) => void): void {
    const size = this.data.length
    queueMicrotask(() => cb(null, statsOf(size)))
  }

  createReadStream(_p: string, opts: { start?: number; end?: number } = {}): Readable {
    const stream = new Readable({ read() {} })
    const data = this.data
    queueMicrotask(() => {
      const start = opts.start ?? 0
      const end = Math.min(opts.end ?? data.length - 1, data.length - 1)
      if (start < data.length && start <= end) stream.push(data.subarray(start, end + 1))
      stream.push(null)
    })
    return stream
  }

  readFile(_p: string, cb: (err: Error | null, data?: Buffer) => void): void {
    const data = this.data
    queueMicrotask(() => cb(null, Buffer.from(data)))
  }
}

/** An SFTP session whose every request answers with one wire error. */
function failingSftp(err: Error): SFTPWrapper {
  const listeners = new Map<string, () => void>()
  const fail = (_p: string, cb: (e: Error | null, v?: unknown) => void): void => {
    queueMicrotask(() => cb(err))
  }
  return {
    on(event: string, fn: () => void): void { listeners.set(event, fn) },
    end(): void { listeners.get('close')?.() },
    stat: fail,
    lstat: fail,
    readdir: fail,
    readFile: fail,
    mkdir: fail,
    writeFile: fail,
    rename: fail,
    unlink: fail,
  } as unknown as SFTPWrapper
}

/** A pool stub handing every operation the same fixed session. */
function stubPool(sftp: SFTPWrapper): SshPool {
  return {
    sftp: async () => sftp,
    withSftp: async <T>(op: (session: SFTPWrapper) => Promise<T>): Promise<T> => op(sftp),
    invalidate: () => {},
  } as unknown as SshPool
}

/**
 * A real pool over fake clients whose SFTP subsystem hands out the session
 * `sessionFor` builds for the n-th open (1-based), so the first open can model
 * a cached session the host already reset and the second a healthy one.
 */
function scriptedPool(sessionFor: (attempt: number) => SFTPWrapper): SshPool {
  let sftpOpens = 0
  const factory = (): SshClientLike => {
    const handlers = new Map<string, (v?: unknown) => void>()
    return {
      on(event: string, fn: (v?: unknown) => void): unknown { handlers.set(event, fn); return undefined },
      connect(): void { queueMicrotask(() => handlers.get('ready')?.()) },
      exec(): void {},
      sftp(cb: (err: Error | undefined, sftp: SFTPWrapper) => void): void {
        sftpOpens += 1
        const session = sessionFor(sftpOpens)
        queueMicrotask(() => cb(undefined, session))
      },
      forwardOut(): void {},
      end(): void {},
    } as unknown as SshClientLike
  }
  return new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, factory)
}

/**
 * A world stub that routes `REMOTE_FILE` to {@link MACHINE} backed by the
 * given pool and leaves every other path local. `routeRemote` overrides the
 * machine an anchor resolves to, for the unconfigured refusal.
 */
function stubWorld(
  pool: SshPool,
  routeRemote: (anchor: object) => MachineRef | null = () => MACHINE,
): RemoteWorld {
  return {
    classifyHostPath: () => ({ kind: 'local' }),
    classifyRemotePath: (p: string) =>
      p === REMOTE_FILE ? { anchor: { dir: '/remote', meta: { username: 'dev', host: 'host', port: 22 } }, remotePath: p } : null,
    machineForAnchor: routeRemote,
    machineById: (id: string) => (id === MACHINE.machine.id ? MACHINE : null),
    poolFor: () => pool,
  } as unknown as RemoteWorld
}

/** The sandbox-policy fact the sandbox layer's constructor reads. */
class StubPolicy extends Service {
  readonly defaultMode: SandboxMode = 'danger-full-access'

  constructor(ctx: Context) {
    super(ctx, 'sandboxPolicy')
  }
}

/**
 * A routing filesystem over a real Context: a stub sandbox policy mounts so
 * the base classes' constructor reads resolve, and the router registers as
 * `fs`.
 */
async function bootRouter(world: RemoteWorld): Promise<RoutingFileSystem> {
  const ctx = new Context()
  await ctx.plugin(StubPolicy)
  return new RoutingFileSystem(ctx, world, 1000, 0, { cwd: process.cwd(), diffBasisMaxBytes: 1024 })
}

test('readByteRange routes a remote target to the machine window read', async () => {
  const fs = await bootRouter(stubWorld(stubPool(new WindowSftp(Buffer.from('abcdefgh')) as unknown as SFTPWrapper)))
  const target = await fs.resolve(REMOTE_FILE)
  const window = await fs.readByteRange(target, { offset: 2, length: 3 })
  assert.equal(Buffer.from(window).toString('utf8'), 'cde')
})

test('readByteRange refuses a remote path whose machine is gone', async () => {
  const fs = await bootRouter(stubWorld(stubPool(new WindowSftp(Buffer.alloc(0)) as unknown as SFTPWrapper), () => null))
  await assert.rejects(
    () => fs.resolve(REMOTE_FILE),
    (err: FsError) => err.code === 'FS_IO_ERROR' && err.message.includes('no longer configured'),
  )
})

test('readByteRange falls through to the local backend for local targets', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rdv-fs-router-'))
  try {
    const file = path.join(dir, 'a.txt')
    await writeFile(file, 'local bytes')
    const fs = await bootRouter(stubWorld(stubPool(new WindowSftp(Buffer.alloc(0)) as unknown as SFTPWrapper)))
    const target = await fs.resolve(file)
    const window = await fs.readByteRange(target, { offset: 6, length: 5 })
    assert.equal(Buffer.from(window).toString('utf8'), 'bytes')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a remote stat heals a cached SFTP session the host already reset', async () => {
  const fs = await bootRouter(stubWorld(scriptedPool((attempt) =>
    attempt === 1
      ? failingSftp(new Error('No response from server'))
      : new WindowSftp(Buffer.from('hello')) as unknown as SFTPWrapper)))

  const target = await fs.resolve(REMOTE_FILE)
  const info = await fs.stat(target)
  assert.equal(info?.type, 'file')
  assert.equal(info?.size, 5, 'the retried operation ran on the fresh session')
})

test('a remote read heals a dead session and surfaces an ordinary failure unchanged', async () => {
  const fs = await bootRouter(stubWorld(scriptedPool((attempt) =>
    attempt === 1
      ? failingSftp(new Error('No response from server'))
      : new WindowSftp(Buffer.from('remote text')) as unknown as SFTPWrapper)))

  const target = await fs.resolve(REMOTE_FILE)
  assert.equal(await fs.readText(target), 'remote text')

  // A permanent refusal is not retried into a second connection.
  const refused = await bootRouter(stubWorld(scriptedPool(() => failingSftp(Object.assign(new Error('permission denied'), { code: 3 })))))
  const refusedTarget = await refused.resolve(REMOTE_FILE)
  await assert.rejects(() => refused.readText(refusedTarget), (err: FsError) => err.code === 'FS_PERMISSION_DENIED')
})

test('a remote stream heals a dead session before its first chunk', async () => {
  const fs = await bootRouter(stubWorld(scriptedPool((attempt) =>
    attempt === 1
      ? failingSftp(new Error('No response from server'))
      : new WindowSftp(Buffer.from('streamed text')) as unknown as SFTPWrapper)))

  const target = await fs.resolve(REMOTE_FILE)
  let text = ''
  for await (const chunk of await fs.streamText(target)) text += chunk
  assert.equal(text, 'streamed text')
})

test('processPath maps anchor-owned remote targets back to the host anchor directory', async () => {
  const anchorDir = await mkdtemp(path.join(tmpdir(), 'rdv-anchor-proc-'))
  try {
    const anchor = { dir: anchorDir, remoteRoot: '/srv/app', meta: { username: 'dev', host: 'host', port: 22 } }
    const world = {
      anchors: () => [anchor],
      classifyHostPath: (p: string) => {
        const norm = path.normalize(p)
        if (norm === path.normalize(anchorDir)) return { kind: 'remote', route: { anchor, remotePath: '/srv/app' } }
        if (norm === path.normalize(path.join(anchorDir, 'src', 'a.ts'))) {
          return { kind: 'remote', route: { anchor, remotePath: '/srv/app/src/a.ts' } }
        }
        return { kind: 'local' }
      },
      classifyRemotePath: () => null,
      machineForAnchor: () => MACHINE,
      machineById: (id: string) => (id === MACHINE.machine.id ? MACHINE : null),
      poolFor: () => stubPool(new WindowSftp(Buffer.alloc(0)) as unknown as SFTPWrapper),
    } as unknown as RemoteWorld

    const fs = await bootRouter(world)
    const rootTarget = await fs.resolve(anchorDir)
    assert.equal(rootTarget.displayPath, '/srv/app')
    assert.equal(fs.processPath(rootTarget).toLowerCase(), path.normalize(anchorDir).toLowerCase())

    const nestedTarget = await fs.resolve(path.join(anchorDir, 'src', 'a.ts'))
    assert.equal(nestedTarget.displayPath, '/srv/app/src/a.ts')
    assert.equal(fs.processPath(nestedTarget).toLowerCase(), path.join(anchorDir, 'src', 'a.ts').toLowerCase())
  } finally {
    await rm(anchorDir, { recursive: true, force: true })
  }
})
