import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { RemoteWorld } from '../src/world.ts'
import { sanitizeMachine } from '../src/registry.ts'
import {
  REMOTE_CODE_EXECUTION_DENIED,
  denyListFor,
  keepRemoteSessionCallable,
  needsDynamicBashVisibility,
  registerToolVisibility,
  type SessionToolSurface,
} from '../src/tool-visibility.ts'
import type { Config } from '../src/config.ts'
import type { WslRuntime } from '../src/wsl.ts'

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
    wsl: { enabled: false, distro: '' },
  }
}

const MACHINE = sanitizeMachine({ host: 'dev.example.com', username: 'dev', port: 22 })

function remoteWorld(): { world: RemoteWorld; anchorDir: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-visibility-'))
  const world = new RemoteWorld(baseConfig(root))
  world.upsertMachine(MACHINE)
  world.createAnchor(MACHINE, '/home/dev/myapp')
  const anchorDir = world.anchors()[0]!.dir
  return { world, anchorDir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A scratch anchor root, for sessions that are local (or remote) per case. */
function scratchWorld(): { world: RemoteWorld; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-visibility-'))
  return { world: new RemoteWorld(baseConfig(root)), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A Windows workspace path every host in the suite can map into WSL. */
const WINDOWS_CWD = 'D:\\code\\proj'

test('a remote session denies the local-dialect shell tools that are registered', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    const deny = denyListFor(world, anchorDir, (name) => ['pwsh', 'persistent-pwsh'].includes(name), 'win32')
    assert.deepEqual(deny, ['pwsh'])
  } finally {
    cleanup()
  }
})

test('a remote session on a POSIX-only composition denies nothing (no restrict)', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    const deny = denyListFor(world, anchorDir, () => false, 'linux')
    assert.deepEqual(deny, [])
  } finally {
    cleanup()
  }
})

test('a local session on win32 without WSL denies the plugin-added bash tool', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const deny = denyListFor(world, tmpdir(), (name) => ['bash', 'persistent-bash'].includes(name), 'win32')
    assert.deepEqual(deny, ['bash'])
  } finally {
    cleanup()
  }
})

test('a WSL-backed bash tool is visible only under danger-full-access', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const registered = (name: string): boolean => ['bash', 'persistent-bash'].includes(name)
    assert.deepEqual(denyListFor(world, WINDOWS_CWD, registered, 'win32', true, 'danger-full-access'), [])
    for (const mode of ['read-only', 'workspace-write'] as const) {
      assert.deepEqual(
        denyListFor(world, WINDOWS_CWD, registered, 'win32', true, mode),
        ['bash'],
        `${mode} cannot spawn wsl.exe, so bash must stay hidden`,
      )
    }
  } finally {
    cleanup()
  }
})

test('an unknown sandbox mode is treated as confined', () => {
  const { world, cleanup } = scratchWorld()
  try {
    // No session or no policy answer yet: the fail-safe direction is to hide
    // the tool rather than advertise one whose first call would be refused.
    const deny = denyListFor(world, WINDOWS_CWD, () => true, 'win32', true, undefined)
    assert.deepEqual(deny, ['bash'])
  } finally {
    cleanup()
  }
})

test('a workspace WSL cannot address keeps bash hidden even unconfined', () => {
  const { world, cleanup } = scratchWorld()
  try {
    // A UNC share has no /mnt counterpart: the executor would raise
    // WslPathUnmappableError, so the tool must not be offered.
    const deny = denyListFor(world, '\\\\server\\share\\proj', () => true, 'win32', true, 'danger-full-access')
    assert.deepEqual(deny, ['bash'])
  } finally {
    cleanup()
  }
})

test('a local session on win32 without WSL keeps bash hidden in every mode', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const deny = denyListFor(world, WINDOWS_CWD, () => true, 'win32', false, 'danger-full-access')
    assert.deepEqual(deny, ['bash'], 'no WSL runtime means bash has no local implementation')
  } finally {
    cleanup()
  }
})

test('only a mapped, WSL-backed Windows session needs dynamic visibility', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    assert.equal(needsDynamicBashVisibility(world, WSL, 'win32', WINDOWS_CWD), true)
    assert.equal(needsDynamicBashVisibility(world, undefined, 'win32', WINDOWS_CWD), false, 'no WSL runtime')
    assert.equal(needsDynamicBashVisibility(world, WSL, 'linux', '/home/dev/proj'), false, 'POSIX host')
    assert.equal(needsDynamicBashVisibility(world, WSL, 'win32', '\\\\server\\share\\proj'), false, 'unmappable path')
    assert.equal(needsDynamicBashVisibility(world, WSL, 'win32', anchorDir), false, 'remote session')
  } finally {
    cleanup()
  }
})

