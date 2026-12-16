/**
 * The routing `ctx.subprocess` provider: extends the local runtime with a
 * remote branch for spawn requests whose cwd sits under an anchor directory.
 * Remote argv runs over the SSH exec channel as a quoted command line (the
 * seam's "argv is never shell-interpreted" is preserved by quoting every
 * element) behind a cd guard into the mapped remote path — the spawn's cwd
 * travels as the remote working directory, not merely as a routing decision.
 * The spawn's stdin dispositions travel faithfully too: `ignore` becomes a
 * `/dev/null` redirect because a channel's stdin is a pipe, and programs that
 * branch on pipe-ness (ripgrep with no search path) would silently change
 * behavior at EOF. The packaged ripgrep is re-pointed at the remote `rg` so
 * the grep and glob tools keep parsing identical output. Routing keys on the
 * workdir alone — the host platform only matters for the local fallback,
 * which is the inherited runtime.
 *
 * Remote terminal sessions are refused with a clear model-facing error in v1:
 * SSH cannot provide the foreground-process-group facts the terminal contract
 * requires, and a silently degraded terminal would be worse than an honest
 * refusal.
 * @module dsh-remote-development/subprocess-router
 */

import { Context } from '@deepseek-ai/cordis'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import type { Duplex, Readable, Writable } from 'node:stream'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputRead,
  SubprocessOutputReader,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import type { ClientChannel } from 'ssh2'
import { RemoteWorld } from './world.ts'
import type { MachineRef } from './world.ts'
import { unconfiguredMachineMessage } from './world.ts'
import { argvToRemoteCommand, shq } from './paths.ts'
import { isWslMachine } from './registry.ts'
import { WSL_PID_MARKER, wslChildEnv } from './wsl.ts'

/** Tail-keeping byte buffer with whole-stream offset reads. */
class CollectBuffer {
  private bytes: Uint8Array = new Uint8Array(0)
  private dropped = 0
  private received = 0

  /**
   * @param maxBytes - in-memory cap; overflow keeps the tail.
   */
  constructor(readonly maxBytes: number) {}

  /** Append bytes, discarding the head beyond the cap. */
  push(chunk: Uint8Array): void {
    this.received += chunk.length
    const merged = new Uint8Array(this.bytes.length + chunk.length)
    merged.set(this.bytes, 0)
    merged.set(chunk, this.bytes.length)
    if (this.maxBytes > 0 && merged.length > this.maxBytes) {
      const cut = merged.length - this.maxBytes
      this.dropped += cut
      this.bytes = merged.slice(cut)
      return
    }
    this.bytes = merged
  }

  /** Total bytes ever received. */
  get total(): number {
    return this.received
  }

  /**
   * Offset-based, non-consuming read.
   * @param fromByte - whole-stream offset to resume from.
   * @returns the delta read.
   */
  readFrom(fromByte: number): SubprocessOutputRead {
    if (fromByte < this.dropped) {
      return { text: new TextDecoder().decode(this.bytes), nextOffset: this.received, lossy: true }
    }
    const start = Math.min(Math.max(fromByte, 0), this.received) - this.dropped
    return {
      text: new TextDecoder().decode(this.bytes.slice(Math.max(start, 0))),
      nextOffset: Math.max(fromByte, this.received),
      lossy: false,
    }
  }
}

/** Build an offset-based reader view over one buffer. */
function readerOf(buffer: CollectBuffer): SubprocessOutputReader {
  return { readFrom: (fromByte: number) => buffer.readFrom(fromByte) }
}

/** Opened-channel state (absent until the SSH exec channel exists). */
interface ChannelState {
  channel: ClientChannel
  stdoutBuffer: CollectBuffer | undefined
  stderrBuffer: CollectBuffer | undefined
  stdinPipe: boolean
  stdoutPipe: boolean
}

/**
 * One remote managed process over an SSH exec channel. The channel IS the
 * process lifetime: `done` settles at channel close with the remote exit
 * facts and rejects only when the channel cannot be opened (a spawn-level
 * failure). Remote PIDs are not observable over SSH, so `pid` is -1.
 */
class RemoteSpawnHandle implements SubprocessHandle {
  readonly pid = -1
  readonly done: Promise<SubprocessOutcome>
  private state: ChannelState | null = null
  private terminated = false
  private readonly spec: SubprocessSpawnSpec

