/**
 * The routing `ctx.fs` provider: extends the sandboxed local backend with a
 * remote branch for paths under an anchor directory (or under a registered
 * remote root, the model-facing coordinate). Local calls delegate to the
 * inherited backend untouched, so local sessions behave exactly as before the
 * plugin was mounted.
 *
 * Remote target keys encode the machine identity and the remote path —
 * `rdv:<json [machineId, remotePath]>` — because identical remote paths can
 * exist on different machines. Keys stay opaque to consumers.
 * @module dsh-remote-development/fs-router
 */

import { realpathSync } from 'node:fs'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey } from '@deepseek-ai/dsh-fs'
import type { FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsPathInfo, FsTarget, FsVersion, FsWriteIntent, FsWriteOutcome } from '@deepseek-ai/dsh-fs'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type { Config as LocalFsConfig } from '@deepseek-ai/dsh-fs-local'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { SFTPWrapper } from 'ssh2'
import { RemoteWorld } from './world.ts'
import type { MachineRef } from './world.ts'
import { unconfiguredMachineMessage } from './world.ts'
import { listRemoteDir, lstatPath, readRemoteBytes, readRemoteByteWindow, readRemoteText, statPath, streamRemoteText, editRemoteText, writeRemoteText } from './remote-io.ts'
import { isDeadChannelError } from './pool.ts'
import { relUnder } from './paths.ts'
import { isWslMachine } from './registry.ts'
import { toWindowsPath } from './wsl.ts'
import type { WslRuntime } from './wsl.ts'
import {
  editWslText, listWslDir, lstatWslPath, readWslBytes, readWslByteRange, readWslText, statWslPath, streamWslText, writeWslText,
} from './wsl-io.ts'
import type { WslIoOptions } from './wsl-io.ts'

/** targetKey namespace marker for remote targets (opaque to consumers). */
const KEY_PREFIX = 'rdv:'

/** The inherited local config plus the WSL view of this host's drives. */
export type RoutingFsConfig = LocalFsConfig & { wsl?: WslRuntime }

/** The machine + path pair a remote target key decodes to. */
interface RemoteKey {
  machineId: string
  remotePath: string
}

/** The remote branch of the routing filesystem. */
export class RoutingFileSystem extends SandboxedFileSystem {
  private readonly world: RemoteWorld
  private readonly opTimeoutMs: number
  private readonly maxFileBytes: number
  private readonly wsl: WslRuntime | undefined
  private readonly wslIo: WslIoOptions
  private readonly remoteLocks = new Map<string, Promise<unknown>>()

  /**
   * @param ctx - plugin context (constructing registers this instance as `ctx.fs`).
   * @param world - the remote world coordinator.
   * @param opTimeoutMs - per-SFTP-operation deadline.
   * @param maxFileBytes - remote read byte cap (0 = unbounded).
   * @param baseConfig - the inherited local backend's config (defaults) and
   *   the WSL runtime whose `/mnt/<drive>` spellings the local backend accepts.
   * @param wslIo - optional WSL IO seam (path resolver / operation deadline).
   */
  constructor(
    ctx: Context,
    world: RemoteWorld,
    opTimeoutMs: number,
    maxFileBytes: number,
    baseConfig: RoutingFsConfig = { cwd: process.cwd() },
    wslIo: WslIoOptions = {},
  ) {
    super(ctx, baseConfig)
    this.world = world
    this.opTimeoutMs = opTimeoutMs
    this.maxFileBytes = maxFileBytes
    this.wsl = baseConfig.wsl
    this.wslIo = wslIo
  }

  /**
   * Translate a WSL path spelling into the Windows path that addresses the
   * same file, so the model can hand `read`/`write`/`edit` a path it saw in
   * bash output. Only drvfs mounts (`/mnt/<letter>/…`) have a native path;
   * Linux-only paths stay as they are and resolve locally (and fail there).
   * @param p - the model-supplied path.
   * @returns the Windows spelling when one exists, else the input.
   */
  private aliasWslPath(p: string): string {
    if (this.wsl === undefined || !p.startsWith('/mnt/')) return p
    return toWindowsPath(p) ?? p
  }

