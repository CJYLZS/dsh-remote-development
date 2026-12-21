/**
 * The optional `/remote-gateway` command (`status`, `on [port]`, `off`).
 *
 * Duck-typed on purpose: the command registry belongs to
 * `@deepseek-ai/dsh-commands`, which this package does not depend on at
 * runtime (nor in `peerDependencies`). The host mounts this definition only
 * when a `commands` service exists (`ctx.inject(['commands'], ...)`), so a
 * composition without the command registry simply never loads this surface.
 *
 * @module dsh-remote-development/gateway-command
 */

import type { GatewayConfig } from './config.ts'
import type { GatewayHttpServer, GatewayHttpStatus } from './gateway-server.ts'

/** The grammar this command accepts, shown on every rejection. */
export const REMOTE_GATEWAY_USAGE = 'Usage: /remote-gateway [status | on [port] | off]'

/** Highest TCP port a command can ask the gateway to bind. */
export const MAX_GATEWAY_PORT = 65535

/** One parsed `/remote-gateway` invocation. */
export type RemoteGatewayCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'start'; readonly port: number | undefined }
  | { readonly kind: 'stop' }
  | { readonly kind: 'invalid'; readonly error: string }

/** Duck-typed invocation shape handed to a command handler. */
export interface GatewayCommandInvocationLike {
  readonly rawInput: string
}

/** Duck-typed command result shape returned to the command registry. */
export type GatewayCommandResultLike =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string }

/** Duck-typed command definition accepted by a commands registry. */
export interface GatewayCommandDefinition {
  readonly name: string
  readonly description: string
  readonly input: { readonly hint: string }
  handler: (invocation: GatewayCommandInvocationLike) => GatewayCommandResultLike | Promise<GatewayCommandResultLike>
}

/** Minimal duck-typed commands registry surface. */
export interface GatewayCommandsRegistry {
  register(definition: GatewayCommandDefinition): () => void
}

/**
 * Parse the text after `/remote-gateway`.
 * @param rawInput - text following the command name, including separator whitespace.
 * @returns the parsed command.
 */
export function parseRemoteGatewayCommand(rawInput: string): RemoteGatewayCommand {
  const input = rawInput.trim()
  if (input === '') return { kind: 'status' }
  const [verb = '', ...rest] = input.split(/\s+/u)
  switch (verb.toLowerCase()) {
    case 'on': {
      if (rest.length === 0) return { kind: 'start', port: undefined }
      if (rest.length > 1) {
        return { kind: 'invalid', error: `expected at most one port, got ${JSON.stringify(rest.join(' '))}` }
      }
      const raw = rest[0] ?? ''
      if (!/^\d+$/u.test(raw)) {
        return {
          kind: 'invalid',
          error: `port must be a whole number from 0 to ${String(MAX_GATEWAY_PORT)}, got ${JSON.stringify(raw)}`,
        }
      }
      const port = Number(raw)
      if (!Number.isSafeInteger(port) || port > MAX_GATEWAY_PORT) {
        return {
          kind: 'invalid',
          error: `port must be a whole number from 0 to ${String(MAX_GATEWAY_PORT)}, got ${JSON.stringify(raw)}`,
        }
      }
      return { kind: 'start', port }
    }
    case 'off':
      return { kind: 'stop' }
    case 'status':
      return { kind: 'status' }
    default:
      return { kind: 'status' }
  }
}

/**
 * Render the gateway's observable state as command output.
 * @param status - state read from the server.
 * @returns the user-facing text.
 */
export function renderGatewayStatus(status: GatewayHttpStatus): string {
  const target = status.listening && status.url !== undefined
    ? `listening on ${status.url}`
    : 'stopped'
  return [
    `Remote Gateway: ${target}`,
    `Endpoint file: ${status.endpointFile === '' ? '(none)' : status.endpointFile}`,
    `PID: ${String(status.pid)}`,
    '',
    REMOTE_GATEWAY_USAGE,
  ].join('\n')
}

/**
 * Build the `/remote-gateway` command definition.
 * @param server - loopback gateway server this command steers.
 * @param config - current gateway configuration, read per invocation.
 * @returns the command definition to register.
 */
export function remoteGatewayCommand(
  server: GatewayHttpServer,
  config: () => GatewayConfig | undefined,
): GatewayCommandDefinition {
  return {
    name: 'remote-gateway',
    description: 'Manage the built-in loopback Remote Gateway for explicit SSH and WSL targets',
    input: { hint: 'status | on [port] | off' },
    handler: (invocation: GatewayCommandInvocationLike): Promise<GatewayCommandResultLike> =>
      executeRemoteGatewayCommand(server, config(), invocation.rawInput),
  }
}

async function executeRemoteGatewayCommand(
  server: GatewayHttpServer,
  settings: GatewayConfig | undefined,
  rawInput: string,
): Promise<GatewayCommandResultLike> {
  const command = parseRemoteGatewayCommand(rawInput)
  switch (command.kind) {
    case 'status':
      return { kind: 'success', text: renderGatewayStatus(server.status()) }
    case 'stop':
      await server.stop()
      return { kind: 'success', text: 'Remote Gateway stopped. No port is listening.' }
    case 'start': {
      const port = command.port ?? settings?.port ?? 0
      try {
        const status = await server.start(port)
        return { kind: 'success', text: `Remote Gateway listening on ${status.url ?? `port ${String(port)}`}.\n\n${renderGatewayStatus(status)}` }
      } catch (error: unknown) {
        return {
          kind: 'error',
          text: `Cannot start the Remote Gateway on port ${String(port)}: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
    case 'invalid':
      return { kind: 'error', text: `${command.error}. ${REMOTE_GATEWAY_USAGE}` }
  }
}

/**
 * Register the command on a context that has a `commands` service. Duck-typed
 * so no `@deepseek-ai/dsh-commands` type or runtime dependency is needed.
 * @param target - injected context exposing `commands` (or `get('commands')`).
 * @param server - loopback gateway server.
 * @param config - current gateway configuration getter.
 * @returns the registration result, or undefined when no registry is present.
 */
export function registerGatewayCommand(
  target: unknown,
  server: GatewayHttpServer,
  config: () => GatewayConfig | undefined,
): unknown {
  const host = target as {
    commands?: unknown
    get?: (name: string) => unknown
    effect?: (callback: () => () => void, label?: string) => unknown
  }
  const commands = (host.commands ?? host.get?.('commands')) as GatewayCommandsRegistry | undefined
  if (commands === undefined || commands === null || typeof commands.register !== 'function') return undefined
  const register = (): (() => void) => commands.register(remoteGatewayCommand(server, config))
  return typeof host.effect === 'function'
    ? host.effect(register, 'dsh-remote-development: gateway command')
    : register()
}
