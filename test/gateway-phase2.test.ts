import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { Config as ResolvedConfig } from '../src/config.ts'
import { RemoteWorld } from '../src/world.ts'
import { RoutingFileSystem } from '../src/fs-router.ts'
import { RemoteShellBranch } from '../src/shell-router.ts'
import { RemoteGatewayOps } from '../src/gateway-ops.ts'
import { GatewayHttpServer, type GatewayEndpoint } from '../src/gateway-server.ts'
import {
  openRemoteReadStream, writeRemoteBytesStream,
} from '../src/remote-io.ts'
import {
  openWslReadStream, writeWslBytesStream, type WslIoOptions, type WslPathResolver,
} from '../src/wsl-io.ts'
import type { WslDetection } from '../src/wsl.ts'

function baseConfig(anchorRoot: string, remoteRipgrep = 'rg'): ResolvedConfig {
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
    remoteRipgrep,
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

interface FakeChildOptions {
  stdout?: string
  stderr?: string
  code?: number
  error?: Error
}

function fakeChild(options: FakeChildOptions): ChildProcess {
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
    if (options.stdout !== undefined && options.stdout !== '') {
      child.stdout.emit('data', Buffer.from(options.stdout, 'utf8'))
    }
    if (options.stderr !== undefined && options.stderr !== '') {
      child.stderr.emit('data', Buffer.from(options.stderr, 'utf8'))
    }
    queueMicrotask(() => child.emit('close', options.code ?? 0, null))
  })
  return child as unknown as ChildProcess
}

interface SpawnReply {
  stdout?: string
  stderr?: string
  code?: number
  failure?: Error
}

interface GatewayHarness {
  root: string
  wslRoot: string
  anchorRoot: string
  world: RemoteWorld
  fs: RoutingFileSystem
  branch: RemoteShellBranch
  ops: RemoteGatewayOps
  server: GatewayHttpServer
  endpointFile: string
  endpoint: GatewayEndpoint
  scripts: string[]
  spawnImpl: { fn: (script: string) => SpawnReply }
  warnings: string[]
}

async function bootGateway(options: { maxFileBytes?: number; remoteRipgrep?: string } = {}): Promise<GatewayHarness> {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-gateway-p2-'))
  const anchorRoot = path.join(root, 'anchors')
  const wslRoot = path.join(root, 'wsl')
  mkdirSync(wslRoot, { recursive: true })
  const world = new RemoteWorld(baseConfig(anchorRoot, options.remoteRipgrep ?? 'rg'), WSL_DETECTION)
  const ctx = new Context()
  await ctx.plugin(StubPolicy)
  const fs = new RoutingFileSystem(
    ctx,
    world,
    2000,
    options.maxFileBytes ?? 0,
    { cwd: process.cwd(), diffBasisMaxBytes: 1024 },
    { root: wslRoot },
  )
  const scripts: string[] = []
  const spawnImpl: { fn: (script: string) => SpawnReply } = { fn: () => ({}) }
  const branch = new RemoteShellBranch(world, {
    spawnProcess: (args) => {
      const script = args[args.length - 1] ?? ''
      scripts.push(script)
      const reply = spawnImpl.fn(script)
      return fakeChild({
        stdout: `@@RDV_PID:4242\n${reply.stdout ?? ''}`,
        stderr: reply.stderr ?? '',
        code: reply.code ?? 0,
        ...(reply.failure === undefined ? {} : { error: reply.failure }),
      })
    },
    killProcess: () => {},
  })
  const ops = new RemoteGatewayOps({ world, fs, shell: branch })
  const endpointFile = path.join(root, 'remote', 'server.json')
  const warnings: string[] = []
  const server = new GatewayHttpServer({
    ops,
    endpointFile: () => endpointFile,
    logger: { warn: (message: string) => { warnings.push(message) } },
  })
  const status = await server.start(0)
  assert.equal(status.listening, true)
  const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8')) as GatewayEndpoint
  return {
    root, wslRoot, anchorRoot, world, fs, branch, ops, server, endpointFile, endpoint,
    scripts, spawnImpl, warnings,
  }
}

async function withGateway(
  fn: (h: GatewayHarness) => Promise<void>,
  options: { maxFileBytes?: number; remoteRipgrep?: string } = {},
): Promise<void> {
  const h = await bootGateway(options)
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

function seedFile(h: GatewayHarness, linuxPath: string, content: string | Buffer): void {
  const host = wslHostPath(h, linuxPath)
  mkdirSync(path.dirname(host), { recursive: true })
  writeFileSync(host, content)
}

function seedDir(h: GatewayHarness, linuxPath: string): void {
  mkdirSync(wslHostPath(h, linuxPath), { recursive: true })
}

interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  text: string
  json: any
}

interface CallOptions {
  body?: string | Buffer
  headers?: Record<string, string>
  token?: string | null
}

function call(h: GatewayHarness, method: string, pathname: string, options: CallOptions = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? Buffer.from(options.body, 'utf8')
        : options.body
    const headers: Record<string, string> = { ...options.headers }
    if (options.token !== null) headers.Authorization = `Bearer ${options.token ?? h.endpoint.token}`
    if (payload !== undefined) headers['Content-Length'] = String(payload.length)
    const req = httpRequest({
      host: '127.0.0.1',
      port: h.endpoint.port,
      method,
      path: pathname,
      headers,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        const body = Buffer.concat(chunks)
        const text = body.toString('utf8')
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function postJson(h: GatewayHarness, pathname: string, value: unknown): Promise<HttpResult> {
  return call(h, 'POST', pathname, {
    body: JSON.stringify(value),
    headers: { 'Content-Type': 'application/json' },
  })
}

function uploadUrl(machine: string, remotePath: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ machine, path: remotePath, ...extra })
  return `/v1/fs/upload?${params.toString()}`
}

function tempNames(dir: string): string[] {
  return readdirSync(dir).filter(name => name.includes('.dsh-rdv-tmp-'))
}

function patternBuffer(size: number, seed = 0): Buffer {
  const bytes = Buffer.allocUnsafe(size)
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + 7 + seed) & 0xff
  return bytes
}

async function collectStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

async function* chunksOf(...chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield chunk
}

// ── HTTP: list ──────────────────────────────────────────────────────────────