test('WSL never loosens a remote session: pwsh is still denied there', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    const deny = denyListFor(world, anchorDir, (name) => ['pwsh', 'bash'].includes(name), 'win32', true)
    assert.deepEqual(deny, ['pwsh'])
  } finally {
    cleanup()
  }
})

test('a local session on POSIX denies nothing — bash is the native tool there', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const deny = denyListFor(world, tmpdir(), () => true, 'linux')
    assert.deepEqual(deny, [])
  } finally {
    cleanup()
  }
})

test('a session without a cwd denies nothing', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const deny = denyListFor(world, undefined, () => true, 'win32')
    assert.deepEqual(deny, [])
  } finally {
    cleanup()
  }
})

test('a remote session whose machine is gone still counts as remote', () => {
  // The workspace outlives its machine: tools refuse with the explicit error,
  // so visibility must keep pointing the model at the remote dialect.
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    world.removeMachine(MACHINE.id)
    const deny = denyListFor(world, anchorDir, () => true, 'win32')
    assert.deepEqual(deny, ['pwsh'])
  } finally {
    cleanup()
  }
})

/** What one keepRemoteSessionCallable() call observed on its tool surface. */
interface Observed {
  calls: string[]
  warnings: string[]
  guard: ((execution: { readonly name: string }) => string | undefined) | undefined
  result: 'presented' | 'guarded' | 'unsettled'
}

/**
 * Run the remote-session presentation switch against a recording surface.
 * @param options - which mechanisms the fake host exposes, and how presentAs replies.
 * @returns the recorded calls, warnings, captured guard and settled result.
 */
function observe(options: { presentAs?: 'ok' | 'conflict' | 'missing'; guard?: boolean } = {}): Observed {
  const calls: string[] = []
  const warnings: string[] = []
  const observed: Observed = { calls, warnings, guard: undefined, result: 'unsettled' }
  const surface: SessionToolSurface = {}
  if (options.presentAs !== 'missing') {
    surface.presentAs = (mode) => {
      calls.push(`presentAs:${mode}`)
      if (options.presentAs === 'conflict') throw new Error('tools.presentAs("native") conflicts with "ptc" already declared for this scope')
    }
  }
  if (options.guard !== false) {
    surface.guard = (guard) => { calls.push('guard'); observed.guard = guard }
  }
  observed.result = keepRemoteSessionCallable(surface, (message) => warnings.push(message))
  return observed
}

test('a remote session declares itself native, so run_code leaves the wire', () => {
  const seen = observe({ presentAs: 'ok' })
  assert.equal(seen.result, 'presented')
  assert.deepEqual(seen.calls, ['presentAs:native'])
  assert.equal(seen.guard, undefined)
  assert.deepEqual(seen.warnings, [])
})

test('a preset-owned presentation falls back to a monotonic denial with a reason', () => {
  const seen = observe({ presentAs: 'conflict' })
  assert.equal(seen.result, 'guarded')
  assert.deepEqual(seen.calls, ['presentAs:native', 'guard'])
  assert.equal(seen.warnings.length, 1)
  assert.match(seen.warnings[0]!, /already declared/)
  assert.equal(seen.guard!({ name: 'run_code' }), REMOTE_CODE_EXECUTION_DENIED)
  assert.equal(seen.guard!({ name: 'bash' }), undefined)
})

test('a host without presentAs denies run_code without warning', () => {
  const seen = observe({ presentAs: 'missing' })
  assert.equal(seen.result, 'guarded')
  assert.deepEqual(seen.calls, ['guard'])
  assert.deepEqual(seen.warnings, [])
})

test('a host exposing neither mechanism reports the gap instead of pretending', () => {
  const seen = observe({ presentAs: 'missing', guard: false })
  assert.equal(seen.result, 'unsettled')
  assert.deepEqual(seen.calls, [])
  assert.equal(seen.warnings.length, 1)
  assert.match(seen.warnings[0]!, /neither tools\.presentAs\(\) nor tools\.guard\(\)/)
})

/* -------------------------------------------------------------------------- */
/* Dynamic bash visibility: the sandbox-mode state machine                     */
/* -------------------------------------------------------------------------- */

/** WSL detection fact shared by the runtime fixtures. */
const WSL_DETECTION = {
  available: true,
  distros: ['Ubuntu'],
  defaultDistro: 'Ubuntu',
  reason: '',
}

