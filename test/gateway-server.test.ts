import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import {
  Config,
  defaultGatewayEndpointFile,
  resolveGatewayEndpointFile,
  type Config as ResolvedConfig,
  type GatewayConfig,
} from '../src/config.ts'
import { RemoteWorld } from '../src/world.ts'
import type { MachineRef } from '../src/world.ts'
import { RoutingFileSystem } from '../src/fs-router.ts'
import { RemoteShellBranch } from '../src/shell-router.ts'
import {
  GatewayInputError,
  RemoteGatewayOps,
  buildCompactUnifiedDiff,
  formatGatewayRemote,
  resolveRemoteTarget,
  splitLines,
} from '../src/gateway-ops.ts'
import {
  DEFAULT_MAX_BODY_BYTES,
  ENDPOINT_VERSION,
  GatewayHttpServer,
  type GatewayEndpoint,
} from '../src/gateway-server.ts'
import {
  REMOTE_GATEWAY_USAGE,
  parseRemoteGatewayCommand,
  registerGatewayCommand,
  remoteGatewayCommand,
  renderGatewayStatus,
} from '../src/gateway-command.ts'
import { inject } from '../src/index.ts'
import type { WslDetection } from '../src/wsl.ts'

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

interface SpawnScriptState {
  stdout?: string
  stderr?: string
  exitCode?: number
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
  spawn: SpawnScriptState
}

async function bootGateway(options: { endpointFile?: string } = {}): Promise<GatewayHarness> {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-gateway-'))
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
  const spawn: SpawnScriptState = {}
  const branch = new RemoteShellBranch(world, {
    spawnProcess: (args) => {
      const script = args[args.length - 1] ?? ''
      scripts.push(script)
      if (spawn.failure !== undefined) return fakeChild({ error: spawn.failure })
      return fakeChild({
        stdout: ['@@RDV_PID:4242\n', spawn.stdout ?? 'ok\n'],
        ...(spawn.stderr === undefined ? {} : { stderr: [spawn.stderr] }),
        code: spawn.exitCode ?? 0,
      })
    },
    killProcess: () => {},
  })
  const ops = new RemoteGatewayOps({ world, fs, shell: branch })
  const endpointFile = options.endpointFile ?? path.join(root, 'remote', 'server.json')
  const server = new GatewayHttpServer({
    ops,
    endpointFile: () => endpointFile,
    logger: { warn: () => {} },
  })
  const status = await server.start(0)
  assert.equal(status.listening, true)
  const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8')) as GatewayEndpoint
  return { root, wslRoot, anchorRoot, world, fs, branch, ops, server, endpointFile, endpoint, scripts, spawn }
}

async function withGateway(
  fn: (h: GatewayHarness) => Promise<void>,
  options: { endpointFile?: string } = {},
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

function seedFile(h: GatewayHarness, linuxPath: string, content: string): void {
  const host = wslHostPath(h, linuxPath)
  mkdirSync(path.dirname(host), { recursive: true })
  writeFileSync(host, content, 'utf8')
}

interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  body: string
  json: any
}

interface CallOptions {
  body?: string | Buffer
  token?: string | null
  host?: string
}

function call(h: GatewayHarness, method: string, pathname: string, options: CallOptions = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8')
    const headers: Record<string, string> = {}
    if (options.host !== undefined) headers.Host = options.host
    if (options.token !== null) headers.Authorization = `Bearer ${options.token ?? h.endpoint.token}`
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = String(payload.length)
    }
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
        const text = Buffer.concat(chunks).toString('utf8')
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

test('gateway config defaults and endpoint resolution precedence', () => {
  const resolved = Config({})
  assert.deepEqual(resolved.gateway, { autoStart: true, port: 0, endpointFile: '' })

  const named = path.join(tmpdir(), 'rdv-named-endpoint.json')
  const remoteDir = path.join(tmpdir(), 'rdv-remote-dir')
  const home = path.join(tmpdir(), 'rdv-fake-dsh-home')
  assert.equal(
    defaultGatewayEndpointFile({ DSH_REMOTE_ENDPOINT: ` ${named} `, DSH_REMOTE_DIR: remoteDir, DSH_HOME: home }),
    named,
  )
  assert.equal(
    defaultGatewayEndpointFile({ DSH_REMOTE_DIR: ` ${remoteDir} `, DSH_HOME: home, DSH_REMOTE_ENDPOINT: '   ' }),
    path.join(remoteDir, 'server.json'),
  )
  assert.equal(
    defaultGatewayEndpointFile({ DSH_HOME: ` ${home} ` }),
    path.join(home, 'remote', 'server.json'),
  )
  assert.equal(
    defaultGatewayEndpointFile({}),
    path.join(homedir(), '.dsh', 'remote', 'server.json'),
  )
  assert.equal(
    resolveGatewayEndpointFile({ autoStart: true, port: 0, endpointFile: '  ' }, { DSH_REMOTE_ENDPOINT: named }),
    named,
  )
  assert.equal(
    resolveGatewayEndpointFile({ autoStart: true, port: 0, endpointFile: ` ${named} ` }, { DSH_REMOTE_ENDPOINT: remoteDir }),
    named,
  )
  assert.equal(
    resolveGatewayEndpointFile(undefined, { DSH_HOME: home }),
    path.join(home, 'remote', 'server.json'),
  )
  assert.equal(inject.includes('commands'), false)
})