  /**
   * Decide the execution world for a path. Anchor-local coordinates win, then
   * registered remote roots (the model may name remote paths it saw in
   * command output), then the local backend. An anchor whose machine is no
   * longer configured refuses instead of falling back — serving the anchor
   * directory locally would silently act on the wrong host.
   * @param p - the model/plugin-supplied path.
   * @param cwd - resolution base override.
   * @returns the remote route with its machine, or null for the local backend.
   */
  private routeOf(p: string, cwd?: string): { machine: MachineRef; remotePath: string } | null {
    const absolute = path.isAbsolute(p) ? path.normalize(p) : path.normalize(path.resolve(cwd ?? this.config.cwd, p))
    const local = this.world.classifyHostPath(absolute)
    if (local.kind === 'remote') {
      const machine = this.world.machineForAnchor(local.route.anchor)
      if (machine) return { machine, remotePath: local.route.remotePath }
      throw new FsError(unconfiguredMachineMessage(local.route.anchor), 'FS_IO_ERROR')
    }
    if (local.kind === 'meta') return null
    if (path.isAbsolute(p)) {
      const remote = this.world.classifyRemotePath(p)
      if (remote) {
        const machine = this.world.machineForAnchor(remote.anchor)
        if (machine) return { machine, remotePath: remote.remotePath }
        throw new FsError(unconfiguredMachineMessage(remote.anchor), 'FS_IO_ERROR')
      }
    }
    return null
  }

  /** Encode a remote identity into the opaque target key. */
  private static keyOf(machineId: string, remotePath: string): FsTarget['targetKey'] {
    return FsTargetKey(KEY_PREFIX + JSON.stringify([machineId, remotePath]))
  }

  /** Decode a remote target key; null for local (inherited) keys. */
  private static parseKey(target: FsTarget): RemoteKey | null {
    const key = target.targetKey as unknown as string
    if (!key.startsWith(KEY_PREFIX)) return null
    try {
      const [machineId, remotePath] = JSON.parse(key.slice(KEY_PREFIX.length)) as [string, string]
      if (typeof machineId !== 'string' || typeof remotePath !== 'string') return null
      return { machineId, remotePath }
    } catch {
      return null
    }
  }

  /**
   * The refusal for a target whose machine record is gone. The identity is
   * parsed from the machine id (`host|port|user`) so the message names the
   * machine even though the registry entry no longer exists.
   * @param displayPath - the model-facing path.
   * @param machineId - the machine id from the target key.
   * @returns the typed filesystem error.
   */
  private static unconfiguredTarget(displayPath: string, machineId: string): FsError {
    if (machineId.startsWith('wsl:')) {
      const distro = machineId.slice('wsl:'.length) || '(unknown)'
      return new FsError(
        `the WSL distribution "${distro}" (machine ${machineId}) behind "${displayPath}" is no longer available`
          + ' — enable WSL and make sure that distribution is installed, or delete the workspace directory',
        'FS_IO_ERROR',
      )
    }
    const [host = '?', port = '?', username = '?'] = machineId.split('|')
    return new FsError(
      `the machine ${username}@${host}:${port} behind "${displayPath}" is no longer configured`
        + ' — re-add it in the remote development settings, or delete the workspace directory',
      'FS_IO_ERROR',
    )
  }

  /**
   * Run one SFTP operation for a machine through its pool. The pool heals a
   * dead channel by retiring the connection and retrying the operation once on
   * a fresh session, so a cached session a host reset mid-flight does not
   * leave every later call failing until the host restarts.
   * @param machine - the machine the target belongs to.
   * @param signal - per-call abort signal (an aborted call is never retried).
   * @param op - the operation, handed the live session.
   * @returns the operation's value.
   */
  private withSftp<T>(machine: MachineRef, signal: AbortSignal | undefined, op: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    return this.world.poolFor(machine).withSftp(op, signal)
  }

  override async resolve(p: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const aliased = this.aliasWslPath(p)
    const route = this.routeOf(aliased, opts?.cwd)
    if (!route) return super.resolve(aliased, opts)
    return {
      targetKey: RoutingFileSystem.keyOf(route.machine.machine.id, route.remotePath),
      displayPath: route.remotePath,
    }
  }