/** A resolved WSL runtime, as `createWslRuntime` would return on Windows. */
const WSL: WslRuntime = { distro: 'Ubuntu', detection: WSL_DETECTION, maxChars: 1000 }

/** One restriction the code under test installed on the fake scope. */
interface LiveRestriction {
  readonly deny: readonly string[]
  active: boolean
}

/** The agent-visible slice of a session the listener inspects. */
interface FakeSession {
  readonly id: string
  readonly header: { readonly cwd: string }
}

/** One `session/event` listener as the fake bus records it. */
type SessionListener = (session: FakeSession, event: { readonly type: string }) => void

/** Options for {@link fakeHost}. */
interface FakeHostOptions {
  /** Session workspace; defaults to a drive-letter Windows path. */
  readonly cwd?: string
  /** Effective sandbox mode the policy service reports at install time. */
  readonly mode: SandboxMode
  /** Global tools the fake composition mounts. */
  readonly registered?: readonly string[]
  /** Expose the per-scope native-presentation switch and record calls. */
  readonly presentAs?: boolean
}

/** A stand-in host: agent registry, tools scope, policy service, event bus. */
interface FakeHost {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: FakeSession
  readonly warnings: string[]
  /** Presentation modes requested through the scope, in call order. */
  readonly presentations: string[]
  readonly restrictions: LiveRestriction[]
  /** The policy service's answer, changed to simulate a runtime switch. */
  mode: SandboxMode
  /**
   * `session/event` listeners live on the plugin context — the only place a
   * root-entered session's events actually reach.
   */
  readonly listenerCount: number
  /** Listeners left on the agent's derived scope; a real host would filter them out. */
  readonly scopeListenerCount: number
  /** Whether the session's model would see that global tool. */
  visible(name: string): boolean
  /** Dispatch one session event through the plugin context's listeners. */
  emit(type: string, session?: FakeSession): void
  /** Signal agent disposal and unload the fiber the same way. */
  disposeAgent(): Promise<void>
}

/**
 * Build the smallest host `registerToolVisibility` touches, modeling the two
 * registry rules the implementation depends on: a restricted-away global tool
 * reads as absent from `get()`, and a restriction naming an unregistered tool
 * throws.
 * @param options - workspace, initial mode, and mounted tools.
 * @returns the fake host with inspection helpers.
 */
function fakeHost(options: FakeHostOptions): FakeHost {
  const registered = new Set(options.registered ?? ['bash', 'pwsh', 'read'])
  const restrictions: LiveRestriction[] = []
  // Listeners registered on the PLUGIN context (what a real host arms for
  // session log events) and on the agent's derived scope (which the host's
  // scope filter would drop for a root-entered session).
  const sessionListeners: SessionListener[] = []
  const scopeListeners: SessionListener[] = []
  const disposers: Array<() => void> = []
  const handlers = new Map<string, (payload: { readonly agent: Agent }) => void>()
  const warnings: string[] = []
  const presentations: string[] = []
  const session: FakeSession = { id: 'session-a', header: { cwd: options.cwd ?? WINDOWS_CWD } }
  const state = { mode: options.mode }

  const scope = {
    tools: {
      get: (name: string): unknown => {
        if (!registered.has(name)) return undefined
        return restrictions.some((record) => record.active && record.deny.includes(name)) ? undefined : { name }
      },
      restrict: (filter: { readonly deny?: readonly string[] }): (() => void) => {
        const deny = [...(filter.deny ?? [])]
        for (const name of deny) {
          if (!registered.has(name)) throw new Error(`restrict() named the unregistered tool "${name}"`)
        }
        const record: LiveRestriction = { deny, active: true }
        restrictions.push(record)
        return () => { record.active = false }
      },
      ...(options.presentAs === true
        ? { presentAs: (mode: string) => { presentations.push(mode) } }
        : {}),
    },
    on: (_name: string, listener: SessionListener): (() => void) => {
      scopeListeners.push(listener)
      const dispose = (): void => {
        const at = scopeListeners.indexOf(listener)
        if (at >= 0) scopeListeners.splice(at, 1)
      }
      disposers.push(dispose)
      return dispose
    },
    effect: (body: () => () => void, _label?: string): (() => void) => {
      const dispose = body()
      disposers.push(dispose)
      return dispose
    },
  }

  // Fiber disposal runs the collected effects in reverse registration order,
  // which is how Cordis unloads an agent's context.
  const unload = async (): Promise<void> => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }

  const agent = {
    session,
    ctx: {
      // The plugin body receives the injected tools scope as its context; the
      // fake hands over the recording scope above and returns its fiber.
      inject: (_deps: readonly string[], callback: (tools: unknown) => void) => {
        callback(scope)
        return { dispose: unload }
      },
    },
  } as unknown as Agent

  const ctx = {
    agents: { list: () => [agent] },
    on: (name: string, handler: unknown): (() => boolean) => {
      if (name === 'session/event') {
        const listener = handler as SessionListener
        sessionListeners.push(listener)
        return () => {
          const at = sessionListeners.indexOf(listener)
          if (at < 0) return false
          sessionListeners.splice(at, 1)
          return true
        }
      }
      handlers.set(name, handler as (payload: { readonly agent: Agent }) => void)
      return () => false
    },
    logger: { warn: (message: string) => { warnings.push(message) } },
    sandboxPolicy: { resolve: () => ({ mode: state.mode }) },
  } as unknown as Context

  return {
    ctx,
    agent,
    session,
    warnings,
    presentations,
    restrictions,
    get mode() { return state.mode },
    set mode(value: SandboxMode) { state.mode = value },
    get listenerCount() { return sessionListeners.length },
    get scopeListenerCount() { return scopeListeners.length },
    visible: (name: string) => scope.tools.get(name) !== undefined,
    emit: (type: string, target: FakeSession = session) => {
      for (const listener of [...sessionListeners]) listener(target, { type })
    },
    disposeAgent: async () => {
      handlers.get('agent/disposed')?.({ agent })
      await unload()
    },
  }
}