test('discovery file is written atomically and stop removes only its own pid+token file', async () => {
  await withGateway(async (h) => {
    assert.equal(h.endpoint.version, ENDPOINT_VERSION)
    assert.equal(h.endpoint.url, `http://127.0.0.1:${String(h.endpoint.port)}`)
    assert.equal(h.endpoint.pid, process.pid)
    assert.match(h.endpoint.token, /^[0-9a-f]{64}$/u)
    assert.ok(!Number.isNaN(Date.parse(h.endpoint.startedAt)))
    assert.deepEqual(
      readdirSync(path.dirname(h.endpointFile)).filter(name => name.endsWith('.tmp')),
      [],
    )

    // A different token at the same path is not this server's file to remove.
    const replacement = { ...h.endpoint, token: 'a'.repeat(64) }
    writeFileSync(h.endpointFile, `${JSON.stringify(replacement, null, 2)}\n`, 'utf8')
    await h.server.stop()
    assert.deepEqual(JSON.parse(readFileSync(h.endpointFile, 'utf8')), replacement)

    // Restart with a fresh token, then replace the file with another pid.
    const second = await h.server.start(0)
    assert.equal(second.listening, true)
    const secondEndpoint = JSON.parse(readFileSync(h.endpointFile, 'utf8')) as GatewayEndpoint
    assert.notEqual(secondEndpoint.token, h.endpoint.token)
    const foreignPid = { ...secondEndpoint, pid: process.pid + 1 }
    writeFileSync(h.endpointFile, `${JSON.stringify(foreignPid, null, 2)}\n`, 'utf8')
    await h.server.stop()
    assert.deepEqual(JSON.parse(readFileSync(h.endpointFile, 'utf8')), foreignPid)

    // A normal stop removes its own discovery file.
    await h.server.start(0)
    assert.equal(existsSync(h.endpointFile), true)
    await h.server.stop()
    assert.equal(existsSync(h.endpointFile), false)
  })
})

test('loopback Host header, Bearer auth, and 2 MiB body cap are enforced', async () => {
  await withGateway(async (h) => {
    const badHost = await call(h, 'GET', '/v1/status', { host: 'evil.example.com' })
    assert.equal(badHost.status, 403)
    assert.equal(badHost.json.code, 'forbidden_host')
    const badHostNoToken = await call(h, 'GET', '/v1/status', { host: 'evil.example.com', token: null })
    assert.equal(badHostNoToken.status, 403)

    const localhost = await call(h, 'GET', '/v1/status', { host: `localhost:${String(h.endpoint.port)}` })
    assert.equal(localhost.status, 200)
    assert.equal(localhost.json.ok, true)
    assert.equal(localhost.json.version, 1)
    assert.equal(localhost.json.url, h.endpoint.url)
    assert.equal(localhost.json.port, h.endpoint.port)
    assert.equal(localhost.json.pid, process.pid)
    assert.equal(localhost.json.startedAt, h.endpoint.startedAt)
    assert.equal(localhost.json.machineCount, 1)
    assert.equal(localhost.json.anchorCount, 0)

    const missing = await call(h, 'GET', '/v1/status', { token: null })
    assert.equal(missing.status, 401)
    assert.equal(missing.json.code, 'unauthorized')
    assert.match(String(missing.headers['www-authenticate']), /Bearer/u)
    const wrong = await call(h, 'GET', '/v1/status', { token: 'b'.repeat(64) })
    assert.equal(wrong.status, 401)
    const valid = await call(h, 'GET', '/v1/status')
    assert.equal(valid.status, 200)

    assert.equal(DEFAULT_MAX_BODY_BYTES, 2 * 1024 * 1024)
    const huge = JSON.stringify({
      remote: { machine: 'Ubuntu', path: '/home/dev/app/big.txt' },
      content: 'x'.repeat(2 * 1024 * 1024),
    })
    assert.ok(Buffer.byteLength(huge, 'utf8') > DEFAULT_MAX_BODY_BYTES)
    const large = await call(h, 'POST', '/v1/fs/write', { body: huge })
    assert.equal(large.status, 413)
    assert.equal(large.json.code, 'payload_too_large')
    const after = await call(h, 'GET', '/v1/status')
    assert.equal(after.status, 200)

    const missingRoute = await call(h, 'GET', '/nope')
    assert.equal(missingRoute.status, 404)
    const wrongMethod = await call(h, 'GET', '/v1/exec')
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.allow, 'POST')
  })
})