test('POST /v1/fs/list sorts directories first, filters hidden entries, limits results, joins relative paths, and 404s missing dirs', async () => {
  await withGateway(async (h) => {
    seedFile(h, '/home/dev/app/zeta.txt', 'zzzzz')
    seedFile(h, '/home/dev/app/alpha.txt', 'aa')
    seedFile(h, '/home/dev/app/.env', 'SECRET=1')
    seedFile(h, '/home/dev/app/src/index.ts', 'export {}\n')
    seedDir(h, '/home/dev/app/docs')
    seedDir(h, '/home/dev/app/.git')

    const listed = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
    })
    assert.equal(listed.status, 200, listed.text)
    assert.equal(listed.json.ok, true)
    assert.equal(listed.json.path, '/home/dev/app')
    assert.equal(listed.json.remote, 'wsl:Ubuntu:/home/dev/app')
    assert.equal(listed.json.total, 4)
    assert.equal(listed.json.truncated, false)
    assert.deepEqual(
      listed.json.entries.map((e: any) => [e.name, e.type]),
      [['docs', 'directory'], ['src', 'directory'], ['alpha.txt', 'file'], ['zeta.txt', 'file']],
    )
    const alpha = listed.json.entries.find((e: any) => e.name === 'alpha.txt')
    assert.equal(alpha.size, 2)
    assert.equal(typeof alpha.version, 'string')
    assert.ok(alpha.version.length > 0)
    const docs = listed.json.entries.find((e: any) => e.name === 'docs')
    assert.equal('size' in docs, false)
    assert.ok(!listed.json.entries.some((e: any) => e.name === '.env' || e.name === '.git'))

    const withHidden = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      showHidden: true,
    })
    assert.equal(withHidden.status, 200)
    assert.equal(withHidden.json.total, 6)
    assert.deepEqual(
      withHidden.json.entries.map((e: any) => e.name),
      ['.git', 'docs', 'src', '.env', 'alpha.txt', 'zeta.txt'],
    )

    const limited = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      limit: 2,
    })
    assert.equal(limited.status, 200)
    assert.equal(limited.json.total, 4)
    assert.equal(limited.json.truncated, true)
    assert.deepEqual(limited.json.entries.map((e: any) => e.name), ['docs', 'src'])

    const exact = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      limit: 4,
    })
    assert.equal(exact.json.truncated, false)
    assert.equal(exact.json.entries.length, 4)

    const relative = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      path: 'src',
    })
    assert.equal(relative.status, 200)
    assert.equal(relative.json.path, '/home/dev/app/src')
    assert.equal(relative.json.remote, 'wsl:Ubuntu:/home/dev/app/src')
    assert.deepEqual(relative.json.entries.map((e: any) => e.name), ['index.ts'])

    const missing = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/missing' },
    })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.code, 'FS_NOT_FOUND')

    const notDir = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/alpha.txt' },
    })
    assert.equal(notDir.status, 400)
    assert.equal(notDir.json.code, 'FS_NOT_DIRECTORY')

    for (const bad of [0, 5001, 1.5, '5']) {
      const res = await postJson(h, '/v1/fs/list', {
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        limit: bad,
      })
      assert.equal(res.status, 400, `limit ${String(bad)}: ${res.text}`)
      assert.equal(res.json.code, 'invalid_request')
    }
    const badHidden = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      showHidden: 'yes',
    })
    assert.equal(badHidden.status, 400)
    assert.equal(badHidden.json.code, 'invalid_request')
  })
})

// ── HTTP: search ────────────────────────────────────────────────────────────

test('POST /v1/fs/search prefers rg, parses vimgrep output, quotes arguments, and honors knobs', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app')
    h.spawnImpl.fn = () => ({
      stdout: [
        '@@RDV_SEARCH_ENGINE:rg@@',
        './src/a.ts:12:5:const needle = "x"',
        './README.md:3:1:needle docs',
        './src/b.ts:7:11:a:b:c needle',
        '',
      ].join('\n'),
      code: 0,
    })
    const res = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
    })
    assert.equal(res.status, 200, res.text)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.engine, 'rg')
    assert.equal(res.json.remote, 'wsl:Ubuntu:/home/dev/app')
    assert.equal(res.json.total, 3)
    assert.equal(res.json.truncated, false)
    assert.deepEqual(res.json.matches, [
      { path: 'src/a.ts', line: 12, column: 5, text: 'const needle = "x"' },
      { path: 'README.md', line: 3, column: 1, text: 'needle docs' },
      { path: 'src/b.ts', line: 7, column: 11, text: 'a:b:c needle' },
    ])
    assert.equal(h.scripts.length, 1)
    const rgScript = h.scripts[0]!
    assert.ok(rgScript.includes("command -v 'rg' >/dev/null 2>&1"))
    assert.ok(rgScript.includes("--vimgrep --no-heading --color never -- 'needle' ."))
    assert.ok(!rgScript.includes('--fixed-strings'))
    assert.ok(!rgScript.includes('--ignore-case'))
    assert.ok(!rgScript.includes('--glob'))
    assert.ok(rgScript.includes('@@RDV_SEARCH_ENGINE:rg@@'))

    const quoted = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      path: 'src',
      pattern: "it's $(rm -rf /) `id`",
      glob: '*.ts',
      fixedStrings: true,
      ignoreCase: true,
    })
    assert.equal(quoted.status, 200, quoted.text)
    assert.equal(h.scripts.length, 2)
    const flagScript = h.scripts[1]!
    assert.ok(flagScript.includes("--fixed-strings --ignore-case --glob '*.ts' -- 'it'\\''s $(rm -rf /) `id`' ."), flagScript)
  })
})

