/**
 * The session-scoped system-prompt contributions. Two model-visible facts live
 * here, and they have different lifetimes on purpose:
 *
 * - The remote-workspace description is a stable section: it states where the
 *   session's files are and never changes for the workspace's lifetime.
 * - The WSL shell description is runtime CONTEXT, not a section. A local
 *   Windows session's `bash` tool only runs inside WSL while the session is in
 *   `danger-full-access`, so the fact flips with `sandbox/mode`. A cache-safe
 *   dynamic context keeps the stable system prompt byte-identical while the
 *   snapshot the model sees on each step follows the current mode.
 *
 * The module also overrides the harness's global `cwd` prompt variable per
 * agent: the global value is the session's local anchor directory — an
 * internal handle that does not exist on the remote host — so a remote
 * session's model-visible cwd becomes the remote path its commands run in.
 * @module dsh-remote-development/prompt
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { RemoteWorld } from './world.ts'
import { remoteBasename } from './paths.ts'
import { isWslMachine } from './registry.ts'
import { toWslPath } from './wsl.ts'
import type { WslRuntime } from './wsl.ts'

/** Stable section: the remote workspace description, ranked with the other world facts. */
const REMOTE_SECTION_ORDER = 88

/**
 * Runtime-context position of the WSL description. The registry's context
 * scale puts the working directory at 100 and the sandbox policy at 110, the
 * approval policy at 115, and subagent delegation at 120; 112 sits directly
 * under the policy the text qualifies, before the sections that follow it.
 */
const WSL_CONTEXT_ORDER = 112

/**
 * Register the prompt contributions and the per-agent cwd override.
 * @param ctx - plugin context.
 * @param world - the remote world coordinator.
 * @param wsl - the WSL runtime, when local Windows sessions get a WSL shell.
 * @param localPlatform - the host platform; the WSL description is gated on it
 *   exactly as the executor is. Defaults to this process's platform, so the
 *   call site never passes it and the gate stays testable off Windows.
 */
