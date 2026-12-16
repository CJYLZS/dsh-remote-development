import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey } from '@deepseek-ai/dsh-fs'
import type { Stats, SFTPWrapper } from 'ssh2'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { RoutingFileSystem } from '../src/fs-router.ts'
import { RemoteWorld } from '../src/world.ts'
import type { MachineRef } from '../src/world.ts'
import { SshPool } from '../src/pool.ts'
import type { PoolTarget, SshClientLike } from '../src/pool.ts'
import type { Config } from '../src/config.ts'
import type { WslDetection } from '../src/wsl.ts'
import type { WslIoOptions } from '../src/wsl-io.ts'

function baseConfig(anchorRoot: string): Config {
  return {
    host: '',
    port: 22,
    username: '',
    password: '',
    privateKeyPath: '',
    passphrase: '',
    workspace: '',
    commandTimeoutMs: 20000,
    connectTimeoutMs: 15000,
    maxOutputChars: 200000,
    maxFileBytes: 52428800,
    maxConnectionAgeMs: 0,
    hostKeyMode: 'accept-new',
    useAgent: false,
    keyboardInteractive: false,
    proxy: { host: '', port: 22, username: '', password: '', privateKeyPath: '', passphrase: '' },
    auditLog: false,
    anchorRoot,
    remoteRipgrep: 'rg',
    wsl: { enabled: true, distro: '' },
  }
}

const WSL_DETECTION: WslDetection = {
  available: true,
  distros: ['Ubuntu'],
  defaultDistro: 'Ubuntu',
  reason: '',
}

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
async function bootRouter(world: RemoteWorld, wslIo: WslIoOptions = {}): Promise<RoutingFileSystem> {
  const ctx = new Context()
  await ctx.plugin(StubPolicy)
  return new RoutingFileSystem(ctx, world, 1000, 0, { cwd: process.cwd(), diffBasisMaxBytes: 1024 }, wslIo)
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

/** A real world with one WSL anchor plus a temp data root for the resolver. */
async function wslWorld(): Promise<{
  root: string
  dataRoot: string
  world: RemoteWorld
  anchorDir: string
  wslIo: WslIoOptions
  cleanup: () => Promise<void>
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'rdv-fs-wsl-world-'))
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'rdv-fs-wsl-data-'))
  const world = new RemoteWorld(baseConfig(root), WSL_DETECTION)
  const machine = world.machineById('wsl:Ubuntu')!.machine
  const anchorDir = world.createAnchor(machine, '/home/dev/app')
  const wslIo: WslIoOptions = {
    resolve: (_distro, linuxPath) => path.join(dataRoot, ...linuxPath.split('/').filter(Boolean)),
  }
  return {
    root,
    dataRoot,
    world,
    anchorDir,
    wslIo,
    cleanup: async () => {
      world.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(dataRoot, { recursive: true, force: true })
    },
  }
}

const DANGER: SandboxExecutionPolicy = { mode: 'danger-full-access', workspaceRoot: process.cwd() }

test('a WSL anchor routes every fs operation through the native WSL backend', async () => {
  const h = await wslWorld()
  try {
    const fs = await bootRouter(h.world, h.wslIo)
    const target = await fs.resolve(path.join(h.anchorDir, 'src', 'a.txt'))
    assert.equal(target.displayPath, '/home/dev/app/src/a.txt')

    const written = await fs.writeText(target, 'hello\nworld\n', undefined, undefined, DANGER)
    assert.equal(written.operation, 'create')
    assert.equal(await readTextAt(h.dataRoot, 'home/dev/app/src/a.txt'), 'hello\nworld\n')

    assert.equal(await fs.readText(target), 'hello\nworld\n')
    assert.equal((await fs.stat(target))?.type, 'file')
    assert.equal(Buffer.from(await fs.readBytes(target, undefined, 0)).toString('utf8'), 'hello\nworld\n')
    assert.equal(Buffer.from(await fs.readByteRange(target, { offset: 6, length: 5 })).toString('utf8'), 'world')
    let streamed = ''
    for await (const chunk of await fs.streamText(target)) streamed += chunk
    assert.equal(streamed, 'hello\nworld\n')

    const parent = await fs.resolve(path.join(h.anchorDir, 'src'))
    const rows = await fs.listDir(parent)
    assert.deepEqual(rows.map((row) => row.name), ['a.txt'])
    assert.equal(rows[0]?.target.displayPath, '/home/dev/app/src/a.txt')

    const edited = await fs.editText(target, { oldString: 'world', newString: 'WSL', replaceAll: false }, undefined, undefined, DANGER)
    assert.equal(edited.after, 'hello\nWSL\n')
    assert.equal(await readTextAt(h.dataRoot, 'home/dev/app/src/a.txt'), 'hello\nWSL\n')
  } finally {
    await h.cleanup()
  }
})