test('GET /v1/remotes returns secret-free machine and anchor summaries', async () => {
  await withGateway(async (h) => {
    const result = await call(h, 'GET', '/v1/remotes')
    assert.equal(result.status, 200)
    assert.equal(result.json.available, true)
    assert.deepEqual(result.json.anchors, [])
    assert.equal(result.json.machines.length, 1)
    const machine = result.json.machines[0]
    assert.equal(machine.id, 'wsl:Ubuntu')
    assert.equal(machine.name, 'Ubuntu')
    assert.equal(machine.kind, 'wsl')
    assert.equal(machine.distro, 'Ubuntu')
    assert.equal('password' in machine, false)
    assert.equal('passphrase' in machine, false)
    assert.equal('privateKeyPath' in machine, false)
  })
})

test('gateway exec, read, edit, and write never create an anchor directory', async () => {
  await withGateway(async (h) => {
    seedFile(h, '/home/dev/app/a.txt', 'hello\nworld\n')
    let anchorCalls = 0
    const world = h.world as unknown as { createAnchor: (...args: unknown[]) => string }
    const original = world.createAnchor
    world.createAnchor = () => {
      anchorCalls += 1
      throw new Error('createAnchor must not be called')
    }
    try {
      const exec = await call(h, 'POST', '/v1/exec', {
        body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'pwd' }),
      })
      assert.equal(exec.status, 200)
      assert.equal(exec.json.ok, true)
      const read = await call(h, 'POST', '/v1/fs/read', {
        body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app/a.txt' } }),
      })
      assert.equal(read.status, 200)
      assert.equal(read.json.content, 'hello\nworld')
      const edit = await call(h, 'POST', '/v1/fs/edit', {
        body: JSON.stringify({
          remote: { machine: 'wsl:Ubuntu', path: '/home/dev/app/a.txt' },
          edits: [{ target: 'world', replacement: 'there' }],
        }),
      })
      assert.equal(edit.status, 200)
      const write = await call(h, 'POST', '/v1/fs/write', {
        body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app/b.txt' }, content: 'new\n' }),
      })
      assert.equal(write.status, 200)
    } finally {
      world.createAnchor = original
    }
    assert.equal(anchorCalls, 0)
    assert.equal(h.world.anchors().length, 0)
    assert.equal(existsSync(h.anchorRoot), false)
    assert.equal(readdirSync(h.root).includes('anchors'), false)
  })
})

test('POST /v1/exec normalizes BOM and CRLF unless rawEol is true', async () => {
  await withGateway(async (h) => {
    const normalized = await call(h, 'POST', '/v1/exec', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        command: '\uFEFFprintf hi\r\necho done\r',
      }),
    })
    assert.equal(normalized.status, 200)
    assert.equal(normalized.json.ok, true)
    assert.equal(normalized.json.exitCode, 0)
    assert.equal(normalized.json.signal, null)
    assert.equal(normalized.json.timedOut, false)
    assert.equal(normalized.json.aborted, false)
    assert.equal(normalized.json.remote, 'wsl:Ubuntu:/home/dev/app')
    assert.equal(normalized.json.stdout, 'ok\n')
    assert.equal(normalized.json.stderr, '')
    assert.equal(typeof normalized.json.durationMs, 'number')
    assert.ok(normalized.json.durationMs >= 0)
    assert.equal('stdoutTruncated' in normalized.json, false)
    assert.equal('stderrTruncated' in normalized.json, false)
    assert.equal(h.scripts.length, 1)
    assert.ok(!h.scripts[0]!.includes('\uFEFF'))
    assert.ok(!h.scripts[0]!.includes('\r'))
    assert.ok(h.scripts[0]!.includes('printf hi\necho done'))

    const raw = await call(h, 'POST', '/v1/exec', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        command: 'printf raw\r\ndone\r',
        rawEol: true,
      }),
    })
    assert.equal(raw.status, 200)
    assert.equal(raw.json.ok, true)
    assert.equal(h.scripts.length, 2)
    assert.ok(h.scripts[1]!.includes('printf raw\r\ndone\r'))
  })
})

test('POST /v1/exec reports nonzero exits as ok:false and spawn failures as 502', async () => {
  await withGateway(async (h) => {
    h.spawn.exitCode = 7
    h.spawn.stderr = 'boom\n'
    const failed = await call(h, 'POST', '/v1/exec', {
      body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'exit 7' }),
    })
    assert.equal(failed.status, 200)
    assert.equal(failed.json.ok, false)
    assert.equal(failed.json.exitCode, 7)
    assert.equal(failed.json.stderr, 'boom\n')

    h.spawn.failure = new Error('ssh transport down')
    const broke = await call(h, 'POST', '/v1/exec', {
      body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'echo hi' }),
    })
    assert.equal(broke.status, 502)
    assert.equal(broke.json.ok, false)
    assert.equal(broke.json.code, 'exec_failed')
    assert.match(broke.json.error, /ssh transport down/u)
  })
})