export function registerPrompt(
  ctx: Context,
  world: RemoteWorld,
  wsl?: WslRuntime,
  localPlatform: NodeJS.Platform = process.platform,
): void {
  ctx.systemPrompt.section({
    name: 'dsh-remote-development',
    order: REMOTE_SECTION_ORDER,
    text: (promptContext) => {
      const agent = promptContext?.agent
      const cwd = agent?.session?.header?.cwd
      if (!cwd) return ''
      const local = world.classifyHostPath(cwd)
      // Local sessions (including the WSL ones) carry no remote workspace, so
      // this section stays silent for them; their shell facts live in the
      // dynamic context below.
      if (local.kind !== 'remote') return ''
      const anchor = local.route.anchor
      const machine = world.machineForAnchor(anchor)
      if (!machine) {
        // The workspace outlived its machine: say so instead of staying
        // silent — the tools will refuse and the model should know why.
        const who = anchor.meta.kind === 'wsl'
          ? `the WSL distribution "${anchor.meta.distro ?? '(unknown)'}"`
          : `${anchor.meta.username || 'user'}@${anchor.meta.host}:${anchor.meta.port}`
        return [
          '## Remote workspace (unavailable)',
          `This session's workspace directory is a handle for a remote workspace on ${who}, but that machine is no longer configured.`,
          'File and shell tools refuse to act on it until the machine is re-added in the remote development settings, or the workspace directory is deleted.',
          'Tell the operator why operations fail instead of retrying them.',
        ].join('\n')
      }
      if (isWslMachine(machine.machine)) {
        const distro = machine.machine.distro ?? anchor.meta.distro ?? ''
        const remotePath = local.route.remotePath
        const name = remoteBasename(remotePath) || remotePath
        return [
          '## WSL workspace',
          `This session's workspace is a native WSL directory in distro "${distro}": ${remotePath} ("${name}").`,
          'All file tools (read/write/edit/ls/grep/glob), search tools, and bash run directly inside WSL.',
          'Do not wrap commands in wsl.exe — call bash directly; the pwsh tool does not apply to this workspace.',
          `File paths in tool calls are WSL paths under ${remotePath}; the local workspace directory on this machine is only a handle and does not mirror the WSL files.`,
        ].join('\n')
      }
      const who = `${machine.machine.username || 'user'}@${machine.machine.host}`
      const name = remoteBasename(local.route.remotePath) || local.route.remotePath
      return [
        '## Remote workspace',
        `This session's workspace is a remote directory: ${who}:${local.route.remotePath} ("${name}").`,
        'All file tools (read/write/edit/ls/grep/glob) and shell commands operate on that remote host directly.',
        'Shell commands run through bash on the remote host; the pwsh tool does not apply to this workspace.',
        `File paths in tool calls are remote paths under ${local.route.remotePath}; the local workspace directory on this machine is only a handle and does not mirror the remote files.`,
      ].join('\n')
    },
  })

  // The WSL description is admitted fresh on every request and ignored while
  // `includeRuntimeContext` is off, so a mode switch can never leave a stale
  // "bash runs inside WSL" claim in a confined session's snapshot.
  ctx.systemPrompt.context({
    name: 'dsh-remote-development:wsl',
    order: WSL_CONTEXT_ORDER,
    text: (promptContext) => {
      // Cheap gates first: without a WSL runtime (the common deployment) the
      // provider never even asks the policy service.
      if (wsl === undefined) return ''
      const session = promptContext?.agent?.session
      if (session === undefined) return ''
      const cwd = session.header?.cwd
      if (!cwd) return ''
      return wslContextFor(world, wsl, localPlatform, cwd, ctx.sandboxPolicy.resolve({ session }).mode)
    },
  })

  // Scoped registrations shadow the global `cwd` variable (nearest scope
  // wins), so every agent gets its own override whose provider re-reads the
  // session cwd at assembly time: remote sessions report the remote path,
  // local sessions pass the harness value through unchanged. The fiber lives
  // in the agent's context, so agent disposal unregisters it.
  const fibers = new Map<Agent, ReturnType<Context['inject']>>()
  const install = (agent: Agent): void => {
    if (fibers.has(agent)) return
    fibers.set(agent, agent.ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.variable('cwd', (context) => {
        const cwd = context.agent?.session?.header?.cwd
        if (!cwd) return undefined
        const local = world.classifyHostPath(cwd)
        if (local.kind !== 'remote') return cwd
        // An anchor whose machine is gone reports its local handle: the
        // remote path would name a directory no tool can reach.
        return world.machineForAnchor(local.route.anchor) ? local.route.remotePath : cwd
      })
    }))
  }
  const dispose = (agent: Agent): void => {
    const fiber = fibers.get(agent)
    if (fiber === undefined) return
    fibers.delete(agent)
    void fiber.dispose().catch((error: unknown) => {
      ctx.logger.warn(`dsh-remote-development: cwd override cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  for (const agent of ctx.agents.list()) install(agent)
  ctx.on('agent/created', ({ agent }) => { install(agent) })
  ctx.on('agent/disposed', ({ agent }) => { dispose(agent) })
}

/**
 * The WSL runtime-context text for one session, decided from exactly the facts
 * that gate WSL execution: without a runtime, a Windows host, a workspace path
 * WSL can address, and a `danger-full-access` mode, `bash` cannot run in WSL
 * and the description would advertise a tool the model does not have.
 *
 * Kept pure and platform-parameterized so the gate is testable on any host,
 * including the POSIX CI the plugin is also developed on.
 * @param world - the remote world coordinator (path classification).
 * @param wsl - the resolved WSL runtime, when any.
 * @param localPlatform - the host platform.
 * @param cwd - the session's durable working directory.
 * @param sandboxMode - the session's effective sandbox mode.
 * @returns the context text, empty when the session has no usable WSL shell.
 */
export function wslContextFor(
  world: Pick<RemoteWorld, 'classifyHostPath'>,
  wsl: WslRuntime | undefined,
  localPlatform: NodeJS.Platform,
  cwd: string | undefined,
  sandboxMode: SandboxMode | undefined,
): string {
  if (wsl === undefined || localPlatform !== 'win32') return ''
  if (!cwd) return ''
  if (world.classifyHostPath(cwd).kind === 'remote') return ''
  if (sandboxMode !== 'danger-full-access') return ''
  return wslSection(cwd, wsl)
}

/**
 * The paragraph a local Windows session sees when its `bash` tool runs in WSL.
 * It states the dialect split, the two spellings of the same workspace, and
 * the two habits the old PowerShell route forced on the model (wrapping in
 * `wsl.exe`, writing scripts to recover output) that no longer apply.
 * @param cwd - the session's Windows workspace directory.
 * @param wsl - the WSL runtime, when one was resolved.
 * @returns the text, empty when the workspace has no WSL path.
 */
function wslSection(cwd: string, wsl: WslRuntime): string {
  const linux = toWslPath(cwd)
  if (linux === null) return ''
  return [
    '## WSL shell',
    `This Windows workspace is also reachable from WSL (distro: ${wsl.distro}). The bash tool runs inside WSL rather than PowerShell, starting in ${linux}.`,
    'The pwsh tool keeps running Windows PowerShell; both tools see the same files through their own paths.',
    `File tools use the Windows path ${cwd}; they also accept the WSL spelling ${linux} (and /mnt/<drive>/... in general).`,
    'Run Linux commands by calling bash directly: do not wrap them in wsl.exe, and do not write a helper script just to recover output — bash already returns UTF-8 output and the real exit code.',
    'WSL commands run outside the Windows sandbox, so they are available only while the session is in danger-full-access mode.',
  ].join('\n')
}
