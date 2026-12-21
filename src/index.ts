/**
 * dsh-remote-development — lightweight remote development for DeepSeek
 * Harness.
 *
 * Host half. One plugin row mounts the whole remote execution world:
 *   • `ctx.fs` — RoutingFileSystem: anchor paths (and registered remote
 *     roots) serve reads/writes/edits over SFTP; everything else delegates
 *     to the inherited sandboxed local backend, untouched.
 *   • `ctx.subprocess` — RoutingSubprocessRuntime: spawns with a cwd under an
 *     anchor run over the SSH exec channel; remote terminals refuse with a
 *     clear model-facing error (v1 scope).
 *   • `ctx.shell` — a routing executor keyed on the workdir: anchor paths run
 *     on the remote host's POSIX shell over SSH; local workdirs stay with the
 *     host platform's own sandboxed executor (bash on POSIX, pwsh on win32).
 *   • per-agent shell-tool visibility — a remote session sees the bash tool,
 *     a local session sees its platform's native tools, and a Windows session
 *     whose bash tool runs inside WSL sees it only while the session is in
 *     `danger-full-access` (the mode WSL requires), following later
 *     `sandbox/mode` switches.
 *   • a session-scoped system-prompt section naming the remote root, plus a
 *     cache-safe runtime context describing the WSL shell when it is usable.
 *   • JSON routes for the Web client (machine registry + workspace picker).
 *   • `ctx.remoteDevelopment` — a secret-free service peer plugins read via
 *     `ctx.get('remoteDevelopment')` to discover machines/anchors, ensure an
 *     anchor on demand, and map local anchor paths back to remote coordinates.
 *
 * No model tools are added: the agent uses the SAME tools as a local
 * workspace, and the plugin translates execution to the remote host.
 * @module dsh-remote-development
 */

import { Context } from '@deepseek-ai/cordis'
import { SandboxBashExecutor } from '@deepseek-ai/dsh-bash-sandbox'
import { SandboxPwshExecutor } from '@deepseek-ai/dsh-pwsh-sandbox'
import type { Config as BashShellConfig } from '@deepseek-ai/dsh-bash-sandbox'
import type { Config as PwshShellConfig } from '@deepseek-ai/dsh-pwsh-sandbox'
import { resolveGatewayEndpointFile } from './config.ts'
import type { ResolvedConfig } from './config.ts'
import { RemoteWorld } from './world.ts'
import { RoutingFileSystem } from './fs-router.ts'
import { RoutingSubprocessRuntime } from './subprocess-router.ts'
import { RemoteShellBranch, RoutingBashExecutor, RoutingPwshExecutor } from './shell-router.ts'
import { registerPrompt } from './prompt.ts'
import { registerToolVisibility } from './tool-visibility.ts'
import { registerRoutes } from './routes.ts'
import { createWslRuntime, detectWsl, registerShellToolFact } from './wsl.ts'
import type { ShellEnvTarget, WslRuntime } from './wsl.ts'
import { RemoteDevelopmentService } from './service.ts'
import { RemoteGatewayOps } from './gateway-ops.ts'
import { GatewayHttpServer } from './gateway-server.ts'
import { registerGatewayCommand } from './gateway-command.ts'

export const name = 'dsh-remote-development'

export { RemoteDevelopmentService }
export type { EnsureAnchorResult, RemoteAnchorSummary, RemoteMachineSummary } from './service.ts'
export { GatewayHttpServer, ENDPOINT_VERSION, DEFAULT_MAX_BODY_BYTES } from './gateway-server.ts'
export type { GatewayEndpoint, GatewayHttpServerOptions, GatewayHttpStatus, GatewayLogger } from './gateway-server.ts'
export {
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_FS_READ_LINES,
  DEFAULT_FS_READ_MAX_CHARS,
  DEFAULT_FS_LIST_LIMIT,
  DEFAULT_FS_SEARCH_MAX_RESULTS,
  DEFAULT_FS_SEARCH_TIMEOUT_MS,
  GatewayInputError,
  MAX_EXEC_TIMEOUT_MS,
  MAX_FS_READ_MAX_CHARS,
  MAX_FS_LIST_LIMIT,
  MAX_FS_SEARCH_MAX_RESULTS,
  MAX_FS_SEARCH_TIMEOUT_MS,
  MIN_EXEC_TIMEOUT_MS,
  MIN_FS_READ_MAX_CHARS,
  MIN_FS_SEARCH_TIMEOUT_MS,
  RemoteGatewayOps,
  buildCompactUnifiedDiff,
  formatGatewayRemote,
  normalizeGatewayText,
  resolveRemoteTarget,
  splitLines,
} from './gateway-ops.ts'
export type {
  GatewayEditInput,
  GatewayEditItem,
  GatewayEditResult,
  GatewayDownloadInput,
  GatewayDownloadResult,
  GatewayExecInput,
  GatewayExecResult,
  GatewayListEntry,
  GatewayListInput,
  GatewayListResult,
  GatewayReadInput,
  GatewayReadResult,
  GatewayRemoteRef,
  GatewayRemotesResult,
  GatewaySearchInput,
  GatewaySearchMatch,
  GatewaySearchResult,
  GatewayUploadInput,
  GatewayUploadResult,
  GatewayWriteInput,
  GatewayWriteResult,
  RemoteGatewayOpsDeps,
  ResolvedGatewayTarget,
} from './gateway-ops.ts'
export {
  MAX_GATEWAY_PORT,
  REMOTE_GATEWAY_USAGE,
  parseRemoteGatewayCommand,
  registerGatewayCommand,
  remoteGatewayCommand,
  renderGatewayStatus,
} from './gateway-command.ts'
export type {
  GatewayCommandDefinition,
  GatewayCommandInvocationLike,
  GatewayCommandResultLike,
  GatewayCommandsRegistry,
  RemoteGatewayCommand,
} from './gateway-command.ts'

