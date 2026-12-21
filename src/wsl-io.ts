/**
 * Native WSL file operations, mirroring the `ctx.fs` contract the SFTP backend
 * implements: text reads with binary rejection, LF-normalized edit bases with
 * CRLF write-back, atomic publication via temp-file + rename, and version
 * guards derived from stat identity.
 *
 * The host process runs at medium integrity, so `\\wsl.localhost\<distro>\…`
 * is directly usable from Node. Linux paths under a drvfs mount
 * (`/mnt/<drive>/…`) are addressed through their native Windows drive-letter
 * path instead, avoiding the 9P round trip for Windows files.
 * @module dsh-remote-development/wsl-io
 */

import { createReadStream } from 'node:fs'
import type { Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { lstat, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FsEditRequest, FsInfo, FsPathInfo, FsWriteIntent } from '@deepseek-ai/dsh-fs'
import { normalizeRemotePath } from './paths.ts'

/** Maps one Linux path inside a distro onto the Windows path this host can open. */
export type WslPathResolver = (distro: string, linuxPath: string) => string

/** Per-call knobs: test path resolution, abort, and optional operation deadline. */
export interface WslIoOptions {
  /** Test seam replacing {@link wslHostPath}. */
  resolve?: WslPathResolver
  /**
   * Test seam mapping a Linux path onto a local directory tree without UNC:
   * `/home/dev/app` becomes `<root>/home/dev/app` (unused when `resolve` is set).
   */
  root?: string
  /** Per-operation deadline in milliseconds (unset = no deadline). */
  timeoutMs?: number
}

/**
 * Map a Linux path inside a WSL distro onto an addressable Windows path.
 * @param distro - WSL distribution name.
 * @param linuxPath - absolute Linux path inside that distro.
 * @returns the native drive path for `/mnt/<drive>/…`, else the
 *   `\\wsl.localhost\<distro>\…` UNC spelling with `\` separators.
 */
export function wslHostPath(distro: string, linuxPath: string): string {
  const raw = String(linuxPath ?? '')
  const norm = normalizeRemotePath(raw.startsWith('/') ? raw : `/${raw}`) || '/'
  const drive = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(norm)
  if (drive !== null) {
    const rest = (drive[2] ?? '').replace(/\//g, '\\')
    const letter = drive[1]!.toUpperCase()
    return rest.length > 0 ? `${letter}:\\${rest}` : `${letter}:\\`
  }
  const rest = norm === '/' ? '' : norm.slice(1).replace(/\//g, '\\')
  const base = `\\\\wsl.localhost\\${distro}`
  return rest.length > 0 ? `${base}\\${rest}` : `${base}\\`
}

function attachAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return () => {}
  if (signal.aborted) {
    fn()
    return () => {}
  }
  const listener = (): void => fn()
  signal.addEventListener('abort', listener, { once: true })
  return () => signal.removeEventListener('abort', listener)
}

/** Map a raw Node fs error onto the fs error taxonomy where the code is known. */
function mapFsError(err: unknown, op: string): Error {
  if (err instanceof FsError) return err
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const message = err instanceof Error ? err.message : String(err)
  switch (code) {
    case 'ENOENT':
      return new FsError(message, 'FS_NOT_FOUND')
    case 'ENOTDIR':
      return new FsError(message, 'FS_NOT_DIRECTORY')
    case 'EACCES':
    case 'EPERM':
      return new FsError(message, 'FS_PERMISSION_DENIED')
    case 'EISDIR':
      return new FsError(message, 'FS_NOT_REGULAR_FILE')
    case 'ABORT_ERR':
      return new FsError(message, 'FS_ABORTED')
    default:
      return new FsError(`${op} failed: ${message}`, 'FS_IO_ERROR', {
        cause: err instanceof Error ? err : undefined,
      })
  }
}

/**
 * Run one Node fs operation with the abort/deadline guards and error mapping.
 * @param op - operation name for diagnostics.
 * @param signal - per-call abort signal.
 * @param timeoutMs - optional operation deadline.
 * @param run - the operation to start.
 * @returns the operation's value.
 */
async function runFs<T>(
  op: string,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new FsError(`wsl ${op} aborted`, 'FS_ABORTED')
  let operation: Promise<T>
  try {
    operation = run()
  } catch (err) {
    throw mapFsError(err, op)
  }
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      let offAbort = (): void => {}
      const finish = (err: Error | null, value?: T): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        offAbort()
        if (err) reject(err)
        else resolve(value as T)
      }
      offAbort = attachAbort(signal, () => finish(new FsError(`wsl ${op} aborted`, 'FS_ABORTED')))
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => finish(new FsError(`wsl ${op} timed out`, 'FS_IO_ERROR')), timeoutMs)
      }
      operation.then(
        (value) => finish(null, value),
        (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))),
      )
    })
  } catch (err) {
    throw mapFsError(err, op)
  }
}

