/**
 * JSON routes the Web client uses to manage machines and pick remote
 * workspaces. Registered through `ctx.inject(['webServer'], …)` so a headless
 * composition (no webserver) simply never mounts them.
 * @module dsh-remote-development/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { RemoteWorld } from './world.ts'
import type { MachineRef } from './world.ts'
import { isWslMachine, wslMachineId } from './registry.ts'
import type { Machine, MachineInput } from './registry.ts'
import { normalizeRemotePath, remoteBasename, shortHash } from './paths.ts'
import { wslChildEnv } from './wsl.ts'
import type { WslRuntime } from './wsl.ts'
import { listWslDir, resolveWslHostPath } from './wsl-io.ts'
import type { WslIoOptions } from './wsl-io.ts'

const ROUTE_PREFIX = '/dsh-remote-development'
const BODY_LIMIT_BYTES = 256 * 1024

/** One machine as the client may see it: credentials never leave the host. */
function publicMachine(m: Machine): Record<string, unknown> {
  const kind = isWslMachine(m) ? 'wsl' : 'ssh'
  return {
    id: m.id,
    name: m.name,
    kind,
    ...(kind === 'wsl' ? { distro: m.distro ?? m.name } : {}),
    host: m.host,
    port: m.port,
    username: m.username,
    privateKeyPath: m.privateKeyPath,
    useAgent: m.useAgent,
    keyboardInteractive: m.keyboardInteractive,
    hasPassword: m.password.length > 0,
    hasPassphrase: m.passphrase.length > 0,
    hostKeyMode: m.hostKeyMode,
    proxyHost: m.proxy?.host ?? '',
    workspace: m.workspace,
    color: m.color,
  }
}

/**
 * Read one JSON body with a size cap.
 * @param req - the request.
 * @returns the parsed body, or null when absent/over the cap/invalid.
 */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (value: Record<string, unknown> | null): void => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT_BYTES) {
        finish(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return finish({})
      try {
        const parsed = JSON.parse(raw) as unknown
        finish(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null)
      } catch {
        finish(null)
      }
    })
    req.on('error', () => finish(null))
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

/** Injectable seams for WSL-backed routes (production uses wsl.exe + UNC). */
export interface RouteWslSupport {
  /** Resolve a distro's Linux `$HOME`; defaults to `wsl.exe`. */
  home?: (distro: string) => Promise<string>
  /** Whether a distro is currently available; defaults to the built-in list. */
  available?: (distro: string) => Promise<boolean>
  /** WSL IO path resolver / deadline overrides (tests run against temp dirs). */
  io?: WslIoOptions
}

/** Run one short Linux command in a distro and return its stdout. */
function runWslCapture(distro: string, script: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'wsl.exe',
      ['-d', distro, '-e', 'bash', '-c', script],
      { timeout: timeoutMs, windowsHide: true, env: wslChildEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(String(stdout))
      },
    )
  })
}

/** Resolve one distro's Linux home directory, falling back to `/`. */
async function resolveWslHome(distro: string, support: RouteWslSupport): Promise<string> {
  try {
    const raw = support.home !== undefined
      ? await support.home(distro)
      : await runWslCapture(distro, 'printf %s "$HOME"', 8000)
    const home = raw.trim()
    return home.startsWith('/') ? normalizeRemotePath(home) : '/'
  } catch {
    return '/'
  }
}

/** Whether a WSL distro is usable, preferring the world's built-in machines. */
async function wslDistroAvailable(distro: string, world: RemoteWorld, wsl: WslRuntime | undefined, support: RouteWslSupport): Promise<boolean> {
  if (support.available !== undefined) {
    try {
      return await support.available(distro)
    } catch {
      return false
    }
  }
  if (wsl !== undefined && wsl.detection.distros.includes(distro)) return true
  const ref = world.machineById(wslMachineId(distro))
  return ref !== null && isWslMachine(ref.machine)
}

/** Sort picker rows directories-first, then by name. */
function sortPickerEntries<T extends { name: string; dir: boolean }>(entries: T[]): T[] {
  return entries.sort((left, right) => {
    if (left.dir !== right.dir) return left.dir ? -1 : 1
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  })
}

