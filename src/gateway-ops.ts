/**
 * Business logic for the built-in local loopback Remote Gateway.
 *
 * Pure operation layer: no `node:http` coupling, so unit tests can drive the
 * same `exec` / filesystem operations the HTTP surface answers. Every target
 * is named explicitly as `(machine, absolute remote path)` and resolved
 * directly through the shared world, routing filesystem, and remote shell
 * branch — never through a local anchor directory. No call here creates an
 * anchor (`world.createAnchor` is never invoked).
 *
 * @module dsh-remote-development/gateway-ops
 */

import { Buffer } from 'node:buffer'
import type { Readable } from 'node:stream'
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FsEditOutcome, FsEditRequest, FsInfo, FsWriteIntent, FsWriteOutcome } from '@deepseek-ai/dsh-fs'
import type { ShellExecSpec } from '@deepseek-ai/dsh-shell'
import { isWslMachine } from './registry.ts'
import type { Machine } from './registry.ts'
import { joinRemotePath, normalizeRemotePath, shq } from './paths.ts'
import { resolveMachine, summarizeAnchor, summarizeMachine } from './service.ts'
import type { RemoteAnchorSummary, RemoteMachineSummary } from './service.ts'
import type { RoutingFileSystem } from './fs-router.ts'
import type { RemoteShellBranch } from './shell-router.ts'
import type { MachineRef, RemoteWorld } from './world.ts'

/** Timeout an exec call applies when the caller names none, in milliseconds. */
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000

/** Shortest timeout an exec caller may name, in milliseconds. */
export const MIN_EXEC_TIMEOUT_MS = 1_000

/** Longest timeout an exec caller may name, in milliseconds. */
export const MAX_EXEC_TIMEOUT_MS = 600_000

/** Default line window size for `readFile` when `endLine` is omitted. */
export const DEFAULT_FS_READ_LINES = 200

/** Default character cap for `readFile` content. */
export const DEFAULT_FS_READ_MAX_CHARS = 16_000

/** Minimum allowed `maxChars` for `readFile`. */
export const MIN_FS_READ_MAX_CHARS = 256

/** Maximum allowed `maxChars` for `readFile`. */
export const MAX_FS_READ_MAX_CHARS = 200_000

/** Default directory-listing entry limit. */
export const DEFAULT_FS_LIST_LIMIT = 500

/** Maximum directory-listing entry limit a caller may request. */
export const MAX_FS_LIST_LIMIT = 5_000

/** Default number of search matches returned. */
export const DEFAULT_FS_SEARCH_MAX_RESULTS = 100

/** Maximum number of search matches a caller may request. */
export const MAX_FS_SEARCH_MAX_RESULTS = 1_000

/** Default remote search timeout, in milliseconds. */
export const DEFAULT_FS_SEARCH_TIMEOUT_MS = 30_000

/** Shortest remote search timeout a caller may request, in milliseconds. */
export const MIN_FS_SEARCH_TIMEOUT_MS = 1_000

/** Longest remote search timeout a caller may request, in milliseconds. */
export const MAX_FS_SEARCH_TIMEOUT_MS = 600_000

/** Engine marker printed by the remote search script when ripgrep is used. */
const SEARCH_MARKER_RG = '@@RDV_SEARCH_ENGINE:rg@@'

/** Engine marker printed by the remote search script when grep is used. */
const SEARCH_MARKER_GREP = '@@RDV_SEARCH_ENGINE:grep@@'

/**
 * Failure for a malformed or unsupported gateway request. The HTTP surface
 * maps this class to `400` with code `invalid_request`.
 */
export class GatewayInputError extends Error {
  readonly code = 'invalid_request'

  /** @param message - caller-facing refusal reason. */
  constructor(message: string) {
    super(message)
    this.name = 'GatewayInputError'
  }
}

/**
 * Render a thrown value without trusting its string coercion.
 * @param error - thrown value.
 * @returns a safe message string.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable thrown value>'
  }
}

/** One explicit remote target as an API caller names it. */
export interface GatewayRemoteRef {
  /** Machine id, name, `user@host:port`, `user@host`, or host (or `wsl` query). */
  readonly machine: string
  /** Absolute remote POSIX path. */
  readonly path: string
}

/** One resolved remote target (machine reference + normalized remote path). */
export interface ResolvedGatewayTarget {
  /** Machine reference used for execution and pool lookup. */
  readonly machine: MachineRef
  /** Stable machine id (including `wsl:<distro>` for WSL machines). */
  readonly machineId: string
  /** Normalized absolute remote path (after optional relative join). */
  readonly remotePath: string
  /** Display coordinate: `wsl:<distro>:<path>` or `user@host[:port:]<path>`. */
  readonly remoteText: string
}

/** `GET /v1/remotes` result: the secret-free machine and anchor summaries. */
export interface GatewayRemotesResult {
  readonly available: true
  readonly machines: RemoteMachineSummary[]
  readonly anchors: RemoteAnchorSummary[]
}

/** Input to `POST /v1/exec`. */
export interface GatewayExecInput {
  readonly remote: GatewayRemoteRef
  readonly command: string
  readonly timeoutMs?: number
  readonly rawEol?: boolean
  readonly signal?: AbortSignal
}

/** Outcome of `POST /v1/exec`. */
export interface GatewayExecResult {
  readonly ok: boolean
  readonly remote: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated?: boolean
  readonly stderrTruncated?: boolean
}

/** Input to `POST /v1/fs/read`. */
export interface GatewayReadInput {
  readonly remote: GatewayRemoteRef
  /** Optional path relative to `remote.path` (or absolute, which wins). */
  readonly path?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly maxChars?: number
  readonly signal?: AbortSignal
}