test('gateway input validation maps to 400 invalid_request', async () => {
  await withGateway(async (h) => {
    const cases: Array<{ name: string; path: string; body: unknown }> = [
      { name: 'local cwd', path: '/v1/exec', body: { cwd: '/home/dev/app', command: 'pwd' } },
      {
        name: 'mode field',
        path: '/v1/exec',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'pwd', mode: 'full-access' },
      },
      { name: 'empty command', path: '/v1/exec', body: { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: '   ' } },
      {
        name: 'bad timeout low',
        path: '/v1/exec',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'pwd', timeoutMs: 999 },
      },
      {
        name: 'bad timeout high',
        path: '/v1/exec',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'pwd', timeoutMs: 600_001 },
      },
      {
        name: 'bad timeout float',
        path: '/v1/exec',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'pwd', timeoutMs: 1500.5 },
      },
      { name: 'unknown machine', path: '/v1/exec', body: { remote: { machine: 'nope', path: '/home/dev/app' }, command: 'pwd' } },
      { name: 'non-absolute path', path: '/v1/exec', body: { remote: { machine: 'Ubuntu', path: 'home/dev' }, command: 'pwd' } },
      { name: 'missing remote', path: '/v1/exec', body: { command: 'pwd' } },
      {
        name: 'bad rawEol',
        path: '/v1/exec',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app' }, command: 'pwd', rawEol: 'yes' },
      },
      { name: 'root read', path: '/v1/fs/read', body: { remote: { machine: 'Ubuntu', path: '/' } } },
      {
        name: 'root edit',
        path: '/v1/fs/edit',
        body: { remote: { machine: 'Ubuntu', path: '/' }, edits: [{ target: 'a', replacement: 'b' }] },
      },
      { name: 'root write', path: '/v1/fs/write', body: { remote: { machine: 'Ubuntu', path: '/' }, content: 'x' } },
      {
        name: 'empty edits',
        path: '/v1/fs/edit',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app/a.txt' }, edits: [] },
      },
      {
        name: 'edit missing target',
        path: '/v1/fs/edit',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app/a.txt' }, edits: [{ target: '', replacement: 'b' }] },
      },
      {
        name: 'write content type',
        path: '/v1/fs/write',
        body: { remote: { machine: 'Ubuntu', path: '/home/dev/app/a.txt' }, content: 5 },
      },
      { name: 'local cwd fs', path: '/v1/fs/read', body: { cwd: '/home/dev/app', path: 'a.txt' } },
      { name: 'bad maxChars', path: '/v1/fs/read', body: { remote: { machine: 'Ubuntu', path: '/home/dev/app/a.txt' }, maxChars: 'big' } },
    ]
    for (const item of cases) {
      const res = await call(h, 'POST', item.path, { body: JSON.stringify(item.body) })
      assert.equal(res.status, 400, `${item.name}: expected 400, got ${res.status} ${res.body}`)
      assert.equal(res.json.code, 'invalid_request', `${item.name}: ${res.body}`)
    }
    const badJson = await call(h, 'POST', '/v1/fs/read', { body: '{not json' })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.code, 'invalid_request')
  })
})

test('POST /v1/fs/read paginates lines, reports version, and accepts file or dir+relative paths', async () => {
  await withGateway(async (h) => {
    const lines = Array.from({ length: 300 }, (_, i) => `line${String(i + 1)}`)
    seedFile(h, '/home/dev/app/notes.txt', `${lines.join('\n')}\n`)

    const first = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app/notes.txt' } }),
    })
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.path, '/home/dev/app/notes.txt')
    assert.equal(first.json.remote, 'wsl:Ubuntu:/home/dev/app/notes.txt')
    assert.equal(first.json.totalLines, 300)
    assert.equal(first.json.startLine, 1)
    assert.equal(first.json.endLine, 200)
    assert.equal(first.json.truncated, true)
    assert.equal(first.json.content, lines.slice(0, 200).join('\n'))
    assert.equal(typeof first.json.version, 'string')
    assert.ok(first.json.version.length > 0)
    const version = first.json.version as string

    const page = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/notes.txt' },
        startLine: 15,
        endLine: 20,
      }),
    })
    assert.equal(page.status, 200)
    assert.equal(page.json.startLine, 15)
    assert.equal(page.json.endLine, 20)
    assert.equal(page.json.content, lines.slice(14, 20).join('\n'))
    assert.equal(page.json.truncated, true)

    const tail = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/notes.txt' },
        startLine: 295,
        endLine: 400,
      }),
    })
    assert.equal(tail.status, 200)
    assert.equal(tail.json.startLine, 295)
    assert.equal(tail.json.endLine, 300)
    assert.equal(tail.json.truncated, false)
    assert.equal(tail.json.content, lines.slice(294).join('\n'))

    const relative = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        path: 'notes.txt',
        startLine: 2,
        endLine: 2,
      }),
    })
    assert.equal(relative.status, 200)
    assert.equal(relative.json.path, '/home/dev/app/notes.txt')
    assert.equal(relative.json.remote, 'wsl:Ubuntu:/home/dev/app/notes.txt')
    assert.equal(relative.json.content, 'line2')
    assert.equal(relative.json.version, version)

    seedFile(h, '/home/dev/app/long.txt', `${'x'.repeat(300)}\n`)
    const capped = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/long.txt' },
        maxChars: 10,
      }),
    })
    assert.equal(capped.status, 200)
    assert.equal(capped.json.content, 'x'.repeat(256))
    assert.equal(capped.json.truncated, true)
    assert.equal(capped.json.endLine, 1)
  })
})

