import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { machineFromBody, registerRoutes } from '../src/routes.ts'
import type { RouteWslSupport } from '../src/routes.ts'
import { readAnchorMeta } from '../src/anchors.ts'
import { RemoteWorld } from '../src/world.ts'
import type { Config } from '../src/config.ts'
import type { MachineInput } from '../src/registry.ts'
import type { WslDetection } from '../src/wsl.ts'

test('machineFromBody treats an absent secret as keep and a string as set-or-clear', () => {
  const absent = machineFromBody({ name: 'a', host: 'h', port: 22, username: 'u' })
  assert.equal(absent.password, undefined)
  assert.equal(absent.passphrase, undefined)

  const cleared = machineFromBody({ name: 'a', host: 'h', port: 22, username: 'u', password: '', passphrase: '' })
  assert.equal(cleared.password, '')
  assert.equal(cleared.passphrase, '')

  const set = machineFromBody({ name: 'a', host: 'h', port: 22, username: 'u', password: 'pw', passphrase: 'pp' })
  assert.equal(set.password, 'pw')
  assert.equal(set.passphrase, 'pp')
})

test('machineFromBody keeps the proxy password when the body omits it', () => {
  const absent = machineFromBody({ name: 'a', host: 'h', port: 22, username: 'u', proxyHost: 'bastion' })
  assert.equal(absent.proxy?.host, 'bastion')
  assert.equal('password' in (absent.proxy ?? {}), false)

  const set = machineFromBody({ name: 'a', host: 'h', port: 22, username: 'u', proxyHost: 'bastion', proxyPassword: 'bp' })
  assert.equal(set.proxy?.password, 'bp')
})