/** Outcome of `POST /v1/fs/read`. */
export interface GatewayReadResult {
  readonly ok: true
  readonly path: string
  readonly remote: string
  readonly totalLines: number
  readonly startLine: number
  readonly endLine: number
  readonly truncated: boolean
  readonly version?: string
  readonly content: string
}

/** One exact-match edit item. */
export interface GatewayEditItem {
  readonly target: string
  readonly replacement: string
  readonly replaceAll?: boolean
}

/** Input to `POST /v1/fs/edit`. */
export interface GatewayEditInput {
  readonly remote: GatewayRemoteRef
  readonly path?: string
  readonly edits: readonly GatewayEditItem[]
  readonly expectedVersion?: string
  readonly signal?: AbortSignal
}

/** Outcome of `POST /v1/fs/edit`. */
export interface GatewayEditResult {
  readonly ok: true
  readonly path: string
  readonly remote: string
  readonly editsApplied: number
  readonly version: string
  readonly diff: string
}

/** Input to `POST /v1/fs/write`. */
export interface GatewayWriteInput {
  readonly remote: GatewayRemoteRef
  readonly path?: string
  readonly content: string
  readonly createOnly?: boolean
  readonly expectedVersion?: string
  readonly rawEol?: boolean
  readonly signal?: AbortSignal
}

/** Outcome of `POST /v1/fs/write`. */
export interface GatewayWriteResult {
  readonly ok: true
  readonly path: string
  readonly remote: string
  readonly operation: 'create' | 'update'
  readonly bytes: number
  readonly lines: number
  readonly version: string
}

/** Input to `POST /v1/fs/list`. */
export interface GatewayListInput {
  readonly remote: GatewayRemoteRef
  /** Optional path relative to `remote.path` (or absolute, which wins). */
  readonly path?: string
  readonly showHidden?: boolean
  readonly limit?: number
  readonly signal?: AbortSignal
}

/** One directory entry in a listing response. */
export interface GatewayListEntry {
  readonly name: string
  readonly type: FsInfo['type']
  readonly size?: number
  readonly version?: string
}

/** Outcome of `POST /v1/fs/list`. */
export interface GatewayListResult {
  readonly ok: true
  readonly path: string
  readonly remote: string
  readonly total: number
  readonly truncated: boolean
  readonly entries: GatewayListEntry[]
}

