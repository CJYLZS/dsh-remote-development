/**
 * Per-agent tool visibility for remote and WSL sessions. The plugin's patch
 * mounts BOTH shell tool stacks wherever the host platform allows it, so the
 * model's tool list must be narrowed per session: a remote session works in
 * bash (the remote host is POSIX by the pool's platform detection) and must
 * not see the pwsh tool, while a local session on a Windows host must not see
 * a bash tool it cannot use. POSIX local sessions keep bash for both worlds,
 * matching the base composition.
 *
 * The Windows local rule is not a platform fact but an EXECUTION fact: the
 * plugin's bash tool reaches WSL, and `wsl.exe` is refused inside the Windows
 * sandbox, so the tool only runs under `danger-full-access` (see
 * `RoutingPwshExecutor.executeWsl`). Exposing it in a confined session makes
 * the model spend a call on a refusal it could not have known about, so the
 * visibility follows the session's effective sandbox mode and is re-synced
 * whenever the session logs a `sandbox/mode` switch.
 *
 * The mechanism is the tools service's scoped restriction: one restriction
 * installed through the agent's own context. Persistent shell tools are
 * scope-local registrations that `restrict()` cannot name; for those, the
 * subprocess router's remote terminal refusal is the model-facing guard.
 *
 * A remote session also settles its own PRESENTATION. `run_code`'s executor
 * launches a Node process in the session's directory and talks to it over a
 * control pipe; an anchor session owns neither half (the routing subprocess
 * provider serves no control pipe and no stderr pipe), so under a PTC-mode
 * deployment the model would be handed exactly one tool that can never run.
 * Presenting such a session natively keeps every file and shell tool directly
 * callable instead — the same honest refusal the terminal and `@` reference
 * surfaces make.
 * @module dsh-remote-development/tool-visibility
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { RemoteWorld } from './world.ts'
import { toWslPath } from './wsl.ts'
import type { WslRuntime } from './wsl.ts'

/**
 * The reserved PTC presentation transport. Spelled as a literal on purpose:
 * the name is part of the registry's stable contract ("run_code is a reserved
 * presentation transport"), while the module that exports its constant is a
 * type-only import here, so the built host half keeps no runtime dependency
 * on a package version that may predate that export.
 */
const PTC_TRANSPORT_NAME = 'run_code'

/**
 * The sandbox mode a WSL-backed bash tool actually runs under. WSL is a second
 * execution world outside the Windows sandbox, so the executor refuses every
 * confined call; visibility mirrors that one predicate rather than inventing
 * a second rule (see `RoutingPwshExecutor.executeWsl`).
 */
const WSL_SANDBOX_MODE: SandboxMode = 'danger-full-access'

/**
 * The global shell tools one session must not see.
 * @param world - the remote world coordinator (path classification).
 * @param cwd - the session's durable working directory, when attached.
 * @param registered - whether a global tool name is registered at all; a
 *   name the composition never mounted must not enter the deny list (the
 *   restriction API rejects unknown names).
 * @param localPlatform - the host platform: the local-session deny applies
 *   only where the local dialect is pwsh and the plugin's patch added bash.
 * @param wslAvailable - whether this Windows host resolved a WSL runtime; with
 *   one, a local Windows session can use `bash` inside WSL.
 * @param sandboxMode - the session's effective sandbox mode; WSL cannot run
 *   inside the Windows sandbox, so a WSL-backed `bash` is visible only under
 *   `danger-full-access`.
 * @returns the tool names to deny, empty when no restriction applies.
 */
export function denyListFor(
  world: Pick<RemoteWorld, 'classifyHostPath'>,
  cwd: string | undefined,
  registered: (name: string) => boolean,
  localPlatform: NodeJS.Platform,
  wslAvailable = false,
  sandboxMode?: SandboxMode,
): string[] {
  if (!cwd) return []
  if (world.classifyHostPath(cwd).kind === 'remote') {
    return ['pwsh'].filter(registered)
  }
  if (localPlatform === 'win32') {
    // Both halves are required: a WSL runtime without a path mapping (a UNC
    // share, for example) leaves the bash tool unmappable, and a confined
    // session leaves `wsl.exe` unspawnable.
    const wslUsable = wslAvailable && toWslPath(cwd) !== null && sandboxMode === WSL_SANDBOX_MODE
    return wslUsable ? [] : ['bash'].filter(registered)
  }
  return []
}

/**
 * Whether a session's shell visibility follows the sandbox mode instead of
 * being decided once. Only a local Windows session whose workspace maps into
 * the resolved WSL runtime has a `bash` tool that comes and goes; every other
 * session's tool list is a property of its workspace, fixed for its lifetime.
 * @param world - the remote world coordinator (path classification).
 * @param wsl - the resolved WSL runtime, when any.
 * @param localPlatform - the host platform.
 * @param cwd - the session's durable working directory.
 * @returns true when the `bash` tool must be re-synced on `sandbox/mode`.
 */
