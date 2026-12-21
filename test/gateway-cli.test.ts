import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Config as ResolvedConfig } from '../src/config.ts'
import { RemoteWorld } from '../src/world.ts'
import { RoutingFileSystem } from '../src/fs-router.ts'
import { RemoteShellBranch } from '../src/shell-router.ts'
import { RemoteGatewayOps } from '../src/gateway-ops.ts'
import { GatewayHttpServer } from '../src/gateway-server.ts'
import type { WslDetection } from '../src/wsl.ts'

const CLI_PATH = fileURLToPath(new URL('../skills/dsh-remote/scripts/dsh-remote.mjs', import.meta.url))

function baseConfig(anchorRoot: string): ResolvedConfig {
  return {
    host: '',
    port: 22,
    username: '',
    password: '',
    privateKeyPath: '',
    passphrase: '',
    workspace: '',
    commandTimeoutMs: 20000,
    connectTimeoutMs: 15000,
    maxOutputChars: 200000,
    maxFileBytes: 52428800,
    maxConnectionAgeMs: 0,
    hostKeyMode: 'accept-new',
    useAgent: false,
    keyboardInteractive: false,
    proxy: { host: '', port: 22, username: '', password: '', privateKeyPath: '', passphrase: '' },
    auditLog: false,
    anchorRoot,
    remoteRipgrep: 'rg',
    wsl: { enabled: true, distro: '' },
  }
}

const WSL_DETECTION: WslDetection = {
  available: true,
  distros: ['Ubuntu'],
  defaultDistro: 'Ubuntu',
  reason: '',
}

class StubPolicy extends Service {
  readonly defaultMode: SandboxMode = 'danger-full-access'

  constructor(ctx: Context) {
    super(ctx, 'sandboxPolicy')
  }
}

function fakeChild(options: {
  stdout?: readonly string[]
  stderr?: readonly string[]
  code?: number
  error?: Error
}): ChildProcess {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    stdin: { write: () => boolean; end: () => void }
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { write: () => true, end: () => {} }
  queueMicrotask(() => {
    if (options.error !== undefined) {
      child.emit('error', options.error)
      return
    }
    for (const chunk of options.stdout ?? []) child.stdout.emit('data', Buffer.from(chunk))
    for (const chunk of options.stderr ?? []) child.stderr.emit('data', Buffer.from(chunk))
    queueMicrotask(() => child.emit('close', options.code ?? 0, null))
  })
  return child as unknown as ChildProcess
}

interface SpawnState {
  stdout: string
  stderr: string
  exitCode: number
  failure: Error | undefined
}

interface GatewayHarness {
  root: string
  wslRoot: string
  anchorRoot: string
  world: RemoteWorld
  server: GatewayHttpServer
  endpointFile: string
  spawn: SpawnState
  scripts: string[]
}

async function bootGateway(): Promise<GatewayHarness> {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-gateway-cli-'))
  const anchorRoot = path.join(root, 'anchors')
  const wslRoot = path.join(root, 'wsl')
  mkdirSync(wslRoot, { recursive: true })
  const world = new RemoteWorld(baseConfig(anchorRoot), WSL_DETECTION)
  const ctx = new Context()
  await ctx.plugin(StubPolicy)
  const fs = new RoutingFileSystem(
    ctx,
    world,
    2000,
    0,
    { cwd: process.cwd(), diffBasisMaxBytes: 1024 },
    { root: wslRoot },
  )
  const scripts: string[] = []
  const spawnState: SpawnState = { stdout: 'ok\n', stderr: '', exitCode: 0, failure: undefined }
  const branch = new RemoteShellBranch(world, {
    spawnProcess: (args) => {
      const script = args[args.length - 1] ?? ''
      scripts.push(script)
      if (spawnState.failure !== undefined) return fakeChild({ error: spawnState.failure })
      return fakeChild({
        stdout: ['@@RDV_PID:4242\n', spawnState.stdout],
        ...(spawnState.stderr === '' ? {} : { stderr: [spawnState.stderr] }),
        code: spawnState.exitCode,
      })
    },
    killProcess: () => {},
  })
  const ops = new RemoteGatewayOps({ world, fs, shell: branch })
  const endpointFile = path.join(root, 'remote', 'server.json')
  const server = new GatewayHttpServer({
    ops,
    endpointFile: () => endpointFile,
    logger: { warn: () => {} },
  })
  const status = await server.start(0)
  assert.equal(status.listening, true)
  return { root, wslRoot, anchorRoot, world, server, endpointFile, spawn: spawnState, scripts }
}

async function withGateway(fn: (h: GatewayHarness) => Promise<void>): Promise<void> {
  const h = await bootGateway()
  try {
    await fn(h)
  } finally {
    try {
      await h.server.stop()
    } finally {
      h.world.dispose()
      rmSync(h.root, { recursive: true, force: true })
    }
  }
}

function wslHostPath(h: GatewayHarness, linuxPath: string): string {
  return path.join(h.wslRoot, ...linuxPath.split('/').filter(Boolean))
}

function seedFile(h: GatewayHarness, linuxPath: string, content: string): void {
  const host = wslHostPath(h, linuxPath)
  mkdirSync(path.dirname(host), { recursive: true })
  writeFileSync(host, content, 'utf8')
}

function resetSpawn(h: GatewayHarness): void {
  h.spawn.stdout = 'ok\n'
  h.spawn.stderr = ''
  h.spawn.exitCode = 0
  h.spawn.failure = undefined
}

interface CliResult {
  code: number
  signal: string | null
  stdout: string
  stderr: string
}

interface ProcessOptions {
  input?: string | Buffer
  env?: NodeJS.ProcessEnv
  shell?: boolean
}