/** Count the restrictions that still hide something. */
function activeRestrictions(host: FakeHost): LiveRestriction[] {
  return host.restrictions.filter((record) => record.active)
}

test('a confined Windows session starts with bash hidden and pwsh kept', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'workspace-write' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.equal(host.visible('bash'), false)
    assert.equal(host.visible('pwsh'), true)
    assert.deepEqual(activeRestrictions(host).map((record) => record.deny), [['bash']])
    assert.equal(host.listenerCount, 1, 'a dynamic session must watch sandbox/mode')
    assert.equal(
      host.scopeListenerCount,
      0,
      'the listener must sit on the plugin context: a root-entered session\'s events are filtered out of an agent scope',
    )
  } finally {
    cleanup()
  }
})

test('an already unconfined Windows session starts with bash visible', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'danger-full-access' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.equal(host.visible('bash'), true)
    assert.deepEqual(activeRestrictions(host), [])
    assert.equal(host.listenerCount, 1)
    assert.equal(host.scopeListenerCount, 0)
  } finally {
    cleanup()
  }
})

test('switching to danger-full-access lifts the restriction', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'read-only' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.equal(host.visible('bash'), false)

    host.mode = 'danger-full-access'
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), true, 'bash must become callable when the confinement is lifted')
    assert.deepEqual(activeRestrictions(host), [])
  } finally {
    cleanup()
  }
})

test('switching back to a confined mode hides bash again', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'danger-full-access' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')

    host.mode = 'workspace-write'
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), false)

    host.mode = 'danger-full-access'
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), true)

    host.mode = 'read-only'
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), false, 'read-only is as confined as workspace-write for wsl.exe')
    assert.equal(activeRestrictions(host).length, 1)
  } finally {
    cleanup()
  }
})

test('repeated switches to the same mode are idempotent', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'workspace-write' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    host.emit('sandbox/mode')
    host.emit('sandbox/mode')
    assert.equal(activeRestrictions(host).length, 1, 'a second confined switch must not stack restrictions')
    assert.equal(host.visible('bash'), false)

    host.mode = 'danger-full-access'
    host.emit('sandbox/mode')
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), true)
    assert.deepEqual(activeRestrictions(host), [], 'a second release must not re-create a restriction')
  } finally {
    cleanup()
  }
})

test('another session\'s sandbox/mode event does not touch this session', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'workspace-write' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    const other: FakeSession = { id: 'session-b', header: { cwd: 'D:\\code\\other' } }

    host.mode = 'danger-full-access'
    host.emit('sandbox/mode', other)
    assert.equal(host.visible('bash'), false, 'only the owning session may lift its own restriction')
    assert.equal(activeRestrictions(host).length, 1)
  } finally {
    cleanup()
  }
})

test('unrelated session events do not touch bash visibility', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'workspace-write' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')

    host.mode = 'danger-full-access'
    host.emit('turn/start')
    assert.equal(host.visible('bash'), false)
    assert.equal(activeRestrictions(host).length, 1)
  } finally {
    cleanup()
  }
})