  override processPath(target: FsTarget): string {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.processPath(target)
    // DSH 0.2.2+ uses `fs.processPath(await fs.resolve(cwd))` as the canonical
    // `session.header.cwd` (which `workspace.attachSession` then validates with
    // host `realpath` against the anchor workspace directory). Map anchor-owned
    // remote targets back to their host anchor path so sessions attach cleanly
    // and retain the anchor routing key; `displayPath` stays the remote path.
    let bestDir: string | null = null
    let bestRootLen = -1
    let bestRel = ''
    for (const anchor of this.world.anchors?.() ?? []) {
      const ref = this.world.machineForAnchor(anchor)
      if (!ref || ref.machine.id !== remote.machineId) continue
      const rel = relUnder(anchor.remoteRoot, remote.remotePath)
      if (rel === null) continue
      if (anchor.remoteRoot.length > bestRootLen) {
        bestRootLen = anchor.remoteRoot.length
        bestDir = anchor.dir
        bestRel = rel
      }
    }
    if (bestDir !== null) {
      let hostBase = bestDir
      try {
        hostBase = realpathSync(bestDir)
      } catch {
        // Anchor may not exist on disk in synthetic tests; fall back to anchor.dir.
      }
      return bestRel === '' ? hostBase : path.join(hostBase, ...bestRel.split('/'))
    }
    return remote.remotePath
  }

  override fileUrl(target: FsTarget): string {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.fileUrl(target)
    return 'file://' + (remote.remotePath.startsWith('/') ? remote.remotePath : '/' + remote.remotePath)
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const parentRemote = RoutingFileSystem.parseKey(parent)
    const childRemote = RoutingFileSystem.parseKey(child)
    if (parentRemote === null && childRemote === null) return super.contains(parent, child)
    if (parentRemote === null || childRemote === null) return false
    if (parentRemote.machineId !== childRemote.machineId) return false
    return relUnder(parentRemote.remotePath, childRemote.remotePath) !== null
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.stat(target, signal)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    if (isWslMachine(machine.machine)) {
      return statWslPath(this.wslDistro(machine), remote.remotePath, signal, this.wslIo)
    }
    return this.withSftp(machine, signal, (sftp) => statPath(sftp, remote.remotePath, signal, this.opTimeoutMs))
  }

  override async lstat(p: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const aliased = this.aliasWslPath(p)
    const route = this.routeOf(aliased, opts?.cwd)
    if (!route) return super.lstat(aliased, opts, signal)
    if (isWslMachine(route.machine.machine)) {
      return lstatWslPath(this.wslDistro(route.machine), route.remotePath, signal, this.wslIo)
    }
    return this.withSftp(route.machine, signal, (sftp) => lstatPath(sftp, route.remotePath, signal, this.opTimeoutMs))
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.readText(target, signal)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    if (isWslMachine(machine.machine)) {
      return readWslText(this.wslDistro(machine), remote.remotePath, signal, this.maxFileBytes, this.wslIo)
    }
    return this.withSftp(machine, signal, (sftp) => readRemoteText(sftp, remote.remotePath, signal, this.opTimeoutMs, this.maxFileBytes))
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.streamText(target, signal)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    if (isWslMachine(machine.machine)) {
      return streamWslText(this.wslDistro(machine), remote.remotePath, signal, this.maxFileBytes, this.wslIo)
    }
    return this.streamRemoteHealing(machine, remote.remotePath, signal)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.readBytes(target, signal, maxBytes)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    if (isWslMachine(machine.machine)) {
      return readWslBytes(this.wslDistro(machine), remote.remotePath, signal, maxBytes, this.wslIo)
    }
    return this.withSftp(machine, signal, (sftp) => readRemoteBytes(sftp, remote.remotePath, signal, this.opTimeoutMs, maxBytes))
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.readByteRange(target, range, signal)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    if (isWslMachine(machine.machine)) {
      return readWslByteRange(this.wslDistro(machine), remote.remotePath, range, signal, this.wslIo)
    }
    return this.withSftp(machine, signal, (sftp) => readRemoteByteWindow(sftp, remote.remotePath, range, signal, this.opTimeoutMs))
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.listDir(target, signal)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    const entries = isWslMachine(machine.machine)
      ? await listWslDir(this.wslDistro(machine), remote.remotePath, signal, this.wslIo)
      : await this.withSftp(machine, signal, (sftp) => listRemoteDir(sftp, remote.remotePath, signal, this.opTimeoutMs))
    return entries.map((e) => {
      const child = remote.remotePath.endsWith('/') ? remote.remotePath + e.name : remote.remotePath + '/' + e.name
      return {
        name: e.name,
        type: e.type,
        target: { targetKey: RoutingFileSystem.keyOf(remote.machineId, child), displayPath: child },
        ...e.version !== undefined ? { version: e.version } : {},
        ...e.size !== undefined ? { size: e.size } : {},
      }
    })
  }