test('POST /v1/fs/read maps missing, directory, and binary targets to typed errors', async () => {
  await withGateway(async (h) => {
    const missing = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app/none.txt' } }),
    })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.code, 'FS_NOT_FOUND')

    mkdirSync(wslHostPath(h, '/home/dev/app/dir'), { recursive: true })
    const directory = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app/dir' } }),
    })
    assert.equal(directory.status, 400)
    assert.equal(directory.json.code, 'FS_NOT_REGULAR_FILE')

    seedFile(h, '/home/dev/app/bin.dat', 'ab\u0000cd')
    const binary = await call(h, 'POST', '/v1/fs/read', {
      body: JSON.stringify({ remote: { machine: 'Ubuntu', path: '/home/dev/app/bin.dat' } }),
    })
    assert.equal(binary.status, 400)
    assert.equal(binary.json.code, 'FS_NOT_TEXT')
  })
})

test('POST /v1/fs/edit applies a single edit, reports a compact diff, and guards expectedVersion', async () => {
  await withGateway(async (h) => {
    seedFile(h, '/home/dev/app/single.txt', 'alpha\nbeta\ngamma\n')
    const single = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/single.txt' },
        edits: [{ target: 'beta', replacement: 'BETA' }],
      }),
    })
    assert.equal(single.status, 200)
    assert.equal(single.json.ok, true)
    assert.equal(single.json.path, '/home/dev/app/single.txt')
    assert.equal(single.json.remote, 'wsl:Ubuntu:/home/dev/app/single.txt')
    assert.equal(single.json.editsApplied, 1)
    assert.equal(typeof single.json.version, 'string')
    assert.match(single.json.diff, /@@ -1,3 \+1,3 @@/u)
    assert.match(single.json.diff, /-beta/u)
    assert.match(single.json.diff, /\+BETA/u)
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/single.txt'), 'utf8'), 'alpha\nBETA\ngamma\n')

    const stale = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/single.txt' },
        edits: [{ target: 'BETA', replacement: 'gamma' }],
        expectedVersion: 'not-the-version',
      }),
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.json.code, 'FS_STALE_VERSION')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/single.txt'), 'utf8'), 'alpha\nBETA\ngamma\n')

    const goodVersion = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/single.txt' },
        edits: [{ target: 'alpha', replacement: 'ALPHA' }],
        expectedVersion: single.json.version,
      }),
    })
    assert.equal(goodVersion.status, 200)
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/single.txt'), 'utf8'), 'ALPHA\nBETA\ngamma\n')
  })
})

test('POST /v1/fs/edit multi-edit is atomic, preserves CRLF, and rejects stale versions', async () => {
  await withGateway(async (h) => {
    const crlfPath = '/home/dev/app/crlf.yaml'
    seedFile(h, crlfPath, 'host: old\r\nport: 8080\r\nother: keep\r\n')
    const multi = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app' },
        path: 'crlf.yaml',
        edits: [
          { target: 'host: old', replacement: 'host: new' },
          { target: 'port: 8080', replacement: 'port: 9090' },
        ],
      }),
    })
    assert.equal(multi.status, 200)
    assert.equal(multi.json.editsApplied, 2)
    assert.equal(multi.json.path, crlfPath)
    assert.equal(
      readFileSync(wslHostPath(h, crlfPath), 'utf8'),
      'host: new\r\nport: 9090\r\nother: keep\r\n',
    )
    assert.match(multi.json.diff, /-host: old/u)
    assert.match(multi.json.diff, /\+host: new/u)
    assert.match(multi.json.diff, /-port: 8080/u)
    assert.match(multi.json.diff, /\+port: 9090/u)
    assert.match(multi.json.diff, / other: keep/u)
    assert.ok(multi.json.diff.startsWith('@@ -'))
    assert.equal(typeof multi.json.version, 'string')

    const rollbackPath = '/home/dev/app/rollback.txt'
    seedFile(h, rollbackPath, 'a: 1\nb: 2\n')
    const failed = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: rollbackPath },
        edits: [
          { target: 'a: 1', replacement: 'a: 9' },
          { target: 'nonexistent', replacement: 'x' },
        ],
      }),
    })
    assert.equal(failed.status, 400)
    assert.equal(failed.json.code, 'FS_EDIT_NOT_FOUND')
    assert.equal(readFileSync(wslHostPath(h, rollbackPath), 'utf8'), 'a: 1\nb: 2\n')

    const staleMulti = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: rollbackPath },
        edits: [
          { target: 'a: 1', replacement: 'a: 3' },
          { target: 'b: 2', replacement: 'b: 4' },
        ],
        expectedVersion: 'stale',
      }),
    })
    assert.equal(staleMulti.status, 409)
    assert.equal(staleMulti.json.code, 'FS_STALE_VERSION')
    assert.equal(readFileSync(wslHostPath(h, rollbackPath), 'utf8'), 'a: 1\nb: 2\n')

    seedFile(h, rollbackPath, 'dup dup\n')
    const ambiguous = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: rollbackPath },
        edits: [{ target: 'dup', replacement: 'X' }],
      }),
    })
    assert.equal(ambiguous.status, 400)
    assert.equal(ambiguous.json.code, 'FS_AMBIGUOUS_EDIT')
    const replaceAll = await call(h, 'POST', '/v1/fs/edit', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: rollbackPath },
        edits: [{ target: 'dup', replacement: 'X', replaceAll: true }],
      }),
    })
    assert.equal(replaceAll.status, 200)
    assert.equal(readFileSync(wslHostPath(h, rollbackPath), 'utf8'), 'X X\n')
  })
})

