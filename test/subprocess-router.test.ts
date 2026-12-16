import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RoutingSubprocessRuntime } from '../src/subprocess-router.ts'
import type { RemoteWorld, MachineRef } from '../src/world.ts'
import type { AnchorInfo, AnchorRoute } from '../src/anchors.ts'
import type { ClientChannel, SshClientLike } from '../src/pool.ts'
import type { SubprocessSpawnSpec, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'

const ANCHOR: AnchorInfo = {
  dir: path.join(tmpdir(), 'rdv-fake-anchor'),
  meta: { host: 'dev.example.com', port: 22, username: 'dev', remotePath: '/home/dev/myapp', createdAt: '2026-01-01T00:00:00.000Z' },
  remoteRoot: '/home/dev/myapp',
}

const MACHINE: MachineRef = {
  source: 'registry',
  machine: {
    id: 'm1', name: 'dev', host: 'dev.example.com', port: 22, username: 'dev',
    password: '', privateKeyPath: '', passphrase: '', useAgent: false, keyboardInteractive: false, hostKeyMode: 'accept-new', workspace: '', color: '',
  },
}

/** Fake channel emitting an immediate close. */
function fakeStream(): ClientChannel {
  const listeners = new Map<string, (v?: unknown) => void>()
  return {
    on(event: string, fn: (v?: unknown) => void): void { listeners.set(event, fn) },
    stderr: { on(): void {} },
    signal(): void {},
    close(): void {},
    end(): void {},
    write(): void {},
    emit(event: string, v?: unknown): void { listeners.get(event)?.(v) },
  } as unknown as ClientChannel
}

/**
 * A world double exposing only the surface the routing subprocess runtime
 * reads. `classify` decides remote vs local for every cwd; remote routes hand
 * commands to `onCommand` and settle with `exitCode`.
 */
function fakeWorld(options: {
  classify: (cwd: string) => { kind: 'remote'; route: AnchorRoute } | { kind: 'local' }
  machine?: MachineRef | null
  onCommand?: (command: string) => void
  exitCode?: number
}): RemoteWorld {
  const client = (): SshClientLike => ({
    exec(command: string, _opts: unknown, cb: (err: Error | undefined, stream: ClientChannel) => void): void {
      options.onCommand?.(command)
      const stream = fakeStream()
      queueMicrotask(() => {
        cb(undefined, stream)
        queueMicrotask(() => stream.emit('close', options.exitCode ?? 0, undefined))
      })
    },
    sftp(): void {},
    forwardOut(): void {},
    end(): void {},
  }) as unknown as SshClientLike
  return {
    config: { remoteRipgrep: 'rg' },
    classifyHostPath: (cwd: string) => options.classify(cwd),
    machineForAnchor: () => options.machine === undefined ? MACHINE : options.machine,
    poolFor: () => ({
      connect: async () => client(),
      exec: async () => ({ code: 0, signal: undefined, timedOut: false, stdout: '', stderr: '' }),
      tunables: { maxOutputChars: 1000 },
    }),
    audit: () => {},
    anchors: () => [ANCHOR],
  } as unknown as RemoteWorld
}

function spawnSpec(cwd: string, argv: readonly string[]): SubprocessSpawnSpec {
  return {
    argv: [...argv],
    cwd,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 1000, spill: { maxBytes: 1000 } }, stderr: { maxBytes: 1000, spill: { maxBytes: 1000 } } },
    graceMs: 100,
  }
}

test('anchor spawns route to the remote machine on every host platform', async () => {
  const commands: string[] = []
  const world = fakeWorld({
    classify: (cwd) => cwd.startsWith(ANCHOR.dir)
      ? { kind: 'remote', route: { anchor: ANCHOR, remotePath: '/home/dev/myapp/src' } }
      : { kind: 'local' },
    onCommand: (command) => commands.push(command),
  })
  const router = new RoutingSubprocessRuntime(new Context(), world)
  const handle = router.spawn(spawnSpec(path.join(ANCHOR.dir, 'src'), ['rg', 'pattern', 'src']))
  const outcome = await handle.done
  assert.equal(outcome.exitCode, 0)
  assert.equal(commands.length, 1, 'the spawn must cross the SSH exec channel exactly once')
  assert.match(commands[0]!, /'rg' 'pattern'/, 'the argv must travel as a quoted remote command line')
  assert.match(
    commands[0]!,
    new RegExp(`^cd '/home/dev/myapp/src'`),
    'the remote command must start in the mapped workspace path, not the SSH default cwd',
  )
  assert.match(
    commands[0]!,
    /< \/dev\/null$/,
    "stdin 'ignore' must translate to /dev/null, not a closed pipe: programs that branch on pipe-ness (ripgrep) change behavior at EOF",
  )
})