test('POST /v1/fs/search falls back to grep, parses its output, and quotes include/pattern args', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app')
    h.spawnImpl.fn = () => ({
      stdout: [
        '@@RDV_SEARCH_ENGINE:grep@@',
        './lib/b.js:7:hello needle',
        './lib/c.js:12:x needle y',
        '',
      ].join('\n'),
      code: 0,
    })
    const res = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
      glob: '*.js',
      ignoreCase: true,
    })
    assert.equal(res.status, 200, res.text)
    assert.equal(res.json.engine, 'grep')
    assert.equal(res.json.total, 2)
    assert.equal(res.json.truncated, false)
    assert.deepEqual(res.json.matches, [
      { path: 'lib/b.js', line: 7, text: 'hello needle' },
      { path: 'lib/c.js', line: 12, text: 'x needle y' },
    ])
    assert.equal('column' in res.json.matches[0], false)
    assert.equal(h.scripts.length, 1)
    const script = h.scripts[0]!
    assert.ok(script.includes('@@RDV_SEARCH_ENGINE:grep@@'))
    assert.ok(script.includes("grep -rn '--include=*.js' -E -i -- 'needle' ."), script)
    const grepLine = script.split('\n').find(line => line.includes('grep -rn')) ?? ''
    assert.ok(!grepLine.includes('--color'))

    h.spawnImpl.fn = () => ({
      stdout: '@@RDV_SEARCH_ENGINE:grep@@\n./lib/b.js:7:needle\n',
      code: 0,
    })
    const fixed = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
      fixedStrings: true,
    })
    assert.equal(fixed.status, 200)
    const fixedScript = h.scripts[1]!
    assert.ok(fixedScript.includes("grep -rn -F -- 'needle' ."), fixedScript)
    assert.ok(!fixedScript.includes(' -E '))
  })
})

test('POST /v1/fs/search treats exit 1 as an empty 200 result and caps matches with maxResults', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app')
    h.spawnImpl.fn = () => ({ stdout: '@@RDV_SEARCH_ENGINE:rg@@\n', code: 1 })
    const emptyRg = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'nothing',
    })
    assert.equal(emptyRg.status, 200, emptyRg.text)
    assert.deepEqual(emptyRg.json, {
      ok: true,
      engine: 'rg',
      remote: 'wsl:Ubuntu:/home/dev/app',
      total: 0,
      truncated: false,
      matches: [],
    })

    h.spawnImpl.fn = () => ({ stdout: '@@RDV_SEARCH_ENGINE:grep@@\n', code: 1 })
    const emptyGrep = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'nothing',
    })
    assert.equal(emptyGrep.status, 200)
    assert.equal(emptyGrep.json.engine, 'grep')
    assert.equal(emptyGrep.json.total, 0)
    assert.deepEqual(emptyGrep.json.matches, [])

    const fiveLines = Array.from({ length: 5 }, (_, i) => `./f${String(i + 1)}.txt:${String(i + 1)}:1:needle ${String(i + 1)}`)
    h.spawnImpl.fn = () => ({
      stdout: `@@RDV_SEARCH_ENGINE:rg@@\n${fiveLines.join('\n')}\n`,
      code: 0,
    })
    const capped = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
      maxResults: 2,
    })
    assert.equal(capped.status, 200, capped.text)
    assert.equal(capped.json.total, 5)
    assert.equal(capped.json.truncated, true)
    assert.equal(capped.json.matches.length, 2)
    assert.deepEqual(capped.json.matches.map((m: any) => m.path), ['f1.txt', 'f2.txt'])

    const exact = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
      maxResults: 5,
    })
    assert.equal(exact.json.total, 5)
    assert.equal(exact.json.truncated, false)
    assert.equal(exact.json.matches.length, 5)
  })
})

test('POST /v1/fs/search maps exit 2 errors and invalid patterns to the right HTTP statuses', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app')

    h.spawnImpl.fn = () => ({
      stdout: '@@RDV_SEARCH_ENGINE:rg@@\n',
      stderr: 'rg: ./secret: Permission denied (os error 13)\n',
      code: 2,
    })
    const operational = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
    })
    assert.equal(operational.status, 502, operational.text)
    assert.equal(operational.json.ok, false)
    assert.equal(operational.json.code, 'fs_failed')
    assert.match(operational.json.error, /Permission denied/u)

    h.spawnImpl.fn = () => ({
      stdout: '@@RDV_SEARCH_ENGINE:rg@@\n',
      stderr: 'regex parse error:\n    [\n    ^\nerror: unclosed character class\n',
      code: 2,
    })
    const badRg = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: '[',
    })
    assert.equal(badRg.status, 400, badRg.text)
    assert.equal(badRg.json.code, 'invalid_request')

    h.spawnImpl.fn = () => ({
      stdout: '@@RDV_SEARCH_ENGINE:grep@@\n',
      stderr: 'grep: Unmatched [ or [^\n',
      code: 2,
    })
    const badGrep = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: '[',
    })
    assert.equal(badGrep.status, 400, badGrep.text)
    assert.equal(badGrep.json.code, 'invalid_request')

    for (const body of [
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: '' },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' } },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', maxResults: 0 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', maxResults: 1001 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', maxResults: 1.5 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', timeoutMs: 999 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', timeoutMs: 600001 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', timeoutMs: 1000.5 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', fixedStrings: 'yes' },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', ignoreCase: 1 },
      { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', glob: '' },
    ]) {
      const invalid = await postJson(h, '/v1/fs/search', body)
      assert.equal(invalid.status, 400, `${JSON.stringify(body)} -> ${invalid.status} ${invalid.text}`)
      assert.equal(invalid.json.code, 'invalid_request')
    }
  })
})

test('search uses the configured remoteRipgrep command and maps timeout/abort results to operational errors', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app')
    h.spawnImpl.fn = () => ({ stdout: '@@RDV_SEARCH_ENGINE:rg@@\n', code: 1 })
    const res = await postJson(h, '/v1/fs/search', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      pattern: 'needle',
    })
    assert.equal(res.status, 200)
    assert.ok(h.scripts[0]!.includes("command -v 'my-rg'"))
    assert.ok(h.scripts[0]!.includes("'my-rg' --vimgrep"))

    const stubOps = new RemoteGatewayOps({
      world: h.world,
      fs: h.fs,
      shell: {
        execute: async () => ({
          result: async () => ({
            exitCode: null,
            signal: null,
            timedOut: true,
            aborted: false,
            timeoutMs: 1000,
            stdout: { text: '', truncated: false },
            stderr: { text: '', truncated: false },
            sandbox: { mode: 'danger-full-access', denied: false },
          }),
        }),
      } as unknown as RemoteShellBranch,
    })
    await assert.rejects(
      () => stubOps.search({ remote: { machine: 'Ubuntu', path: '/home/dev/app' }, pattern: 'x', timeoutMs: 1000 }),
      /timed out/u,
    )
    const abortController = new AbortController()
    abortController.abort()
    const abortOps = new RemoteGatewayOps({
      world: h.world,
      fs: h.fs,
      shell: {
        execute: async () => ({
          result: async () => ({
            exitCode: null,
            signal: null,
            timedOut: false,
            aborted: true,
            timeoutMs: 1000,
            stdout: { text: '', truncated: false },
            stderr: { text: '', truncated: false },
            sandbox: { mode: 'danger-full-access', denied: false },
          }),
        }),
      } as unknown as RemoteShellBranch,
    })
    await assert.rejects(
      () => abortOps.search({
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        pattern: 'x',
        signal: abortController.signal,
      }),
      (err: FsError) => err.code === 'FS_ABORTED',
    )
  }, { remoteRipgrep: 'my-rg' })
})