  /**
   * Start the remote process for one spec. The SSH round trip begins
   * immediately; `spawn()` returns this handle synchronously.
   * @param world - remote world (pool access).
   * @param machine - target machine.
   * @param remotePath - the mapped remote cwd the spec's local cwd stands for.
   * @param spec - fully-specified spawn request.
   */
  constructor(world: RemoteWorld, machine: MachineRef, remotePath: string, spec: SubprocessSpawnSpec) {
    this.spec = spec
    let resolveDone: (outcome: SubprocessOutcome) => void
    let rejectDone: (err: Error) => void
    this.done = new Promise<SubprocessOutcome>((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })
    if (spec.signal) {
      if (spec.signal.aborted) this.terminate()
      else spec.signal.addEventListener('abort', () => this.terminate(), { once: true })
    }
    void this.open(world, machine, remotePath, resolveDone!, rejectDone!)
  }

  private async open(
    world: RemoteWorld,
    machine: MachineRef,
    remotePath: string,
    resolveDone: (outcome: SubprocessOutcome) => void,
    rejectDone: (err: Error) => void,
  ): Promise<void> {
    try {
      const pool = world.poolFor(machine)
      const client = await pool.connect()
      const remoteArgv = rewriteRipgrep(this.spec.argv, world.config.remoteRipgrep)
      const command = buildRemoteCommand(remoteArgv, this.spec.env)
      // The exec channel hands the string to the remote login shell, so the
      // cd guard is shell syntax by necessity; every argv element stays
      // quoted, preserving the seam's "argv is never shell-interpreted"
      // fact. A refused cwd fails loud with a self-descriptive stderr line
      // and exit 125 — the tool layer classifies it, no marker needed.
      // The local seam's stdin 'ignore' hands the child /dev/null — a
      // character device, not a pipe — while a channel's stdin is a pipe,
      // and a program that branches on pipe-ness (ripgrep with no path
      // reads stdin instead of searching the directory) would silently
      // change behavior at EOF. The redirect keeps the translation faithful.
      const stdinRedirect = this.spec.stdio.stdin === 'ignore' ? ' < /dev/null' : ''
      const guarded = `cd ${shq(remotePath)} || { echo ${shq(`cannot use remote working directory ${remotePath}`)} >&2; exit 125; }\n${command}${stdinRedirect}`
      await new Promise<void>((resolve, reject) => {
        client.exec(guarded, {}, (err, channel) => {
          if (err) {
            reject(new Error(`remote spawn failed: ${err.message}`))
            return
          }
          this.attach(channel, resolveDone)
          resolve()
        })
      })
    } catch (err) {
      rejectDone(err as Error)
    }
  }

  private attach(channel: ClientChannel, resolveDone: (outcome: SubprocessOutcome) => void): void {
    const spec = this.spec
    const state: ChannelState = {
      channel,
      stdoutBuffer: spec.stdio.stdout !== 'pipe' && spec.stdio.stdout !== 'inherit'
        ? new CollectBuffer(spec.stdio.stdout.maxBytes)
        : undefined,
      stderrBuffer: spec.stdio.stderr !== 'pipe' && spec.stdio.stderr !== 'inherit'
        ? new CollectBuffer(spec.stdio.stderr.maxBytes)
        : undefined,
      stdinPipe: spec.stdio.stdin === 'pipe',
      stdoutPipe: spec.stdio.stdout === 'pipe',
    }
    this.state = state
    if (state.stdoutBuffer) {
      channel.on('data', (d: Buffer) => state.stdoutBuffer?.push(new Uint8Array(d)))
    }
    if (state.stderrBuffer) {
      channel.stderr?.on('data', (d: Buffer) => state.stderrBuffer?.push(new Uint8Array(d)))
    }
    if (spec.stdio.stderr === 'inherit') {
      channel.stderr?.on('data', (d: Buffer) => process.stderr.write(d))
    }
    if (spec.stdio.stdin === 'ignore') {
      try { channel.end() } catch { /* stdin already closed */ }
    } else if (spec.stdio.stdin !== 'pipe') {
      channel.write(spec.stdio.stdin.data, 'utf8')
      try { channel.end() } catch { /* stdin already closed */ }
    }
    channel.on('close', (code: number | undefined, sig: string | undefined) => {
      resolveDone({
        exitCode: typeof code === 'number' ? code : null,
        signal: (sig as SubprocessOutcome['signal']) ?? null,
      })
    })
    channel.on('error', () => {
      // A transport error after open settles as a signal death, not a spawn
      // failure — the command ran.
      resolveDone({ exitCode: null, signal: null })
    })
    if (this.terminated) this.terminate()
  }