export function needsDynamicBashVisibility(
  world: Pick<RemoteWorld, 'classifyHostPath'>,
  wsl: WslRuntime | undefined,
  localPlatform: NodeJS.Platform,
  cwd: string,
): boolean {
  if (localPlatform !== 'win32' || wsl === undefined) return false
  if (world.classifyHostPath(cwd).kind === 'remote') return false
  return toWslPath(cwd) !== null
}

/**
 * The scoped `ctx.tools` surface this module narrows. Structural rather than
 * `ToolRuntime`, so the presentation fallback is unit-testable without a live
 * registry; both members stay optional because a host older than the plugin's
 * peer floor may expose neither.
 */
export interface SessionToolSurface {
  /** Per-scope presentation override, resolved by the tool registry. */
  presentAs?: (mode: 'native') => unknown
  /** Monotonic denial installed after the extensible pre-execute gate. */
  guard?: (guard: (execution: { readonly name: string }) => string | undefined) => unknown
}

/**
 * Model-facing denial for the fallback path: a session whose presentation a
 * preset already owns keeps `run_code` on the wire, so the call itself has to
 * carry the reason instead of failing inside a runtime that cannot launch.
 */
export const REMOTE_CODE_EXECUTION_DENIED =
  'run_code is unavailable in a remote workspace: the program would run on this machine rather than on the remote host, '
  + 'so it could not reach the files and processes this session works with. '
  + 'Use the file tools and the bash tool directly — they already run on the remote host.'

/**
 * Give one remote session a callable tool surface under every deployment mode.
 *
 * `presentAs('native')` is the primary mechanism: it is the registry's own
 * per-scope override, so the generated SDK section re-renders from this scope
 * (empty for an agent presenting natively) and `run_code` drops off the wire.
 * It rejects when the scope's presentation is already declared — an agent
 * preset owns it — and there `guard()` is the last resort: the call is denied
 * with an actionable reason instead of failing deep inside the runtime.
 * @param tools - the calling session's scoped tool surface.
 * @param warn - diagnostic sink (the plugin logger) for an unsettled scope.
 * @returns how the session was settled; `unsettled` means the host exposed
 *   neither mechanism, so a PTC-mode deployment stays broken there.
 */
export function keepRemoteSessionCallable(
  tools: SessionToolSurface,
  warn: (message: string) => void,
): 'presented' | 'guarded' | 'unsettled' {
  if (typeof tools.presentAs === 'function') {
    try {
      tools.presentAs('native')
      return 'presented'
    } catch (error) {
      warn(
        'dsh-remote-development: this remote session has its tool presentation already declared, so run_code stays on the wire '
        + `(${error instanceof Error ? error.message : String(error)}); denying it instead.`,
      )
    }
  }
  if (typeof tools.guard === 'function') {
    tools.guard((execution) => execution.name === PTC_TRANSPORT_NAME ? REMOTE_CODE_EXECUTION_DENIED : undefined)
    return 'guarded'
  }
  warn(
    'dsh-remote-development: this host exposes neither tools.presentAs() nor tools.guard(), '
    + 'so a PTC-mode deployment cannot run code in a remote workspace.',
  )
  return 'unsettled'
}

/**
 * Read the session's effective sandbox mode through the policy owner, which
 * folds the last `sandbox/mode` event over the deployment default. Read at
 * call time, never cached: the whole point is to follow a runtime switch.
 * @param ctx - plugin context (reads `ctx.sandboxPolicy`).
 * @param session - the session to resolve, when attached.
 * @returns the effective mode, or undefined without a session.
 */
function effectiveSandboxMode(
  ctx: Context,
  session: Agent['session'] | undefined,
): SandboxMode | undefined {
  if (session === undefined) return undefined
  return ctx.sandboxPolicy.resolve({ session }).mode
}

/**
 * Install the per-agent visibility restriction and presentation for every
 * agent, present and future. The fiber lives in the agent's context, so agent
 * disposal unregisters it (the same discipline as the prompt module's cwd
 * override).
 *
 * A local Windows session with a resolved WSL runtime is the one case whose
 * `bash` tool depends on mutable session state rather than on its workspace:
 * it starts hidden unless the session is already unconfined, and a
 * `sandbox/mode` event of ITS OWN session re-syncs it. The registration is
 * captured once — `tools.get('bash')` reads `undefined` while the restriction
 * is in place, so it cannot be used to answer "was bash ever registered?".
 * @param ctx - plugin context.
 * @param world - the remote world coordinator.
 * @param wsl - the resolved WSL runtime, when local Windows sessions get a
 *   WSL shell.
 * @param localPlatform - the host platform; the Windows local rule is gated on
 *   it exactly as the executor is. Defaults to this process's platform, so the
 *   call site never passes it and the rule stays testable off Windows.
 */