// ── HTTP: download ──────────────────────────────────────────────────────────

test('POST /v1/fs/download streams binary content with headers and maps missing/directory/root', async () => {
  await withGateway(async (h) => {
    const payload = Buffer.alloc(256 * 300)
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 256
    assert.equal(payload[0], 0x00)
    assert.equal(payload[255], 0xff)
    seedFile(h, '/home/dev/app/bin/payload.bin', payload)
    seedDir(h, '/home/dev/app/emptydir')

    const listing = await postJson(h, '/v1/fs/list', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/bin' },
    })
    assert.equal(listing.status, 200)
    const version = listing.json.entries[0].version as string

    const res = await postJson(h, '/v1/fs/download', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/bin/payload.bin' },
    })
    assert.equal(res.status, 200, res.text)
    assert.equal(res.headers['content-type'], 'application/octet-stream')
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.headers['x-remote-path'], encodeURIComponent('/home/dev/app/bin/payload.bin'))
    assert.equal(res.headers['content-length'], String(payload.length))
    assert.equal(res.headers['x-file-version'], version)
    assert.ok(res.body.equals(payload))

    const relative = await postJson(h, '/v1/fs/download', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/bin' },
      path: 'payload.bin',
    })
    assert.equal(relative.status, 200)
    assert.equal(relative.headers['x-remote-path'], encodeURIComponent('/home/dev/app/bin/payload.bin'))
    assert.ok(relative.body.equals(payload))

    const missing = await postJson(h, '/v1/fs/download', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/bin/nope.bin' },
    })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.code, 'FS_NOT_FOUND')

    const directory = await postJson(h, '/v1/fs/download', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/emptydir' },
    })
    assert.equal(directory.status, 400)
    assert.equal(directory.json.code, 'FS_NOT_REGULAR_FILE')

    const root = await postJson(h, '/v1/fs/download', {
      remote: { machine: 'Ubuntu', path: '/' },
    })
    assert.equal(root.status, 400)
    assert.equal(root.json.code, 'invalid_request')
  })
})

// ── HTTP: upload ────────────────────────────────────────────────────────────

test('POST /v1/fs/upload streams binary content > 2 MiB, reports operation/bytes/version, and has no temp leftovers', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app/uploads')
    const small = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7) % 256))
    assert.equal(small[0], 0)

    const created = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads/new.bin'), {
      body: small,
      headers: { 'Content-Type': 'application/octet-stream' },
    })
    assert.equal(created.status, 200, created.text)
    assert.equal(created.json.ok, true)
    assert.equal(created.json.path, '/home/dev/app/uploads/new.bin')
    assert.equal(created.json.remote, 'wsl:Ubuntu:/home/dev/app/uploads/new.bin')
    assert.equal(created.json.operation, 'create')
    assert.equal(created.json.bytes, small.length)
    assert.equal(typeof created.json.version, 'string')
    assert.ok(created.json.version.length > 0)
    assert.ok(readFileSync(wslHostPath(h, '/home/dev/app/uploads/new.bin')).equals(small))
    assert.deepEqual(tempNames(wslHostPath(h, '/home/dev/app/uploads')), [])

    const replacement = patternBuffer(4096, 3)
    const updated = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads/new.bin', {
      expectedVersion: created.json.version,
    }), { body: replacement })
    assert.equal(updated.status, 200, updated.text)
    assert.equal(updated.json.operation, 'update')
    assert.equal(updated.json.bytes, replacement.length)
    assert.notEqual(updated.json.version, created.json.version)
    assert.ok(readFileSync(wslHostPath(h, '/home/dev/app/uploads/new.bin')).equals(replacement))

    const big = Buffer.alloc(2.5 * 1024 * 1024)
    for (let i = 0; i < big.length; i += 1) big[i] = (i * 13 + 5) & 0xff
    assert.ok(big.length > 2 * 1024 * 1024)
    const bigRes = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads/big.bin'), {
      body: big,
      headers: { 'Content-Type': 'application/octet-stream' },
    })
    assert.equal(bigRes.status, 200, bigRes.text)
    assert.equal(bigRes.json.operation, 'create')
    assert.equal(bigRes.json.bytes, big.length)
    assert.ok(readFileSync(wslHostPath(h, '/home/dev/app/uploads/big.bin')).equals(big))
    assert.deepEqual(tempNames(wslHostPath(h, '/home/dev/app/uploads')), [])

    // A regular write of this size still hits the 2 MiB JSON body cap.
    const jsonCap = await postJson(h, '/v1/fs/write', {
      remote: { machine: 'Ubuntu', path: '/home/dev/app/uploads/via-json.bin' },
      content: 'x'.repeat(2 * 1024 * 1024 + 16),
    })
    assert.equal(jsonCap.status, 413)
    assert.equal(jsonCap.json.code, 'payload_too_large')
    assert.equal(existsSync(wslHostPath(h, '/home/dev/app/uploads/via-json.bin')), false)
  })
})