/**
 * The freshness token for a WSL file: stat identity, stable across aliases.
 * @param stats - the Node stat result.
 * @returns the branded version string.
 */
function versionOf(stats: Stats): FsVersion {
  return FsVersion(`${Math.floor(stats.mtimeMs)}-${stats.size}`)
}

/** The fs metadata type for one stat result. */
function typeOf(stats: Stats, symlink: boolean): FsInfo['type'] | FsPathInfo['type'] {
  if (symlink) return 'symlink'
  if (stats.isDirectory()) return 'directory'
  if (stats.isFile()) return 'file'
  return 'other'
}

function hostPathFor(opts: WslIoOptions, distro: string, linuxPath: string): string {
  if (opts.resolve !== undefined) return opts.resolve(distro, linuxPath)
  if (opts.root !== undefined) {
    const raw = String(linuxPath ?? '')
    const norm = normalizeRemotePath(raw.startsWith('/') ? raw : `/${raw}`) || '/'
    return path.join(opts.root, ...norm.split('/').filter(Boolean))
  }
  return wslHostPath(distro, linuxPath)
}

/**
 * Resolve one Linux path onto the host path this process can open, honoring
 * the resolver/root overrides.
 * @param distro - WSL distribution name.
 * @param linuxPath - absolute Linux path inside the distro.
 * @param opts - path resolver / root overrides.
 * @returns the host path.
 */
export function resolveWslHostPath(distro: string, linuxPath: string, opts: WslIoOptions = {}): string {
  return hostPathFor(opts, distro, linuxPath)
}

/**
 * Stat a path inside a WSL distro (follows symlinks).
 * @param distro - WSL distribution name.
 * @param p - Linux path inside the distro.
 * @param signal - abort hook.
 * @param opts - path resolver / deadline overrides.
 * @returns metadata, or undefined when absent.
 */
export async function statWslPath(distro: string, p: string, signal?: AbortSignal, opts: WslIoOptions = {}): Promise<FsInfo | undefined> {
  const host = hostPathFor(opts, distro, p)
  try {
    const stats = await runFs('stat', signal, opts.timeoutMs, () => stat(host))
    return { version: versionOf(stats), type: typeOf(stats, false) as FsInfo['type'], size: stats.size }
  } catch (err) {
    if ((err as FsError).code === 'FS_NOT_FOUND') return undefined
    throw err
  }
}

/**
 * Lstat a path inside a WSL distro (does not follow the final component).
 * @param distro - WSL distribution name.
 * @param p - Linux path inside the distro.
 * @param signal - abort hook.
 * @param opts - path resolver / deadline overrides.
 * @returns metadata, or undefined when absent.
 */
export async function lstatWslPath(distro: string, p: string, signal?: AbortSignal, opts: WslIoOptions = {}): Promise<FsPathInfo | undefined> {
  const host = hostPathFor(opts, distro, p)
  try {
    const stats = await runFs('lstat', signal, opts.timeoutMs, () => lstat(host))
    return { version: versionOf(stats), type: typeOf(stats, stats.isSymbolicLink()) as FsPathInfo['type'], size: stats.size }
  } catch (err) {
    if ((err as FsError).code === 'FS_NOT_FOUND') return undefined
    throw err
  }
}

/**
 * List one directory level inside a WSL distro.
 * @param distro - WSL distribution name.
 * @param dir - Linux directory path.
 * @param signal - abort hook.
 * @param opts - path resolver / deadline overrides.
 * @returns name/type/size rows.
 */