  /**
   * Stream a remote text file, healing a dead channel the same way the
   * one-shot operations do. Only a failure before the first chunk is retried:
   * restarting a stream that already delivered text would duplicate it, so a
   * later failure surfaces unchanged (the same error the whole-file read would
   * have thrown, and the consumer has the prefix it already received).
   * @param machine - the machine holding the file.
   * @param remotePath - the remote path.
   * @param signal - per-call abort signal.
   * @returns the decoded chunk iterable.
   */
  private streamRemoteHealing(machine: MachineRef, remotePath: string, signal: AbortSignal | undefined): AsyncIterable<string> {
    const pool = this.world.poolFor(machine)
    const opTimeoutMs = this.opTimeoutMs
    const maxFileBytes = this.maxFileBytes
    return (async function* generate(): AsyncGenerator<string> {
      let retried = false
      let delivered = false
      for (;;) {
        const sftp = await pool.sftp()
        try {
          for await (const chunk of streamRemoteText(sftp, remotePath, signal, opTimeoutMs, maxFileBytes)) {
            delivered = true
            yield chunk
          }
          return
        } catch (err) {
          if (retried || delivered || signal?.aborted === true || !isDeadChannelError(err)) throw err
          retried = true
          pool.invalidate()
        }
      }
    })()
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.writeText(target, content, expected, signal, sandboxPolicy)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    this.checkRemoteMutation(remote.remotePath, target.displayPath, sandboxPolicy)
    return this.lockRemote(target.targetKey as unknown as string, () => {
      if (isWslMachine(machine.machine)) {
        return writeWslText(this.wslDistro(machine), remote.remotePath, content, expected, signal, this.wslIo)
      }
      return this.withSftp(machine, signal, (sftp) => writeRemoteText(sftp, remote.remotePath, content, expected, signal, this.opTimeoutMs))
    })
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const remote = RoutingFileSystem.parseKey(target)
    if (remote === null) return super.editText(target, edit, expected, signal, sandboxPolicy)
    const machine = this.world.machineById(remote.machineId)
    if (!machine) throw RoutingFileSystem.unconfiguredTarget(target.displayPath, remote.machineId)
    this.checkRemoteMutation(remote.remotePath, target.displayPath, sandboxPolicy)
    return this.lockRemote(target.targetKey as unknown as string, () => {
      if (isWslMachine(machine.machine)) {
        return editWslText(this.wslDistro(machine), remote.remotePath, edit, expected, signal, this.wslIo)
      }
      return this.withSftp(machine, signal, (sftp) => editRemoteText(sftp, remote.remotePath, edit, expected, signal, this.opTimeoutMs))
    })
  }

  /** The distro a WSL machine acts in. */
  private wslDistro(machine: MachineRef): string {
    return machine.machine.distro ?? machine.machine.name
  }

  /**
   * Fence a remote mutation by the per-call policy: `read-only` denies;
   * `workspace-write` allows only under the remote root mapped from the
   * policy's workspace root (an anchor) or the remote `/tmp`.
   * @param remotePath - the remote target path.
   * @param displayPath - the model-facing path for the denial message.
   * @param sandboxPolicy - the per-call policy; omit to use deployment policy.
   */
  private checkRemoteMutation(remotePath: string, displayPath: string, sandboxPolicy?: SandboxExecutionPolicy): void {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    if (policy.mode === 'danger-full-access') return
    if (policy.mode === 'read-only') {
      throw new FsError(`cannot write "${displayPath}": file access denied under read-only mode`, 'FS_SANDBOX_DENIED')
    }
    const roots: string[] = ['/tmp']
    const mapped = this.world.classifyHostPath(path.normalize(policy.workspaceRoot))
    if (mapped.kind === 'remote') roots.push(mapped.route.remotePath)
    for (const root of roots) {
      if (relUnder(root, remotePath) !== null) return
    }
    throw new FsError(`cannot write "${displayPath}": file access denied under workspace-write mode`, 'FS_SANDBOX_DENIED')
  }

  /** Serialize remote mutations per target (mirrors the local backend's lock). */
  private lockRemote<T>(key: string, op: () => Promise<T>): Promise<T> {
    const prior = this.remoteLocks.get(key) ?? Promise.resolve()
    const run = prior.then(op, op)
    const tail = run.then(() => undefined, () => undefined)
    this.remoteLocks.set(key, tail)
    return run
  }
}