test('POST /v1/fs/upload guards createOnly and expectedVersion, and honors mkdirp=1 vs mkdirp=0', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app')
    const original = Buffer.from('original content\n')
    seedFile(h, '/home/dev/app/existing.txt', original)

    const createOnlyExisting = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/existing.txt', {
      createOnly: '1',
    }), { body: Buffer.from('should not land') })
    assert.equal(createOnlyExisting.status, 409, createOnlyExisting.text)
    assert.equal(createOnlyExisting.json.code, 'FS_NOT_OBSERVED')
    assert.ok(readFileSync(wslHostPath(h, '/home/dev/app/existing.txt')).equals(original))
    assert.deepEqual(tempNames(wslHostPath(h, '/home/dev/app')), [])

    const createOnlyNew = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/brand-new.txt', {
      createOnly: '1',
    }), { body: Buffer.from('fresh') })
    assert.equal(createOnlyNew.status, 200, createOnlyNew.text)
    assert.equal(createOnlyNew.json.operation, 'create')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/brand-new.txt'), 'utf8'), 'fresh')

    const stale = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/brand-new.txt', {
      expectedVersion: 'not-the-version',
    }), { body: Buffer.from('stale write') })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.code, 'FS_STALE_VERSION')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/brand-new.txt'), 'utf8'), 'fresh')
    assert.deepEqual(tempNames(wslHostPath(h, '/home/dev/app')), [])

    const good = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/brand-new.txt', {
      expectedVersion: createOnlyNew.json.version,
    }), { body: Buffer.from('updated') })
    assert.equal(good.status, 200, good.text)
    assert.equal(good.json.operation, 'update')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/brand-new.txt'), 'utf8'), 'updated')

    // mkdirp defaults true: nested parents are created.
    const nested = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/deep/a/b/c.bin'), {
      body: Buffer.from('nested'),
    })
    assert.equal(nested.status, 200, nested.text)
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/deep/a/b/c.bin'), 'utf8'), 'nested')

    const mkdirp1 = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/deep2/x/y.bin', {
      mkdirp: '1',
    }), { body: Buffer.from('mk1') })
    assert.equal(mkdirp1.status, 200, mkdirp1.text)
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/deep2/x/y.bin'), 'utf8'), 'mk1')

    // mkdirp=0 refuses missing parents, but works when the parent exists.
    const missingParent = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/missing-parent/sub/z.bin', {
      mkdirp: '0',
    }), { body: Buffer.from('nope') })
    assert.equal(missingParent.status, 404, missingParent.text)
    assert.equal(missingParent.json.code, 'FS_NOT_FOUND')
    assert.equal(existsSync(wslHostPath(h, '/home/dev/app/missing-parent')), false)

    const falseFlag = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/missing-parent-2/z.bin', {
      mkdirp: 'false',
    }), { body: Buffer.from('nope') })
    assert.equal(falseFlag.status, 404)
    assert.equal(falseFlag.json.code, 'FS_NOT_FOUND')

    const existingParent = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads-existing/flat.bin', {
      mkdirp: '0',
    }), { body: Buffer.from('flat') })
    assert.equal(existingParent.status, 404)
    seedDir(h, '/home/dev/app/uploads-existing')
    const flatOk = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads-existing/flat.bin', {
      mkdirp: 'false',
    }), { body: Buffer.from('flat') })
    assert.equal(flatOk.status, 200, flatOk.text)
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/uploads-existing/flat.bin'), 'utf8'), 'flat')

    // A file standing in for the parent directory is refused as not-a-directory.
    seedFile(h, '/home/dev/app/plain.txt', 'x')
    const fileParent = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/plain.txt/child.bin', {
      mkdirp: '0',
    }), { body: Buffer.from('nope') })
    assert.equal(fileParent.status, 400, fileParent.text)
    assert.equal(fileParent.json.code, 'FS_NOT_DIRECTORY')

    // Invalid query inputs are rejected with 400 invalid_request.
    for (const url of [
      `/v1/fs/upload?path=${encodeURIComponent('/home/dev/app/x')}`,
      '/v1/fs/upload?machine=Ubuntu&path=relative/x',
      uploadUrl('Ubuntu', '/home/dev/app/x', { createOnly: 'maybe' }),
      uploadUrl('Ubuntu', '/home/dev/app/x', { mkdirp: '2' }),
    ]) {
      const invalid = await call(h, 'POST', url, { body: Buffer.from('x') })
      assert.equal(invalid.status, 400, `${url}: ${invalid.status} ${invalid.text}`)
      assert.equal(invalid.json.code, 'invalid_request')
    }
  })
})

test('POST /v1/fs/upload maps maxFileBytes overflow to 413 payload_too_large and cleans up temp files', async () => {
  await withGateway(async (h) => {
    seedDir(h, '/home/dev/app/uploads')
    const exact = patternBuffer(4096, 1)
    const fits = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads/exact.bin'), {
      body: exact,
    })
    assert.equal(fits.status, 200, fits.text)
    assert.equal(fits.json.bytes, 4096)
    assert.ok(readFileSync(wslHostPath(h, '/home/dev/app/uploads/exact.bin')).equals(exact))

    const oversized = patternBuffer(4097, 2)
    const res = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploads/oversized.bin'), {
      body: oversized,
    })
    assert.equal(res.status, 413, res.text)
    assert.equal(res.json.ok, false)
    assert.equal(res.json.code, 'payload_too_large')
    assert.match(res.json.error, /maxFileBytes|exceeds/u)
    assert.equal(existsSync(wslHostPath(h, '/home/dev/app/uploads/oversized.bin')), false)
    assert.deepEqual(tempNames(wslHostPath(h, '/home/dev/app/uploads')), [])

    // Modestly over the cap also drains cleanly and leaves no temp behind.
    const muchOversized = patternBuffer(64 * 1024, 3)
    const res2 = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/newdir/big.bin'), {
      body: muchOversized,
    })
    assert.equal(res2.status, 413, res2.text)
    assert.equal(res2.json.code, 'payload_too_large')
    assert.equal(existsSync(wslHostPath(h, '/home/dev/app/newdir/big.bin')), false)
    assert.deepEqual(tempNames(wslHostPath(h, '/home/dev/app/newdir')), [])

    // The server stays healthy after an aborted early upload.
    const status = await call(h, 'GET', '/v1/status')
    assert.equal(status.status, 200)
  }, { maxFileBytes: 4096 })
})

// ── HTTP: zero-anchor guarantee across all Phase 2 routes ───────────────────