/** Input to `POST /v1/fs/search`. */
export interface GatewaySearchInput {
  readonly remote: GatewayRemoteRef
  readonly path?: string
  readonly pattern: string
  readonly glob?: string
  readonly fixedStrings?: boolean
  readonly ignoreCase?: boolean
  readonly maxResults?: number
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** One search match. `column` is present for ripgrep results only. */
export interface GatewaySearchMatch {
  readonly path: string
  readonly line: number
  readonly column?: number
  readonly text: string
}

/** Outcome of `POST /v1/fs/search`. */
export interface GatewaySearchResult {
  readonly ok: true
  readonly engine: 'rg' | 'grep'
  readonly remote: string
  readonly total: number
  readonly truncated: boolean
  readonly matches: GatewaySearchMatch[]
}

/** Input to `POST /v1/fs/download`. */
export interface GatewayDownloadInput {
  readonly remote: GatewayRemoteRef
  readonly path?: string
  readonly signal?: AbortSignal
}

/** Outcome of `POST /v1/fs/download` (streamed by the HTTP layer). */
export interface GatewayDownloadResult {
  readonly path: string
  readonly remote: string
  readonly stream: Readable
  readonly size?: number
  readonly version?: string
}

/** Input to `POST /v1/fs/upload`. */
export interface GatewayUploadInput {
  readonly remote: GatewayRemoteRef
  readonly path?: string
  readonly source: AsyncIterable<Uint8Array>
  readonly createOnly?: boolean
  readonly expectedVersion?: string
  readonly mkdirp?: boolean
  readonly signal?: AbortSignal
}

/** Outcome of `POST /v1/fs/upload`. */
export interface GatewayUploadResult {
  readonly ok: true
  readonly path: string
  readonly remote: string
  readonly operation: 'create' | 'update'
  readonly bytes: number
  readonly version: string
}

/** Collaborators one {@link RemoteGatewayOps} needs. */
export interface RemoteGatewayOpsDeps {
  readonly world: RemoteWorld
  readonly fs: RoutingFileSystem
  readonly shell: RemoteShellBranch
}

/**
 * Format the human-facing remote coordinate for one machine + remote path.
 * @param machine - machine record (WSL or SSH).
 * @param remotePath - absolute remote path.
 * @returns `wsl:<distro>:<path>` or `username@host[:port:]<path>` (port 22 omitted).
 */
export function formatGatewayRemote(
  machine: Pick<Machine, 'kind' | 'distro' | 'name' | 'username' | 'host' | 'port'>,
  remotePath: string,
): string {
  if (isWslMachine(machine)) {
    const distro = (machine.distro ?? '').trim() || machine.name || 'default'
    return `wsl:${distro}:${remotePath}`
  }
  return machine.port === 22
    ? `${machine.username}@${machine.host}:${remotePath}`
    : `${machine.username}@${machine.host}:${String(machine.port)}:${remotePath}`
}

/**
 * Resolve one explicit remote target without touching anchors: validates the
 * machine query and absolute base path, resolves the machine through the
 * shared registry precedence, normalizes the base path, and optionally joins a
 * relative path. Never calls `world.createAnchor()`.
 * @param world - remote world coordinator.
 * @param remote - caller's `{ machine, path }` pair.
 * @param relativePath - optional relative path appended to `remote.path`.
 * @returns the resolved machine reference, normalized path, and display text.
 * @throws {GatewayInputError} on malformed input, unknown/ambiguous machine, or non-absolute path.
 */
export function resolveRemoteTarget(
  world: RemoteWorld,
  remote: { machine: string; path: string },
  relativePath?: string,
): ResolvedGatewayTarget {
  if (typeof remote !== 'object' || remote === null) {
    throw new GatewayInputError('"remote" must be an object with non-empty string "machine" and absolute "path"')
  }
  const machineQuery = typeof remote.machine === 'string' ? remote.machine.trim() : ''
  if (machineQuery === '') {
    throw new GatewayInputError('"remote.machine" must be a non-empty string')
  }
  const rawPath = typeof remote.path === 'string' ? remote.path.trim() : ''
  if (!rawPath.startsWith('/')) {
    throw new GatewayInputError(
      `"remote.path" must be an absolute remote path starting with "/", got ${JSON.stringify(remote.path)}`,
    )
  }
  if (relativePath !== undefined && typeof relativePath !== 'string') {
    throw new GatewayInputError('"path" must be a string when provided')
  }
  let machine: Machine
  try {
    machine = resolveMachine(world.listMachines(), machineQuery, world.defaultWslDistro)
  } catch (error) {
    throw new GatewayInputError(errorMessage(error))
  }
  const base = normalizeRemotePath(rawPath)
  const remotePath = relativePath !== undefined && relativePath !== ''
    ? joinRemotePath(base, relativePath)
    : base
  const machineId = machine.id
  const ref = typeof world.machineById === 'function' ? world.machineById(machineId) : null
  return {
    machine: ref ?? { source: 'registry', machine },
    machineId,
    remotePath,
    remoteText: formatGatewayRemote(machine, remotePath),
  }
}

/**
 * Strip a leading UTF-8 BOM and normalize CRLF/CR to LF.
 * @param text - raw text.
 * @returns normalized text.
 */
export function normalizeGatewayText(text: string): string {
  return text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
}

/**
 * Split text into logical lines without creating a phantom trailing line for a
 * final newline.
 * @param text - UTF-8 text.
 * @returns array of lines without line terminators.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n?/gu, '\n')
  const parts = normalized.split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop()
  }
  return parts
}

/** Detect whether a file is predominantly CRLF-terminated (first 4 KiB sample). */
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

interface DiffOp {
  readonly kind: ' ' | '-' | '+'
  readonly line: string
}

/**
 * Build a compact unified diff with hunk headers (`@@ -a,b +c,d @@`) and
 * `contextLines` surrounding context lines, using only pure JS.
 * @param before - normalized LF text before the edit.
 * @param after - normalized LF text after the edit.
 * @param contextLines - unchanged context lines kept around each change.
 * @returns unified diff text (empty string when identical).
 */
export function buildCompactUnifiedDiff(before: string, after: string, contextLines = 2): string {
  const oldLines = splitLines(before)
  const newLines = splitLines(after)
  if (oldLines.length === newLines.length && oldLines.every((line, i) => line === newLines[i])) {
    return ''
  }

  // Trim identical prefix and suffix first so small edits in large files stay
  // O(changed_window^2) rather than O(total_lines^2).
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < minLen - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix)
  const newMid = newLines.slice(prefix, newLines.length - suffix)

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: ' ', line: oldLines[i]! })

  // Bound DP table size so huge rewrites degrade cleanly to a single replace hunk.
  const MAX_DP_CELLS = 400_000
  if (oldMid.length * newMid.length <= MAX_DP_CELLS) {
    const m = oldMid.length
    const n = newMid.length
    const dp = new Int32Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
        } else {
          const down = dp[(i + 1) * stride + j]!
          const right = dp[i * stride + (j + 1)]!
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m || j < n) {
      if (i < m && j < n && oldMid[i] === newMid[j]) {
        ops.push({ kind: ' ', line: oldMid[i]! })
        i += 1
        j += 1
      } else if (i < m && (j === n || dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!)) {
        ops.push({ kind: '-', line: oldMid[i]! })
        i += 1
      } else {
        ops.push({ kind: '+', line: newMid[j]! })
        j += 1
      }
    }
  } else {
    for (const line of oldMid) ops.push({ kind: '-', line })
    for (const line of newMid) ops.push({ kind: '+', line })
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    ops.push({ kind: ' ', line: oldLines[i]! })
  }

  // Group non-context ops into hunks with `contextLines` of padding.
  const changeIndices: number[] = []
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== ' ') changeIndices.push(idx)
  }
  if (changeIndices.length === 0) return ''

  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(ops.length - 1, idx + contextLines)
    const prev = ranges[ranges.length - 1]
    if (prev !== undefined && start <= prev.end + 1) {
      prev.end = end
    } else {
      ranges.push({ start, end })
    }
  }

  // Precompute 1-based line numbers before each op.
  const oldPos: number[] = new Array(ops.length)
  const newPos: number[] = new Array(ops.length)
  let oLine = 1
  let nLine = 1
  for (let idx = 0; idx < ops.length; idx += 1) {
    oldPos[idx] = oLine
    newPos[idx] = nLine
    const kind = ops[idx]!.kind
    if (kind !== '+') oLine += 1
    if (kind !== '-') nLine += 1
  }

  const out: string[] = []
  for (const range of ranges) {
    let oldCount = 0
    let newCount = 0
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const kind = ops[idx]!.kind
      if (kind !== '+') oldCount += 1
      if (kind !== '-') newCount += 1
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldPos[range.start]! - 1) : oldPos[range.start]!
    const newStart = newCount === 0 ? Math.max(0, newPos[range.start]! - 1) : newPos[range.start]!
    out.push(`@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`)
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = ops[idx]!
      out.push(`${op.kind}${op.line}`)
    }
  }
  return out.join('\n')
}