test('stdin data travels verbatim without a /dev/null redirect', async () => {
  const commands: string[] = []
  const world = fakeWorld({
    classify: () => ({ kind: 'remote', route: { anchor: ANCHOR, remotePath: '/home/dev/myapp' } }),
    onCommand: (command) => commands.push(command),
  })
  const router = new RoutingSubprocessRuntime(new Context(), world)
  const handle = router.spawn({
    ...spawnSpec(ANCHOR.dir, ['cat']),
    stdio: { stdin: { data: 'payload' }, stdout: { maxBytes: 1000, spill: { maxBytes: 1000 } }, stderr: { maxBytes: 1000, spill: { maxBytes: 1000 } } },
  })
  await handle.done
  assert.equal(commands.length, 1)
  assert.ok(!commands[0]!.includes('/dev/null'), 'genuine stdin data must not be redirected away')
})

test('local spawns delegate to the inherited runtime and never touch the pool', async () => {
  let pooled = false
  const world = fakeWorld({
    classify: () => ({ kind: 'local' }),
    onCommand: () => { pooled = true },
  })
  const router = new RoutingSubprocessRuntime(new Context(), world)
  const handle = router.spawn(spawnSpec(tmpdir(), [process.execPath, '-e', 'process.exit(0)']))
  const outcome = await handle.done
  assert.equal(outcome.exitCode, 0)
  assert.equal(pooled, false, 'a local cwd must not open an SSH channel')
})

test('remote terminal sessions refuse with the model-facing error on every host platform', async () => {
  const world = fakeWorld({
    classify: (cwd) => cwd.startsWith(ANCHOR.dir)
      ? { kind: 'remote', route: { anchor: ANCHOR, remotePath: '/home/dev/myapp' } }
      : { kind: 'local' },
  })
  const router = new RoutingSubprocessRuntime(new Context(), world)
  const spec = { cwd: ANCHOR.dir } as SubprocessTerminalSpawnSpec
  await assert.rejects(router.spawnTerminal(spec), /remote terminal sessions are not supported/)
})

test('an anchor whose machine is gone refuses instead of running locally', () => {
  const world = fakeWorld({
    classify: () => ({ kind: 'remote', route: { anchor: ANCHOR, remotePath: '/home/dev/myapp' } }),
    machine: null,
  })
  const router = new RoutingSubprocessRuntime(new Context(), world)
  assert.throws(() => router.spawn(spawnSpec(ANCHOR.dir, ['rg', 'x'])), /no longer configured/)
})

const WSL_ANCHOR: AnchorInfo = {
  dir: path.join(tmpdir(), 'rdv-fake-wsl-anchor'),
  meta: {
    kind: 'wsl', distro: 'Ubuntu', host: 'wsl', port: 0, username: '',
    remotePath: '/home/dev/app', createdAt: '2026-01-01T00:00:00.000Z',
  },
  remoteRoot: '/home/dev/app',
}

const WSL_MACHINE: MachineRef = {
  source: 'config',
  machine: {
    id: 'wsl:Ubuntu', name: 'Ubuntu', kind: 'wsl', distro: 'Ubuntu',
    host: 'wsl', port: 0, username: '', password: '', privateKeyPath: '', passphrase: '',
    useAgent: false, keyboardInteractive: false, hostKeyMode: 'off', workspace: '', color: '',
  },
}

/** A child-process double whose streams and termination the test drives. */
function fakeWslChild(options: {
  stdout?: readonly string[]
  stderr?: readonly string[]
  code?: number | null
  signal?: NodeJS.Signals | null
  stayOpen?: boolean
}): ChildProcess & { stdinWrites: string[] } {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    stdin: { write: (data: string) => boolean; end: () => void }
    kill: () => void
    stdinWrites: string[]
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdinWrites = []
  child.stdin = {
    write: (data: string) => { child.stdinWrites.push(data); return true },
    end: () => {},
  }
  child.kill = () => { child.emit('close', null, 'SIGTERM') }
  queueMicrotask(() => {
    for (const chunk of options.stdout ?? []) child.stdout.emit('data', Buffer.from(chunk))
    for (const chunk of options.stderr ?? []) child.stderr.emit('data', Buffer.from(chunk))
    if (options.stayOpen !== true) {
      queueMicrotask(() => child.emit('close', options.code ?? 0, options.signal ?? null))
    }
  })
  return child as unknown as ChildProcess & { stdinWrites: string[] }
}

/** A world double exposing only the WSL-anchor surface the runtime reads. */
function wslWorld(onPool: () => void): RemoteWorld {
  return {
    config: { remoteRipgrep: 'rg', maxOutputChars: 10_000 },
    classifyHostPath: (cwd: string) => cwd.startsWith(WSL_ANCHOR.dir)
      ? { kind: 'remote', route: { anchor: WSL_ANCHOR, remotePath: '/home/dev/app/src' } }
      : { kind: 'local' },
    machineForAnchor: () => WSL_MACHINE,
    poolFor: () => { onPool(); throw new Error('the SSH pool must not be used for a WSL anchor') },
    execOn: async () => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false }),
    audit: () => {},
    anchors: () => [WSL_ANCHOR],
  } as unknown as RemoteWorld
}