test('POST /v1/fs/write normalizes BOM and CRLF, supports rawEol, createOnly, and expectedVersion', async () => {
  await withGateway(async (h) => {
    const create = await call(h, 'POST', '/v1/fs/write', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/new.txt' },
        content: '\uFEFFone\r\ntwo\r\n',
      }),
    })
    assert.equal(create.status, 200)
    assert.equal(create.json.ok, true)
    assert.equal(create.json.path, '/home/dev/app/new.txt')
    assert.equal(create.json.remote, 'wsl:Ubuntu:/home/dev/app/new.txt')
    assert.equal(create.json.operation, 'create')
    assert.equal(create.json.bytes, Buffer.byteLength('one\ntwo\n', 'utf8'))
    assert.equal(create.json.lines, 2)
    assert.equal(typeof create.json.version, 'string')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/new.txt'), 'utf8'), 'one\ntwo\n')

    const raw = await call(h, 'POST', '/v1/fs/write', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/raw.txt' },
        content: '\uFEFFone\r\ntwo\r\n',
        rawEol: true,
      }),
    })
    assert.equal(raw.status, 200)
    assert.equal(raw.json.bytes, Buffer.byteLength('\uFEFFone\r\ntwo\r\n', 'utf8'))
    assert.equal(raw.json.lines, 2)
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/raw.txt'), 'utf8'), '\uFEFFone\r\ntwo\r\n')

    const update = await call(h, 'POST', '/v1/fs/write', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/new.txt' },
        content: 'three\n',
        expectedVersion: create.json.version,
      }),
    })
    assert.equal(update.status, 200)
    assert.equal(update.json.operation, 'update')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/new.txt'), 'utf8'), 'three\n')

    const stale = await call(h, 'POST', '/v1/fs/write', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/new.txt' },
        content: 'stale\n',
        expectedVersion: create.json.version,
      }),
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.json.code, 'FS_STALE_VERSION')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/new.txt'), 'utf8'), 'three\n')

    const createOnlyExisting = await call(h, 'POST', '/v1/fs/write', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/new.txt' },
        content: 'nope\n',
        createOnly: true,
      }),
    })
    assert.equal(createOnlyExisting.status, 409)
    assert.equal(createOnlyExisting.json.code, 'FS_NOT_OBSERVED')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/new.txt'), 'utf8'), 'three\n')

    const createOnlyNew = await call(h, 'POST', '/v1/fs/write', {
      body: JSON.stringify({
        remote: { machine: 'Ubuntu', path: '/home/dev/app/created.txt' },
        content: 'fresh\n',
        createOnly: true,
      }),
    })
    assert.equal(createOnlyNew.status, 200)
    assert.equal(createOnlyNew.json.operation, 'create')
    assert.equal(readFileSync(wslHostPath(h, '/home/dev/app/created.txt'), 'utf8'), 'fresh\n')
  })
})