/** Build the remote POSIX search script: rg when available, else grep. */
function buildSearchScript(opts: {
  readonly rgCommand: string
  readonly pattern: string
  readonly glob: string | undefined
  readonly fixedStrings: boolean
  readonly ignoreCase: boolean
}): string {
  const rgCmd = shq(opts.rgCommand)
  const rgArgs = [rgCmd, '--vimgrep', '--no-heading', '--color', 'never']
  if (opts.fixedStrings) rgArgs.push('--fixed-strings')
  if (opts.ignoreCase) rgArgs.push('--ignore-case')
  if (opts.glob !== undefined) rgArgs.push('--glob', shq(opts.glob))
  rgArgs.push('--', shq(opts.pattern), '.')

  const grepArgs = ['grep', '-rn']
  if (opts.glob !== undefined) grepArgs.push(shq(`--include=${opts.glob}`))
  grepArgs.push(opts.fixedStrings ? '-F' : '-E')
  if (opts.ignoreCase) grepArgs.push('-i')
  grepArgs.push('--', shq(opts.pattern), '.')

  return [
    `if command -v ${rgCmd} >/dev/null 2>&1; then`,
    `  printf '%s\\n' '${SEARCH_MARKER_RG}'`,
    `  ${rgArgs.join(' ')}`,
    'else',
    `  printf '%s\\n' '${SEARCH_MARKER_GREP}'`,
    `  ${grepArgs.join(' ')}`,
    'fi',
  ].join('\n')
}

const RG_MATCH_LINE = /^(.*?):(\d+):(\d+):(.*)$/u
const GREP_MATCH_LINE = /^(.*?):(\d+):(.*)$/u

function stripDotSlash(p: string): string {
  return p.replace(/^(?:\.\/)+/u, '')
}

/** Parse one `rg --vimgrep` / `grep -rn` output line into a match row. */
function parseSearchMatch(line: string, engine: 'rg' | 'grep'): GatewaySearchMatch | undefined {
  if (engine === 'rg') {
    const match = RG_MATCH_LINE.exec(line)
    if (!match) return undefined
    const lineNo = Number.parseInt(match[2]!, 10)
    const column = Number.parseInt(match[3]!, 10)
    if (!Number.isFinite(lineNo) || !Number.isFinite(column)) return undefined
    return { path: stripDotSlash(match[1]!), line: lineNo, column, text: match[4]! }
  }
  const match = GREP_MATCH_LINE.exec(line)
  if (!match) return undefined
  const lineNo = Number.parseInt(match[2]!, 10)
  if (!Number.isFinite(lineNo)) return undefined
  return { path: stripDotSlash(match[1]!), line: lineNo, text: match[3]! }
}

