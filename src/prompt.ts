/**
 * The session-scoped system-prompt section. Injected only when the calling
 * session's cwd sits under an anchor, so plain local sessions never see a
 * remote section — the same session-scope rule the harness applies to every
 * model-visible context.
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
import { RemoteWorld } from './world.ts'
import { remoteBasename } from './paths.ts'
import { toWslPath } from './wsl.ts'
import type { WslRuntime } from './wsl.ts'

/**
 * Register the prompt section and the per-agent cwd override.
 * @param ctx - plugin context.
 * @param world - the remote world coordinator.
 * @param wsl - the WSL runtime, when local Windows sessions get a WSL shell.
 */
export function registerPrompt(ctx: Context, world: RemoteWorld, wsl?: WslRuntime): void {
  ctx.systemPrompt.section({
    name: 'dsh-remote-development',
    order: 88,
    text: (promptContext) => {
      const agent = promptContext?.agent
      const cwd = agent?.session?.header?.cwd
      if (!cwd) return ''
      const local = world.classifyHostPath(cwd)
      if (local.kind !== 'remote') return wslSection(cwd, wsl)
      const anchor = local.route.anchor
      const machine = world.machineForAnchor(anchor)
      if (!machine) {
        // The workspace outlived its machine: say so instead of staying
        // silent — the tools will refuse and the model should know why.
        const who = `${anchor.meta.username || 'user'}@${anchor.meta.host}:${anchor.meta.port}`
        return [
          '## Remote workspace (unavailable)',
          `This session's workspace directory is a handle for a remote workspace on ${who}, but that machine is no longer configured.`,
          'File and shell tools refuse to act on it until the machine is re-added in the remote development settings, or the workspace directory is deleted.',
          'Tell the operator why operations fail instead of retrying them.',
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
 * The section a local Windows session sees when its `bash` tool runs in WSL.
 * It states the dialect split, the two spellings of the same workspace, and
 * the two habits the old PowerShell route forced on the model (wrapping in
 * `wsl.exe`, writing scripts to recover output) that no longer apply.
 * @param cwd - the session's Windows workspace directory.
 * @param wsl - the WSL runtime, when one was resolved.
 * @returns the section text, empty when WSL does not apply.
 */
function wslSection(cwd: string, wsl: WslRuntime | undefined): string {
  if (wsl === undefined || process.platform !== 'win32') return ''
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