  get stdin(): ClientChannel | undefined {
    return this.state?.stdinPipe ? this.state.channel : undefined
  }

  get stdout(): ClientChannel | undefined {
    return this.state?.stdoutPipe ? this.state.channel : undefined
  }

  get stderr(): undefined {
    // Remote stderr pipes are not exposed: the collect mode covers every
    // remote consumer (search tools), and protocol framing stays local-only.
    return undefined
  }

  get collected(): { stdout?: SubprocessOutputReader; stderr?: SubprocessOutputReader } {
    const state = this.state
    if (!state) return {}
    return {
      ...state.stdoutBuffer ? { stdout: readerOf(state.stdoutBuffer) } : {},
      ...state.stderrBuffer ? { stderr: readerOf(state.stderrBuffer) } : {},
    }
  }

  get control(): undefined {
    // No caller-owned byte channel crosses the SSH exec channel: the collect
    // mode covers every remote consumer, and protocol framing stays local-only.
    return undefined
  }

  terminate(): void {
    this.terminated = true
    const state = this.state
    if (!state) return
    try {
      state.channel.signal('SIGTERM')
    } catch { /* server without signal support */ }
    setTimeout(() => {
      try { state.channel.close() } catch { /* already closed */ }
    }, 500).unref()
  }

  async waitForExit(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false
    return Promise.race([
      this.done.then(() => true),
      ...signal
        ? [new Promise<false>((resolve) => {
            const onAbort = (): void => resolve(false)
            signal.addEventListener('abort', onAbort, { once: true })
          })]
        : [],
    ])
  }
}

/** Test seams for the WSL subprocess branch. */
export interface WslSpawnHooks {
  /** Replaces the real `wsl.exe` spawn. */
  spawnProcess?: (args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess
  /** Replaces the out-of-band Linux process-group kill. */
  killProcess?: (pid: number, signal: 'TERM' | 'KILL') => void
}

/**
 * One WSL-managed process. The argv runs through `wsl.exe -e bash -c` behind
 * the same cd guard as the SSH branch; stdout/stderr use {@link CollectBuffer}
 * for the collected dispositions, and the script's leading PID marker lets
 * `terminate()` kill the whole Linux process group.
 */
export class WslSpawnHandle implements SubprocessHandle {
  readonly pid = -1
  readonly done: Promise<SubprocessOutcome>
  private readonly spec: SubprocessSpawnSpec
  private readonly distro: string
  private readonly hooks: WslSpawnHooks
  private child: ChildProcess | undefined
  private stdoutBuffer: CollectBuffer | undefined
  private stderrBuffer: CollectBuffer | undefined
  private stdoutStream: PassThrough | undefined
  private remotePid: number | null = null
  private settled = false
  private terminated = false
  private markerDone = false
  private markerPending: Buffer = Buffer.alloc(0)
  private readonly resolveDone: (outcome: SubprocessOutcome) => void
  private readonly rejectDone: (err: Error) => void