async function runProcess(command: string, args: readonly string[], options: ProcessOptions = {}): Promise<CliResult> {
  const ioDir = mkdtempSync(path.join(tmpdir(), 'rdv-cli-io-'))
  const inFile = path.join(ioDir, 'stdin')
  const outFile = path.join(ioDir, 'stdout')
  const errFile = path.join(ioDir, 'stderr')
  let inFd: number | undefined
  let outFd: number | undefined
  let errFd: number | undefined
  try {
    writeFileSync(inFile, options.input === undefined ? '' : options.input)
    inFd = openSync(inFile, 'r')
    outFd = openSync(outFile, 'w')
    errFd = openSync(errFile, 'w')
    const child = spawn(command, args, {
      stdio: [inFd, outFd, errFd],
      shell: options.shell === true,
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    const done = await new Promise<{ code: number | null; signal: string | null; error: Error | undefined }>((resolve) => {
      let settled = false
      const finish = (code: number | null, signal: string | null, error?: Error): void => {
        if (settled) return
        settled = true
        resolve({ code, signal, error })
      }
      child.once('error', (error) => finish(null, null, error))
      child.once('close', (code, signal) => finish(code, signal))
    })
    if (done.error !== undefined) throw done.error
    return {
      code: done.code ?? -1,
      signal: done.signal,
      stdout: readFileSync(outFile, 'utf8'),
      stderr: readFileSync(errFile, 'utf8'),
    }
  } finally {
    if (inFd !== undefined) closeSync(inFd)
    if (outFd !== undefined) closeSync(outFd)
    if (errFd !== undefined) closeSync(errFd)
    rmSync(ioDir, { recursive: true, force: true })
  }
}

function runCli(args: readonly string[], options: ProcessOptions = {}): Promise<CliResult> {
  return runProcess(process.execPath, [CLI_PATH, ...args], options)
}

function versionOf(output: string): string {
  const match = /\bv=([^\s]+)/u.exec(output)
  assert.ok(match, `missing version token in: ${output}`)
  return match[1]!
}

function execBody(stdout: string): string {
  const separator = '\n---\n'
  const index = stdout.indexOf(separator)
  assert.notEqual(index, -1, `missing --- separator in: ${stdout.slice(0, 200)}`)
  return stdout.slice(index + separator.length)
}

function lastScript(h: GatewayHarness): string {
  const script = h.scripts[h.scripts.length - 1]
  assert.ok(script !== undefined, 'expected a spawned remote shell script')
  return script
}

test('CLI status and remotes render text and JSON, and a missing discovery file exits 2', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    const status = h.server.status()

    let result = await runCli(['status', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(
      result.stdout,
      `ok ${status.url ?? ''} pid=${String(process.pid)} machines=1 anchors=0\n`,
    )

    result = await runCli(['status', ...ep, '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const statusJson = JSON.parse(result.stdout) as Record<string, unknown>
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.url, status.url)
    assert.equal(statusJson.pid, process.pid)
    assert.equal(statusJson.port, status.port)
    assert.equal(statusJson.machineCount, 1)
    assert.equal(statusJson.anchorCount, 0)
    assert.equal(typeof statusJson.version, 'number')

    result = await runCli(['remotes', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const tableLines = result.stdout.split('\n')
    assert.equal(tableLines[0], 'machines: 1')
    assert.equal(tableLines[1], 'id | kind | name | target | workspace')
    assert.equal(tableLines[2], 'wsl:Ubuntu | wsl | Ubuntu | wsl:Ubuntu | ')
    assert.equal(tableLines[3], 'anchors: 0')
    assert.equal(tableLines[4], 'kind | target | dir')
    assert.equal(tableLines[5], '')

    result = await runCli(['remotes', ...ep, '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const remotesJson = JSON.parse(result.stdout) as {
      available: boolean
      machines: Array<Record<string, unknown>>
      anchors: unknown[]
    }
    assert.equal(remotesJson.available, true)
    assert.equal(remotesJson.machines.length, 1)
    assert.equal(remotesJson.machines[0]!.id, 'wsl:Ubuntu')
    assert.equal(remotesJson.machines[0]!.kind, 'wsl')
    assert.equal('password' in remotesJson.machines[0]!, false)
    assert.deepEqual(remotesJson.anchors, [])

    const missing = await runCli(['status', '--endpoint', path.join(h.root, 'missing', 'server.json')])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /^error endpoint:/u)
    assert.equal(missing.stdout, '')
  })
})

test('CLI exec reads stdin, --command-file, and --base64 including UTF-8 Chinese text', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]

    resetSpawn(h)
    h.spawn.stdout = 'stdin-output\n'
    let result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', ...ep], { input: 'echo stdin\n' })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /^ok exit=0 \d+ms remote=wsl:Ubuntu:\/app\n---\nstdin-output\n$/u)
    assert.ok(lastScript(h).includes('echo stdin'))

    resetSpawn(h)
    const commandFile = path.join(h.root, 'command.txt')
    writeFileSync(commandFile, '\uFEFFprintf file\r\necho done\r', 'utf8')
    result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', '--command-file', commandFile, ...ep])
    assert.equal(result.code, 0, result.stderr)
    const fromFile = lastScript(h)
    assert.ok(fromFile.includes('printf file\necho done'))
    assert.equal(fromFile.includes('\uFEFF'), false)
    assert.equal(fromFile.includes('\r'), false)

    resetSpawn(h)
    h.spawn.stdout = '你好世界\n'
    const chineseCommand = "printf '你好世界'"
    const encoded = Buffer.from(chineseCommand, 'utf8').toString('base64')
    const spaced = `  ${encoded.slice(0, 8)}\n\t${encoded.slice(8)}  `
    result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', '--base64', spaced, ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes('你好世界'))
    assert.ok(lastScript(h).includes(chineseCommand))

    resetSpawn(h)
    const rawCommand = '\uFEFFprintf raw\r\ndone\r'
    result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', '--raw-eol', ...ep], { input: rawCommand })
    assert.equal(result.code, 0, result.stderr)
    const rawScript = lastScript(h)
    assert.ok(rawScript.includes('printf raw\r\ndone\r'))
    assert.ok(rawScript.includes('\r'))
    assert.ok(rawScript.includes('\uFEFF'))
  })
})