/** One anchor with its machine join, as the tree marker consumes it. */
export interface AnchorStatusRow {
  dir: string
  remotePath: string
  /** The serving machine's id, or '' when no configured machine matches. */
  machineId: string
  /** The machine's marker color, or '' for the theme default. */
  color: string
  /** The Workspace title the shell derives from the anchor directory (its basename). */
  defaultTitle: string
  /**
   * The title this anchor's Workspace must display to stay distinguishable;
   * equal to `defaultTitle` unless another machine's anchor shares that
   * basename, in which case the machine is appended (`myapp (build-box)`).
   */
  title: string
}

/** One anchor row before its display title is settled. */
interface AnchorTitleInput {
  /** The shell's own default title for the anchor directory. */
  defaultTitle: string
  /** Human-readable machine identity used to break a title tie. */
  label: string
  /** Remote root — the last-resort tie-break. */
  remotePath: string
}

/**
 * Settle one display title per anchor, so no two anchors share one.
 *
 * The sidebar's workspace rows carry no data hooks at all — the tree marker
 * reaches them through the title in their action labels — so a title two
 * anchors share paints both rows with whichever color is declared last. Two
 * machines mounting the same remote directory (both `/srv/app`) collide
 * exactly that way, because the shell titles a Workspace after the anchor
 * directory's basename. Such a collision therefore resolves in the title: the
 * machine name is appended, and ties that survive that (two machines sharing a
 * name) fall back to a stable hash of the remote path.
 * @param rows - the anchors, in list order.
 * @returns the settled title per row, positionally aligned with `rows`.
 */
export function uniqueAnchorTitles(rows: readonly AnchorTitleInput[]): string[] {
  const basenames = new Map<string, number>()
  for (const row of rows) basenames.set(row.defaultTitle, (basenames.get(row.defaultTitle) ?? 0) + 1)
  const labelled = rows.map((row) =>
    (basenames.get(row.defaultTitle) ?? 0) > 1 ? `${row.defaultTitle} (${row.label})` : row.defaultTitle)
  const titles = new Map<string, number>()
  for (const title of labelled) titles.set(title, (titles.get(title) ?? 0) + 1)
  return labelled.map((title, i) =>
    (titles.get(title) ?? 0) > 1 ? `${title} -${shortHash(rows[i]!.remotePath)}` : title)
}

/**
 * The label that stands for one anchor's machine in a disambiguated title. A
 * name shared by two saved machines cannot tell them apart, so the identity
 * triple is appended for every machine carrying it; an orphaned anchor (its
 * machine is gone) falls back to the host it was created against.
 * @param machine - the joined machine, or undefined for an orphan.
 * @param host - the anchor's recorded host, used when no machine joins.
 * @param duplicated - machine names that appear more than once in the registry.
 * @returns the label.
 */
function anchorMachineLabel(machine: Machine | undefined, host: string, duplicated: ReadonlySet<string>): string {
  if (machine === undefined) return host
  return duplicated.has(machine.name)
    ? `${machine.name} ${machine.username}@${machine.host}:${machine.port}`
    : machine.name
}

/**
 * Join every anchor with its machine's marker color and display title.
 * Orphaned anchors (their machine is gone) keep their place in the list and
 * simply lose the color.
 * @param world - the remote world coordinator.
 * @returns one row per anchor.
 */
export function anchorStatusRows(world: RemoteWorld): AnchorStatusRow[] {
  const machines = world.listMachines()
  const nameCounts = new Map<string, number>()
  for (const machine of machines) nameCounts.set(machine.name, (nameCounts.get(machine.name) ?? 0) + 1)
  const duplicated = new Set([...nameCounts].filter(([, n]) => n > 1).map(([name]) => name))
  const rows = world.anchors().map((a) => {
    const machine = world.machineForAnchor(a)?.machine
    return {
      dir: a.dir,
      remotePath: a.remoteRoot,
      machineId: machine?.id ?? '',
      color: machine?.color ?? '',
      defaultTitle: remoteBasename(a.dir) || 'workspace',
      label: anchorMachineLabel(machine, a.meta.host, duplicated),
    }
  })
  const titles = uniqueAnchorTitles(rows)
  return rows.map(({ label: _label, ...row }, i) => ({ ...row, title: titles[i]! }))
}