export async function listWslDir(
  distro: string,
  dir: string,
  signal?: AbortSignal,
  opts: WslIoOptions = {},
): Promise<{ name: string; type: FsInfo['type']; size?: number; version?: FsVersion }[]> {
  const hostDir = hostPathFor(opts, distro, dir)
  const entries = await runFs('readdir', signal, opts.timeoutMs, () => readdir(hostDir, { withFileTypes: true }))
  return Promise.all(entries.map(async (entry) => {
    const hostEntry = path.join(hostDir, entry.name)
    const stats = await runFs('lstat', signal, opts.timeoutMs, () => lstat(hostEntry))
    return {
      name: entry.name,
      type: typeOf(stats, stats.isSymbolicLink()) as FsInfo['type'],
      ...(stats.isFile() ? { size: stats.size } : {}),
      version: versionOf(stats),
    }
  }))
}

/**
 * Read a whole WSL file as bytes, bounded by `maxBytes`.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param signal - abort hook.
 * @param maxBytes - inclusive cap; a larger file fails FS_TOO_LARGE.
 * @param opts - path resolver / deadline overrides.
 * @returns the raw bytes.
 */
export async function readWslBytes(
  distro: string,
  p: string,
  signal: AbortSignal | undefined,
  maxBytes: number,
  opts: WslIoOptions = {},
): Promise<Uint8Array> {
  const host = hostPathFor(opts, distro, p)
  const stats = await runFs('stat', signal, opts.timeoutMs, () => stat(host))
  if (!stats.isFile()) throw new FsError(`"${p}" is not a regular file`, 'FS_NOT_REGULAR_FILE')
  if (maxBytes > 0 && stats.size > maxBytes) {
    throw new FsError(`"${p}" is ${stats.size} bytes, above the ${maxBytes}-byte read cap`, 'FS_TOO_LARGE')
  }
  const bytes = await runFs('readFile', signal, opts.timeoutMs, () => readFile(host))
  return new Uint8Array(bytes)
}

/**
 * Read one byte window of a WSL file. The window is the bound, not the file:
 * only the requested range is read, the result truncates at the file's end,
 * and an offset past the end yields nothing.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param range - `offset`, the 0-based first byte, and `length`, the largest byte count.
 * @param signal - abort hook.
 * @param opts - path resolver / deadline overrides.
 * @returns the window's bytes, at most `length` long.
 */
export async function readWslByteRange(
  distro: string,
  p: string,
  range: { offset: number; length: number },
  signal: AbortSignal | undefined,
  opts: WslIoOptions = {},
): Promise<Uint8Array> {
  if (range.length === 0) return new Uint8Array(0)
  if (signal?.aborted) throw new FsError('wsl file read aborted', 'FS_ABORTED')
  const host = hostPathFor(opts, distro, p)
  const handle = await runFs('open', signal, opts.timeoutMs, () => open(host, 'r'))
  try {
    const stats = await runFs('fstat', signal, opts.timeoutMs, () => handle.stat())
    if (range.offset >= stats.size) return new Uint8Array(0)
    const length = Math.min(range.length, stats.size - range.offset)
    const buf = Buffer.alloc(length)
    let readTotal = 0
    while (readTotal < length) {
      const { bytesRead } = await runFs(
        'read',
        signal,
        opts.timeoutMs,
        () => handle.read(buf, readTotal, length - readTotal, range.offset + readTotal),
      )
      if (bytesRead === 0) break
      readTotal += bytesRead
    }
    return new Uint8Array(buf.subarray(0, readTotal))
  } finally {
    try { await handle.close() } catch { /* already closed */ }
  }
}

/** Decode UTF-8 strictly; a NUL byte or invalid sequence is a text refusal. */
function decodeStrict(bytes: Uint8Array, p: string): string {
  if (bytes.includes(0)) throw new FsError(`cannot read "${p}": binary file`, 'FS_NOT_TEXT')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new FsError(`cannot read "${p}": not valid UTF-8 text`, 'FS_NOT_TEXT')
  }
}

/**
 * Read a whole WSL file as decoded UTF-8 text with binary rejection.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param signal - abort hook.
 * @param maxBytes - inclusive byte cap (0 = unbounded).
 * @param opts - path resolver / deadline overrides.
 * @returns the decoded text.
 */
export async function readWslText(
  distro: string,
  p: string,
  signal: AbortSignal | undefined,
  maxBytes: number,
  opts: WslIoOptions = {},
): Promise<string> {
  const bytes = await readWslBytes(distro, p, signal, maxBytes, opts)
  return decodeStrict(bytes, p)
}