test('CLI exec truncation defaults to 16000 chars at 40%/60%, supports tail/head and --max-chars', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]

    resetSpawn(h)
    const large = 'A'.repeat(4000) + 'B'.repeat(12000) + 'C'.repeat(4000)
    h.spawn.stdout = large
    let result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', ...ep], { input: 'run\n' })
    assert.equal(result.code, 0, result.stderr)
    let body = execBody(result.stdout)
    assert.ok(body.startsWith(`${'A'.repeat(4000)}${'B'.repeat(2400)}\n... [`))
    assert.ok(body.includes('4000 chars omitted'))
    assert.ok(body.includes('--truncate'))
    assert.ok(body.includes('--max-chars'))
    assert.ok(body.includes('--out-file'))
    assert.ok(body.endsWith(`${'B'.repeat(5600)}${'C'.repeat(4000)}\n`))

    resetSpawn(h)
    const content = `${'H'.repeat(100)}${'M'.repeat(50)}${'T'.repeat(1000)}`
    h.spawn.stdout = content
    result = await runCli(
      ['exec', '--remote', 'wsl:Ubuntu:/app', '--max-chars', '1000', '--truncate', 'tail', ...ep],
      { input: 'run\n' },
    )
    assert.equal(result.code, 0, result.stderr)
    body = execBody(result.stdout)
    assert.ok(body.startsWith('\n... ['))
    assert.ok(body.includes('150 chars omitted'))
    assert.equal(body.includes('H'.repeat(100)), false)
    assert.equal(body.includes('M'.repeat(50)), false)
    assert.ok(body.endsWith(`${'T'.repeat(1000)}\n`))

    resetSpawn(h)
    h.spawn.stdout = content
    result = await runCli(
      ['exec', '--remote', 'wsl:Ubuntu:/app', '--max-chars', '1000', '--truncate', 'head', ...ep],
      { input: 'run\n' },
    )
    assert.equal(result.code, 0, result.stderr)
    body = execBody(result.stdout)
    assert.ok(body.startsWith(`${'H'.repeat(100)}${'M'.repeat(50)}${'T'.repeat(850)}\n... [`))
    assert.ok(body.includes('150 chars omitted'))
    assert.equal(body.includes('T'.repeat(851)), false)
  })
})

test('CLI exec --out-file and --stderr-file write local files and print summary plus tail preview', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    resetSpawn(h)
    const stdoutText = Array.from({ length: 25 }, (_, index) => `line${String(index + 1)}`).join('\n')
    h.spawn.stdout = stdoutText
    h.spawn.stderr = 'warn\n'
    const outFile = path.join(h.root, 'out', 'nested', 'result.txt')
    let result = await runCli(
      ['exec', '--remote', 'wsl:Ubuntu:/app', '--out-file', outFile, ...ep],
      { input: 'run\n' },
    )
    assert.equal(result.code, 0, result.stderr)
    const expectedSaved = `${stdoutText}\n[stderr]\nwarn\n`
    assert.equal(readFileSync(outFile, 'utf8'), expectedSaved)
    const expectedBytes = Buffer.byteLength(expectedSaved, 'utf8')
    const expectedLines = 27
    const outputLines = result.stdout.split('\n')
    assert.match(outputLines[0]!, /^ok exit=0 \d+ms remote=wsl:Ubuntu:\/app saved=/u)
    assert.ok(outputLines[0]!.endsWith(`saved=${outFile} (${String(expectedBytes)}B, ${String(expectedLines)}L)`))
    assert.equal(outputLines[1], '--- tail (last 20 lines) ---')
    const preview = result.stdout.slice(result.stdout.indexOf('--- tail (last 20 lines) ---\n')
      + '--- tail (last 20 lines) ---\n'.length)
    const expectedPreviewLines = [
      ...Array.from({ length: 18 }, (_, index) => `line${String(index + 8)}`),
      '[stderr]',
      'warn',
    ]
    assert.equal(preview, `${expectedPreviewLines.join('\n')}\n`)

    resetSpawn(h)
    h.spawn.stdout = 'body-out'
    h.spawn.stderr = 'err-out\n'
    const out2 = path.join(h.root, 'separate', 'out.txt')
    const err2 = path.join(h.root, 'separate', 'err.txt')
    result = await runCli([
      'exec', '--remote', 'wsl:Ubuntu:/app',
      '--out-file', out2, '--stderr-file', err2,
      ...ep,
    ], { input: 'run\n' })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(readFileSync(out2, 'utf8'), 'body-out')
    assert.equal(readFileSync(err2, 'utf8'), 'err-out\n')
    assert.ok(result.stdout.includes('body-out'))
    assert.equal(result.stdout.includes('err-out'), false)
    assert.equal(result.stdout.includes('[stderr]'), false)
  })
})

