/**
 * WSL support for Windows workspaces.
 *
 * The plugin's remote world treats WSL as neither a local shell nor an SSH
 * machine: it is a second execution world that happens to live on the same
 * box. Three facts drive this module:
 *
 * - `wsl.exe` must run from the HOST process. The Windows sandbox runs child
 *   processes at low integrity and the WSL service refuses them
 *   (`Wsl/E_ACCESSDENIED`), so a WSL command can never run inside the sandbox.
 *   The plugin therefore spawns `wsl.exe` itself, exactly like the SSH branch
 *   spawns through its own channel.
 * - The command must not pass through a shell above bash. `wsl.exe` writes its
 *   own diagnostics as UTF-16LE, PowerShell decodes native stderr with the
 *   console codepage and wraps it in `NativeCommandError`, and PowerShell's `>`
 *   writes UTF-16. Spawning `wsl.exe -e bash -c <script>` with `WSL_UTF8=1` and
 *   an in-script `cd` removes all of that at once; `-e` is what keeps WSL's own
 *   default shell out of the way, since `--` would hand it the script to
 *   re-parse (and therefore to expand).
 * - The environment is rebuilt rather than inherited: the managed `DSH_*`
 *   snapshot carried by the spec crosses with its drive-letter paths translated
 *   to the `/mnt` spelling, Windows-only facts stay behind, and no ambient
 *   `DSH_*` entry reaches the Linux command.
 *
 * The dialect signal comes from the `DSH_SHELL_TOOL` environment contributor
 * the plugin registers: the shell tool name travels to the executor inside the
 * resolved spec's managed `dshEnv` snapshot, so a `bash` call can be routed to
 * WSL while a `pwsh` call stays on PowerShell in the same session.
 * @module dsh-remote-development/wsl
 */

import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type {
  ShellExecution, ShellExecSpec, ShellProcessRead, ShellProcessStatus, ShellRunResult, ShellSandboxInfo,
} from '@deepseek-ai/dsh-shell'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { RetainedText } from './retained.ts'
import { shq } from './paths.ts'

/** Managed env fact naming the shell tool behind one execution (`bash` or `pwsh`). */
export const SHELL_TOOL_ENV_KEY = 'DSH_SHELL_TOOL'

/** Marker written by the cd guard so a failed `cd` is an infrastructure error. */
export const WSL_CD_FAIL_MARKER = '@@RDV_CD_FAIL@@'

/** Marker line reporting the Linux root PID, used for process-group kills. */
export const WSL_PID_MARKER = '@@RDV_PID:'

/**
 * Managed `DSH_*` facts that only name Windows-side locations: the asar archive
 * holding the installation and the Windows executable that runs it. Neither has
 * a Linux counterpart (`app.asar` is a file, not a directory), so a WSL command
 * receives no value for them.
 */
const DSH_ENV_WINDOWS_ONLY: readonly string[] = ['DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE']

/**
 * Managed `DSH_*` facts whose value is a drive-letter path. WSL reaches the same
 * directory through its `/mnt/<drive>` mount, so the value is translated rather
 * than dropped.
 */
const DSH_ENV_DRIVE_PATH: readonly string[] = ['DSH_HOME', 'DSH_PROFILE_DIR']

/** Timeout reason stamping the fused deadline; classification reads it back. */
const TIMEOUT_CODE = 'BASH_TIMEOUT'

/** Grace between the SIGTERM and the SIGKILL escalation, mirroring the remote branch. */
const KILL_ESCALATION_MS = 3_000

/** How long distro detection may take before WSL is treated as unavailable. */
const DETECT_TIMEOUT_MS = 5_000

/**
 * `wsl.exe` diagnostics that are not the command's output: the localhost-proxy
 * notice (printed once per invocation when the Windows side configures a
 * proxy) and the console-size warning a pipe-attached run can emit. They are
 * dropped from stderr so a successful command does not look like it warned.
 */
const WSL_NOISE_LINE = /^(?:wsl:\s*(?:检测到 localhost 代理配置|Detected localhost proxy configuration).*|your \d+x\d+ screen size is bogus\. expect trouble)$/i

/**
 * Line filter for one stream: forwards complete non-noise lines and flushes a
 * trailing partial line when the process settles.
 */
class NoiseFilter {
  private pending = ''
  private readonly sink: (text: string) => void