/**
 * Stream a WSL text file as decoded chunks with cross-chunk UTF-8 handling.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param signal - abort hook.
 * @param maxBytes - inclusive byte cap (0 = unbounded).
 * @param opts - path resolver / deadline overrides.
 * @returns the decoded chunk iterable.
 */
export function streamWslText(
  distro: string,
  p: string,
  signal: AbortSignal | undefined,
  maxBytes: number,
  opts: WslIoOptions = {},
): AsyncIterable<string> {
  async function* generate(): AsyncGenerator<string> {
    const host = hostPathFor(opts, distro, p)
    const stats = await runFs('stat', signal, opts.timeoutMs, () => stat(host))
    if (!stats.isFile()) throw new FsError(`"${p}" is not a regular file`, 'FS_NOT_REGULAR_FILE')
    if (maxBytes > 0 && stats.size > maxBytes) {
      throw new FsError(`"${p}" is ${stats.size} bytes, above the ${maxBytes}-byte read cap`, 'FS_TOO_LARGE')
    }
    const stream = createReadStream(host)
    const decoder = new TextDecoder('utf-8', { fatal: false })
    let sawBinary = false
    const onAbort = (): void => { stream.destroy(new FsError('wsl file read aborted', 'FS_ABORTED')) }
    const offAbort = attachAbort(signal, onAbort)
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        if (signal?.aborted) throw new FsError('wsl file read aborted', 'FS_ABORTED')
        const bytes = new Uint8Array(chunk)
        if (bytes.includes(0)) {
          sawBinary = true
          break
        }
        const text = decoder.decode(bytes, { stream: true })
        if (text) yield text
      }
    } catch (err) {
      if (err instanceof FsError) throw err
      throw mapFsError(err, 'read stream')
    } finally {
      offAbort()
      stream.destroy()
    }
    if (sawBinary) throw new FsError(`cannot read "${p}": binary file`, 'FS_NOT_TEXT')
    const tail = decoder.decode()
    if (tail) yield tail
  }
  return generate()
}

/**
 * Publish file content atomically: write a sibling temp file, then rename over
 * the target. The temp lives in the same directory so the rename stays on one
 * filesystem/device.
 * @param host - host path of the target.
 * @param bytes - complete file content.
 * @param signal - abort hook.
 * @param opts - deadline overrides.
 */
async function publishHostFile(host: string, bytes: Uint8Array, signal: AbortSignal | undefined, opts: WslIoOptions): Promise<void> {
  const dir = path.dirname(host)
  await runFs('mkdir', signal, opts.timeoutMs, () => mkdir(dir, { recursive: true }))
  const tmp = `${host}.dsh-rdv-tmp-${Math.random().toString(36).slice(2, 10)}`
  try {
    await runFs('writeFile', signal, opts.timeoutMs, () => writeFile(tmp, bytes))
    await runFs('rename', signal, opts.timeoutMs, () => rename(tmp, host))
  } catch (err) {
    try { await unlink(tmp) } catch { /* best-effort temp cleanup */ }
    throw err
  }
}

/**
 * Open a WSL file as a streaming binary read. The path is stat-checked first
 * so missing files, non-regular files, and over-cap files refuse before any
 * bytes flow; aborting the signal destroys the underlying stream.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param signal - abort hook.
 * @param maxBytes - inclusive cap (0 = unbounded).
 * @param opts - path resolver / deadline overrides.
 * @returns the byte stream, size, and version.
 */
export async function openWslReadStream(
  distro: string,
  p: string,
  signal: AbortSignal | undefined,
  maxBytes: number,
  opts: WslIoOptions = {},
): Promise<{ stream: Readable; size?: number; version?: FsVersion }> {
  const existing = await statWslPath(distro, p, signal, opts)
  if (!existing) throw new FsError(`"${p}" was not found`, 'FS_NOT_FOUND')
  if (existing.type !== 'file') throw new FsError(`"${p}" is not a regular file`, 'FS_NOT_REGULAR_FILE')
  if (maxBytes > 0 && existing.size !== undefined && existing.size > maxBytes) {
    throw new FsError(`"${p}" is ${String(existing.size)} bytes, above the ${String(maxBytes)}-byte read cap`, 'FS_TOO_LARGE')
  }
  if (signal?.aborted) throw new FsError('wsl file read aborted', 'FS_ABORTED')
  const host = hostPathFor(opts, distro, p)
  const stream = createReadStream(host)
  const offAbort = attachAbort(signal, () => {
    stream.destroy(new FsError('wsl file read aborted', 'FS_ABORTED'))
  })
  stream.once('close', offAbort)
  return {
    stream,
    ...(existing.size === undefined ? {} : { size: existing.size }),
    ...(existing.version === undefined ? {} : { version: existing.version }),
  }
}