test('a WSL anchor spawn runs through wsl.exe, rewrites packaged rg, and collects its streams', async () => {
  const argsSeen: Array<readonly string[]> = []
  const envSeen: NodeJS.ProcessEnv[] = []
  const world = wslWorld(() => { throw new Error('the SSH pool must not be used for a WSL anchor') })
  const router = new RoutingSubprocessRuntime(new Context(), world, {
    spawnProcess: (args, env) => {
      argsSeen.push(args)
      envSeen.push(env)
      return fakeWslChild({
        stdout: ['@@RDV_PID:555\n', 'match:1\n'],
        stderr: ['warn\n'],
        code: 0,
      })
    },
    killProcess: () => {},
  })
  const handle = router.spawn(spawnSpec(path.join(WSL_ANCHOR.dir, 'src'), ['C:\\tools\\rg.exe', 'pattern', 'src']))
  const outcome = await handle.done
  assert.equal(outcome.exitCode, 0)
  assert.equal(outcome.signal, null)
  assert.equal(argsSeen.length, 1)
  assert.deepEqual(argsSeen[0]!.slice(0, 5), ['-d', 'Ubuntu', '-e', 'bash', '-c'])
  const script = argsSeen[0]![5]!
  assert.match(script, /^cd '\/home\/dev\/app\/src' \|\|/)
  assert.ok(script.includes(`'rg' 'pattern' 'src'`), 'the packaged rg binary is re-pointed at the remote rg')
  assert.match(script, /< \/dev\/null\n?$/, "stdin 'ignore' becomes a /dev/null redirect")
  assert.equal(envSeen[0]?.WSL_UTF8, '1')
  assert.ok(!Object.keys(envSeen[0] ?? {}).some((key) => key.startsWith('DSH_')), 'no ambient DSH_* leaks into WSL')
  assert.equal(handle.collected.stdout?.readFrom(0).text, 'match:1\n', 'the PID marker line is not part of stdout')
  assert.equal(handle.collected.stderr?.readFrom(0).text, 'warn\n')
  assert.equal(handle.stdin, undefined, 'collect mode exposes no stdin pipe')
  assert.equal(handle.control, undefined)
})

test('WSL subprocess stdin data is written verbatim without a /dev/null redirect', async () => {
  const argsSeen: Array<readonly string[]> = []
  let child: ChildProcess | undefined
  const world = wslWorld(() => { throw new Error('no pool') })
  const router = new RoutingSubprocessRuntime(new Context(), world, {
    spawnProcess: (args) => {
      argsSeen.push(args)
      child = fakeWslChild({ stdout: ['@@RDV_PID:8\n'], code: 0 })
      return child
    },
    killProcess: () => {},
  })
  const handle = router.spawn({
    ...spawnSpec(WSL_ANCHOR.dir, ['cat']),
    stdio: {
      stdin: { data: 'payload' },
      stdout: { maxBytes: 1000, spill: { maxBytes: 1000 } },
      stderr: { maxBytes: 1000, spill: { maxBytes: 1000 } },
    },
  })
  await handle.done
  assert.ok(!(argsSeen[0]![5] ?? '').includes('/dev/null'), 'genuine stdin data must not be redirected away')
  assert.deepEqual((child as unknown as { stdinWrites: string[] }).stdinWrites, ['payload'])
})

test('a WSL subprocess terminate kills the Linux process group reported by its PID marker', async () => {
  const killed: Array<{ pid: number; signal: string }> = []
  const world = wslWorld(() => { throw new Error('no pool') })
  const child = fakeWslChild({ stdout: ['@@RDV_PID:777\n'], stayOpen: true })
  const router = new RoutingSubprocessRuntime(new Context(), world, {
    spawnProcess: () => child,
    killProcess: (pid, signal) => killed.push({ pid, signal }),
  })
  const handle = router.spawn(spawnSpec(WSL_ANCHOR.dir, ['sleep', '30']))
  await new Promise((resolve) => setTimeout(resolve, 5))
  handle.terminate()
  assert.deepEqual(killed, [{ pid: 777, signal: 'TERM' }])
  ;(child as unknown as EventEmitter).emit('close', null, 'SIGTERM')
  const outcome = await handle.done
  assert.equal(outcome.signal, 'SIGTERM')
  handle.terminate()
  assert.deepEqual(killed, [{ pid: 777, signal: 'TERM' }], 'terminate is a no-op after settlement')
})

test('a WSL anchor whose distro machine is gone refuses instead of running locally', () => {
  // A world that classifies the path remote but resolves no machine for it.
  const gone = {
    config: { remoteRipgrep: 'rg', maxOutputChars: 10_000 },
    classifyHostPath: () => ({ kind: 'remote', route: { anchor: WSL_ANCHOR, remotePath: '/home/dev/app' } }),
    machineForAnchor: () => null,
    poolFor: () => { throw new Error('no pool') },
  } as unknown as RemoteWorld
  const goneRouter = new RoutingSubprocessRuntime(new Context(), gone)
  assert.throws(() => goneRouter.spawn(spawnSpec(WSL_ANCHOR.dir, ['rg', 'x'])), /no longer available/)
})