/**
 * Parse one machine payload into upsert input. Secret fields follow the
 * keep-on-absence rule: a body that omits `password`, `passphrase`, or
 * `proxyPassword` keeps the stored value (the public wire never echoes
 * secrets, so an edit that leaves them out cannot intend a clear), while an
 * explicit string — empty included — sets or clears it.
 * @param body - the JSON request body.
 * @returns the machine fields to upsert.
 */
export function machineFromBody(body: Record<string, unknown>): MachineInput {
  return {
    name: String(body.name ?? ''),
    ...(body.kind === 'wsl' ? { kind: 'wsl' as const } : {}),
    ...(typeof body.distro === 'string' && body.distro.trim() ? { distro: body.distro.trim() } : {}),
    host: String(body.host ?? ''),
    port: Number(body.port ?? 22),
    username: String(body.username ?? ''),
    password: body.password === undefined ? undefined : String(body.password),
    privateKeyPath: String(body.privateKeyPath ?? ''),
    passphrase: body.passphrase === undefined ? undefined : String(body.passphrase),
    useAgent: body.useAgent === true,
    keyboardInteractive: body.keyboardInteractive === true,
    hostKeyMode: String(body.hostKeyMode ?? 'accept-new'),
    color: String(body.color ?? ''),
    ...(typeof body.proxyHost === 'string' && body.proxyHost.trim()
      ? {
          proxy: {
            host: String(body.proxyHost),
            port: Number(body.proxyPort ?? 22),
            username: String(body.proxyUsername ?? ''),
            ...(body.proxyPassword === undefined ? {} : { password: String(body.proxyPassword) }),
            privateKeyPath: '',
            passphrase: '',
          },
        }
      : {}),
  }
}

/**
 * Register the JSON routes on the live web server.
 * @param ctx - plugin context (effects scope the disposers).
 * @param webServer - the running web server.
 * @param world - the remote world coordinator.
 * @param wsl - the resolved WSL runtime, reported by the diagnostics route.
 * @param wslSupport - optional WSL test/execution seams.
 */