export function registerToolVisibility(
  ctx: Context,
  world: RemoteWorld,
  wsl?: WslRuntime,
  localPlatform: NodeJS.Platform = process.platform,
): void {
  const fibers = new Map<Agent, ReturnType<Context['inject']>>()
  const install = (agent: Agent): void => {
    if (fibers.has(agent)) return
    fibers.set(agent, agent.ctx.inject(['tools'], (scope) => {
      const cwd = agent.session?.header?.cwd
      if (!cwd) return
      const remote = world.classifyHostPath(cwd).kind === 'remote'
      const dynamic = needsDynamicBashVisibility(world, wsl, localPlatform, cwd)
      const registered = (name: string): boolean => scope.tools.get(name) !== undefined
      if (remote) {
        keepRemoteSessionCallable(scope.tools, (message) => ctx.logger.warn(message))
        let disposePwshDeny: (() => void) | undefined
        let disposePresetListener: (() => void) | undefined
        const syncRemotePwsh = (): void => {
          if (disposePwshDeny !== undefined) return
          if (!registered('pwsh')) return
          try {
            disposePwshDeny = scope.tools.restrict({ deny: ['pwsh'] })
            disposePresetListener?.()
            disposePresetListener = undefined
          } catch {
            // Scope-local pwsh registrations cannot be named in restrict(); guard below covers them.
          }
        }
        syncRemotePwsh()
        if (typeof scope.tools.guard === 'function') {
          scope.tools.guard((execution) => execution.name === 'pwsh'
            ? 'pwsh is unavailable in this POSIX workspace; use the bash tool instead.'
            : undefined)
        }
        // Preset-scoped compositions (e.g. web-app) bind `tool-pwsh` only after
        // `agent-preset/selected`, so watch only while pwsh has not been hidden yet.
        if (disposePwshDeny === undefined) {
          disposePresetListener = ctx.on('session/event', (eventSession, event) => {
            if ((event as { type: string }).type !== 'agent-preset/selected') return
            if (eventSession.id !== agent.session?.id) return
            syncRemotePwsh()
          })
        }
        scope.effect(() => () => {
          disposePresetListener?.()
          disposePresetListener = undefined
          if (disposePwshDeny === undefined) return
          disposePwshDeny()
          disposePwshDeny = undefined
        }, 'dsh-remote-development: remote pwsh visibility')
        return
      }
      // An empty deny list must not register: the restriction API treats an
      // empty filter as a configuration bug and fails loud.
      if (!dynamic) {
        const deny = denyListFor(
          world,
          cwd,
          registered,
          localPlatform,
          wsl !== undefined,
          effectiveSandboxMode(ctx, agent.session),
        )
        if (deny.length > 0) scope.tools.restrict({ deny })
      }
      if (!dynamic) return

      // The tool's own registration is a fact of the composition, read before
      // any restriction can hide it. A composition without a bash tool has
      // nothing to sync, and naming an unregistered tool in a restriction
      // throws.
      const hasBash = registered('bash')
      let disposeBashDeny: (() => void) | undefined
      const sync = (): void => {
        if (effectiveSandboxMode(ctx, agent.session) !== WSL_SANDBOX_MODE) {
          if (hasBash && disposeBashDeny === undefined) {
            disposeBashDeny = scope.tools.restrict({ deny: ['bash'] })
          }
          return
        }
        if (disposeBashDeny === undefined) return
        // Releasing is idempotent on both sides: the disposer is called once
        // here, and the state returns to "no restriction" so a later confined
        // switch installs a fresh one.
        disposeBashDeny()
        disposeBashDeny = undefined
      }
      sync()
      // The listener is registered on the PLUGIN context, not on this agent's
      // derived scope: a session is entered by the session controller / root
      // context, whose dispatch carrier carries no agent scope, so a
      // scope-filtered listener would never see the event. The id comparison
      // below is therefore load-bearing — this listener hears every session's
      // log — and the disposer is owned by the effect at the end of this
      // block, because a plugin-context listener outlives the agent fiber.
      const disposeSessionListener = ctx.on('session/event', (eventSession, event) => {
        if (event.type !== 'sandbox/mode') return
        if (eventSession.id !== agent.session?.id) return
        sync()
      })
      // One effect owns both halves of the dynamic visibility — the listener
      // and the live restriction — so an unload releases the event
      // subscription and never leaves the session's bash tool hidden.
      scope.effect(() => () => {
        disposeSessionListener()
        if (disposeBashDeny === undefined) return
        disposeBashDeny()
        disposeBashDeny = undefined
      }, 'dsh-remote-development: wsl bash visibility')
    }))
  }
  const dispose = (agent: Agent): void => {
    const fiber = fibers.get(agent)
    if (fiber === undefined) return
    fibers.delete(agent)
    void fiber.dispose().catch((error: unknown) => {
      ctx.logger.warn(`dsh-remote-development: tool visibility cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  for (const agent of ctx.agents.list()) install(agent)
  ctx.on('agent/created', ({ agent }) => { install(agent) })
  ctx.on('agent/disposed', ({ agent }) => { dispose(agent) })
}