test('agent disposal lifts the restriction and drops the listener', async () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'workspace-write' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.deepEqual(host.warnings, [])
    assert.equal(host.listenerCount, 1)

    await host.disposeAgent()
    assert.equal(host.visible('bash'), true, 'a disposed agent must not leave bash hidden')
    assert.deepEqual(activeRestrictions(host), [])
    assert.equal(host.listenerCount, 0, 'the plugin-context listener must be disposed with the agent')
    assert.equal(host.scopeListenerCount, 0)
    assert.deepEqual(host.warnings, [])

    // Nothing may react to a later switch: a leftover listener would re-hide
    // bash for a session whose agent no longer exists.
    host.mode = 'read-only'
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), true)
    assert.deepEqual(activeRestrictions(host), [])
  } finally {
    cleanup()
  }
})

test('a UNC workspace takes the one-shot path: bash denied, nothing to sync', () => {
  const { world, cleanup } = scratchWorld()
  try {
    // No /mnt counterpart means no mode can make the tool usable, so
    // watching sandbox/mode would only add a listener that can never help.
    const host = fakeHost({ cwd: '\\\\server\\share\\proj', mode: 'workspace-write' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.equal(host.visible('bash'), false)
    assert.equal(host.listenerCount, 0)

    host.mode = 'danger-full-access'
    host.emit('sandbox/mode')
    assert.equal(host.visible('bash'), false)
  } finally {
    cleanup()
  }
})

test('a POSIX host keeps bash and installs no restriction at all', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ cwd: '/home/dev/proj', mode: 'read-only' })
    registerToolVisibility(host.ctx, world, WSL, 'linux')
    assert.equal(host.visible('bash'), true, 'bash is the native tool on POSIX, confined or not')
    assert.deepEqual(host.restrictions, [])
    assert.equal(host.listenerCount, 0)
  } finally {
    cleanup()
  }
})

test('a Windows host without a WSL runtime keeps the one-shot bash deny', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'danger-full-access' })
    registerToolVisibility(host.ctx, world, undefined, 'win32')
    assert.equal(host.visible('bash'), false)
    assert.equal(host.listenerCount, 0)
  } finally {
    cleanup()
  }
})

test('a remote session hides pwsh, keeps bash, and never watches sandbox/mode', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    const host = fakeHost({ cwd: anchorDir, mode: 'danger-full-access' })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.equal(host.visible('pwsh'), false)
    assert.equal(host.visible('bash'), true)
    assert.equal(host.listenerCount, 0)
    // The remote branch still settles presentation; this host exposes neither
    // mechanism, so it reports the gap once and the session keeps its tools.
    assert.equal(host.warnings.length, 1)
    assert.match(host.warnings[0]!, /neither tools\.presentAs\(\) nor tools\.guard\(\)/)
  } finally {
    cleanup()
  }
})

test('a composition without a bash tool is left alone', () => {
  const { world, cleanup } = scratchWorld()
  try {
    const host = fakeHost({ mode: 'workspace-write', registered: ['pwsh', 'read'] })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.deepEqual(host.restrictions, [], 'naming an unregistered tool in a restriction would throw')
    host.mode = 'danger-full-access'
    host.emit('sandbox/mode')
    assert.deepEqual(host.restrictions, [])
  } finally {
    cleanup()
  }
})

test('a WSL anchor session is remote: pwsh hidden, bash kept, and run_code presentation applies', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-visibility-wsl-'))
  const world = new RemoteWorld(baseConfig(root), WSL_DETECTION)
  try {
    const machine = world.machineById('wsl:Ubuntu')!.machine
    const anchorDir = world.createAnchor(machine, '/home/dev/app')
    assert.equal(world.classifyHostPath(anchorDir).kind, 'remote')

    const registered = (name: string): boolean => ['bash', 'pwsh', 'persistent-pwsh'].includes(name)
    assert.deepEqual(denyListFor(world, anchorDir, registered, 'win32'), ['pwsh'])
    assert.equal(needsDynamicBashVisibility(world, WSL, 'win32', anchorDir), false)

    const host = fakeHost({ cwd: anchorDir, mode: 'workspace-write', presentAs: true })
    registerToolVisibility(host.ctx, world, WSL, 'win32')
    assert.equal(host.visible('bash'), true, 'bash is the WSL workspace shell')
    assert.equal(host.visible('pwsh'), false, 'pwsh has no place in a WSL workspace')
    assert.deepEqual(activeRestrictions(host).map((record) => record.deny), [['pwsh']])
    assert.equal(host.listenerCount, 0, 'a WSL anchor is remote, so visibility does not follow sandbox/mode')
    assert.deepEqual(host.presentations, ['native'], 'a WSL anchor keeps the session callable under PTC mode')
    assert.deepEqual(host.warnings, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