  /** @param sink - receives the text that survives filtering. */
  constructor(sink: (text: string) => void) {
    this.sink = sink
  }

  /** @param text - one decoded chunk. */
  push(text: string): void {
    this.pending += text
    let newline = this.pending.indexOf('\n')
    while (newline >= 0) {
      const line = this.pending.slice(0, newline + 1)
      this.pending = this.pending.slice(newline + 1)
      if (!WSL_NOISE_LINE.test(line.trim())) this.sink(line)
      newline = this.pending.indexOf('\n')
    }
  }

  /** Forward whatever is left once no more data can arrive. */
  flush(): void {
    if (this.pending.length === 0) return
    const line = this.pending
    this.pending = ''
    if (!WSL_NOISE_LINE.test(line.trim())) this.sink(line)
  }
}

/** What WSL looks like on this host, cached for the process lifetime. */
export interface WslDetection {
  readonly available: boolean
  readonly distros: readonly string[]
  readonly defaultDistro: string
  /** Why WSL is unavailable; empty when available. */
  readonly reason: string
}

/** The configuration one Windows workspace's WSL shell needs. */
export interface WslRuntime {
  readonly distro: string
  readonly detection: WslDetection
  /** Per-stream retention budget for a WSL command's output. */
  readonly maxChars: number
}

let cached: WslDetection | undefined

/**
 * Detect the WSL distributions on this host, caching the answer.
 * @returns the detection result; `available: false` carries a reason.
 */
export function detectWsl(): WslDetection {
  cached ??= detectWslUncached()
  return cached
}

/** Forget the cached detection (tests and settings changes). */
export function resetWslDetection(): void {
  cached = undefined
}

function unavailable(reason: string): WslDetection {
  return { available: false, distros: [], defaultDistro: '', reason }
}

