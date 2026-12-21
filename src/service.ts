/**
 * The secret-free `remoteDevelopment` service: the peer-facing face of the
 * remote world for sibling plugins (such as `dsh-task-inbox`) that need to
 * discover configured machines and anchors, ensure an anchor on demand, and
 * map a local anchor path back to its remote coordinates.
 *
 * Secret-free by construction: summaries are built field-by-field and never
 * carry `password`, `passphrase`, `privateKeyPath`, or any proxy credential,
 * so a consumer may log or serialize them safely. Sibling plugins read the
 * service optionally via `ctx.get('remoteDevelopment')` — no inject
 * declaration is required to probe for it, and it is simply `undefined` when
 * this plugin is not mounted.
 * @module dsh-remote-development/service
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { AnchorInfo } from './anchors.ts'
import { normalizeRemotePath } from './paths.ts'
import { isWslMachine, wslMachineId } from './registry.ts'
import type { Machine } from './registry.ts'
import type { RemoteWorld } from './world.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    remoteDevelopment: RemoteDevelopmentService
  }
}

/** One configured machine, without any credential material. */
export interface RemoteMachineSummary {
  id: string
  name: string
  kind: 'ssh' | 'wsl'
  /** WSL distribution name when `kind === 'wsl'`. */
  distro?: string
  host: string
  port: number
  username: string
  workspace: string
  color: string
}

/** One anchor, joined with the configured machine behind it when there is one. */
export interface RemoteAnchorSummary {
  dir: string
  kind: 'ssh' | 'wsl'
  /** WSL distribution name when `kind === 'wsl'`. */
  distro?: string
  host: string
  port: number
  username: string
  remotePath: string
  /** The serving machine's id, or '' when no configured machine matches. */
  machineId: string
  /** The serving machine's name, or '' when no configured machine matches. */
  machineName: string
}

/** The outcome of ensuring an anchor for one machine and remote path. */
export interface EnsureAnchorResult {
  dir: string
  remotePath: string
  machine: RemoteMachineSummary
}

/**
 * Project one machine record onto its secret-free summary. The projection is
 * field-by-field on purpose: a new secret field added to `Machine` can never
 * leak through here by accident.
 * @param machine - the stored machine record.
 * @returns the public summary.
 */
export function summarizeMachine(machine: Machine): RemoteMachineSummary {
  const kind = isWslMachine(machine) ? 'wsl' : 'ssh'
  return {
    id: machine.id,
    name: machine.name,
    kind,
    ...(kind === 'wsl' && machine.distro ? { distro: machine.distro } : {}),
    host: machine.host,
    port: machine.port,
    username: machine.username,
    workspace: machine.workspace,
    color: machine.color,
  }
}

/** One machine named for an ambiguity error: its id and SSH coordinates. */
function describeMachine(machine: Machine): string {
  if (isWslMachine(machine)) return `${machine.id} (WSL distro ${machine.distro ?? machine.name})`
  return `${machine.id} (${machine.username}@${machine.host}:${machine.port})`
}

/**
 * Throw the shared ambiguity refusal, listing every matching machine so the
 * caller can re-query with a more specific coordinate (an id, or
 * `user@host:port`).
 * @param query - the query that matched more than one machine.
 * @param matches - the machines the query matched.
 * @param what - what the query named (a name, `user@host`, or a host).
 * @throws always.
 */
function throwAmbiguous(query: string, matches: Machine[], what: string): never {
  const list = matches.map(describeMachine).join(', ')
  throw new Error(
    `ambiguous remote machine ${what} "${query}": matches ${matches.length} machines (${list})`
    + ` — use a machine id or user@host:port to disambiguate`,
  )
}

/**
 * Resolve one machine query against the configured machines, in strict
 * precedence order: exact id (including `wsl:<distro>`), `wsl:default`, exact
 * name (case-insensitive), bare `wsl` when no machine is named `wsl`, exact
 * `user@host:port`, exact `user@host`, then exact host. A step that matches
 * several machines is an ambiguity error rather than a guess, and only a
 * step with exactly one match (or the first step with any match) resolves.
 * @param machines - the configured machines.
 * @param query - the trimmed, non-empty query.
 * @param defaultWslDistro - the distro `wsl:default` and `wsl` resolve to.
 * @returns the resolved machine.
 * @throws on an ambiguous or unknown query.
 */