test('processPath maps a WSL anchor target back to its host anchor directory', async () => {
  const h = await wslWorld()
  try {
    const fs = await bootRouter(h.world, h.wslIo)
    const rootTarget = await fs.resolve(h.anchorDir)
    assert.equal(rootTarget.displayPath, '/home/dev/app')
    assert.equal(fs.processPath(rootTarget).toLowerCase(), path.normalize(h.anchorDir).toLowerCase())
    const nested = await fs.resolve(path.join(h.anchorDir, 'src', 'a.ts'))
    assert.equal(nested.displayPath, '/home/dev/app/src/a.ts')
    assert.equal(fs.processPath(nested).toLowerCase(), path.join(h.anchorDir, 'src', 'a.ts').toLowerCase())
  } finally {
    await h.cleanup()
  }
})

test('an unconfigured WSL target names the distribution in a readable refusal', async () => {
  const world = {
    classifyHostPath: () => ({ kind: 'local' }),
    classifyRemotePath: () => null,
    machineForAnchor: () => null,
    machineById: () => null,
    poolFor: () => { throw new Error('no SSH pool expected for a WSL target') },
  } as unknown as RemoteWorld
  const fs = await bootRouter(world)
  const target = {
    targetKey: FsTargetKey(`rdv:${JSON.stringify(['wsl:Ubuntu', '/home/dev/app/a.txt'])}`),
    displayPath: '/home/dev/app/a.txt',
  }
  await assert.rejects(
    () => fs.stat(target),
    (err: FsError) => err.code === 'FS_IO_ERROR'
      && /WSL distribution/.test(err.message)
      && /Ubuntu/.test(err.message)
      && /no longer available/.test(err.message),
  )
})

test('WSL anchor mutations follow the remote sandbox policy: anchor and /tmp allowed, /etc denied', async () => {
  const h = await wslWorld()
  try {
    const fs = await bootRouter(h.world, h.wslIo)
    const inAnchor = await fs.resolve(path.join(h.anchorDir, 'allowed.txt'))
    const writePolicy: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: h.anchorDir }
    await fs.writeText(inAnchor, 'ok', undefined, undefined, writePolicy)

    const tmpTarget = {
      targetKey: FsTargetKey(`rdv:${JSON.stringify(['wsl:Ubuntu', '/tmp/wsl-ok.txt'])}`),
      displayPath: '/tmp/wsl-ok.txt',
    }
    await fs.writeText(tmpTarget, 'tmp ok', undefined, undefined, writePolicy)
    assert.equal(await readTextAt(h.dataRoot, 'tmp/wsl-ok.txt'), 'tmp ok')

    const etcTarget = {
      targetKey: FsTargetKey(`rdv:${JSON.stringify(['wsl:Ubuntu', '/etc/wsl-no.txt'])}`),
      displayPath: '/etc/wsl-no.txt',
    }
    await assert.rejects(
      () => fs.writeText(etcTarget, 'no', undefined, undefined, writePolicy),
      (err: FsError) => err.code === 'FS_SANDBOX_DENIED',
    )
    await assert.rejects(
      () => fs.writeText(inAnchor, 'no', undefined, undefined, { mode: 'read-only', workspaceRoot: h.anchorDir }),
      (err: FsError) => err.code === 'FS_SANDBOX_DENIED',
    )
  } finally {
    await h.cleanup()
  }
})

/** Read one file under a test's data root. */
async function readTextAt(root: string, relative: string): Promise<string> {
  return readFile(path.join(root, ...relative.split('/')), 'utf8')
}