test('CLI exec maps remote failure to exit 1 and refuses --mode, --cwd, --command, and positionals', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    resetSpawn(h)
    h.spawn.exitCode = 7
    h.spawn.stderr = 'boom\n'
    let result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', ...ep], { input: 'exit 7\n' })
    assert.equal(result.code, 1)
    assert.match(result.stdout.split('\n')[0]!, /^error exit=7 \d+ms remote=wsl:Ubuntu:\/app/u)
    assert.ok(result.stdout.includes('boom'))

    const base64 = Buffer.from('echo hi', 'utf8').toString('base64')
    const cases: Array<{ name: string; args: string[] }> = [
      { name: 'mode', args: ['--mode', 'danger-full-access'] },
      { name: 'cwd', args: ['--cwd', '/app'] },
      { name: 'command', args: ['--command', 'echo hi'] },
      { name: 'positional', args: ['echo hi'] },
    ]
    for (const item of cases) {
      result = await runCli([
        'exec', '--remote', 'wsl:Ubuntu:/app', ...item.args, '--base64', base64, ...ep,
      ])
      assert.equal(result.code, 2, `${item.name}: ${result.stderr}`)
      assert.match(result.stderr, /^error /u, item.name)
      assert.equal(result.stdout, '', item.name)
    }
  })
})

test('CLI read supports full path and dir + relative path, pagination, version, JSON, and missing file exit 1', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    const lines = Array.from({ length: 40 }, (_, index) => `line${String(index + 1)}`)
    seedFile(h, '/app/note.txt', `${lines.join('\n')}\n`)
    const longLines = Array.from({ length: 5 }, (_, index) => `L${String(index + 1)}-${'x'.repeat(97)}`)
    seedFile(h, '/app/long.txt', `${longLines.join('\n')}\n`)

    let result = await runCli(['read', '--remote', 'wsl:Ubuntu:/app/note.txt', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const header = result.stdout.split('\n')[0]!
    assert.match(header, /^ok \/app\/note\.txt L1-40\/40 v=\S+ remote=wsl:Ubuntu:\/app\/note\.txt$/u)
    assert.ok(versionOf(header).length > 0)
    assert.ok(result.stdout.includes(' 1 | line1\n'))
    assert.ok(result.stdout.includes(' 9 | line9\n'))
    assert.ok(result.stdout.includes('10 | line10\n'))
    assert.ok(result.stdout.includes('40 | line40\n'))

    result = await runCli([
      'read', 'note.txt', '--remote', 'wsl:Ubuntu:/app', '--start', '3', '--end', '5', ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.match(
      result.stdout.split('\n')[0]!,
      /^ok \/app\/note\.txt L3-5\/40 truncated v=\S+ remote=wsl:Ubuntu:\/app\/note\.txt$/u,
    )
    assert.ok(result.stdout.includes('3 | line3\n4 | line4\n5 | line5\n'))
    assert.equal(result.stdout.includes('line6'), false)

    result = await runCli([
      'read', '--remote', 'wsl:Ubuntu:/app/long.txt', '--max-chars', '300', ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.match(
      result.stdout.split('\n')[0]!,
      /^ok \/app\/long\.txt L1-2\/5 truncated v=\S+ remote=wsl:Ubuntu:\/app\/long\.txt$/u,
    )
    assert.ok(result.stdout.includes(`1 | ${longLines[0]!}\n`))
    assert.ok(result.stdout.includes(`2 | ${longLines[1]!}\n`))
    assert.equal(result.stdout.includes(longLines[2]!), false)

    result = await runCli([
      'read', '--remote', 'wsl:Ubuntu:/app/note.txt', '--start', '2', '--end', '3', '--json', ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const readJson = JSON.parse(result.stdout) as {
      ok: boolean
      path: string
      remote: string
      totalLines: number
      startLine: number
      endLine: number
      truncated: boolean
      version: string
      content: string
    }
    assert.equal(readJson.ok, true)
    assert.equal(readJson.path, '/app/note.txt')
    assert.equal(readJson.remote, 'wsl:Ubuntu:/app/note.txt')
    assert.equal(readJson.totalLines, 40)
    assert.equal(readJson.startLine, 2)
    assert.equal(readJson.endLine, 3)
    assert.equal(readJson.truncated, true)
    assert.equal(typeof readJson.version, 'string')
    assert.ok(readJson.version.length > 0)
    assert.equal(readJson.content, 'line2\nline3')

    result = await runCli(['read', '--remote', 'wsl:Ubuntu:/app/missing.txt', ...ep])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_NOT_FOUND:/u)
    assert.equal(result.stdout, '')
  })
})

test('CLI edit applies stdin single edits, --file multi-edits with one compact diff, and guards version', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    seedFile(h, '/app/edit.txt', 'alpha\nbeta\ngamma\ndelta\n')

    let result = await runCli(
      ['edit', '--remote', 'wsl:Ubuntu:/app/edit.txt', ...ep],
      { input: JSON.stringify({ target: 'beta', replacement: 'BETA' }) },
    )
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const firstHeader = result.stdout.split('\n')[0]!
    assert.match(firstHeader, /^ok \/app\/edit\.txt edits=1 v=\S+ remote=wsl:Ubuntu:\/app\/edit\.txt$/u)
    assert.match(result.stdout, /-beta/u)
    assert.match(result.stdout, /\+BETA/u)
    const version = versionOf(firstHeader)
    assert.equal(
      readFileSync(wslHostPath(h, '/app/edit.txt'), 'utf8'),
      'alpha\nBETA\ngamma\ndelta\n',
    )

    const editsFile = path.join(h.root, 'edits.json')
    writeFileSync(editsFile, JSON.stringify({
      edits: [
        { target: 'alpha', replacement: 'ALPHA' },
        { target: 'gamma', replacement: 'GAMMA' },
      ],
    }), 'utf8')
    result = await runCli([
      'edit', '--remote', 'wsl:Ubuntu:/app/edit.txt',
      '--file', editsFile, '--expected-version', version,
      ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.match(
      result.stdout.split('\n')[0]!,
      /^ok \/app\/edit\.txt edits=2 v=\S+ remote=wsl:Ubuntu:\/app\/edit\.txt$/u,
    )
    assert.match(result.stdout, /-alpha/u)
    assert.match(result.stdout, /\+ALPHA/u)
    assert.match(result.stdout, /-gamma/u)
    assert.match(result.stdout, /\+GAMMA/u)
    const hunkHeaders = result.stdout.split('\n').filter(line => line.startsWith('@@'))
    assert.equal(hunkHeaders.length, 1)
    assert.match(hunkHeaders[0]!, /^@@ -1,4 \+1,4 @@$/u)
    assert.equal(
      readFileSync(wslHostPath(h, '/app/edit.txt'), 'utf8'),
      'ALPHA\nBETA\nGAMMA\ndelta\n',
    )

    result = await runCli([
      'edit', '--remote', 'wsl:Ubuntu:/app/edit.txt',
      '--file', editsFile, '--expected-version', 'stale-version',
      ...ep,
    ])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_STALE_VERSION:/u)
    assert.equal(
      readFileSync(wslHostPath(h, '/app/edit.txt'), 'utf8'),
      'ALPHA\nBETA\nGAMMA\ndelta\n',
    )
  })
})

test('CLI write handles stdin and --file, CRLF normalization vs --raw-eol, and create-only conflict', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]

    let result = await runCli(
      ['write', '--remote', 'wsl:Ubuntu:/app/new.txt', ...ep],
      { input: '\uFEFFone\r\ntwo\r\n' },
    )
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.match(
      result.stdout,
      /^ok create \/app\/new\.txt 8B 2L v=\S+ remote=wsl:Ubuntu:\/app\/new\.txt\n$/u,
    )
    assert.equal(readFileSync(wslHostPath(h, '/app/new.txt'), 'utf8'), 'one\ntwo\n')

    const updateFile = path.join(h.root, 'update.txt')
    writeFileSync(updateFile, 'updated\r\nline\r\n', 'utf8')
    result = await runCli([
      'write', '--remote', 'wsl:Ubuntu:/app/new.txt', '--file', updateFile, ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.match(
      result.stdout,
      /^ok update \/app\/new\.txt 13B 2L v=\S+ remote=wsl:Ubuntu:\/app\/new\.txt\n$/u,
    )
    assert.equal(readFileSync(wslHostPath(h, '/app/new.txt'), 'utf8'), 'updated\nline\n')

    const rawContent = '\uFEFFraw\r\nlines\r\n'
    const rawFile = path.join(h.root, 'raw.txt')
    writeFileSync(rawFile, rawContent, 'utf8')
    const rawBytes = Buffer.byteLength(rawContent, 'utf8')
    result = await runCli([
      'write', '--remote', 'wsl:Ubuntu:/app/raw.txt',
      '--file', rawFile, '--raw-eol', '--create-only',
      ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.startsWith(`ok create /app/raw.txt ${String(rawBytes)}B 2L v=`))
    assert.ok(result.stdout.includes(' remote=wsl:Ubuntu:/app/raw.txt\n'))
    assert.equal(readFileSync(wslHostPath(h, '/app/raw.txt'), 'utf8'), rawContent)

    result = await runCli(
      ['write', '--remote', 'wsl:Ubuntu:/app/new.txt', '--create-only', ...ep],
      { input: 'nope\n' },
    )
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_(?:NOT_OBSERVED|ALREADY_EXISTS):/u)
    assert.equal(result.stdout, '')
    assert.equal(readFileSync(wslHostPath(h, '/app/new.txt'), 'utf8'), 'updated\nline\n')
  })
})