function baseConfig(anchorRoot: string): Config {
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

const DETECTION: WslDetection = {
  available: true,
  distros: ['Ubuntu'],
  defaultDistro: 'Ubuntu',
  reason: '',
}

interface RouteLike {
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

interface RouteResult {
  status: number
  body: Record<string, unknown>
}

interface RouteHarness {
  root: string
  dataRoot: string
  world: RemoteWorld
  call: (method: string, path: string, body?: Record<string, unknown>) => Promise<RouteResult>
  cleanup: () => void
}

/** A fake ServerResponse that records the status and parsed JSON body. */
function fakeResponse(): { res: ServerResponse; result: () => RouteResult } {
  let status = 0
  let text = ''
  const res = {
    writeHead: (code: number) => { status = code },
    end: (chunk?: string | Buffer) => { text = chunk === undefined ? '' : String(chunk) },
  } as unknown as ServerResponse
  return {
    res,
    result: () => ({ status, body: JSON.parse(text || '{}') as Record<string, unknown> }),
  }
}

/** A stream-backed request carrying an optional JSON body. */
function fakeRequest(method: string, body?: Record<string, unknown>): IncomingMessage {
  const req = new Readable({ read() {} }) as unknown as IncomingMessage & { method?: string }
  req.method = method
  queueMicrotask(() => {
    if (body !== undefined) req.push(JSON.stringify(body))
    req.push(null)
  })
  return req
}

/**
 * Mount the plugin's routes on recording fakes, backed by a real world with
 * WSL machines and a temp-root WSL IO resolver (no real wsl.exe needed).
 */
function boot(options: {
  machines?: MachineInput[]
  detection?: WslDetection
  home?: (distro: string) => Promise<string>
  available?: (distro: string) => Promise<boolean>
} = {}): RouteHarness {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-routes-anchors-'))
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'rdv-routes-data-'))
  const config = baseConfig(root)
  const world = new RemoteWorld(config, options.detection ?? DETECTION)
  for (const machine of options.machines ?? []) world.upsertMachine(machine)
  // Any WSL route that falls through to SSH would hit these traps.
  world.poolFor = () => { throw new Error('the SSH pool must not be used for a WSL machine') }
  world.execOn = async () => { throw new Error('SSH exec must not be used for a WSL machine') }

  const support: RouteWslSupport = {
    home: options.home ?? (async () => '/home/dev'),
    io: {
      resolve: (_distro, linuxPath) => path.join(dataRoot, ...linuxPath.split('/').filter(Boolean)),
    },
    ...(options.available === undefined ? {} : { available: options.available }),
  }

  const routes = new Map<string, RouteLike>()
  const webServer = {
    register: (route: RouteLike): (() => void) => {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  } as unknown as WebServer
  const ctx = {
    effect: (body: () => () => void) => body(),
  } as unknown as Context
  registerRoutes(ctx, webServer, world, undefined, support)

  return {
    root,
    dataRoot,
    world,
    call: async (method, routePath, body) => {
      const route = routes.get(`/dsh-remote-development${routePath}`)
      assert.ok(route, `route ${routePath} must be registered`)
      const { res, result } = fakeResponse()
      await route.handler(fakeRequest(method, body), res)
      return result()
    },
    cleanup: () => {
      world.dispose()
      rmSync(root, { recursive: true, force: true })
      rmSync(dataRoot, { recursive: true, force: true })
    },
  }
}

test('GET /machines exposes built-in WSL machines with kind and distro', async () => {
  const h = boot({ machines: [{ name: 'Alpha', host: 'alpha.example.com', port: 22, username: 'dev' }] })
  try {
    const res = await h.call('GET', '/machines')
    assert.equal(res.status, 200)
    const machines = res.body.machines as Record<string, unknown>[]
    assert.equal(machines.length, 2)
    assert.equal(machines[0]?.kind, 'ssh')
    assert.equal('distro' in machines[0]!, false)
    const wsl = machines[1]!
    assert.equal(wsl.id, 'wsl:Ubuntu')
    assert.equal(wsl.name, 'Ubuntu')
    assert.equal(wsl.kind, 'wsl')
    assert.equal(wsl.distro, 'Ubuntu')
    assert.equal(wsl.host, 'wsl')
    assert.equal(wsl.port, 0)
    assert.equal(wsl.username, '')
    assert.equal('password' in wsl, false)
  } finally {
    h.cleanup()
  }
})

test('POST /test answers for a WSL machine without opening an SSH pool', async () => {
  const h = boot()
  try {
    const ok = await h.call('POST', '/test', { machineId: 'wsl:Ubuntu' })
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body, { ok: true, platform: 'linux' })

    const missing = await h.call('POST', '/test', { kind: 'wsl', distro: 'Nope', host: 'wsl' })
    assert.equal(missing.status, 200)
    assert.equal(missing.body.ok, false)
    assert.match(String(missing.body.error), /not available/)

    const unavailable = boot({ available: async () => false })
    try {
      const refused = await unavailable.call('POST', '/test', { machineId: 'wsl:Ubuntu' })
      assert.equal(refused.status, 200)
      assert.equal(refused.body.ok, false)
      assert.match(String(refused.body.error), /Ubuntu/)
    } finally {
      unavailable.cleanup()
    }
  } finally {
    h.cleanup()
  }
})

test('POST /ls on a WSL machine resolves HOME and lists dirs-first', async () => {
  const h = boot()
  try {
    mkdirSync(path.join(h.dataRoot, 'home', 'dev', 'project'), { recursive: true })
    mkdirSync(path.join(h.dataRoot, 'home', 'dev', 'zdir'), { recursive: true })
    writeFileSync(path.join(h.dataRoot, 'home', 'dev', 'aaa.txt'), 'a')

    const tilde = await h.call('POST', '/ls', { machineId: 'wsl:Ubuntu', path: '~' })
    assert.equal(tilde.status, 200)
    assert.equal(tilde.body.ok, true)
    assert.equal(tilde.body.path, '/home/dev')
    assert.deepEqual(tilde.body.entries, [
      { name: 'project', dir: true, path: '/home/dev/project' },
      { name: 'zdir', dir: true, path: '/home/dev/zdir' },
      { name: 'aaa.txt', dir: false, path: '/home/dev/aaa.txt' },
    ])

    const empty = await h.call('POST', '/ls', { machineId: 'wsl:Ubuntu', path: '' })
    assert.equal(empty.body.ok, true)
    assert.equal(empty.body.path, '/home/dev')
    assert.deepEqual(empty.body.entries, tilde.body.entries)

    const explicit = await h.call('POST', '/ls', { machineId: 'wsl:Ubuntu', path: '/home/dev/project' })
    assert.equal(explicit.body.ok, true)
    assert.equal(explicit.body.path, '/home/dev/project')
    assert.deepEqual(explicit.body.entries, [])
  } finally {
    h.cleanup()
  }
})