/**
 * Service dependencies, declared at module level because this is a namespace
 * plugin: the Loader builds the fiber's inject from this list, and the
 * `static inject` of the manually constructed provider classes is ignored.
 * Every service those classes read directly must appear here or the
 * ancestor-only fiber walk throws "cannot get property … without inject":
 *   • systemPrompt — the prompt section registers on it.
 *   • sandboxPolicy — both routing executors and SandboxedFileSystem read it.
 *   • sandbox — the routing executors wrap every local command through
 *     `ctx.sandbox.confine`; without the declaration the walk from this
 *     plugin's fiber reaches root and every shell call crashes (the incident
 *     behind the 2025-07 bash-tool outage).
 *   • agents — the per-agent cwd override and tool visibility enumerate live
 *     agents.
 * (`subprocess` is read by the local executor halves too, but this plugin
 * provides `ctx.subprocess` itself, so its own store satisfies the walk.)
 */
export const inject = ['systemPrompt', 'sandboxPolicy', 'sandbox', 'agents']

export { Config, defaultGatewayEndpointFile, resolveGatewayEndpointFile } from './config.ts'
export type { GatewayConfig, ResolvedConfig, WslConfig, ProxyConfig } from './config.ts'

/** Local-backend defaults used when constructing the routing providers by hand. */
const LOCAL_FS_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
const SHELL_TIMEOUT_MS = 120_000
const SHELL_MAX_TIMEOUT_MS = 600_000
const SHELL_MAX_OUTPUT_BYTES = 64_000
const SHELL_MAX_SPILL_BYTES = 64 * 1024 * 1024
const SHELL_GRACE_MS = 3_000

/**
 * Resolve the WSL runtime for this host and register the dialect fact it
 * depends on. Both halves are required: without the managed `DSH_SHELL_TOOL`
 * fact the executor cannot tell a `bash` call from a `pwsh` one, so the mode
 * stays off rather than sending bash commands to PowerShell.
 * @param ctx - plugin context.
 * @param config - plugin configuration.
 * @returns the runtime, or undefined when WSL is off or unusable here.
 */
function resolveWsl(ctx: Context, config: ResolvedConfig): WslRuntime | undefined {
  const wsl = createWslRuntime(config.wsl.enabled, config.wsl.distro, config.maxOutputChars)
  if (wsl === undefined) return undefined
  const shellEnv = ctx.get('shellEnv') as ShellEnvTarget | undefined
  if (shellEnv === undefined) {
    ctx.logger.warn(
      'dsh-remote-development: WSL is installed but ctx.shellEnv is missing, so bash cannot be routed into WSL; WSL mode is off.',
    )
    return undefined
  }
  registerShellToolFact(shellEnv)
  ctx.logger.info(
    `dsh-remote-development: WSL shell enabled (distro: ${wsl.distro}) — bash runs inside WSL, pwsh stays on Windows`,
  )
  return wsl
}

/** Core services this plugin replaces via cordis.patch.yml. */
const OWNED_SERVICES = ['fs', 'subprocess', 'shell'] as const

const DUPLICATE_CORE_SERVICE_RE = /service "(?:fs|subprocess|shell)" has been registered/

function hotInstallRestartError(occupied?: readonly string[]): Error {
  const detail = occupied !== undefined && occupied.length > 0 ? ` (${occupied.join(', ')})` : ''
  return new Error(
    `Restart DSH to finish activating dsh-remote-development: built-in core service(s)${detail} stay active until restart.`,
  )
}

/**
 * Plugin body: construct the world and mount every routing provider.
 * @param ctx - the plugin context; registrations are effects scoped to it.
 * @param config - schemastery-validated plugin config.
 */