export function resolveMachine(machines: Machine[], query: string, defaultWslDistro = ''): Machine {
  const byId = machines.find((m) => m.id === query)
  if (byId) return byId

  const defaultWsl = (): Machine | undefined => {
    const distro = defaultWslDistro.trim()
    if (!distro) return undefined
    return machines.find((m) => isWslMachine(m) && m.id === wslMachineId(distro))
  }

  if (query === 'wsl:default') {
    const wsl = defaultWsl()
    if (wsl) return wsl
    throw new Error(`unknown remote machine "${query}": no WSL distribution is configured or available`)
  }

  const byName = machines.filter((m) => m.name.toLowerCase() === query.toLowerCase())
  if (byName.length === 1) return byName[0]!
  if (byName.length > 1) throwAmbiguous(query, byName, 'name')

  if (query === 'wsl') {
    const wsl = defaultWsl()
    if (wsl) return wsl
  }

  const byCoordinate = machines.find((m) => `${m.username}@${m.host}:${m.port}` === query)
  if (byCoordinate) return byCoordinate

  const byUserHost = machines.filter((m) => `${m.username}@${m.host}` === query)
  if (byUserHost.length === 1) return byUserHost[0]!
  if (byUserHost.length > 1) throwAmbiguous(query, byUserHost, 'user@host')

  const byHost = machines.filter((m) => m.host === query)
  if (byHost.length === 1) return byHost[0]!
  if (byHost.length > 1) throwAmbiguous(query, byHost, 'host')

  throw new Error(`unknown remote machine "${query}"`)
}

/**
 * Project one anchor onto its summary, joining the configured machine behind
 * it (its id and name) when one resolves.
 * @param world - the remote world coordinator.
 * @param anchor - the anchor to summarize.
 * @param remotePath - the remote path to report; defaults to the anchor root.
 *   `anchorForPath` passes the mapped subpath so a path under the anchor
 *   keeps its corresponding remote coordinate.
 * @returns the public anchor summary.
 */
export function summarizeAnchor(world: RemoteWorld, anchor: AnchorInfo, remotePath: string = anchor.remoteRoot): RemoteAnchorSummary {
  const machine = world.machineForAnchor(anchor)?.machine
  const kind = anchor.meta.kind === 'wsl' ? 'wsl' : 'ssh'
  return {
    dir: anchor.dir,
    kind,
    ...(kind === 'wsl' && anchor.meta.distro ? { distro: anchor.meta.distro } : {}),
    host: anchor.meta.host,
    port: anchor.meta.port,
    username: anchor.meta.username,
    remotePath,
    machineId: machine?.id ?? '',
    machineName: machine?.name ?? '',
  }
}

/**
 * The `remoteDevelopment` service (`ctx.remoteDevelopment`). Constructed by
 * the plugin's `apply` over the shared world; the base `Service` constructor
 * registers it under `remoteDevelopment` on the owning fiber, so sibling
 * plugins can read it with `ctx.get('remoteDevelopment')` and it is removed
 * automatically when this plugin unloads.
 */
export class RemoteDevelopmentService extends Service {
  private readonly world: RemoteWorld

  /**
   * @param ctx - the plugin context (constructing registers this instance as `remoteDevelopment`).
   * @param world - the remote world coordinator.
   */
  constructor(ctx: Context, world: RemoteWorld) {
    super(ctx, 'remoteDevelopment')
    this.world = world
  }

  /**
   * Every configured machine, secret-free.
   * @returns the machine summaries, in registry order.
   */
  listMachines(): RemoteMachineSummary[] {
    return this.world.listMachines().map(summarizeMachine)
  }

  /**
   * Every anchor, joined with its configured machine. An anchor whose
   * machine is no longer configured keeps its recorded coordinates and
   * reports an empty `machineId`/`machineName`.
   * @returns the anchor summaries.
   */
  listAnchors(): RemoteAnchorSummary[] {
    return this.world.anchors().map((anchor) => summarizeAnchor(this.world, anchor))
  }

  /**
   * Ensure the anchor for one remote directory on one machine, creating the
   * local anchor directory on first use and reusing it afterwards.
   * @param machineQuery - machine id, name (case-insensitive),
   *   `user@host:port`, `user@host`, or host — resolved in that precedence
   *   order; an ambiguous or unknown query throws.
   * @param remotePath - the absolute remote directory; it is normalized
   *   before the anchor is created.
   * @returns the anchor directory, the normalized remote path, and the
   *   machine summary.
   */
  ensureAnchor(machineQuery: string, remotePath: string): EnsureAnchorResult {
    const query = String(machineQuery ?? '').trim()
    if (!query) throw new Error('a remote machine query is required')
    const machine = resolveMachine(this.world.listMachines(), query, this.world.defaultWslDistro)

    const trimmedPath = String(remotePath ?? '').trim()
    if (!trimmedPath.startsWith('/')) {
      throw new Error(`an absolute remote path is required (got "${trimmedPath}")`)
    }
    const normalizedPath = normalizeRemotePath(trimmedPath)
    const dir = this.world.createAnchor(machine, normalizedPath)
    return { dir, remotePath: normalizedPath, machine: summarizeMachine(machine) }
  }

  /**
   * Map a local path back to its anchor and remote coordinates. A path under
   * an anchor reports the remote path it maps onto (a subdirectory keeps its
   * offset from the anchor root); local paths and anchor metadata files are
   * not remote.
   * @param localPath - the local path to classify.
   * @returns the anchor summary, or null when the path is not under an anchor.
   */
  anchorForPath(localPath: string): RemoteAnchorSummary | null {
    const classified = this.world.classifyHostPath(localPath)
    if (classified.kind !== 'remote') return null
    return summarizeAnchor(this.world, classified.route.anchor, classified.route.remotePath)
  }
}