export function registerRoutes(
  ctx: Context,
  webServer: WebServer,
  world: RemoteWorld,
  wsl?: WslRuntime,
  wslSupport: RouteWslSupport = {},
): void {

  // Every remote operation names its machine explicitly — there is no
  // implicit default target. A missing or unknown machineId is an error,
  // never a silent fallback to another machine.
  const machineIdOf = (body: Record<string, unknown>): string => String(body.machineId ?? body.id ?? '')
  const resolveRef = (body: Record<string, unknown>): MachineRef | null => {
    const id = machineIdOf(body)
    return id ? world.machineById(id) : null
  }
  const refError = (body: Record<string, unknown>): string => {
    const id = machineIdOf(body)
    return id ? `no saved machine matches machineId "${id}"` : 'machineId is required'
  }

  const routes = [
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/wsl`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return sendJson(res, 200, wsl === undefined
          ? { ok: true, enabled: false, distro: '', distros: [] }
          : { ok: true, enabled: true, distro: wsl.distro, distros: [...wsl.detection.distros] })
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/machines`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method === 'GET') {
          return sendJson(res, 200, {
            machines: world.listMachines().map(publicMachine),
          })
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          if (!body) return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
          const id = String(body.id ?? '')
          if (id.startsWith('wsl:') || body.kind === 'wsl') {
            return sendJson(res, 400, {
              ok: false,
              error: `built-in WSL machines are discovered from the host and cannot be added or edited (${id || String(body.distro ?? '')})`,
            })
          }
          if (!String(body.host ?? '').trim()) return sendJson(res, 400, { ok: false, error: 'host is required' })
          try {
            const machine = world.upsertMachine(machineFromBody(body))
            return sendJson(res, 200, { ok: true, machine: publicMachine(machine) })
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: (err as Error).message })
          }
        }
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/machines/delete`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readJsonBody(req)
        const id = String(body?.id ?? '')
        if (!id) return sendJson(res, 400, { ok: false, error: 'id is required' })
        if (id.startsWith('wsl:')) {
          return sendJson(res, 400, {
            ok: false,
            error: `the WSL machine "${id}" is built-in and cannot be deleted`,
          })
        }
        return sendJson(res, 200, { ok: world.removeMachine(id) })
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/test`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readJsonBody(req)
        if (!body) return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        const id = machineIdOf(body)
        let ref: MachineRef
        if (id) {
          const saved = world.machineById(id)
          if (!saved) return sendJson(res, 400, { ok: false, error: `no saved machine matches machineId "${id}"` })
          ref = saved
        } else if (String(body.host ?? '').trim()) {
          // Unsaved draft: test the fields as given, saving nothing.
          ref = world.ephemeralRef(machineFromBody(body))
        } else {
          return sendJson(res, 400, { ok: false, error: 'machineId is required' })
        }
        if (isWslMachine(ref.machine)) {
          const distro = ref.machine.distro ?? ref.machine.name
          try {
            const available = await wslDistroAvailable(distro, world, wsl, wslSupport)
            if (!available) {
              return sendJson(res, 200, { ok: false, error: `WSL distribution "${distro}" is not available` })
            }
            return sendJson(res, 200, { ok: true, platform: 'linux' })
          } catch (err) {
            return sendJson(res, 200, { ok: false, error: (err as Error).message })
          }
        }
        try {
          const pool = world.poolFor(ref)
          await pool.exec('echo dsh-remote-development-ok', { timeoutMs: Math.min(world.config.connectTimeoutMs + world.config.commandTimeoutMs, 30000) })
          return sendJson(res, 200, { ok: true, platform: pool.platformInfo })
        } catch (err) {
          return sendJson(res, 200, { ok: false, error: (err as Error).message })
        }
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/ls`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readJsonBody(req)
        if (!body) return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        const ref = resolveRef(body)
        if (!ref) return sendJson(res, 400, { ok: false, error: refError(body) })
        try {
          if (isWslMachine(ref.machine)) {
            const distro = ref.machine.distro ?? ref.machine.name
            const requested = String(body.path ?? '~').trim()
            let dir: string
            if (requested === '' || requested === '~') {
              dir = normalizeRemotePath(await resolveWslHome(distro, wslSupport))
            } else if (requested.startsWith('~/')) {
              const home = await resolveWslHome(distro, wslSupport)
              dir = normalizeRemotePath(`${home}${requested.slice(1)}`)
            } else {
              dir = normalizeRemotePath(requested)
            }
            const rows = await listWslDir(distro, dir, undefined, wslSupport.io)
            const entries = sortPickerEntries(rows.map((row) => ({
              name: row.name,
              dir: row.type === 'directory',
              path: dir === '/' ? `/${row.name}` : `${dir}/${row.name}`,
            })))
            return sendJson(res, 200, { ok: true, path: dir, entries })
          }
          const path = normalizeRemotePath(String(body.path ?? '~'))
          const expanded = path === '~' || path.startsWith('~/')
            ? (await world.execOn(ref, 'echo $HOME', { timeoutMs: 8000 })).stdout.trim()
            : ''
          const dir = expanded ? normalizeRemotePath(path.replace(/^~/, expanded)) : path
          const result = await world.execOn(
            ref,
            `ls -1Ap ${JSON.stringify(dir)} 2>/dev/null | head -500`,
            { timeoutMs: world.config.commandTimeoutMs },
          )
          if (result.code !== 0) {
            return sendJson(res, 200, { ok: false, error: `cannot list ${dir}: ${result.stderr.trim() || `exit ${result.code}`}` })
          }
          const entries = sortPickerEntries(result.stdout.split('\n').filter(Boolean).map((line) => {
            const isDir = line.endsWith('/')
            const name = isDir ? line.slice(0, -1) : line
            return { name, dir: isDir, path: dir === '/' ? `/${name}` : `${dir}/${name}` }
          }))
          return sendJson(res, 200, { ok: true, path: dir, entries })
        } catch (err) {
          return sendJson(res, 200, { ok: false, error: (err as Error).message })
        }
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/mkdir`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readJsonBody(req)
        if (!body) return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        const ref = resolveRef(body)
        if (!ref) return sendJson(res, 400, { ok: false, error: refError(body) })
        const parent = normalizeRemotePath(String(body.path ?? ''))
        const name = String(body.name ?? '').trim()
        if (!name || name.includes('/')) return sendJson(res, 400, { ok: false, error: 'a single folder name is required' })
        const target = parent === '/' ? `/${name}` : `${parent}/${name}`
        try {
          if (isWslMachine(ref.machine)) {
            const distro = ref.machine.distro ?? ref.machine.name
            await mkdir(resolveWslHostPath(distro, target, wslSupport.io), { recursive: true })
            return sendJson(res, 200, { ok: true, path: target })
          }
          const result = await world.execOn(ref, `mkdir ${JSON.stringify(target)}`, { timeoutMs: world.config.commandTimeoutMs })
          if (result.code !== 0) return sendJson(res, 200, { ok: false, error: result.stderr.trim() || `exit ${result.code}` })
          return sendJson(res, 200, { ok: true, path: target })
        } catch (err) {
          return sendJson(res, 200, { ok: false, error: (err as Error).message })
        }
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/anchor`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readJsonBody(req)
        if (!body) return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        const ref = resolveRef(body)
        if (!ref) return sendJson(res, 400, { ok: false, error: refError(body) })
        const remotePath = normalizeRemotePath(String(body.path ?? ''))
        if (!remotePath.startsWith('/')) return sendJson(res, 400, { ok: false, error: 'an absolute remote directory path is required' })
        try {
          const anchorPath = world.createAnchor(ref.machine, remotePath)
          return sendJson(res, 200, { ok: true, anchorPath, remotePath })
        } catch (err) {
          return sendJson(res, 200, { ok: false, error: (err as Error).message })
        }
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/session-remote`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        const sessions = ctx.get('sessions')
        if (sessions === undefined) return sendJson(res, 200, { remote: false })
        try {
          const session = (sessions as unknown as { get: (id: string) => { header?: { cwd?: string } } | undefined }).get(sessionId)
          const cwd = session?.header?.cwd
          if (!cwd) return sendJson(res, 200, { remote: false })
          const local = world.classifyHostPath(cwd)
          if (local.kind !== 'remote') return sendJson(res, 200, { remote: false })
          return sendJson(res, 200, { remote: true, remotePath: local.route.remotePath })
        } catch (err) {
          return sendJson(res, 200, { remote: false, error: (err as Error).message })
        }
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/picker`,
      handler: async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        // Which interaction the host's composed directory picker serves. Read
        // lazily and duck-typed: the seam lives in a host-only package the
        // plugin deliberately keeps out of its dependency graph, and an absent
        // or not-yet-mounted seam answers "unknown" instead of failing.
        type PickerFace = { capability?: () => { kind?: string } }
        const picker = (ctx as unknown as { get(key: string): unknown })
          .get('directoryPicker') as PickerFace | undefined
        let kind = 'unknown'
        try {
          const probed = picker?.capability?.().kind
          if (probed === 'native' || probed === 'browse') kind = probed
        } catch {
          // Seam present but not resolvable yet — same "unknown" answer.
        }
        return sendJson(res, 200, { kind })
      },
    },
    {
      kind: 'exact' as const,
      path: `${ROUTE_PREFIX}/status`,
      handler: async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        return sendJson(res, 200, { anchors: anchorStatusRows(world) })
      },
    },
  ]

  const disposers = routes.map((route) => webServer.register(route))
  ctx.effect(() => () => disposers.forEach((dispose) => dispose()), 'dsh-remote-development.routes')
}