test('Phase 2 routes (list, search, download, upload) never create an anchor', async () => {
  await withGateway(async (h) => {
    seedFile(h, '/home/dev/app/a.txt', 'hello needle\n')
    seedFile(h, '/home/dev/app/out.bin', patternBuffer(512, 9))
    h.spawnImpl.fn = () => ({
      stdout: '@@RDV_SEARCH_ENGINE:rg@@\n./a.txt:1:7:hello needle\n',
      code: 0,
    })
    let anchorCalls = 0
    const world = h.world as unknown as { createAnchor: (...args: unknown[]) => string }
    const original = world.createAnchor
    world.createAnchor = () => {
      anchorCalls += 1
      throw new Error('createAnchor must not be called')
    }
    try {
      const list = await postJson(h, '/v1/fs/list', {
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
      })
      assert.equal(list.status, 200)
      const search = await postJson(h, '/v1/fs/search', {
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        pattern: 'needle',
      })
      assert.equal(search.status, 200)
      assert.equal(search.json.matches.length, 1)
      const download = await postJson(h, '/v1/fs/download', {
        remote: { machine: 'Ubuntu', path: '/home/dev/app/out.bin' },
      })
      assert.equal(download.status, 200)
      assert.ok(download.body.equals(patternBuffer(512, 9)))
      const upload = await call(h, 'POST', uploadUrl('Ubuntu', '/home/dev/app/uploaded.bin'), {
        body: Buffer.from('anchor-free'),
      })
      assert.equal(upload.status, 200, upload.text)
    } finally {
      world.createAnchor = original
    }
    assert.equal(anchorCalls, 0)
    assert.equal(h.world.anchors().length, 0)
    assert.equal(existsSync(h.anchorRoot), false)
    assert.equal(readdirSync(h.root).includes('anchors'), false)
  })
})

// ── Unit: remote-io streaming helpers over the SFTP fake ────────────────────

class FakeSftp {
  files = new Map<string, Buffer>()
  dirs = new Set<string>(['/'])
  failRenameOntoExisting = false
  hangStream = false

  private statsFor(_p: string, size: number, dir: boolean): Stats {
    return {
      isFile: () => !dir,
      isDirectory: () => dir,
      isSymbolicLink: () => false,
      size,
      mtime: 1_700_000_000,
      mtimeMs: 1_700_000_000_000,
    } as unknown as Stats
  }

  stat(p: string, cb: (err: Error | null, stats?: Stats) => void): void {
    const data = this.files.get(p)
    if (data !== undefined) return cb(null, this.statsFor(p, data.length, false))
    if (this.dirs.has(p)) return cb(null, this.statsFor(p, 0, true))
    cb(errno('ENOENT'))
  }

  lstat(p: string, cb: (err: Error | null, stats?: Stats) => void): void {
    this.stat(p, cb)
  }

  mkdir(p: string, cb: (err: Error | null) => void): void {
    if (this.files.has(p)) return cb(errno('EEXIST'))
    this.dirs.add(p)
    cb(null)
  }

  rename(from: string, to: string, cb: (err: Error | null) => void): void {
    if (this.failRenameOntoExisting && (this.files.has(to) || this.dirs.has(to))) {
      return cb(errno('EPERM'))
    }
    const data = this.files.get(from)
    if (data === undefined) return cb(errno('ENOENT'))
    this.files.delete(from)
    this.files.set(to, data)
    cb(null)
  }

  unlink(p: string, cb: (err: Error | null) => void): void {
    if (!this.files.delete(p)) return cb(errno('ENOENT'))
    cb(null)
  }

  createReadStream(p: string): Readable {
    const stream = new Readable({ read() {} })
    const data = this.files.get(p)
    queueMicrotask(() => {
      if (this.hangStream) return
      if (!data) {
        stream.destroy(errno('ENOENT'))
        return
      }
      const mid = Math.ceil(data.length / 2)
      if (mid > 0) stream.push(data.subarray(0, mid))
      if (data.length > mid) stream.push(data.subarray(mid))
      stream.push(null)
    })
    return stream
  }

  createWriteStream(p: string): Writable {
    const chunks: Buffer[] = []
    const files = this.files
    return new Writable({
      write(chunk: Buffer, _encoding, cb) {
        chunks.push(Buffer.from(chunk))
        cb()
      },
      final(cb) {
        files.set(p, Buffer.concat(chunks))
        cb()
      },
      destroy(err, cb) {
        // Leave any partially written bytes in the fake filesystem; the caller
        // is responsible for unlinking the temp path.
        if (chunks.length > 0) files.set(p, Buffer.concat(chunks))
        cb(err)
      },
    })
  }
}

function errno(code: string): Error {
  const err = new Error(code) as NodeJS.ErrnoException
  err.code = code
  return err
}

const asSftp = (fake: FakeSftp): SFTPWrapper => fake as unknown as SFTPWrapper
const TIMEOUT = 1000

test('openRemoteReadStream streams bytes, reports size/version, and maps refusals', async () => {
  const sftp = new FakeSftp()
  const bytes = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256))
  sftp.files.set('/data.bin', bytes)
  sftp.dirs.add('/folder')

  const opened = await openRemoteReadStream(asSftp(sftp), '/data.bin', undefined, TIMEOUT, 0)
  assert.equal(opened.size, bytes.length)
  assert.equal(typeof opened.version, 'string')
  assert.ok((await collectStream(opened.stream)).equals(bytes))

  await assert.rejects(
    () => openRemoteReadStream(asSftp(sftp), '/missing.bin', undefined, TIMEOUT, 0),
    (err: FsError) => err.code === 'FS_NOT_FOUND',
  )
  await assert.rejects(
    () => openRemoteReadStream(asSftp(sftp), '/folder', undefined, TIMEOUT, 0),
    (err: FsError) => err.code === 'FS_NOT_REGULAR_FILE',
  )
  await assert.rejects(
    () => openRemoteReadStream(asSftp(sftp), '/data.bin', undefined, TIMEOUT, 16),
    (err: FsError) => err.code === 'FS_TOO_LARGE',
  )
  await assert.rejects(
    () => openRemoteReadStream(asSftp(sftp), '/data.bin', AbortSignal.abort(), TIMEOUT, 0),
    (err: FsError) => err.code === 'FS_ABORTED',
  )

  sftp.hangStream = true
  const controller = new AbortController()
  const hanging = await openRemoteReadStream(asSftp(sftp), '/data.bin', controller.signal, TIMEOUT, 0)
  const pending = collectStream(hanging.stream)
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  await assert.rejects(pending, (err: FsError) => err.code === 'FS_ABORTED')
})

