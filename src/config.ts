/**
 * Plugin configuration schema. Schemastery is mandatory: the Loader applies
 * row `config` through it, and a zod schema rejects the undefined row config
 * (the dsh-remote postmortem lesson).
 * @module dsh-remote-development/config
 */

import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Jump-host (bastion) connection settings; an empty `host` disables it. */
export interface ProxyConfig {
  host: string
  port: number
  username: string
  password: string
  privateKeyPath: string
  passphrase: string
}

/** WSL settings for Windows workspaces. */
export interface WslConfig {
  /** Offer the `bash` tool as a WSL shell in local Windows sessions. */
  enabled: boolean
  /** Distro to run in; empty picks WSL's default distro. */
  distro: string
}

/** Settings for the built-in loopback Remote Gateway. */
export interface GatewayConfig {
  /** Start the gateway at plugin load instead of waiting for `/remote-gateway on`. */
  autoStart: boolean
  /** Loopback port; `0` asks the OS for an ephemeral port. */
  port: number
  /** Discovery file path; empty resolves the default location. */
  endpointFile: string
}

/** Validated plugin configuration (schemastery applied the defaults). */
export interface ResolvedConfig {
  host: string
  port: number
  username: string
  password: string
  privateKeyPath: string
  passphrase: string
  workspace: string
  commandTimeoutMs: number
  connectTimeoutMs: number
  maxOutputChars: number
  maxFileBytes: number
  maxConnectionAgeMs: number
  hostKeyMode: string
  useAgent: boolean
  keyboardInteractive: boolean
  proxy: ProxyConfig
  auditLog: boolean
  anchorRoot: string
  remoteRipgrep: string
  wsl: WslConfig
  /**
   * Built-in local loopback Remote Gateway settings. Optional on the
   * interface so hand-constructed test configs neither need it nor auto-start
   * a real server.
   */
  gateway?: GatewayConfig
}

export const Config = z.object({
  /** Default SSH host for CLI/headless use (empty → start with no machine). */
  host: z.string().default(''),
  /** Default SSH port. */
  port: z.number().step(1).min(1).max(65535).default(22),
  /** Default SSH login user. */
  username: z.string().default(''),
  /** Default password (only when the remote has no key). */
  password: z.string().default(''),
  /** Explicit private-key path (never auto-reads ~/.ssh). */
  privateKeyPath: z.string().default(''),
  /** Key passphrase when the key is encrypted. */
  passphrase: z.string().default(''),
  /** Default remote workspace root for CLI/headless use (empty → none). */
  workspace: z.string().default(''),
  /** Per-command timeout in milliseconds. */
  commandTimeoutMs: z.number().step(1).min(1000).default(20000),
  /** SSH connection establishment timeout in milliseconds. */
  connectTimeoutMs: z.number().step(1).min(1000).default(15000),
  /** Hard ceiling on collected remote command output, in characters. */
  maxOutputChars: z.number().step(1).min(1024).default(200000),
  /** Skip remote file reads larger than this many bytes (0 = no cap). */
  maxFileBytes: z.number().step(1).min(0).default(52428800),
  /**
   * Retire a pooled SSH connection after this many milliseconds (0 = never).
   * Some hosts hard-reset every session after ~60-70 s regardless of keepalive
   * or traffic; a shorter cap retires the connection between calls instead of
   * letting the reset kill one mid-call.
   */
  maxConnectionAgeMs: z.number().step(1).min(0).default(0),
  /** Host-key policy: `accept-new` (default) | `verify` | `off`. */
  hostKeyMode: z.string().default('accept-new'),
  /** Use the OpenSSH agent (SSH_AUTH_SOCK) when no password/key is configured. */
  useAgent: z.boolean().default(false),
  /** Allow keyboard-interactive auth (OTP/MFA) using the configured password. */
  keyboardInteractive: z.boolean().default(false),
  /** Jump host / bastion; an empty `host` means none. */
  proxy: z.object({
    host: z.string().default(''),
    port: z.number().step(1).min(1).max(65535).default(22),
    username: z.string().default(''),
    password: z.string().default(''),
    privateKeyPath: z.string().default(''),
    passphrase: z.string().default(''),
  }),
  /** Append executed remote commands to the audit log under the harness home. */
  auditLog: z.boolean().default(true),
  /** Root holding anchor workspace directories; empty → `$DSH_HOME/remote-workspaces`. */
  anchorRoot: z.string().default(''),
  /** ripgrep command name on the remote host for the grep/glob tools. */
  remoteRipgrep: z.string().default('rg'),
  /**
   * WSL shell for local Windows workspaces: `bash` runs inside WSL while
   * `pwsh` keeps running PowerShell. Commands are not sandboxed on the Linux
   * side, so WSL only runs in a danger-full-access session.
   */
  wsl: z.object({
    enabled: z.boolean().default(true),
    distro: z.string().default(''),
  }),
  /** Built-in loopback Remote Gateway (SSH and WSL targets, no anchors). */
  gateway: z.object({
    autoStart: z.boolean().default(true),
    port: z.number().step(1).min(0).max(65535).default(0),
    endpointFile: z.string().default(''),
  }),
})

export type Config = ResolvedConfig

/** Directory name of the default harness home, under the OS home. */
const DSH_HOME_DIR_NAME = '.dsh'

/** Directory under the harness home that holds the gateway discovery file. */
const REMOTE_DIR_NAME = 'remote'

/** Discovery file name inside the remote gateway directory. */
const ENDPOINT_FILE_NAME = 'server.json'

/**
 * Resolve the discovery file a deployment gets when it names none.
 *
 * Order: `DSH_REMOTE_ENDPOINT`, then `$DSH_REMOTE_DIR/server.json`, then
 * `$DSH_HOME/remote/server.json`, then `~/.dsh/remote/server.json`. A bare
 * variable is used verbatim: this side never rewrites a path the other side
 * composed.
 * @param env - environment to read the variables from.
 * @returns the default discovery file path.
 */
export function defaultGatewayEndpointFile(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.DSH_REMOTE_ENDPOINT?.trim()
  if (named !== undefined && named !== '') return named
  const remoteDir = env.DSH_REMOTE_DIR?.trim()
  if (remoteDir !== undefined && remoteDir !== '') return join(remoteDir, ENDPOINT_FILE_NAME)
  const configured = env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), DSH_HOME_DIR_NAME)
  return join(home, REMOTE_DIR_NAME, ENDPOINT_FILE_NAME)
}

/**
 * Resolve the gateway discovery file: an explicit non-empty configured path
 * wins, otherwise the default environment-derived location is used.
 * @param gateway - resolved gateway config, when present.
 * @param env - environment to read the default variables from.
 * @returns the discovery file path.
 */
export function resolveGatewayEndpointFile(
  gateway?: GatewayConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const named = gateway?.endpointFile.trim() ?? ''
  return named === '' ? defaultGatewayEndpointFile(env) : named
}