/** Whether grep/rg stderr describes malformed caller input rather than a remote failure. */
function isInvalidSearchInputError(text: string): boolean {
  const lower = text.toLowerCase()
  if (
    lower.includes('regex parse error')
    || lower.includes('invalid regular expression')
    || lower.includes('invalid regex')
    || (lower.includes('invalid back') && lower.includes('reference'))
    || lower.includes('invalid range end')
    || lower.includes('invalid preceding regular expression')
    || lower.includes('regular expression too big')
    || lower.includes('trailing backslash')
    || lower.includes('error parsing glob')
    || lower.includes('glob parse error')
    || lower.includes('unclosed group')
    || lower.includes('unclosed character class')
    || lower.includes('unclosed alternation')
    || lower.includes('repetition operator missing')
  ) {
    return true
  }
  return /unmatched [\[(\\]/u.test(lower)
}

/**
 * Remote gateway operations over the shared world, routing filesystem, and
 * remote shell branch. Targets are explicit remote coordinates; no operation
 * creates a local anchor directory.
 */
export class RemoteGatewayOps {
  private readonly deps: RemoteGatewayOpsDeps

  /** @param deps - shared world, routing filesystem, and remote shell branch. */
  constructor(deps: RemoteGatewayOpsDeps)
  /** @param world - shared remote world coordinator. */
  constructor(world: RemoteWorld, fs: RoutingFileSystem, shell: RemoteShellBranch)
  constructor(depsOrWorld: RemoteGatewayOpsDeps | RemoteWorld, fs?: RoutingFileSystem, shell?: RemoteShellBranch) {
    if (fs !== undefined && shell !== undefined) {
      this.deps = { world: depsOrWorld as RemoteWorld, fs, shell }
    } else {
      this.deps = depsOrWorld as RemoteGatewayOpsDeps
    }
  }

  /** Resolve one explicit remote target (see {@link resolveRemoteTarget}). */
  resolveRemoteTarget(remote: { machine: string; path: string }, relativePath?: string): ResolvedGatewayTarget {
    return resolveRemoteTarget(this.deps.world, remote, relativePath)
  }

  /**
   * List configured machines and anchors, secret-free.
   * @returns `{ available: true, machines, anchors }`.
   */
  listRemotes(): GatewayRemotesResult {
    const world = this.deps.world
    return {
      available: true,
      machines: world.listMachines().map(summarizeMachine),
      anchors: world.anchors().map(anchor => summarizeAnchor(world, anchor)),
    }
  }

  /**
   * Run one command on a remote machine at an explicit working directory.
   * @param input - target, command, timeout, EOL handling, and abort signal.
   * @returns the foreground execution result.
   */
  async exec(input: GatewayExecInput): Promise<GatewayExecResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('exec input must be an object')
    }
    const target = this.resolveRemoteTarget(input.remote)
    if (input.rawEol !== undefined && typeof input.rawEol !== 'boolean') {
      throw new GatewayInputError('"rawEol" must be a boolean when provided')
    }
    if (typeof input.command !== 'string' || input.command.trim() === '') {
      throw new GatewayInputError('"command" must be a non-empty string')
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    if (
      typeof timeoutMs !== 'number'
      || !Number.isFinite(timeoutMs)
      || !Number.isInteger(timeoutMs)
      || timeoutMs < MIN_EXEC_TIMEOUT_MS
      || timeoutMs > MAX_EXEC_TIMEOUT_MS
    ) {
      throw new GatewayInputError(
        `"timeoutMs" must be an integer from ${String(MIN_EXEC_TIMEOUT_MS)} to ${String(MAX_EXEC_TIMEOUT_MS)}, got ${JSON.stringify(input.timeoutMs)}`,
      )
    }
    const command = input.rawEol === true ? input.command : normalizeGatewayText(input.command)
    const spec: ShellExecSpec = {
      command,
      workdir: target.remotePath,
      timeoutMs,
      onExpiry: 'kill',
      stdoutMaxBytes: this.deps.world.config?.maxOutputChars ?? 200_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: target.remotePath },
    }
    const startedAt = Date.now()
    const execution = await this.deps.shell.execute(
      spec,
      { machine: target.machine, remotePath: target.remotePath },
      'danger-full-access',
    )
    const result = await execution.result()
    const stdoutTruncated = result.stdout.truncated === true
    const stderrTruncated = result.stderr.truncated === true
    return {
      ok: result.exitCode === 0 && result.timedOut !== true && result.aborted !== true,
      remote: target.remoteText,
      exitCode: result.exitCode ?? null,
      signal: result.signal ?? null,
      timedOut: result.timedOut === true,
      aborted: result.aborted === true,
      durationMs: Math.max(0, Date.now() - startedAt),
      stdout: result.stdout.text,
      stderr: result.stderr.text,
      ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
      ...(stderrTruncated ? { stderrTruncated: true } : {}),
    }
  }

  /**
   * Read a line window of an explicit remote text file.
   * @param input - target, optional relative path, line window, char cap, and signal.
   * @returns paginated content with line counts and the observed version.
   */
  async readFile(input: GatewayReadInput): Promise<GatewayReadResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('read input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    if (target.remotePath === '/') {
      throw new GatewayInputError('cannot read the remote root "/" as a file')
    }
    if (
      input.startLine !== undefined
      && (typeof input.startLine !== 'number' || !Number.isInteger(input.startLine) || input.startLine < 1)
    ) {
      throw new GatewayInputError('"startLine" must be a positive integer')
    }
    if (
      input.endLine !== undefined
      && (typeof input.endLine !== 'number' || !Number.isInteger(input.endLine) || input.endLine < 1)
    ) {
      throw new GatewayInputError('"endLine" must be a positive integer')
    }
    if (input.maxChars !== undefined && (typeof input.maxChars !== 'number' || !Number.isFinite(input.maxChars))) {
      throw new GatewayInputError('"maxChars" must be a number')
    }
    const maxChars = Math.min(
      MAX_FS_READ_MAX_CHARS,
      Math.max(MIN_FS_READ_MAX_CHARS, Math.floor(input.maxChars ?? DEFAULT_FS_READ_MAX_CHARS)),
    )
    const stat = await this.deps.fs.statRemote(target.machineId, target.remotePath, input.signal)
    if (stat === undefined) {
      throw new FsError(`"${target.remotePath}" was not found`, 'FS_NOT_FOUND')
    }
    if (stat.type !== 'file') {
      throw new FsError(`"${target.remotePath}" is not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    const raw = await this.deps.fs.readTextRemote(target.machineId, target.remotePath, input.signal)
    const allLines = splitLines(raw)
    const totalLines = allLines.length
    const version = stat.version === undefined ? undefined : String(stat.version)

    if (totalLines === 0) {
      return {
        ok: true,
        path: target.remotePath,
        remote: target.remoteText,
        totalLines: 0,
        startLine: 0,
        endLine: 0,
        truncated: false,
        ...(version === undefined ? {} : { version }),
        content: '',
      }
    }

    const requestedStart = Math.max(1, input.startLine ?? 1)
    const startLine = Math.min(requestedStart, totalLines)
    const requestedEnd = input.endLine ?? (startLine + DEFAULT_FS_READ_LINES - 1)
    const clampedEnd = Math.min(totalLines, Math.max(startLine, requestedEnd))

    const selected: string[] = []
    let usedChars = 0
    let truncated = clampedEnd < totalLines
    let actualEnd = startLine - 1

    for (let lineNo = startLine; lineNo <= clampedEnd; lineNo += 1) {
      const line = allLines[lineNo - 1]!
      const addition = selected.length === 0 ? line.length : line.length + 1
      if (usedChars + addition > maxChars) {
        if (selected.length === 0) {
          selected.push(line.slice(0, maxChars))
          actualEnd = lineNo
        }
        truncated = true
        break
      }
      selected.push(line)
      usedChars += addition
      actualEnd = lineNo
    }

    return {
      ok: true,
      path: target.remotePath,
      remote: target.remoteText,
      totalLines,
      startLine,
      endLine: actualEnd,
      truncated,
      ...(version === undefined ? {} : { version }),
      content: selected.join('\n'),
    }
  }

  /**
   * Apply one or more exact-match edits to an explicit remote text file.
   * A single edit delegates to the routing filesystem's guarded edit; a
   * multi-edit applies every item in memory first and publishes once with an
   * optimistic version guard, preserving a predominantly-CRLF file's endings.
   * @param input - target, edit items, optional version guard, and signal.
   * @returns count, produced version, and compact unified diff.
   */
  async editFile(input: GatewayEditInput): Promise<GatewayEditResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('edit input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    if (target.remotePath === '/') {
      throw new GatewayInputError('cannot edit the remote root "/" as a file')
    }
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      throw new GatewayInputError('"edits" must be a non-empty array of { target, replacement, replaceAll? }')
    }
    const edits: GatewayEditItem[] = []
    for (let idx = 0; idx < input.edits.length; idx += 1) {
      const raw: unknown = input.edits[idx]
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new GatewayInputError(`edits[${String(idx)}] must be an object with non-empty string "target" and string "replacement"`)
      }
      const record = raw as Record<string, unknown>
      if (typeof record.target !== 'string' || record.target.length === 0) {
        throw new GatewayInputError(`edits[${String(idx)}].target must be a non-empty string`)
      }
      if (typeof record.replacement !== 'string') {
        throw new GatewayInputError(`edits[${String(idx)}].replacement must be a string`)
      }
      if (record.replaceAll !== undefined && typeof record.replaceAll !== 'boolean') {
        throw new GatewayInputError(`edits[${String(idx)}].replaceAll must be a boolean`)
      }
      edits.push({
        target: record.target,
        replacement: record.replacement,
        ...(record.replaceAll === undefined ? {} : { replaceAll: record.replaceAll }),
      })
    }
    let expectedVersion: string | undefined
    if (input.expectedVersion !== undefined) {
      if (typeof input.expectedVersion !== 'string' || input.expectedVersion === '') {
        throw new GatewayInputError('"expectedVersion" must be a non-empty string')
      }
      expectedVersion = input.expectedVersion
    }

    const fs = this.deps.fs
    if (edits.length === 1) {
      const only = edits[0]!
      const request: FsEditRequest = {
        oldString: only.target,
        newString: only.replacement,
        replaceAll: only.replaceAll === true,
      }
      const outcome: FsEditOutcome = await fs.editTextRemote(
        target.machineId,
        target.remotePath,
        request,
        expectedVersion === undefined ? undefined : { version: FsVersion(expectedVersion) },
        input.signal,
      )
      return {
        ok: true,
        path: target.remotePath,
        remote: target.remoteText,
        editsApplied: 1,
        version: String(outcome.version),
        diff: buildCompactUnifiedDiff(outcome.before, outcome.after),
      }
    }

    // Multi-edit: validate and apply every item in memory first so a later
    // mismatch never leaves a half-edited file on disk, then publish once
    // with an optimistic version guard.
    const stat = await fs.statRemote(target.machineId, target.remotePath, input.signal)
    if (stat === undefined) {
      throw new FsError(`"${target.remotePath}" was not found`, 'FS_NOT_FOUND')
    }
    if (stat.type !== 'file') {
      throw new FsError(`cannot edit "${target.remotePath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    const currentVersion = String(stat.version)
    if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
      throw new FsError(`"${target.remotePath}" changed since it was observed (stale version)`, 'FS_STALE_VERSION')
    }
    const raw = await fs.readTextRemote(target.machineId, target.remotePath, input.signal)
    const crlf = detectCrlf(raw)
    const before = crlf ? raw.replaceAll('\r\n', '\n') : raw
    let current = before
    for (let idx = 0; idx < edits.length; idx += 1) {
      const item = edits[idx]!
      const oldNorm = item.target.replaceAll('\r\n', '\n')
      const newNorm = item.replacement.replaceAll('\r\n', '\n')
      const occurrences = countOccurrences(current, oldNorm)
      if (occurrences === 0) {
        throw new FsError(`edit[${String(idx)}] target was not found in "${target.remotePath}"`, 'FS_EDIT_NOT_FOUND')
      }
      if (item.replaceAll !== true && occurrences > 1) {
        throw new FsError(
          `edit[${String(idx)}] target matched ${String(occurrences)} times in "${target.remotePath}";`
            + ' provide a more specific target or set replaceAll to true',
          'FS_AMBIGUOUS_EDIT',
        )
      }
      current = current.split(oldNorm).join(newNorm)
    }
    const restored = crlf ? current.split('\n').join('\r\n') : current
    const guardVersion = expectedVersion ?? currentVersion
    const outcome: FsWriteOutcome = await fs.writeTextRemote(
      target.machineId,
      target.remotePath,
      restored,
      { kind: 'replaceIfVersion', version: FsVersion(guardVersion) },
      input.signal,
    )
    return {
      ok: true,
      path: target.remotePath,
      remote: target.remoteText,
      editsApplied: edits.length,
      version: String(outcome.version),
      diff: buildCompactUnifiedDiff(before, current),
    }
  }

  /**
   * Write full UTF-8 text to an explicit remote path, optionally guarded by
   * `createOnly` or `expectedVersion`.
   * @param input - target, content, guards, EOL handling, and signal.
   * @returns operation, byte/line counts, and version.
   */
  async writeFile(input: GatewayWriteInput): Promise<GatewayWriteResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('write input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    if (target.remotePath === '/') {
      throw new GatewayInputError('cannot write the remote root "/" as a file')
    }
    if (typeof input.content !== 'string') {
      throw new GatewayInputError('"content" must be a string')
    }
    if (input.createOnly !== undefined && typeof input.createOnly !== 'boolean') {
      throw new GatewayInputError('"createOnly" must be a boolean when provided')
    }
    if (input.rawEol !== undefined && typeof input.rawEol !== 'boolean') {
      throw new GatewayInputError('"rawEol" must be a boolean when provided')
    }
    let expectedVersion: string | undefined
    if (input.expectedVersion !== undefined) {
      if (typeof input.expectedVersion !== 'string' || input.expectedVersion === '') {
        throw new GatewayInputError('"expectedVersion" must be a non-empty string')
      }
      expectedVersion = input.expectedVersion
    }
    const content = input.rawEol === true ? input.content : normalizeGatewayText(input.content)
    const intent: FsWriteIntent | undefined = input.createOnly === true
      ? { kind: 'createIfAbsent' }
      : expectedVersion === undefined
        ? undefined
        : { kind: 'replaceIfVersion', version: FsVersion(expectedVersion) }
    const outcome: FsWriteOutcome = await this.deps.fs.writeTextRemote(
      target.machineId,
      target.remotePath,
      content,
      intent,
      input.signal,
    )
    return {
      ok: true,
      path: target.remotePath,
      remote: target.remoteText,
      operation: outcome.operation,
      bytes: Buffer.byteLength(content, 'utf8'),
      lines: splitLines(content).length,
      version: String(outcome.version),
    }
  }

  /**
   * List one explicit remote directory: hidden entries filtered unless
   * requested, directories sorted before everything else, then by name.
   * @param input - target, optional relative path, hidden/limit knobs, and signal.
   * @returns the path, total (post-filter) count, truncation flag, and entries.
   */
  async listDir(input: GatewayListInput): Promise<GatewayListResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('list input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    if (input.showHidden !== undefined && typeof input.showHidden !== 'boolean') {
      throw new GatewayInputError('"showHidden" must be a boolean when provided')
    }
    const limit = input.limit ?? DEFAULT_FS_LIST_LIMIT
    if (
      typeof limit !== 'number'
      || !Number.isInteger(limit)
      || limit < 1
      || limit > MAX_FS_LIST_LIMIT
    ) {
      throw new GatewayInputError(`"limit" must be an integer from 1 to ${String(MAX_FS_LIST_LIMIT)}`)
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    const showHidden = input.showHidden === true
    const all = await this.deps.fs.listDirRemote(target.machineId, target.remotePath, input.signal)
    const visible = all.filter(entry => showHidden || !entry.name.startsWith('.'))
    const sorted = [...visible].sort((left, right) => {
      const leftDir = left.type === 'directory' ? 0 : 1
      const rightDir = right.type === 'directory' ? 0 : 1
      if (leftDir !== rightDir) return leftDir - rightDir
      if (left.name < right.name) return -1
      if (left.name > right.name) return 1
      return 0
    })
    const total = sorted.length
    const truncated = total > limit
    return {
      ok: true,
      path: target.remotePath,
      remote: target.remoteText,
      total,
      truncated,
      entries: sorted.slice(0, limit).map(entry => ({
        name: entry.name,
        type: entry.type,
        ...(entry.size !== undefined ? { size: entry.size } : {}),
        ...(entry.version !== undefined ? { version: String(entry.version) } : {}),
      })),
    }
  }

  /**
   * Search an explicit remote directory with ripgrep when available, else
   * grep. Exit code 1 is a normal empty result; malformed patterns are input
   * errors; other nonzero exits, timeouts, and aborts are operational errors.
   * @param input - target, pattern, glob/case/fixed knobs, cap, timeout, and signal.
   * @returns engine used, total parsed count, truncation flag, and matches.
   */
  async search(input: GatewaySearchInput): Promise<GatewaySearchResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('search input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    if (typeof input.pattern !== 'string' || input.pattern.length === 0) {
      throw new GatewayInputError('"pattern" must be a non-empty string')
    }
    if (input.glob !== undefined && (typeof input.glob !== 'string' || input.glob.length === 0)) {
      throw new GatewayInputError('"glob" must be a non-empty string when provided')
    }
    if (input.fixedStrings !== undefined && typeof input.fixedStrings !== 'boolean') {
      throw new GatewayInputError('"fixedStrings" must be a boolean when provided')
    }
    if (input.ignoreCase !== undefined && typeof input.ignoreCase !== 'boolean') {
      throw new GatewayInputError('"ignoreCase" must be a boolean when provided')
    }
    const maxResults = input.maxResults ?? DEFAULT_FS_SEARCH_MAX_RESULTS
    if (
      typeof maxResults !== 'number'
      || !Number.isInteger(maxResults)
      || maxResults < 1
      || maxResults > MAX_FS_SEARCH_MAX_RESULTS
    ) {
      throw new GatewayInputError(`"maxResults" must be an integer from 1 to ${String(MAX_FS_SEARCH_MAX_RESULTS)}`)
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_FS_SEARCH_TIMEOUT_MS
    if (
      typeof timeoutMs !== 'number'
      || !Number.isInteger(timeoutMs)
      || timeoutMs < MIN_FS_SEARCH_TIMEOUT_MS
      || timeoutMs > MAX_FS_SEARCH_TIMEOUT_MS
    ) {
      throw new GatewayInputError(
        `"timeoutMs" must be an integer from ${String(MIN_FS_SEARCH_TIMEOUT_MS)} to ${String(MAX_FS_SEARCH_TIMEOUT_MS)}`,
      )
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    const rgCommand = this.deps.world.config?.remoteRipgrep || 'rg'
    const script = buildSearchScript({
      rgCommand,
      pattern: input.pattern,
      glob: input.glob,
      fixedStrings: input.fixedStrings === true,
      ignoreCase: input.ignoreCase === true,
    })
    const spec: ShellExecSpec = {
      command: script,
      workdir: target.remotePath,
      timeoutMs,
      onExpiry: 'kill',
      stdoutMaxBytes: this.deps.world.config?.maxOutputChars ?? 200_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: target.remotePath },
    }
    const execution = await this.deps.shell.execute(
      spec,
      { machine: target.machine, remotePath: target.remotePath },
      'danger-full-access',
    )
    const result = await execution.result()
    if (result.timedOut === true) {
      throw new Error(`remote search timed out after ${String(timeoutMs)} ms`)
    }
    if (result.aborted === true || input.signal?.aborted === true) {
      throw new FsError('remote search aborted', 'FS_ABORTED')
    }
    const stdout = result.stdout.text
    const stderr = result.stderr.text
    const lines = stdout.split(/\r?\n/u)
    let marker: { engine: 'rg' | 'grep'; index: number } | undefined
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (lines[idx] === SEARCH_MARKER_RG) {
        marker = { engine: 'rg', index: idx }
        break
      }
      if (lines[idx] === SEARCH_MARKER_GREP) {
        marker = { engine: 'grep', index: idx }
        break
      }
    }
    const engine: 'rg' | 'grep' = marker?.engine ?? 'grep'
    if (result.exitCode === 1) {
      return { ok: true, engine, remote: target.remoteText, total: 0, truncated: false, matches: [] }
    }
    if (result.exitCode !== 0) {
      if (isInvalidSearchInputError(stderr) || isInvalidSearchInputError(stdout)) {
        throw new GatewayInputError(`invalid search input: ${stderr.trim() || stdout.trim()}`)
      }
      const detail = stderr.trim() || stdout.trim()
        || `remote search exited with code ${result.exitCode === null ? 'null' : String(result.exitCode)}`
      throw new Error(detail)
    }
    const matches: GatewaySearchMatch[] = []
    let totalParsed = 0
    for (let idx = (marker?.index ?? -1) + 1; idx < lines.length; idx += 1) {
      const line = lines[idx]!
      if (line === '') continue
      const match = parseSearchMatch(line, engine)
      if (!match) continue
      totalParsed += 1
      if (matches.length < maxResults) matches.push(match)
    }
    return {
      ok: true,
      engine,
      remote: target.remoteText,
      total: totalParsed,
      truncated: totalParsed > maxResults,
      matches,
    }
  }

  /**
   * Open an explicit remote file as a streaming binary download.
   * @param input - target, optional relative path, and signal.
   * @returns the path, remote text, byte stream, and optional size/version.
   */
  async downloadFile(input: GatewayDownloadInput): Promise<GatewayDownloadResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('download input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    if (target.remotePath === '/') {
      throw new GatewayInputError('cannot download the remote root "/" as a file')
    }
    const opened = await this.deps.fs.openReadStreamRemote(target.machineId, target.remotePath, input.signal)
    return {
      path: target.remotePath,
      remote: target.remoteText,
      stream: opened.stream,
      ...(opened.size === undefined ? {} : { size: opened.size }),
      ...(opened.version === undefined ? {} : { version: String(opened.version) }),
    }
  }

  /**
   * Stream bytes into an explicit remote file, optionally guarded by
   * `createOnly` or `expectedVersion` and controlled by `mkdirp`.
   * @param input - target, byte source, guards, parent behavior, and signal.
   * @returns operation, bytes written, and the produced version.
   */
  async uploadFile(input: GatewayUploadInput): Promise<GatewayUploadResult> {
    if (typeof input !== 'object' || input === null) {
      throw new GatewayInputError('upload input must be an object')
    }
    if (input.path !== undefined && typeof input.path !== 'string') {
      throw new GatewayInputError('"path" must be a string when provided')
    }
    if (input.createOnly !== undefined && typeof input.createOnly !== 'boolean') {
      throw new GatewayInputError('"createOnly" must be a boolean when provided')
    }
    if (input.mkdirp !== undefined && typeof input.mkdirp !== 'boolean') {
      throw new GatewayInputError('"mkdirp" must be a boolean when provided')
    }
    let expectedVersion: string | undefined
    if (input.expectedVersion !== undefined) {
      if (typeof input.expectedVersion !== 'string' || input.expectedVersion === '') {
        throw new GatewayInputError('"expectedVersion" must be a non-empty string')
      }
      expectedVersion = input.expectedVersion
    }
    const source = input.source as unknown
    if (
      source === null
      || (typeof source !== 'object' && typeof source !== 'function')
      || typeof (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] !== 'function'
    ) {
      throw new GatewayInputError('"source" must be an async iterable of byte chunks')
    }
    const relativePath = input.path === undefined ? undefined : input.path.trim()
    const target = this.resolveRemoteTarget(input.remote, relativePath)
    if (target.remotePath === '/') {
      throw new GatewayInputError('cannot upload the remote root "/" as a file')
    }
    const intent: FsWriteIntent | undefined = input.createOnly === true
      ? { kind: 'createIfAbsent' }
      : expectedVersion === undefined
        ? undefined
        : { kind: 'replaceIfVersion', version: FsVersion(expectedVersion) }
    const outcome = await this.deps.fs.writeBytesStreamRemote(
      target.machineId,
      target.remotePath,
      source as AsyncIterable<Uint8Array>,
      {
        ...(intent === undefined ? {} : { intent }),
        ...(input.mkdirp === undefined ? {} : { mkdirp: input.mkdirp }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    )
    return {
      ok: true,
      path: target.remotePath,
      remote: target.remoteText,
      operation: outcome.operation,
      bytes: outcome.bytes,
      version: String(outcome.version),
    }
  }
}