export function apply(ctx: Context, config: ResolvedConfig): void {
  // Hot-installing while DSH is running loads this plugin before cordis.patch.yml
  // unloads the base fs-sandbox / subprocess / shell rows. Pass strict=false so
  // services on a disposing fiber are detected too, and surface a clear restart
  // message in DSH's plugin status panel instead of Cordis's raw internal error.
  const occupied = OWNED_SERVICES.filter((key) => ctx.get(key, false) !== undefined)
  if (occupied.length > 0) {
    throw hotInstallRestartError(occupied)
  }

  // WSL: the dialect signal must exist before the executor can route a bash
  // call into WSL, so an absent shellEnv registry disables the mode instead of
  // silently sending bash commands to PowerShell.
  const wsl = resolveWsl(ctx, config)
  // WSL machines/anchors do not depend on the bash dialect signal, so they are
  // active whenever WSL is enabled on Windows and the host reports distros.
  const wslDetection = config.wsl.enabled && process.platform === 'win32'
    ? (wsl?.detection ?? detectWsl())
    : undefined
  const world = new RemoteWorld(config, wslDetection)
  ctx.effect(() => () => world.dispose(), 'dsh-remote-development.world')

  // The secret-free peer service: constructing it registers it as
  // `remoteDevelopment` on this fiber (removed automatically on unload), so
  // sibling plugins can discover it optionally via ctx.get(...) without an
  // inject declaration.
  new RemoteDevelopmentService(ctx, world)

  let fsRouter!: RoutingFileSystem
  let shellBranch!: RemoteShellBranch
  try {
    fsRouter = new RoutingFileSystem(ctx, world, config.commandTimeoutMs, config.maxFileBytes, {
      cwd: process.cwd(),
      diffBasisMaxBytes: LOCAL_FS_DIFF_BASIS_MAX_BYTES,
      ...(wsl === undefined ? {} : { wsl }),
    })
    new RoutingSubprocessRuntime(ctx, world)
    // One shared remote shell branch feeds both the routing executor and the
    // built-in gateway, so both go through the same SSH/WSL execution seam.
    shellBranch = new RemoteShellBranch(world)

    // The routing executor is chosen by the HOST platform because only the
    // local fallback is platform-bound: a Windows host has no local bash, so it
    // twins the pwsh stack (local workdirs keep the inherited pwsh executor);
    // POSIX hosts twin the bash stack. Both route anchor workdirs to the
    // remote host's POSIX shell — the remote platform decides the remote
    // dialect, never the host platform.
    //
    // The budgets go through the executor's OWN Config schema, not a hand-kept
    // object: resolution is what turns each field into the live accessor the
    // executor reads (`Volatile.get()`), and it is where schema defaults apply,
    // so a field added upstream needs no change here. Schemastery performs that
    // step inside resolve, which is why the resolved value needs the same
    // assertion the executor's own constructor documents.
    const shellBudgets = {
      cwd: process.cwd(),
      timeoutMs: SHELL_TIMEOUT_MS,
      maxTimeoutMs: SHELL_MAX_TIMEOUT_MS,
      maxOutputBytes: SHELL_MAX_OUTPUT_BYTES,
      maxSpillBytes: SHELL_MAX_SPILL_BYTES,
      graceMs: SHELL_GRACE_MS,
    }
    if (process.platform === 'win32') {
      const resolved = SandboxPwshExecutor.Config(shellBudgets)
      new RoutingPwshExecutor(ctx, resolved as unknown as PwshShellConfig, world, wsl, shellBranch)
    } else {
      const resolved = SandboxBashExecutor.Config(shellBudgets)
      new RoutingBashExecutor(ctx, resolved as unknown as BashShellConfig, world, shellBranch)
    }
  } catch (err) {
    if (err instanceof Error && DUPLICATE_CORE_SERVICE_RE.test(err.message)) {
      throw hotInstallRestartError()
    }
    throw err
  }

  // Built-in local loopback Remote Gateway: explicit SSH/WSL targets only,
  // no anchors. Optional in config so hand-constructed test configs stay inert.
  const gatewayOps = new RemoteGatewayOps({ world, fs: fsRouter, shell: shellBranch })
  const gateway = new GatewayHttpServer({
    ops: gatewayOps,
    endpointFile: () => resolveGatewayEndpointFile(config.gateway),
    logger: { warn: (message: string): void => { ctx.logger.warn(message) } },
  })
  ctx.effect(() => () => { void gateway.stop() }, 'dsh-remote-development.gateway')
  if (config.gateway?.autoStart === true) {
    void gateway.start(config.gateway.port).catch((error: unknown) => {
      ctx.logger.warn(
        `dsh-remote-development: cannot start the Remote Gateway at load: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }
  ctx.inject(['commands'], (serviceCtx) => {
    registerGatewayCommand(serviceCtx, gateway, () => config.gateway)
  })

  registerPrompt(ctx, world, wsl)
  registerToolVisibility(ctx, world, wsl)

  ctx.inject(['webServer'], (serviceCtx) => {
    registerRoutes(serviceCtx, serviceCtx.webServer, world, wsl)
  })
}