test('writeRemoteBytesStream creates/updates atomically with guards, caps, mkdirp, and abort cleanup', async () => {
  const sftp = new FakeSftp()
  sftp.dirs.add('/home')
  sftp.dirs.add('/home/dev')

  const first = await writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', chunksOf(
    Buffer.from([0, 1, 2, 3]),
    Buffer.from([4, 5, 6]),
  ), { timeoutMs: TIMEOUT })
  assert.equal(first.operation, 'create')
  assert.equal(first.bytes, 7)
  assert.equal(typeof first.version, 'string')
  assert.deepEqual([...sftp.files.get('/home/dev/out.bin')!], [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual([...sftp.files.keys()].filter(name => name.includes('.dsh-rdv-tmp-')), [])

  const updated = await writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', chunksOf(
    Buffer.from('replaced'),
  ), { intent: { kind: 'replaceIfVersion', version: first.version }, timeoutMs: TIMEOUT })
  assert.equal(updated.operation, 'update')
  assert.equal(updated.bytes, 8)
  assert.equal(sftp.files.get('/home/dev/out.bin')?.toString('utf8'), 'replaced')

  await assert.rejects(
    () => writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', chunksOf(Buffer.from('x')), {
      intent: { kind: 'createIfAbsent' }, timeoutMs: TIMEOUT,
    }),
    (err: FsError) => err.code === 'FS_NOT_OBSERVED',
  )
  await assert.rejects(
    () => writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', chunksOf(Buffer.from('x')), {
      intent: { kind: 'replaceIfVersion', version: 'stale' as never }, timeoutMs: TIMEOUT,
    }),
    (err: FsError) => err.code === 'FS_STALE_VERSION',
  )
  await assert.rejects(
    () => writeRemoteBytesStream(asSftp(sftp), '/home/dev', chunksOf(Buffer.from('x')), { timeoutMs: TIMEOUT }),
    (err: FsError) => err.code === 'FS_NOT_REGULAR_FILE',
  )

  // mkdirp default creates missing parents; mkdirp:false refuses them.
  const nested = await writeRemoteBytesStream(asSftp(sftp), '/home/dev/new/sub/n.txt', chunksOf(
    Buffer.from('nested'),
  ), { timeoutMs: TIMEOUT })
  assert.equal(nested.operation, 'create')
  assert.equal(sftp.files.get('/home/dev/new/sub/n.txt')?.toString('utf8'), 'nested')
  assert.ok(sftp.dirs.has('/home/dev/new/sub'))
  await assert.rejects(
    () => writeRemoteBytesStream(asSftp(sftp), '/home/dev/missing/n.txt', chunksOf(Buffer.from('x')), {
      mkdirp: false, timeoutMs: TIMEOUT,
    }),
    (err: FsError) => err.code === 'FS_NOT_FOUND',
  )
  const noMkdirp = await writeRemoteBytesStream(asSftp(sftp), '/home/dev/flat.txt', chunksOf(
    Buffer.from('flat'),
  ), { mkdirp: false, timeoutMs: TIMEOUT })
  assert.equal(noMkdirp.operation, 'create')
  assert.equal(sftp.files.get('/home/dev/flat.txt')?.toString('utf8'), 'flat')

  // maxBytes stops mid-stream, cleans the temp file, and keeps the old target.
  await assert.rejects(
    () => writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', chunksOf(
      Buffer.alloc(4, 0x61), Buffer.alloc(4, 0x62),
    ), { maxBytes: 6, timeoutMs: TIMEOUT }),
    (err: FsError) => err.code === 'FS_TOO_LARGE' && /maxFileBytes/u.test(err.message),
  )
  assert.equal(sftp.files.get('/home/dev/out.bin')?.toString('utf8'), 'replaced')
  assert.deepEqual([...sftp.files.keys()].filter(name => name.includes('.dsh-rdv-tmp-')), [])

  // Abort mid-source removes the temp file and leaves the target untouched.
  const controller = new AbortController()
  async function* abortingSource(): AsyncGenerator<Uint8Array> {
    yield Buffer.from('partial')
    controller.abort()
    yield Buffer.from('never')
  }
  await assert.rejects(
    () => writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', abortingSource(), {
      signal: controller.signal, timeoutMs: TIMEOUT,
    }),
    (err: FsError) => err.code === 'FS_ABORTED',
  )
  assert.equal(sftp.files.get('/home/dev/out.bin')?.toString('utf8'), 'replaced')
  assert.deepEqual([...sftp.files.keys()].filter(name => name.includes('.dsh-rdv-tmp-')), [])

  // A server that refuses rename onto an existing file still updates via unlink+rename.
  sftp.failRenameOntoExisting = true
  const fallback = await writeRemoteBytesStream(asSftp(sftp), '/home/dev/out.bin', chunksOf(
    Buffer.from('via-fallback'),
  ), { timeoutMs: TIMEOUT })
  assert.equal(fallback.operation, 'update')
  assert.equal(sftp.files.get('/home/dev/out.bin')?.toString('utf8'), 'via-fallback')
  assert.deepEqual([...sftp.files.keys()].filter(name => name.includes('.dsh-rdv-tmp-')), [])
})

// ── Unit: wsl-io streaming helpers on a real temp tree ──────────────────────

function resolverFor(root: string): WslPathResolver {
  return (_distro, linuxPath) => path.join(root, ...linuxPath.split('/').filter(Boolean))
}