/**
 * Stream bytes into a WSL file atomically: write chunks into a sibling temp
 * file, enforcing the byte cap and abort signal as they arrive, then rename
 * over the target. Any failure closes the handle and removes the temp file.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param source - byte chunks to write.
 * @param opts - guards, parent-directory behavior, cap, abort hook, and resolver.
 * @returns operation, bytes written, and the produced version.
 */
export async function writeWslBytesStream(
  distro: string,
  p: string,
  source: AsyncIterable<Uint8Array>,
  opts: {
    intent?: FsWriteIntent
    mkdirp?: boolean
    maxBytes?: number
    signal?: AbortSignal
    wslIo?: WslIoOptions
  } = {},
): Promise<{ operation: 'create' | 'update'; bytes: number; version: FsVersion }> {
  const wslIo = opts.wslIo ?? {}
  const signal = opts.signal
  const maxBytes = opts.maxBytes ?? 0
  const existing = await statWslPath(distro, p, signal, wslIo)
  if (opts.intent?.kind === 'createIfAbsent' && existing) {
    throw new FsError(`"${p}" already exists (createIfAbsent)`, 'FS_NOT_OBSERVED')
  }
  if (opts.intent?.kind === 'replaceIfVersion' && existing?.version !== opts.intent.version) {
    throw new FsError(`"${p}" changed since it was observed (stale version)`, 'FS_STALE_VERSION')
  }
  if (existing && existing.type !== 'file') {
    throw new FsError(`cannot write "${p}": not a regular file`, 'FS_NOT_REGULAR_FILE')
  }
  if (signal?.aborted) throw new FsError('wsl file write aborted', 'FS_ABORTED')

  const host = hostPathFor(wslIo, distro, p)
  const parent = path.dirname(host)
  if (opts.mkdirp !== false) {
    await runFs('mkdir', signal, wslIo.timeoutMs, () => mkdir(parent, { recursive: true }))
  } else {
    const parentStats = await runFs('stat', signal, wslIo.timeoutMs, () => stat(parent))
    if (!parentStats.isDirectory()) {
      throw new FsError(`parent "${parent}" is not a directory`, 'FS_NOT_DIRECTORY')
    }
  }

  const tmp = `${host}.dsh-rdv-tmp-${Math.random().toString(36).slice(2, 10)}`
  let handle: FileHandle | undefined
  let closed = false
  const closeHandle = async (): Promise<void> => {
    if (closed) return
    closed = true
    try {
      await handle?.close()
    } catch {
      // Already closed or never opened.
    }
  }
  let bytes = 0
  try {
    handle = await runFs('open', signal, wslIo.timeoutMs, () => open(tmp, 'w'))
    for await (const chunk of source) {
      if (signal?.aborted) throw new FsError('wsl file write aborted', 'FS_ABORTED')
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buf.length
      if (maxBytes > 0 && bytes > maxBytes) {
        throw new FsError(`payload exceeds maxFileBytes (${String(maxBytes)} bytes)`, 'FS_TOO_LARGE')
      }
      let offset = 0
      while (offset < buf.length) {
        const written = await runFs(
          'write',
          signal,
          wslIo.timeoutMs,
          () => handle!.write(buf, offset, buf.length - offset),
        )
        if (written.bytesWritten <= 0) throw new FsError('wsl file write made no progress', 'FS_IO_ERROR')
        offset += written.bytesWritten
      }
    }
    await closeHandle()
    await runFs('rename', signal, wslIo.timeoutMs, () => rename(tmp, host))
    const stats = await runFs('stat', signal, wslIo.timeoutMs, () => stat(host))
    return { operation: existing ? 'update' : 'create', bytes, version: versionOf(stats) }
  } catch (err) {
    await closeHandle()
    try {
      await unlink(tmp)
    } catch {
      // Best-effort temp cleanup.
    }
    throw err
  }
}

/**
 * Create or replace a WSL text file with intent guards, mirroring the write
 * contract: `createIfAbsent` rejects an existing target; a version guard
 * rejects a file changed since observation.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param content - full new text.
 * @param intent - optional guard.
 * @param signal - abort hook.
 * @param opts - path resolver / deadline overrides.
 * @returns operation, before/after basis, and the produced version.
 */