test('POST /ls falls back to / when the WSL HOME command fails', async () => {
  const h = boot({ home: async () => { throw new Error('no home') } })
  try {
    mkdirSync(path.join(h.dataRoot, 'top'), { recursive: true })
    const res = await h.call('POST', '/ls', { machineId: 'wsl:Ubuntu', path: '~' })
    assert.equal(res.body.ok, true)
    assert.equal(res.body.path, '/')
    assert.deepEqual(res.body.entries, [{ name: 'top', dir: true, path: '/top' }])
  } finally {
    h.cleanup()
  }
})

test('POST /mkdir on a WSL machine creates the Linux directory through the host path', async () => {
  const h = boot()
  try {
    const res = await h.call('POST', '/mkdir', { machineId: 'wsl:Ubuntu', path: '/home/dev', name: 'fresh' })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, path: '/home/dev/fresh' })
    assert.equal(existsSync(path.join(h.dataRoot, 'home', 'dev', 'fresh')), true)

    const bad = await h.call('POST', '/mkdir', { machineId: 'wsl:Ubuntu', path: '/home/dev', name: 'a/b' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.ok, false)
  } finally {
    h.cleanup()
  }
})

test('POST /anchor creates a WSL anchor for a built-in WSL machine', async () => {
  const h = boot()
  try {
    const res = await h.call('POST', '/anchor', { machineId: 'wsl:Ubuntu', path: '/home/dev/app' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.remotePath, '/home/dev/app')
    const anchorPath = String(res.body.anchorPath)
    assert.equal(path.dirname(anchorPath), path.join(h.root, 'wsl-Ubuntu'))
    assert.equal(existsSync(anchorPath), true)
    const meta = readAnchorMeta(anchorPath)
    assert.equal(meta?.kind, 'wsl')
    assert.equal(meta?.distro, 'Ubuntu')
    assert.equal(meta?.remotePath, '/home/dev/app')

    const again = await h.call('POST', '/anchor', { machineId: 'wsl:Ubuntu', path: '/home/dev/app' })
    assert.equal(again.body.anchorPath, anchorPath, 'ensuring the same WSL anchor is idempotent')
  } finally {
    h.cleanup()
  }
})

test('POST /machines and /machines/delete refuse built-in WSL machines with 400', async () => {
  const h = boot()
  try {
    const add = await h.call('POST', '/machines', { id: 'wsl:Ubuntu', name: 'hijack', host: 'wsl' })
    assert.equal(add.status, 400)
    assert.equal(add.body.ok, false)
    assert.match(String(add.body.error), /WSL/)

    const addKind = await h.call('POST', '/machines', { kind: 'wsl', distro: 'Ubuntu', name: 'new', host: 'wsl' })
    assert.equal(addKind.status, 400)
    assert.equal(addKind.body.ok, false)

    const del = await h.call('POST', '/machines/delete', { id: 'wsl:Ubuntu' })
    assert.equal(del.status, 400)
    assert.equal(del.body.ok, false)
    assert.match(String(del.body.error), /built-in/)
    assert.equal(h.world.machineById('wsl:Ubuntu')?.machine.id, 'wsl:Ubuntu')
  } finally {
    h.cleanup()
  }
})