function detectWslUncached(): WslDetection {
  if (process.platform !== 'win32') return unavailable('WSL is only available on a Windows host')
  let stdout: string
  try {
    const result = spawnSync('wsl.exe', ['-l', '-v'], {
      encoding: 'utf8',
      timeout: DETECT_TIMEOUT_MS,
      windowsHide: true,
      env: wslChildEnv(),
    })
    if (result.error !== undefined) return unavailable(`wsl.exe could not run: ${result.error.message}`)
    if (typeof result.status === 'number' && result.status !== 0) {
      return unavailable(`wsl.exe -l -v exited with ${result.status}: ${cleanWslText(String(result.stderr ?? ''))}`)
    }
    stdout = String(result.stdout ?? '')
  } catch (error) {
    return unavailable(`wsl.exe could not run: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = parseDistroTable(stdout)
  if (parsed.distros.length === 0) return unavailable('no WSL distribution is installed')
  return {
    available: true,
    distros: parsed.distros,
    defaultDistro: parsed.defaultDistro || parsed.distros[0]!,
    reason: '',
  }
}

/** Strip the UTF-16 NULs and a BOM a pre-`WSL_UTF8` build may leave in its text. */
export function cleanWslText(raw: string): string {
  return raw.replace(/\u0000/g, '').replace(/^\uFEFF/, '').trim()
}

/**
 * Parse `wsl.exe -l -v` output into distro names and the default one.
 * The NAME column may contain spaces, so the trailing STATE/VERSION columns
 * are separated by the table's two-space gap rather than by single spaces.
 * @param raw - the command's stdout.
 * @returns the distros and the starred default (empty when unmarked).
 */
export function parseDistroTable(raw: string): { distros: string[]; defaultDistro: string } {
  const text = cleanWslText(raw)
  const distros: string[] = []
  let defaultDistro = ''
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    // The header is localized on some builds; its column titles are the only
    // reliable signal that this line is not a distro row.
    if (/(^|\s)(NAME|STATE|VERSION|名称|状态|版本)(\s|$)/i.test(line)) continue
    const starred = /^\s*\*\s+/.test(line)
    const body = line.replace(/^\s*\*\s+/, '').trim()
    if (body.length === 0) continue
    const name = body.split(/\s{2,}/).filter(Boolean)[0]?.trim() ?? body
    if (name.length === 0) continue
    distros.push(name)
    if (starred) defaultDistro = name
  }
  return { distros, defaultDistro }
}

/**
 * Build the runtime for a Windows handler, or `undefined` when WSL must stay
 * off (disabled, non-Windows, or nothing installed).
 * @param enabled - the plugin's `wsl.enabled` switch.
 * @param distro - configured distro name; empty picks WSL's default.
 * @param maxChars - per-stream output retention.
 * @returns the runtime, or undefined when WSL is not usable here.
 */
export function createWslRuntime(enabled: boolean, distro: string, maxChars: number): WslRuntime | undefined {
  if (!enabled || process.platform !== 'win32') return undefined
  const detection = detectWsl()
  if (!detection.available) return undefined
  return { distro: distro.trim() || detection.defaultDistro, detection, maxChars }
}

/**
 * The slice of `ctx.shellEnv` the dialect fact is registered through.
 * Structural on purpose: the service belongs to `@deepseek-ai/dsh-shell-env`,
 * which every dsh-base composition mounts, but this plugin does not otherwise
 * depend on that package.
 */
export interface ShellEnvTarget {
  register(contributor: {
    name: string
    variables: Record<string, { description: string }>
    resolve: (execution: { name: string }) => Record<string, string>
  }): () => void
}

/**
 * Make the calling shell tool's name a managed `DSH_*` fact of every shell
 * execution. The shell seam carries no dialect, so the routing executor reads
 * this value out of the resolved spec's `dshEnv` to tell a `bash` call (WSL)
 * from a `pwsh` call (PowerShell).
 * @param shellEnv - the host's shell environment registry.
 */
export function registerShellToolFact(shellEnv: ShellEnvTarget): void {
  shellEnv.register({
    name: 'dsh-remote-development/shell-tool',
    variables: {
      [SHELL_TOOL_ENV_KEY]: { description: 'Shell tool that started this command (`bash` or `pwsh`).' },
    },
    resolve: execution => ({ [SHELL_TOOL_ENV_KEY]: execution.name }),
  })
}

/**
 * Map a Windows path onto the path WSL sees for it.
 * @param winPath - a Windows absolute path (`D:\x`, `D:/x`), a
 *   `\\wsl.localhost\<distro>\…` UNC path, or an already-Linux path.
 * @returns the Linux spelling, or null when the path has no WSL counterpart.
 */
export function toWslPath(winPath: string): string | null {
  const p = String(winPath ?? '')
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(p)
  if (drive !== null) {
    const rest = (drive[2] ?? '').replace(/\\/g, '/')
    const base = `/mnt/${drive[1]!.toLowerCase()}`
    return rest.length > 0 ? `${base}/${rest}` : base
  }
  if (p.startsWith('\\\\wsl.localhost\\') || p.startsWith('\\\\wsl$\\')) {
    const parts = p.replace(/^\\\\wsl(?:\.localhost|\$)\\/, '').split('\\').filter(Boolean)
    const rest = parts.slice(1).join('/')
    return rest.length > 0 ? `/${rest}` : '/'
  }
  if (p.startsWith('/')) return p
  return null
}

/**
 * Map a WSL path back onto the Windows path that addresses the same file.
 * Only drvfs mounts (`/mnt/<letter>/…`) have one; Linux-only paths do not.
 * @param posixPath - a Linux absolute path.
 * @returns the Windows path, or null when no drive backs it.
 */
export function toWindowsPath(posixPath: string): string | null {
  const m = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(String(posixPath ?? ''))
  if (m === null) return null
  const drive = m[1]!.toUpperCase()
  const rest = (m[2] ?? '').replace(/\//g, '\\')
  return rest.length > 0 ? `${drive}:\\${rest}` : `${drive}:\\`
}

/**
 * Build the environment one WSL command exports, from the resolved spec's
 * ordinary entries and its managed `DSH_*` snapshot.
 *
 * The snapshot describes a hybrid host, so it is classified instead of copied:
 * identity and configuration facts (`DSH_SHELL`, `DSH_SESSION_ID`,
 * `DSH_SHELL_TOOL`, `DSH_WEB_URL`, `DSH_PROFILE`, and any future path-free
 * key) travel verbatim, drive-letter facts are rewritten to their `/mnt` path,
 * and Windows-only facts are omitted. Ordinary entries pass through untouched:
 * they belong to the caller, which may want the Windows spelling for a Windows
 * tool it invokes through WSL interop.
 * @param spec - the resolved execution spec.
 * @returns the entries to export, or undefined when there are none.
 */
export function wslEnvironment(spec: ShellExecSpec): Record<string, string> | undefined {
  const env: Record<string, string> = { ...spec.env }
  for (const [key, value] of Object.entries(spec.dshEnv ?? {})) {
    if (DSH_ENV_WINDOWS_ONLY.includes(key)) continue
    if (DSH_ENV_DRIVE_PATH.includes(key)) {
      const linux = toWslPath(value)
      if (linux !== null) env[key] = linux
      continue
    }
    env[key] = value
  }
  return Object.keys(env).length === 0 ? undefined : env
}

/**
 * The Windows-side environment for spawning `wsl.exe`: `WSL_UTF8=1` makes WSL's
 * own diagnostics UTF-8, and no inherited `DSH_*` entry survives, so a stale
 * session fact cannot reach the Linux command through `WSLENV`.
 * @param base - the environment to start from (defaults to the host process).
 * @returns the environment for the child.
 */
export function wslChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith('DSH_')) continue
    env[key] = value
  }
  env.WSL_UTF8 = '1'
  return env
}

/**
 * Compose the bash script one `wsl.exe` invocation runs: cd guard, PID marker,
 * environment exports, then the model's command. Everything is quoted for the
 * single shell that finally parses it, so no layer above can mangle it.
 * @param workdir - the Linux working directory.
 * @param command - the model's bash command, unmodified.
 * @param env - the entries to export (see {@link wslEnvironment}).
 * @param pidMarker - prefix of the PID line (overridable for tests).
 * @returns the script text.
 */
export function composeWslScript(
  workdir: string,
  command: string,
  env: Record<string, string> | undefined,
  pidMarker: string = WSL_PID_MARKER,
): string {
  const lines = [
    `cd ${shq(workdir)} || { printf '%s\\n' ${shq(WSL_CD_FAIL_MARKER)} >&2; exit 125; }`,
    `printf '${pidMarker}%s\\n' "$$"`,
  ]
  if (env !== undefined) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
      lines.push(`export ${key}=${shq(value)}`)
    }
  }
  lines.push(command)
  return lines.join('\n') + '\n'
}

/**
 * Refusal raised when a `bash` call reaches WSL while the session is confined:
 * the sandbox cannot run `wsl.exe`, and the plugin will not silently drop the
 * confinement to make the call succeed.
 */
export class WslNeedsFullAccessError extends Error {
  constructor() {
    super(
      'bash runs inside WSL, and WSL cannot run inside the Windows sandbox: wsl.exe is refused when started at low integrity. '
      + 'Switch this session to danger-full-access to use WSL (WSL is a separate execution world and its commands are not confined to the workspace), '
      + 'or run Windows commands through the pwsh tool.',
    )
    this.name = 'WslNeedsFullAccessError'
  }
}

/** Refusal raised when the workspace has no WSL path (a UNC share, for example). */
export class WslPathUnmappableError extends Error {
  /**
   * @param path - the workspace path that could not be mapped.
   */
  constructor(path: string) {
    super(
      `the workspace path ${path} cannot be mapped into WSL: only drive-letter workspaces (D:\\…) and already-Linux paths have a /mnt/<drive> counterpart. `
      + 'Use the pwsh tool for this workspace, or open it on a drive WSL mounts.',
    )
    this.name = 'WslPathUnmappableError'
  }
}

/** Everything one WSL execution needs to start and report itself. */
export interface WslExecutionOptions {
  /** Target distro (empty = WSL's default). */
  readonly distro: string
  /** The composed bash script. */
  readonly script: string
  /** The resolved shell spec (deadline policy, stdin, environment, signal). */
  readonly spec: ShellExecSpec
  /** Retained characters per stream. */
  readonly maxChars: number
  /** Sandbox mode reported as this run's fact (defaults to danger-full-access). */
  readonly sandboxMode?: SandboxMode
  /** Called once when the execution settles, with the exit code (or null). */
  readonly onSettled?: (exitCode: number | null) => void
  /** Test seam: replaces the real `wsl.exe` spawn. */
  readonly spawnProcess?: (args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess
  /** Test seam: replaces the out-of-band process-group kill. */
  readonly killProcess?: (pid: number, signal: 'TERM' | 'KILL') => void
}

/**
 * One command inside WSL. Spawns `wsl.exe -e` with an argv vector, so neither
 * WSL's default shell nor PowerShell parses the script ahead of bash; both
 * streams are decoded as UTF-8, and the shell-handle surface is the usual one:
 * incremental reads, a foreground projection, and a process-group kill through
 * a second `wsl.exe -e` invocation.
 */
export class WslExecution implements ShellExecution {
  status: ShellProcessStatus = 'running'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  readonly done: Promise<void>
  readonly observed: { stdout: SubprocessOutputReader; stderr: SubprocessOutputReader }
  readonly sandbox: ShellSandboxInfo

  private readonly options: WslExecutionOptions
  private readonly stdout: RetainedText
  private readonly stderr: RetainedText
  private readonly stderrFilter: NoiseFilter
  private readonly deadlineSignal: AbortSignal
  private readonly disarmDeadline: () => void
  private readonly onAbort: () => void
  private readonly child: ChildProcess | undefined
  private spawnFailure: unknown
  private stdoutCursor = 0
  private stderrCursor = 0
  private remotePid: number | null = null
  private pendingMarker = ''
  private markerParsed = false
  private killed = false
  private settled = false
  private cdFailure: string | undefined
  private resultPromise: Promise<ShellRunResult> | undefined
  private resolveDone!: () => void

  /** @param options - target distro, composed script, spec, and budget. */
  constructor(options: WslExecutionOptions) {
    this.options = options
    this.stdout = new RetainedText(options.maxChars)
    this.stderr = new RetainedText(options.maxChars)
    this.stderrFilter = new NoiseFilter(text => this.stderr.append(text))
    this.sandbox = { mode: options.sandboxMode ?? 'danger-full-access', denied: false }
    this.observed = {
      stdout: { readFrom: from => this.stdout.readFrom(from) },
      stderr: { readFrom: from => this.stderr.readFrom(from) },
    }
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve
    })
    // `'kill'` fuses the caller's cancellation with the executor's own timeout
    // into one first-cause signal; `'none'` forwards cancellation only.
    const armed = options.spec.onExpiry === 'kill'
      ? deadline(options.spec.signal, options.spec.timeoutMs, TIMEOUT_CODE)
      : undefined
    this.deadlineSignal = armed?.signal ?? options.spec.signal ?? new AbortController().signal
    this.disarmDeadline = armed === undefined ? () => {} : () => { armed[Symbol.dispose]() }
    this.onAbort = (): void => { this.kill() }
    this.deadlineSignal.addEventListener('abort', this.onAbort, { once: true })

    if (this.deadlineSignal.aborted) {
      this.settle(null, undefined, true)
      this.child = undefined
      this.spawnFailure = undefined
      return
    }
    try {
      this.child = this.spawn()
    } catch (error) {
      this.child = undefined
      this.spawnFailure = error
      this.stderr.append(`\n[wsl spawn failed] ${error instanceof Error ? error.message : String(error)}\n`)
      this.settle(null, undefined, true)
    }
  }

  private spawn(): ChildProcess {
    // `-e` runs the argv vector without WSL's default shell. With `--` that
    // shell re-parses the script first, expanding `$DSH_*` and any variable the
    // command assigns before bash ever sees them.
    const args = [...(this.options.distro ? ['-d', this.options.distro] : []), '-e', 'bash', '-c', this.options.script]
    const env = wslChildEnv()
    const child = this.options.spawnProcess !== undefined
      ? this.options.spawnProcess(args, env)
      : spawn('wsl.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env })
    child.stdout?.on('data', (chunk: Buffer) => { this.ingestStdout(decodeWslText(chunk)) })
    child.stderr?.on('data', (chunk: Buffer) => { this.stderrFilter.push(decodeWslText(chunk)) })
    child.on('error', (error: Error) => {
      this.spawnFailure ??= error
      this.stderr.append(`\n[wsl spawn failed] ${error.message}\n`)
      this.settle(null, undefined, true)
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.settle(code, signal ?? undefined)
    })
    if (this.options.spec.stdin !== undefined) child.stdin?.write(this.options.spec.stdin, 'utf8')
    try {
      child.stdin?.end()
    } catch {
      // stdin was already closed by the other side; the command still runs.
    }
    return child
  }

  /**
   * Ingest stdout, parsing the leading PID marker once so kill() can target the
   * Linux process group. The marker is the script's first line, so that line is
   * consumed rather than shown.
   */
  private ingestStdout(text: string): void {
    this.pendingMarker += text
    if (!this.markerParsed) {
      const newline = this.pendingMarker.indexOf('\n')
      if (newline >= 0) {
        const first = this.pendingMarker.slice(0, newline)
        this.pendingMarker = this.pendingMarker.slice(newline + 1)
        const at = first.indexOf(WSL_PID_MARKER)
        if (at >= 0) {
          const pid = Number.parseInt(first.slice(at + WSL_PID_MARKER.length), 10)
          if (Number.isFinite(pid)) this.remotePid = pid
        }
        this.markerParsed = true
      }
    }
    if (this.pendingMarker.length === 0) return
    this.stdout.append(this.pendingMarker)
    this.pendingMarker = ''
  }

  private settle(code: number | null, signal: NodeJS.Signals | undefined, killed = false): void {
    if (this.settled) return
    this.settled = true
    this.disarmDeadline()
    this.deadlineSignal.removeEventListener('abort', this.onAbort)
    this.exitCode = code
    this.signal = signal ?? null
    this.status = killed || this.killed || this.signal !== null ? 'killed' : 'completed'
    this.stderrFilter.flush()
    if (this.exitCode === 125 && this.stderr.collected().text.includes(WSL_CD_FAIL_MARKER)) {
      this.cdFailure = `cannot use WSL working directory ${this.options.spec.workdir}: `
        + this.stderr.collected().text.replace(WSL_CD_FAIL_MARKER, '').trim()
    }
    this.options.onSettled?.(this.exitCode)
    this.resolveDone()
  }

  readOutput(): ShellProcessRead {
    const out = this.stdout.readFrom(this.stdoutCursor)
    const err = this.stderr.readFrom(this.stderrCursor)
    this.stdoutCursor = out.nextOffset
    this.stderrCursor = err.nextOffset
    const separator = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : ''
    return {
      delta: out.text + (err.text.length > 0 ? `${separator}[stderr]\n${err.text}` : ''),
      lossy: out.lossy || err.lossy,
    }
  }

  kill(): boolean {
    if (this.status !== 'running') return false
    this.killed = true
    this.signalRemote('TERM')
    const escalate = setTimeout(() => {
      if (this.status === 'running') this.signalRemote('KILL')
    }, KILL_ESCALATION_MS)
    escalate.unref()
    return true
  }

  private signalRemote(scope: 'TERM' | 'KILL'): void {
    const pid = this.remotePid
    if (pid === null) {
      this.child?.kill()
      return
    }
    if (this.options.killProcess !== undefined) {
      this.options.killProcess(pid, scope)
      return
    }
    // wsl.exe starts the script in its own session, so the negative PID
    // reaches the whole process group; the plain PID is the fallback.
    const script = `kill -${scope} -- -${pid} 2>/dev/null || kill -${scope} ${pid} 2>/dev/null || true`
    const child = spawn('wsl.exe', [...(this.options.distro ? ['-d', this.options.distro] : []), '-e', 'bash', '-c', script], {
      windowsHide: true,
      stdio: 'ignore',
      env: wslChildEnv(),
    })
    child.on('error', () => { /* best effort: the channel close still tears the child down */ })
  }

  result(): Promise<ShellRunResult> {
    this.resultPromise ??= this.done.then(() => {
      if (this.spawnFailure !== undefined) throw this.spawnFailure
      if (this.cdFailure !== undefined) throw new Error(this.cdFailure)
      const timedOut = timeoutOf(this.deadlineSignal, TIMEOUT_CODE) !== undefined
      return {
        exitCode: this.exitCode,
        signal: this.signal,
        timedOut,
        aborted: !timedOut && this.deadlineSignal.aborted,
        timeoutMs: this.options.spec.timeoutMs,
        stdout: this.stdout.collected(),
        stderr: this.stderr.collected(),
        sandbox: this.sandbox,
      }
    })
    return this.resultPromise
  }
}

/**
 * Decode one stream chunk from WSL. Linux programs emit UTF-8; `wsl.exe`'s own
 * diagnostics are UTF-16LE unless `WSL_UTF8=1` is honoured, so a chunk whose
 * odd bytes are NUL is decoded the other way instead of surfacing as mojibake.
 * @param chunk - raw bytes from the child.
 * @returns the decoded text.
 */
export function decodeWslText(chunk: Buffer): string {
  if (chunk.length >= 4 && chunk[1] === 0 && chunk[3] === 0 && chunk[0] !== 0) {
    return chunk.toString('utf16le')
  }
  return chunk.toString('utf8')
}