  /**
   * Start the WSL process for one spec.
   * @param world - remote world (config access).
   * @param machine - target WSL machine ref.
   * @param remotePath - the mapped Linux cwd.
   * @param spec - fully-specified spawn request.
   * @param hooks - optional test seams.
   */
  constructor(
    world: RemoteWorld,
    machine: MachineRef,
    remotePath: string,
    spec: SubprocessSpawnSpec,
    hooks: WslSpawnHooks = {},
  ) {
    this.spec = spec
    this.distro = machine.machine.distro ?? ''
    this.hooks = hooks
    let resolveDone!: (outcome: SubprocessOutcome) => void
    let rejectDone!: (err: Error) => void
    this.done = new Promise<SubprocessOutcome>((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })
    this.resolveDone = resolveDone
    this.rejectDone = rejectDone
    if (spec.signal) {
      if (spec.signal.aborted) this.terminate()
      else spec.signal.addEventListener('abort', () => this.terminate(), { once: true })
    }
    try {
      this.start(world, remotePath)
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private start(world: RemoteWorld, remotePath: string): void {
    const spec = this.spec
    const remoteArgv = rewriteRipgrep(spec.argv, world.config.remoteRipgrep)
    const command = buildRemoteCommand(remoteArgv, spec.env)
    const stdinRedirect = spec.stdio.stdin === 'ignore' ? ' < /dev/null' : ''
    const guarded = `cd ${shq(remotePath)} || { echo ${shq(`cannot use remote working directory ${remotePath}`)} >&2; exit 125; }\n`
      + `printf '${WSL_PID_MARKER}%s\\n' "$$"\n`
      + `${command}${stdinRedirect}`
    const args = [...(this.distro ? ['-d', this.distro] : []), '-e', 'bash', '-c', guarded]
    const env = wslChildEnv()
    const child = this.hooks.spawnProcess !== undefined
      ? this.hooks.spawnProcess(args, env)
      : spawn('wsl.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env })
    this.child = child
    this.attach(child)
  }

  private attach(child: ChildProcess): void {
    const spec = this.spec
    const stdoutMode = spec.stdio.stdout
    const stderrMode = spec.stdio.stderr
    this.stdoutBuffer = typeof stdoutMode === 'object' ? new CollectBuffer(stdoutMode.maxBytes) : undefined
    this.stderrBuffer = typeof stderrMode === 'object' ? new CollectBuffer(stderrMode.maxBytes) : undefined
    if (stdoutMode === 'pipe') this.stdoutStream = new PassThrough()
    child.stdout?.on('data', (chunk: Buffer) => { this.ingestStdout(chunk) })
    if (stderrMode !== 'pipe') {
      child.stderr?.on('data', (chunk: Buffer) => {
        if (this.stderrBuffer) this.stderrBuffer.push(new Uint8Array(chunk))
        else if (stderrMode === 'inherit') process.stderr.write(chunk)
      })
    }
    if (spec.stdio.stdin === 'ignore') {
      try { child.stdin?.end() } catch { /* stdin already closed */ }
    } else if (spec.stdio.stdin !== 'pipe') {
      try {
        child.stdin?.write(spec.stdio.stdin.data, 'utf8')
        child.stdin?.end()
      } catch { /* stdin already closed */ }
    }
    child.on('error', (err: Error) => { this.fail(err) })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.finish({ exitCode: typeof code === 'number' ? code : null, signal: signal ?? null })
    })
    if (this.terminated) this.signalProcess('TERM')
  }

  private ingestStdout(chunk: Buffer): void {
    if (this.markerDone) {
      this.deliverStdout(chunk)
      return
    }
    this.markerPending = this.markerPending.length === 0 ? chunk : Buffer.concat([this.markerPending, chunk])
    const newline = this.markerPending.indexOf(0x0a)
    if (newline < 0) return
    const line = this.markerPending.subarray(0, newline).toString('utf8')
    const rest = this.markerPending.subarray(newline + 1)
    this.markerPending = Buffer.alloc(0)
    const at = line.indexOf(WSL_PID_MARKER)
    if (at >= 0) {
      const pid = Number.parseInt(line.slice(at + WSL_PID_MARKER.length), 10)
      if (Number.isFinite(pid)) {
        this.remotePid = pid
        if (this.terminated) this.signalProcess('TERM')
      }
    }
    this.markerDone = true
    if (rest.length > 0) this.deliverStdout(rest)
  }

  private deliverStdout(data: Buffer): void {
    if (this.stdoutBuffer) this.stdoutBuffer.push(new Uint8Array(data))
    else if (this.spec.stdio.stdout === 'inherit') process.stdout.write(data)
    else this.stdoutStream?.write(data)
  }

  private finish(outcome: SubprocessOutcome): void {
    if (this.settled) return
    this.settled = true
    this.resolveDone(outcome)
  }

  private fail(err: Error): void {
    if (this.settled) return
    this.settled = true
    this.rejectDone(err)
  }

  get stdin(): Writable | undefined {
    if (this.spec.stdio.stdin !== 'pipe') return undefined
    return this.child?.stdin ?? undefined
  }

  get stdout(): Readable | undefined {
    if (this.spec.stdio.stdout !== 'pipe') return undefined
    return this.stdoutStream
  }

  get stderr(): Readable | undefined {
    if (this.spec.stdio.stderr !== 'pipe') return undefined
    return this.child?.stderr ?? undefined
  }

  get collected(): { stdout?: SubprocessOutputReader; stderr?: SubprocessOutputReader } {
    return {
      ...this.stdoutBuffer ? { stdout: readerOf(this.stdoutBuffer) } : {},
      ...this.stderrBuffer ? { stderr: readerOf(this.stderrBuffer) } : {},
    }
  }

  get control(): Duplex | undefined {
    return undefined
  }

  terminate(): void {
    if (this.terminated || this.settled) return
    this.terminated = true
    this.signalProcess('TERM')
    const grace = Math.min(Math.max(this.spec.graceMs, 0), 3_000)
    const escalate = setTimeout(() => {
      if (!this.settled) this.signalProcess('KILL')
    }, grace)
    escalate.unref()
  }

  private signalProcess(scope: 'TERM' | 'KILL'): void {
    const pid = this.remotePid
    if (pid !== null) {
      if (this.hooks.killProcess !== undefined) {
        this.hooks.killProcess(pid, scope)
        return
      }
      const script = `kill -${scope} -- -${pid} 2>/dev/null || kill -${scope} ${pid} 2>/dev/null || true`
      const args = [...(this.distro ? ['-d', this.distro] : []), '-e', 'bash', '-c', script]
      const killer = spawn('wsl.exe', args, { windowsHide: true, stdio: 'ignore', env: wslChildEnv() })
      killer.on('error', () => { /* best effort: channel close still tears down */ })
      return
    }
    try {
      if (scope === 'KILL') this.child?.kill('SIGKILL')
      else this.child?.kill()
    } catch { /* already exited */ }
  }

  async waitForExit(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false
    return Promise.race([
      this.done.then(() => true),
      ...signal
        ? [new Promise<false>((resolve) => {
            const onAbort = (): void => resolve(false)
            signal.addEventListener('abort', onAbort, { once: true })
          })]
        : [],
    ])
  }
}

/**
 * Re-point the packaged ripgrep binary at the remote `rg` command.
 * @param argv - the local argv vector.
 * @param remoteRipgrep - the remote ripgrep command name.
 * @returns the argv with argv[0] rewritten when it is the packaged rg.
 */
function rewriteRipgrep(argv: readonly string[], remoteRipgrep: string): string[] {
  const first = argv[0] ?? ''
  const rest = argv.slice(1)
  const base = first.replace(/\\/g, '/').split('/').pop() ?? ''
  if (base === 'rg' || base === 'rg.exe') return [remoteRipgrep, ...rest]
  return [first, ...rest]
}

/** Compose the remote command line: optional env prefix, then the quoted argv. */
function buildRemoteCommand(argv: readonly string[], env: NodeJS.ProcessEnv | undefined): string {
  if (env) {
    const parts: string[] = []
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue
      parts.push(`${key}=${shq(value)}`)
    }
    if (parts.length > 0) return `env ${parts.join(' ')} ${argvToRemoteCommand(argv)}`
  }
  return argvToRemoteCommand(argv)
}

/**
 * The routing subprocess runtime. Construction registers `ctx.subprocess`;
 * the workdir classification alone decides between the remote branch and the
 * inherited local runtime, so routing behavior is identical on every host
 * platform.
 */
export class RoutingSubprocessRuntime extends LocalSubprocessRuntime {
  private readonly world: RemoteWorld
  private readonly wslHooks: WslSpawnHooks

  /**
   * @param ctx - plugin context.
   * @param world - the remote world coordinator.
   * @param wslHooks - test seams for the WSL branch.
   */
  constructor(ctx: Context, world: RemoteWorld, wslHooks: WslSpawnHooks = {}) {
    super(ctx)
    this.world = world
    this.wslHooks = wslHooks
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const route = this.world.classifyHostPath(spec.cwd)
    if (route.kind !== 'remote') return super.spawn(spec)
    const machine = this.world.machineForAnchor(route.route.anchor)
    // Refuse instead of falling back: a local spawn would silently run the
    // command on the wrong host.
    if (!machine) throw new Error(unconfiguredMachineMessage(route.route.anchor))
    if (isWslMachine(machine.machine)) {
      return new WslSpawnHandle(this.world, machine, route.route.remotePath, spec, this.wslHooks)
    }
    return new RemoteSpawnHandle(this.world, machine, route.route.remotePath, spec)
  }

  override async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    const route = this.world.classifyHostPath(spec.cwd)
    if (route.kind === 'remote') {
      throw new Error(
        'remote terminal sessions are not supported by dsh-remote-development yet. '
        + 'Use the bash tool to run commands on the remote host instead.',
      )
    }
    return super.spawnTerminal(spec)
  }
}