async function withTempRoot(fn: (root: string, opts: WslIoOptions) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rdv-wsl-p2-'))
  try {
    await fn(root, { resolve: resolverFor(root) })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('openWslReadStream streams bytes, reports size/version, and maps refusals', async () => {
  await withTempRoot(async (root, opts) => {
    const bytes = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256))
    await mkdir(path.join(root, 'data'), { recursive: true })
    await writeFile(path.join(root, 'data', 'a.bin'), bytes)
    await mkdir(path.join(root, 'data', 'folder'), { recursive: true })

    const opened = await openWslReadStream('Ubuntu', '/data/a.bin', undefined, 0, opts)
    assert.equal(opened.size, bytes.length)
    assert.equal(typeof opened.version, 'string')
    assert.ok((await collectStream(opened.stream)).equals(bytes))

    await assert.rejects(
      () => openWslReadStream('Ubuntu', '/data/missing.bin', undefined, 0, opts),
      (err: FsError) => err.code === 'FS_NOT_FOUND',
    )
    await assert.rejects(
      () => openWslReadStream('Ubuntu', '/data/folder', undefined, 0, opts),
      (err: FsError) => err.code === 'FS_NOT_REGULAR_FILE',
    )
    await assert.rejects(
      () => openWslReadStream('Ubuntu', '/data/a.bin', undefined, 10, opts),
      (err: FsError) => err.code === 'FS_TOO_LARGE',
    )
    await assert.rejects(
      () => openWslReadStream('Ubuntu', '/data/a.bin', AbortSignal.abort(), 0, opts),
      (err: FsError) => err.code === 'FS_ABORTED',
    )

    const controller = new AbortController()
    const opened2 = await openWslReadStream('Ubuntu', '/data/a.bin', controller.signal, 0, opts)
    controller.abort()
    await assert.rejects(collectStream(opened2.stream), (err: FsError) => err.code === 'FS_ABORTED')
  })
})

test('writeWslBytesStream creates/updates with guards, caps, mkdirp, and abort cleanup', async () => {
  await withTempRoot(async (root, opts) => {
    await mkdir(path.join(root, 'home', 'dev'), { recursive: true })
    const host = (...parts: string[]): string => path.join(root, 'home', 'dev', ...parts)
    const tempIn = (dir: string): string[] => {
      try {
        return readdirSync(dir).filter(name => name.includes('.dsh-rdv-tmp-'))
      } catch {
        return []
      }
    }

    const first = await writeWslBytesStream('Ubuntu', '/home/dev/out.bin', chunksOf(
      Buffer.from([0, 1, 2, 3]),
      Buffer.from([4, 5, 6]),
    ), { wslIo: opts })
    assert.equal(first.operation, 'create')
    assert.equal(first.bytes, 7)
    assert.equal(typeof first.version, 'string')
    assert.deepEqual([...await readFile(host('out.bin'))], [0, 1, 2, 3, 4, 5, 6])
    assert.deepEqual(tempIn(host()), [])

    const updated = await writeWslBytesStream('Ubuntu', '/home/dev/out.bin', chunksOf(
      Buffer.from('replaced'),
    ), { intent: { kind: 'replaceIfVersion', version: first.version }, wslIo: opts })
    assert.equal(updated.operation, 'update')
    assert.equal(updated.bytes, 8)
    assert.equal(await readFile(host('out.bin'), 'utf8'), 'replaced')

    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/out.bin', chunksOf(Buffer.from('x')), {
        intent: { kind: 'createIfAbsent' }, wslIo: opts,
      }),
      (err: FsError) => err.code === 'FS_NOT_OBSERVED',
    )
    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/out.bin', chunksOf(Buffer.from('x')), {
        intent: { kind: 'replaceIfVersion', version: 'stale' as never }, wslIo: opts,
      }),
      (err: FsError) => err.code === 'FS_STALE_VERSION',
    )
    await mkdir(host('somedir'))
    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/somedir', chunksOf(Buffer.from('x')), { wslIo: opts }),
      (err: FsError) => err.code === 'FS_NOT_REGULAR_FILE',
    )

    // mkdirp default creates parents; mkdirp:false refuses missing ones.
    const nested = await writeWslBytesStream('Ubuntu', '/home/dev/new/sub/n.txt', chunksOf(
      Buffer.from('nested'),
    ), { wslIo: opts })
    assert.equal(nested.operation, 'create')
    assert.equal(await readFile(host('new', 'sub', 'n.txt'), 'utf8'), 'nested')
    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/missing-2/n.txt', chunksOf(Buffer.from('x')), {
        mkdirp: false, wslIo: opts,
      }),
      (err: FsError) => err.code === 'FS_NOT_FOUND',
    )
    const flat = await writeWslBytesStream('Ubuntu', '/home/dev/flat.txt', chunksOf(Buffer.from('flat')), {
      mkdirp: false, wslIo: opts,
    })
    assert.equal(flat.operation, 'create')
    assert.equal(await readFile(host('flat.txt'), 'utf8'), 'flat')
    await writeFile(host('afile'), 'x')
    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/afile/child.txt', chunksOf(Buffer.from('x')), {
        mkdirp: false, wslIo: opts,
      }),
      (err: FsError) => err.code === 'FS_NOT_DIRECTORY',
    )

    // maxBytes stops mid-stream, removes the temp file, and keeps the old target.
    const tooLarge = writeWslBytesStream('Ubuntu', '/home/dev/out.bin', chunksOf(
      Buffer.alloc(4, 0x61), Buffer.alloc(4, 0x62),
    ), { maxBytes: 6, wslIo: opts })
    await assert.rejects(tooLarge, (err: FsError) => err.code === 'FS_TOO_LARGE' && /maxFileBytes/u.test(err.message))
    assert.equal(await readFile(host('out.bin'), 'utf8'), 'replaced')
    assert.deepEqual(tempIn(host()), [])

    // Abort mid-source removes the temp file and leaves the target untouched.
    const controller = new AbortController()
    async function* abortingSource(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('partial')
      controller.abort()
      yield Buffer.from('never')
    }
    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/out.bin', abortingSource(), {
        signal: controller.signal, wslIo: opts,
      }),
      (err: FsError) => err.code === 'FS_ABORTED',
    )
    assert.equal(await readFile(host('out.bin'), 'utf8'), 'replaced')
    assert.deepEqual(tempIn(host()), [])

    // An already-aborted signal refuses before creating a temp file.
    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      () => writeWslBytesStream('Ubuntu', '/home/dev/pre.bin', chunksOf(Buffer.from('x')), {
        signal: preAborted.signal, wslIo: opts,
      }),
      (err: FsError) => err.code === 'FS_ABORTED',
    )
    assert.equal(existsSync(host('pre.bin')), false)
    assert.deepEqual(tempIn(host()), [])
  })
})