export async function writeWslText(
  distro: string,
  p: string,
  content: string,
  intent: FsWriteIntent | undefined,
  signal: AbortSignal | undefined,
  opts: WslIoOptions = {},
): Promise<{ operation: 'create' | 'update'; version: FsVersion; before: string | null; after: string }> {
  const existing = await statWslPath(distro, p, signal, opts)
  if (intent?.kind === 'createIfAbsent' && existing) {
    throw new FsError(`"${p}" already exists (createIfAbsent)`, 'FS_NOT_OBSERVED')
  }
  if (intent?.kind === 'replaceIfVersion' && existing?.version !== intent.version) {
    throw new FsError(`"${p}" changed since it was observed (stale version)`, 'FS_STALE_VERSION')
  }
  let before: string | null = null
  if (existing?.type === 'file') {
    try {
      before = await readWslText(distro, p, signal, 0, opts)
    } catch {
      before = null
    }
  } else if (existing) {
    throw new FsError(`cannot write "${p}": not a regular file`, 'FS_NOT_REGULAR_FILE')
  }
  const host = hostPathFor(opts, distro, p)
  await publishHostFile(host, Buffer.from(content, 'utf8'), signal, opts)
  const stats = await runFs('stat', signal, opts.timeoutMs, () => stat(host))
  return { operation: existing ? 'update' : 'create', version: versionOf(stats), before, after: content }
}

/**
 * Apply one literal edit to a WSL text file with a version guard.
 * @param distro - WSL distribution name.
 * @param p - Linux file path.
 * @param edit - literal search/replace request.
 * @param expected - optional version guard.
 * @param signal - abort hook.
 * @param opts - path resolver / deadline overrides.
 * @returns before/after basis and the produced version.
 */
export async function editWslText(
  distro: string,
  p: string,
  edit: FsEditRequest,
  expected: { version: FsVersion } | undefined,
  signal: AbortSignal | undefined,
  opts: WslIoOptions = {},
): Promise<{ version: FsVersion; before: string; after: string }> {
  const stats = await statWslPath(distro, p, signal, opts)
  if (!stats) throw new FsError(`"${p}" was not found`, 'FS_NOT_FOUND')
  if (stats.type !== 'file') throw new FsError(`cannot edit "${p}": not a regular file`, 'FS_NOT_REGULAR_FILE')
  if (expected && stats.version !== expected.version) {
    throw new FsError(`"${p}" changed since it was observed (stale version)`, 'FS_STALE_VERSION')
  }
  const raw = await readWslText(distro, p, signal, 0, opts)
  const crlf = detectCrlf(raw)
  const content = crlf ? raw.replaceAll('\r\n', '\n') : raw
  const oldNorm = edit.oldString.replaceAll('\r\n', '\n')
  const newNorm = edit.newString.replaceAll('\r\n', '\n')
  if (oldNorm.length === 0) throw new FsError('old_string must be a non-empty string', 'FS_EDIT_NOT_FOUND')
  const occurrences = countOccurrences(content, oldNorm)
  if (occurrences === 0) throw new FsError(`old_string was not found in "${p}"`, 'FS_EDIT_NOT_FOUND')
  if (!edit.replaceAll && occurrences > 1) {
    throw new FsError(`old_string matched ${occurrences} times in "${p}"; provide a more specific old_string or set replace_all to true`, 'FS_AMBIGUOUS_EDIT')
  }
  const edited = content.split(oldNorm).join(newNorm)
  const restored = crlf ? edited.split('\n').join('\r\n') : edited
  const host = hostPathFor(opts, distro, p)
  await publishHostFile(host, Buffer.from(restored, 'utf8'), signal, opts)
  const afterStats = await runFs('stat', signal, opts.timeoutMs, () => stat(host))
  return { version: versionOf(afterStats), before: content, after: edited }
}

function detectCrlf(raw: string): boolean {
  const sample = raw.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1
  const lf = sample.split('\n').length - 1 - crlf
  return crlf > lf
}

function countOccurrences(content: string, needle: string): number {
  let count = 0
  let index = 0
  for (;;) {
    const found = content.indexOf(needle, index)
    if (found === -1) return count
    count += 1
    index = found + needle.length
  }
}