test('CLI exec, read, edit, and write never create anchors', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    seedFile(h, '/app/zero.txt', 'before\n')
    resetSpawn(h)

    let result = await runCli(['exec', '--remote', 'wsl:Ubuntu:/app', ...ep], { input: 'pwd\n' })
    assert.equal(result.code, 0, result.stderr)
    result = await runCli(['read', '--remote', 'wsl:Ubuntu:/app/zero.txt', ...ep])
    assert.equal(result.code, 0, result.stderr)
    result = await runCli(
      ['edit', '--remote', 'wsl:Ubuntu:/app/zero.txt', ...ep],
      { input: JSON.stringify({ target: 'before', replacement: 'after' }) },
    )
    assert.equal(result.code, 0, result.stderr)
    result = await runCli(
      ['write', '--remote', 'wsl:Ubuntu:/app/zero2.txt', ...ep],
      { input: 'new\n' },
    )
    assert.equal(result.code, 0, result.stderr)

    assert.deepEqual(h.world.anchors(), [])
    assert.equal(existsSync(h.anchorRoot), false)
    assert.equal(readFileSync(wslHostPath(h, '/app/zero.txt'), 'utf8'), 'after\n')
    assert.equal(readFileSync(wslHostPath(h, '/app/zero2.txt'), 'utf8'), 'new\n')
  })
})