test('HTTP fs error codes map to the documented statuses', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-gateway-map-'))
  const endpointFile = path.join(root, 'server.json')
  let fsCode: string | undefined
  let execError: unknown
  const fakeOps = {
    listRemotes: () => ({ available: true as const, machines: [], anchors: [] }),
    exec: async () => {
      if (execError !== undefined) throw execError
      return {
        ok: false,
        remote: 'wsl:Ubuntu:/home/dev/app',
        exitCode: 1,
        signal: null,
        timedOut: false,
        aborted: false,
        durationMs: 1,
        stdout: '',
        stderr: '',
      }
    },
    readFile: async () => {
      throw Object.assign(new Error('typed failure'), { code: fsCode })
    },
    editFile: async () => {
      throw Object.assign(new Error('typed failure'), { code: fsCode })
    },
    writeFile: async () => {
      throw Object.assign(new Error('typed failure'), { code: fsCode })
    },
  } as unknown as RemoteGatewayOps
  const server = new GatewayHttpServer({ ops: fakeOps, endpointFile: () => endpointFile, logger: { warn: () => {} } })
  try {
    await server.start(0)
    const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8')) as GatewayEndpoint
    const callFake = (pathname: string, body: unknown): Promise<HttpResult> => new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(body), 'utf8')
      const req = httpRequest({
        host: '127.0.0.1',
        port: endpoint.port,
        method: 'POST',
        path: pathname,
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
        },
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: any
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json })
        })
      })
      req.on('error', reject)
      req.write(payload)
      req.end()
    })
    const expected: Array<[string, number]> = [
      ['FS_NOT_FOUND', 404],
      ['FS_STALE_VERSION', 409],
      ['FS_NOT_OBSERVED', 409],
      ['FS_ALREADY_EXISTS', 409],
      ['FS_NOT_TEXT', 400],
      ['FS_NOT_REGULAR_FILE', 400],
      ['FS_TOO_LARGE', 400],
      ['FS_EDIT_NOT_FOUND', 400],
      ['FS_AMBIGUOUS_EDIT', 400],
      ['FS_NOT_DIRECTORY', 400],
      ['FS_PERMISSION_DENIED', 403],
      ['FS_SANDBOX_DENIED', 403],
    ]
    for (const [code, status] of expected) {
      fsCode = code
      const res = await callFake('/v1/fs/read', { remote: { machine: 'Ubuntu', path: '/x' } })
      assert.equal(res.status, status, `${code}: ${res.body}`)
      assert.equal(res.json.code, code, `${code}: ${res.body}`)
    }
    fsCode = undefined
    const unknown = await callFake('/v1/fs/read', { remote: { machine: 'Ubuntu', path: '/x' } })
    assert.equal(unknown.status, 502)
    assert.equal(unknown.json.code, 'fs_failed')

    execError = new GatewayInputError('bad input')
    const inputErr = await callFake('/v1/exec', { remote: { machine: 'Ubuntu', path: '/x' }, command: 'pwd' })
    assert.equal(inputErr.status, 400)
    assert.equal(inputErr.json.code, 'invalid_request')
    execError = new Error('transport exploded')
    const execFailed = await callFake('/v1/exec', { remote: { machine: 'Ubuntu', path: '/x' }, command: 'pwd' })
    assert.equal(execFailed.status, 502)
    assert.equal(execFailed.json.code, 'exec_failed')
  } finally {
    await server.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('gateway helper functions format targets, resolve explicit remotes, split lines, and build diffs', () => {
  const sshMachine = {
    id: 'alpha|2222|dev',
    name: 'Alpha',
    kind: 'ssh' as const,
    host: 'alpha.example.com',
    port: 2222,
    username: 'dev',
    password: 'secret',
    privateKeyPath: '',
    passphrase: '',
    useAgent: false,
    keyboardInteractive: false,
    hostKeyMode: 'accept-new',
    workspace: '',
    color: '',
  }
  const ssh22 = { ...sshMachine, id: 'beta|22|dev', name: 'Beta', host: 'beta.example.com', port: 22 }
  const wslMachine = {
    ...sshMachine,
    id: 'wsl:Ubuntu',
    name: 'Ubuntu',
    kind: 'wsl' as const,
    distro: 'Ubuntu',
    host: 'wsl',
    port: 0,
    username: '',
  }
  const all = [sshMachine, ssh22, wslMachine]
  const stubWorld = {
    listMachines: () => all,
    defaultWslDistro: 'Ubuntu',
    machineById: (id: string): MachineRef | null => {
      const machine = all.find(m => m.id === id)
      return machine === undefined ? null : { source: 'registry', machine }
    },
  } as unknown as RemoteWorld

  const ssh = resolveRemoteTarget(stubWorld, { machine: 'dev@alpha.example.com:2222', path: '/srv//app/../app/' }, 'src/a.ts')
  assert.equal(ssh.machineId, 'alpha|2222|dev')
  assert.equal(ssh.remotePath, '/srv/app/src/a.ts')
  assert.equal(ssh.remoteText, 'dev@alpha.example.com:2222:/srv/app/src/a.ts')

  const sshDefaultPort = resolveRemoteTarget(stubWorld, { machine: 'Beta', path: '/srv/app' })
  assert.equal(sshDefaultPort.remoteText, 'dev@beta.example.com:/srv/app')

  const wsl = resolveRemoteTarget(stubWorld, { machine: 'wsl:default', path: '/home/dev/app' }, 'nested/file.ts')
  assert.equal(wsl.machineId, 'wsl:Ubuntu')
  assert.equal(wsl.remotePath, '/home/dev/app/nested/file.ts')
  assert.equal(wsl.remoteText, 'wsl:Ubuntu:/home/dev/app/nested/file.ts')

  assert.throws(() => resolveRemoteTarget(stubWorld, { machine: '', path: '/x' }), GatewayInputError)
  assert.throws(() => resolveRemoteTarget(stubWorld, { machine: 'Ubuntu', path: 'relative/x' }), GatewayInputError)
  assert.throws(() => resolveRemoteTarget(stubWorld, { machine: 'missing', path: '/x' }), GatewayInputError)

  assert.equal(formatGatewayRemote(sshMachine, '/x'), 'dev@alpha.example.com:2222:/x')
  assert.equal(formatGatewayRemote(ssh22, '/x'), 'dev@beta.example.com:/x')
  assert.equal(formatGatewayRemote(wslMachine, '/x'), 'wsl:Ubuntu:/x')

  assert.deepEqual(splitLines(''), [])
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b'])
  assert.deepEqual(splitLines('a\r\nb\rc'), ['a', 'b', 'c'])

  assert.equal(buildCompactUnifiedDiff('same\n', 'same\n'), '')
  const lines = Array.from({ length: 20 }, (_, i) => `l${String(i + 1)}`)
  const before = `${lines.join('\n')}\n`
  const afterLines = [...lines]
  afterLines[9] = 'CHANGED'
  const diff = buildCompactUnifiedDiff(before, `${afterLines.join('\n')}\n`)
  assert.match(diff, /^@@ -8,5 \+8,5 @@/u)
  assert.match(diff, /-l10/u)
  assert.match(diff, /\+CHANGED/u)
  assert.match(diff, / l8/u)
  assert.match(diff, / l12/u)
  assert.ok(!diff.includes('l7'))
  assert.ok(!diff.includes('l13'))
})

test('gateway command parses and steers the server through status/off/on', async () => {
  assert.deepEqual(parseRemoteGatewayCommand(''), { kind: 'status' })
  assert.deepEqual(parseRemoteGatewayCommand('status'), { kind: 'status' })
  assert.deepEqual(parseRemoteGatewayCommand('on'), { kind: 'start', port: undefined })
  assert.deepEqual(parseRemoteGatewayCommand('on 0'), { kind: 'start', port: 0 })
  assert.deepEqual(parseRemoteGatewayCommand('on 65535'), { kind: 'start', port: 65535 })
  assert.equal(parseRemoteGatewayCommand('on 65536').kind, 'invalid')
  assert.equal(parseRemoteGatewayCommand('on nope').kind, 'invalid')
  assert.equal(parseRemoteGatewayCommand('on 1 2').kind, 'invalid')
  assert.deepEqual(parseRemoteGatewayCommand('off'), { kind: 'stop' })

  await withGateway(async (h) => {
    const settings: GatewayConfig = { autoStart: false, port: 0, endpointFile: h.endpointFile }
    const command = remoteGatewayCommand(h.server, () => settings)
    assert.equal(command.name, 'remote-gateway')
    const listening = await command.handler({ rawInput: 'status' })
    assert.equal(listening.kind, 'success')
    assert.match(listening.text, /Remote Gateway: listening on http:\/\/127\.0\.0\.1:/u)
    assert.ok(listening.text.includes(h.endpoint.url))
    assert.ok(listening.text.includes(h.endpointFile))
    assert.ok(listening.text.includes(REMOTE_GATEWAY_USAGE))

    const off = await command.handler({ rawInput: 'off' })
    assert.equal(off.kind, 'success')
    assert.equal(h.server.status().listening, false)
    assert.equal(existsSync(h.endpointFile), false)
    assert.match(renderGatewayStatus(h.server.status()), /Remote Gateway: stopped/u)

    const on = await command.handler({ rawInput: 'on 0' })
    assert.equal(on.kind, 'success')
    assert.equal(h.server.status().listening, true)
    assert.equal(existsSync(h.endpointFile), true)
    const restarted = JSON.parse(readFileSync(h.endpointFile, 'utf8')) as GatewayEndpoint
    assert.notEqual(restarted.token, h.endpoint.token)
    assert.ok(on.text.includes(restarted.url))
    assert.ok(on.text.includes('listening'))

    const invalid = await command.handler({ rawInput: 'on 99999' })
    assert.equal(invalid.kind, 'error')
    assert.ok(invalid.text.includes(REMOTE_GATEWAY_USAGE))

    let registeredName = ''
    const registration = registerGatewayCommand(
      {
        commands: {
          register: (definition: { name: string }) => {
            registeredName = definition.name
            return () => {}
          },
        },
      },
      h.server,
      () => settings,
    )
    assert.equal(typeof registration, 'function')
    assert.equal(registeredName, 'remote-gateway')
    assert.equal(registerGatewayCommand({}, h.server, () => settings), undefined)

    // The real optional-mount shape: ctx.inject(['commands'], ...) sees a
    // provided command registry and registers through it.
    let injectedName = ''
    const commandsCtx = new Context()
    commandsCtx.provide('commands', {
      register: (definition: { name: string }) => {
        injectedName = definition.name
        return () => {}
      },
    })
    await commandsCtx.inject(['commands'], (serviceCtx) => {
      registerGatewayCommand(serviceCtx, h.server, () => settings)
    })
    assert.equal(injectedName, 'remote-gateway')
  })
})