test('CLI install-shim and uninstall-shim work offline and the installed shim runs --help', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-cli-shim-'))
  const binDir = path.join(root, 'bin')
  const isWin = process.platform === 'win32'
  const shimPath = path.join(binDir, isWin ? 'dsh-remote.cmd' : 'dsh-remote')
  try {
    let result = await runCli(['install-shim', '--bin-dir', binDir])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const firstLine = result.stdout.split('\n')[0]!
    const firstMatch = /^ok install-shim path=(.+) in_path=(true|false)$/u.exec(firstLine)
    assert.ok(firstMatch, `unexpected install-shim output: ${result.stdout}`)
    assert.equal(firstMatch[1], shimPath)
    const textInPath = firstMatch[2] === 'true'
    if (!textInPath) {
      assert.match(result.stdout, /hint: .*PATH/u)
    }
    assert.equal(existsSync(shimPath), true)

    if (isWin) {
      assert.equal(
        readFileSync(shimPath, 'utf8'),
        `@echo off\r\nnode "${CLI_PATH}" %*\r\n`,
      )
    } else {
      const stats = lstatSync(shimPath)
      assert.ok(stats.isSymbolicLink() || stats.isFile())
      if (stats.isSymbolicLink()) assert.equal(readlinkSync(shimPath), CLI_PATH)
    }

    result = await runCli(['install-shim', '--bin-dir', binDir, '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const meta = JSON.parse(result.stdout) as {
      ok: boolean
      path: string
      target: string
      inPath: boolean
      in_path: boolean
    }
    assert.equal(meta.ok, true)
    assert.equal(meta.path, shimPath)
    assert.equal(meta.target, CLI_PATH)
    assert.equal(typeof meta.in_path, 'boolean')
    assert.equal(meta.in_path, textInPath)
    assert.equal(meta.inPath, meta.in_path)

    const shimRun = isWin
      ? await runProcess(shimPath, ['--help'], { shell: true })
      : await runProcess(shimPath, ['--help'])
    assert.equal(shimRun.code, 0, shimRun.stderr)
    assert.match(shimRun.stdout, /^Usage: dsh-remote <command>/u)

    result = await runCli(['uninstall-shim', '--bin-dir', binDir])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, `ok uninstall-shim path=${shimPath} removed=true\n`)
    assert.equal(existsSync(shimPath), false)
    assert.deepEqual(readdirSync(binDir), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI ls sorts entries, supports --all, --limit, relative subdir, --json, and missing dir exit 1', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    mkdirSync(wslHostPath(h, '/app/Alpha'), { recursive: true })
    mkdirSync(wslHostPath(h, '/app/sub'), { recursive: true })
    mkdirSync(wslHostPath(h, '/app/zeta'), { recursive: true })
    mkdirSync(wslHostPath(h, '/app/.secret-dir'), { recursive: true })
    writeFileSync(wslHostPath(h, '/app/a.txt'), 'a', 'utf8')
    writeFileSync(wslHostPath(h, '/app/b.txt'), 'bb', 'utf8')
    writeFileSync(wslHostPath(h, '/app/.hidden'), 'hhh', 'utf8')
    writeFileSync(wslHostPath(h, '/app/sub/note.txt'), 'note', 'utf8')

    let result = await runCli(['ls', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const lines = result.stdout.split('\n')
    assert.equal(lines[0], 'ok /app entries=5/5 remote=wsl:Ubuntu:/app')
    assert.equal(lines[1], 'type | size | name')
    assert.deepEqual(lines.slice(2, 7), [
      'directory | - | Alpha',
      'directory | - | sub',
      'directory | - | zeta',
      'file | 1 | a.txt',
      'file | 2 | b.txt',
    ])
    assert.equal(lines[7], '')
    assert.equal(result.stdout.includes('.hidden'), false)
    assert.equal(result.stdout.includes('.secret-dir'), false)

    result = await runCli(['ls', '--remote', 'wsl:Ubuntu:/app', '--all', ...ep])
    assert.equal(result.code, 0, result.stderr)
    const allLines = result.stdout.split('\n')
    assert.equal(allLines[0], 'ok /app entries=7/7 remote=wsl:Ubuntu:/app')
    assert.equal(allLines[2], 'directory | - | .secret-dir')
    assert.ok(result.stdout.includes('file | 3 | .hidden'))
    assert.ok(result.stdout.includes('directory | - | Alpha'))

    result = await runCli(['ls', '--remote', 'wsl:Ubuntu:/app', '--limit', '2', ...ep])
    assert.equal(result.code, 0, result.stderr)
    const limitLines = result.stdout.split('\n')
    assert.equal(limitLines[0], 'ok /app entries=2/5 truncated remote=wsl:Ubuntu:/app')
    assert.deepEqual(limitLines.slice(2, 4), [
      'directory | - | Alpha',
      'directory | - | sub',
    ])
    assert.equal(limitLines[4], '')

    result = await runCli(['ls', 'sub', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(
      result.stdout,
      'ok /app/sub entries=1/1 remote=wsl:Ubuntu:/app/sub\ntype | size | name\nfile | 4 | note.txt\n',
    )

    result = await runCli(['ls', '--remote', 'wsl:Ubuntu:/app', '--json', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const listJson = JSON.parse(result.stdout) as {
      ok: boolean
      path: string
      remote: string
      total: number
      truncated: boolean
      entries: Array<{ name: string; type: string; size?: number }>
    }
    assert.equal(listJson.ok, true)
    assert.equal(listJson.path, '/app')
    assert.equal(listJson.remote, 'wsl:Ubuntu:/app')
    assert.equal(listJson.total, 5)
    assert.equal(listJson.truncated, false)
    assert.deepEqual(listJson.entries.map(entry => entry.name), ['Alpha', 'sub', 'zeta', 'a.txt', 'b.txt'])
    assert.equal(listJson.entries[0]!.type, 'directory')
    assert.equal(listJson.entries[3]!.type, 'file')
    assert.equal(listJson.entries[3]!.size, 1)

    result = await runCli(['ls', '--remote', 'wsl:Ubuntu:/app/nope', ...ep])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_NOT_FOUND:/u)
    assert.equal(result.stdout, '')

    for (const refused of [['--cwd', '/app'], ['--mode', 'danger-full-access']]) {
      result = await runCli(['ls', '--remote', 'wsl:Ubuntu:/app', ...refused, ...ep])
      assert.equal(result.code, 2, result.stderr)
      assert.match(result.stderr, /^error usage:/u)
    }
  })
})

test('CLI search and grep alias format matches, honor -F/-i/--glob/--max-results, zero matches exit 0, and support --json', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    resetSpawn(h)
    h.spawn.stdout = [
      '@@RDV_SEARCH_ENGINE:rg@@',
      './src/a.ts:12:5:const needle = "x"',
      './README.md:3:1:needle docs',
      '',
    ].join('\n')
    let result = await runCli(['search', 'needle', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const lines = result.stdout.split('\n')
    assert.equal(lines[0], 'ok search engine=rg matches=2/2 remote=wsl:Ubuntu:/app')
    assert.equal(lines[1], 'src/a.ts:12:5: const needle = "x"')
    assert.equal(lines[2], 'README.md:3:1: needle docs')
    assert.equal(lines[3], '')
    assert.ok(lastScript(h).includes("-- 'needle' ."))

    resetSpawn(h)
    h.spawn.stdout = '@@RDV_SEARCH_ENGINE:grep@@\n./lib/b.js:7:hello needle\n'
    result = await runCli(['grep', 'needle', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(
      result.stdout,
      'ok search engine=grep matches=1/1 remote=wsl:Ubuntu:/app\nlib/b.js:7: hello needle\n',
    )
    assert.ok(lastScript(h).includes('grep -rn'))

    resetSpawn(h)
    const fiveMatches = Array.from(
      { length: 5 },
      (_, index) => `./f${String(index + 1)}.txt:${String(index + 1)}:1:needle ${String(index + 1)}`,
    )
    h.spawn.stdout = `@@RDV_SEARCH_ENGINE:rg@@\n${fiveMatches.join('\n')}\n`
    result = await runCli([
      'search', 'needle', '--remote', 'wsl:Ubuntu:/app',
      '-F', '-i', '--glob', '*.ts', '--max-results', '2', '--timeout', '5',
      ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    const flagLines = result.stdout.split('\n')
    assert.equal(flagLines[0], 'ok search engine=rg matches=2/5 truncated remote=wsl:Ubuntu:/app')
    assert.equal(flagLines[1], 'f1.txt:1:1: needle 1')
    assert.equal(flagLines[2], 'f2.txt:2:1: needle 2')
    assert.equal(flagLines[3], '')
    const flagScript = lastScript(h)
    assert.ok(flagScript.includes('--fixed-strings'))
    assert.ok(flagScript.includes('--ignore-case'))
    assert.ok(flagScript.includes("--glob '*.ts'"))

    resetSpawn(h)
    h.spawn.stdout = '@@RDV_SEARCH_ENGINE:rg@@\n./x.txt:4:2:Needle here\n'
    result = await runCli(['search', 'needle', '--remote', 'wsl:Ubuntu:/app', '-i', '--json', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const searchJson = JSON.parse(result.stdout) as {
      ok: boolean
      engine: string
      remote: string
      total: number
      truncated: boolean
      matches: Array<{ path: string; line: number; column?: number; text: string }>
    }
    assert.equal(searchJson.ok, true)
    assert.equal(searchJson.engine, 'rg')
    assert.equal(searchJson.remote, 'wsl:Ubuntu:/app')
    assert.equal(searchJson.total, 1)
    assert.equal(searchJson.truncated, false)
    assert.deepEqual(searchJson.matches, [
      { path: 'x.txt', line: 4, column: 2, text: 'Needle here' },
    ])

    resetSpawn(h)
    h.spawn.exitCode = 1
    h.spawn.stdout = '@@RDV_SEARCH_ENGINE:rg@@\n'
    result = await runCli(['search', 'nothing', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, 'ok search engine=rg matches=0/0 remote=wsl:Ubuntu:/app\n')

    result = await runCli(['search', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /^error usage:/u)
    result = await runCli(['search', 'a', 'b', '--remote', 'wsl:Ubuntu:/app', ...ep])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /^error usage:/u)
    result = await runCli(['search', 'x', '--remote', 'wsl:Ubuntu:/app', '--cwd', '/app', ...ep])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /^error usage:/u)
  })
})

test('CLI pull round-trips binary bytes, overwrites by default, preserves local file on failure, and supports --json', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    mkdirSync(wslHostPath(h, '/app'), { recursive: true })
    const binary = Buffer.alloc(512)
    for (let index = 0; index < binary.length; index += 1) binary[index] = index % 256
    writeFileSync(wslHostPath(h, '/app/bin.dat'), binary)
    writeFileSync(wslHostPath(h, '/app/overwrite.txt'), 'new content\n', 'utf8')
    writeFileSync(wslHostPath(h, '/app/text.txt'), 'json pull\n', 'utf8')

    const localBin = path.join(h.root, 'downloads', 'nested', 'payload.bin')
    let result = await runCli(['pull', localBin, '--remote', 'wsl:Ubuntu:/app/bin.dat', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const pullLine = result.stdout.trimEnd()
    assert.ok(pullLine.startsWith(`ok pull /app/bin.dat -> ${localBin} 512B`))
    assert.match(pullLine, / 512B(?: v=\S+)?$/u)
    assert.equal(result.stdout.trimEnd().split('\n').length, 1)
    assert.ok(readFileSync(localBin).equals(binary))
    assert.deepEqual(readdirSync(path.dirname(localBin)), ['payload.bin'])

    const overwriteLocal = path.join(h.root, 'overwrite.txt')
    writeFileSync(overwriteLocal, 'OLD', 'utf8')
    result = await runCli(['pull', overwriteLocal, '--remote', 'wsl:Ubuntu:/app/overwrite.txt', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(readFileSync(overwriteLocal, 'utf8'), 'new content\n')

    const keepLocal = path.join(h.root, 'keep.bin')
    writeFileSync(keepLocal, 'KEEP', 'utf8')
    result = await runCli(['pull', keepLocal, '--remote', 'wsl:Ubuntu:/app/missing.bin', ...ep])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_NOT_FOUND:/u)
    assert.equal(result.stdout, '')
    assert.equal(readFileSync(keepLocal, 'utf8'), 'KEEP')
    assert.deepEqual(
      readdirSync(path.dirname(keepLocal)).filter(name => name.includes('.dsh-remote-tmp-')),
      [],
    )

    const jsonLocal = path.join(h.root, 'json-out.txt')
    result = await runCli([
      'pull', jsonLocal, '--remote', 'wsl:Ubuntu:/app/text.txt', '--json', ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const pullJson = JSON.parse(result.stdout) as {
      ok: boolean
      command: string
      path: string
      local: string
      bytes: number
      version?: string
    }
    assert.equal(pullJson.ok, true)
    assert.equal(pullJson.command, 'pull')
    assert.equal(pullJson.path, '/app/text.txt')
    assert.equal(pullJson.local, jsonLocal)
    assert.equal(pullJson.bytes, 10)
    if ('version' in pullJson) assert.equal(typeof pullJson.version, 'string')
    assert.equal(readFileSync(jsonLocal, 'utf8'), 'json pull\n')

    result = await runCli([
      'pull', jsonLocal, '--remote', 'wsl:Ubuntu:/app/text.txt', '--cwd', '/app', ...ep,
    ])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /^error usage:/u)
  })
})

test('CLI push streams >2 MiB binary uploads, guards conflicts, respects --no-mkdirp, and supports --json', async () => {
  await withGateway(async (h) => {
    const ep = ['--endpoint', h.endpointFile]
    const size = 2 * 1024 * 1024 + 12345
    const big = Buffer.alloc(size)
    for (let index = 0; index < size; index += 1) big[index] = index % 256
    const localBig = path.join(h.root, 'big.bin')
    writeFileSync(localBig, big)

    let result = await runCli(['push', localBig, '--remote', 'wsl:Ubuntu:/app/uploaded.bin', ...ep])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, '')
    const firstLine = result.stdout.trimEnd()
    assert.ok(firstLine.startsWith(
      `ok push ${localBig} -> wsl:Ubuntu:/app/uploaded.bin create ${String(size)}B v=`,
    ))
    assert.equal(firstLine.split('\n').length, 1)
    assert.ok(readFileSync(wslHostPath(h, '/app/uploaded.bin')).equals(big))
    const version = versionOf(firstLine)

    const small = path.join(h.root, 'small.txt')
    writeFileSync(small, 'nope', 'utf8')
    result = await runCli([
      'push', localBig, '--remote', 'wsl:Ubuntu:/app/uploaded.bin', '--create-only', ...ep,
    ])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_(?:NOT_OBSERVED|ALREADY_EXISTS):/u)
    assert.equal(result.stdout, '')
    assert.ok(readFileSync(wslHostPath(h, '/app/uploaded.bin')).equals(big))

    result = await runCli([
      'push', small, '--remote', 'wsl:Ubuntu:/app/uploaded.bin',
      '--expected-version', 'stale-version',
      ...ep,
    ])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_STALE_VERSION:/u)
    assert.equal(result.stdout, '')
    assert.ok(readFileSync(wslHostPath(h, '/app/uploaded.bin')).equals(big))

    const updateLocal = path.join(h.root, 'update.txt')
    writeFileSync(updateLocal, 'updated content\n', 'utf8')
    result = await runCli([
      'push', updateLocal, '--remote', 'wsl:Ubuntu:/app/uploaded.bin',
      '--expected-version', version,
      ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.startsWith(
      `ok push ${updateLocal} -> wsl:Ubuntu:/app/uploaded.bin update 16B v=`,
    ))
    assert.equal(readFileSync(wslHostPath(h, '/app/uploaded.bin'), 'utf8'), 'updated content\n')

    result = await runCli([
      'push', small, '--remote', 'wsl:Ubuntu:/app/no/such/dir/file.txt',
      '--no-mkdirp',
      ...ep,
    ])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /^error FS_NOT_FOUND:/u)
    assert.equal(existsSync(wslHostPath(h, '/app/no')), false)

    const jsonLocal = path.join(h.root, 'nested-local.txt')
    writeFileSync(jsonLocal, 'json push\n', 'utf8')
    const nestedRemote = '/app/nested/deep/file.txt'
    result = await runCli([
      'push', jsonLocal, '--remote', `wsl:Ubuntu:${nestedRemote}`,
      '--mkdirp', '--json',
      ...ep,
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trimEnd().includes('\n'), false)
    const pushJson = JSON.parse(result.stdout) as {
      ok: boolean
      command: string
      local: string
      path: string
      remote: string
      operation: string
      bytes: number
      version: string
    }
    assert.equal(pushJson.ok, true)
    assert.equal(pushJson.command, 'push')
    assert.equal(pushJson.local, jsonLocal)
    assert.equal(pushJson.path, nestedRemote)
    assert.equal(pushJson.remote, `wsl:Ubuntu:${nestedRemote}`)
    assert.equal(pushJson.operation, 'create')
    assert.equal(pushJson.bytes, 10)
    assert.equal(typeof pushJson.version, 'string')
    assert.equal(readFileSync(wslHostPath(h, nestedRemote), 'utf8'), 'json push\n')

    result = await runCli([
      'push', path.join(h.root, 'missing-local.bin'), '--remote', 'wsl:Ubuntu:/app/x.bin', ...ep,
    ])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /^error io:/u)
    assert.equal(result.stdout, '')

    result = await runCli([
      'push', jsonLocal, '--remote', 'wsl:Ubuntu:/app/x.bin', '--mode', 'danger-full-access', ...ep,
    ])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /^error usage:/u)
  })
})
