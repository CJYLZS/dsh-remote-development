import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RemoteDevelopmentService } from '../src/service.ts'
import { RemoteWorld, unconfiguredMachineMessage } from '../src/world.ts'
import { ANCHOR_META_FILE, readAnchorMeta, scanAnchors } from '../src/anchors.ts'
import { isWslMachine, sanitizeMachine, wslMachineId } from '../src/registry.ts'
import type { Config } from '../src/config.ts'
import type { WslDetection } from '../src/wsl.ts'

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

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'rdv-wsl-machines-'))
}

const DETECTION: WslDetection = {
  available: true,
  distros: ['Ubuntu', 'Debian'],
  defaultDistro: 'Ubuntu',
  reason: '',
}

const SSH = sanitizeMachine({ name: 'Box', host: 'box.example.com', username: 'dev', port: 22 })

interface Harness {
  root: string
  world: RemoteWorld
  service: RemoteDevelopmentService
}

function boot(options: {
  detection?: WslDetection
  distro?: string
  machines?: Parameters<RemoteWorld['upsertMachine']>[0][]
} = {}): Harness {
  const root = tempDir()
  const config = baseConfig(root)
  config.wsl.distro = options.distro ?? ''
  const world = new RemoteWorld(config, options.detection ?? DETECTION)
  for (const machine of options.machines ?? []) world.upsertMachine(machine)
  const ctx = new Context()
  const service = new RemoteDevelopmentService(ctx, world)
  return { root, world, service }
}

function teardown(h: Harness): void {
  h.world.dispose()
  rmSync(h.root, { recursive: true, force: true })
}

test('registry helpers treat absent kind as SSH and derive wsl:<distro> ids', () => {
  const legacy = sanitizeMachine({ host: 'h', username: 'u' })
  assert.equal(legacy.kind, 'ssh')
  assert.equal(isWslMachine(legacy), false)
  assert.equal(isWslMachine({}), false)
  assert.equal(isWslMachine({ kind: 'wsl' }), true)
  assert.equal(wslMachineId('Ubuntu'), 'wsl:Ubuntu')
})

test('a WSL anchor uses wsl-<distro>/<basename> and persists WSL metadata', () => {
  const h = boot()
  try {
    const machine = h.world.machineById('wsl:Ubuntu')!.machine
    const dir = h.world.createAnchor(machine, '/home/dev/app')
    assert.equal(path.dirname(dir), path.join(h.root, 'wsl-Ubuntu'))
    assert.equal(path.basename(dir), 'app')
    const meta = readAnchorMeta(dir)
    assert.equal(meta?.kind, 'wsl')
    assert.equal(meta?.distro, 'Ubuntu')
    assert.equal(meta?.host, 'wsl')
    assert.equal(meta?.port, 0)
    assert.equal(meta?.username, '')
    assert.equal(meta?.remotePath, '/home/dev/app')

    const raw = JSON.parse(readFileSync(path.join(dir, ANCHOR_META_FILE), 'utf8')) as Record<string, unknown>
    assert.equal(raw.kind, 'wsl')
    assert.equal(raw.distro, 'Ubuntu')

    assert.equal(h.world.createAnchor(machine, '/home/dev/app'), dir, 'same origin reuses the anchor')
    const other = h.world.createAnchor(machine, '/srv/other/app')
    assert.notEqual(other, dir)
    assert.match(other, /app-[0-9a-f]{8}$/)
    const scanned = scanAnchors(h.root)
    assert.equal(scanned.length, 2)
    assert.ok(scanned.every((anchor) => anchor.meta.kind === 'wsl' && anchor.meta.distro === 'Ubuntu'))
  } finally {
    teardown(h)
  }
})

test('WSL anchors classify as remote and resolve to their built-in machine', () => {
  const h = boot()
  try {
    const machine = h.world.machineById('wsl:Ubuntu')!.machine
    const dir = h.world.createAnchor(machine, '/home/dev/app')
    const inside = h.world.classifyHostPath(path.join(dir, 'src', 'index.ts'))
    assert.equal(inside.kind, 'remote')
    if (inside.kind === 'remote') {
      assert.equal(inside.route.remotePath, '/home/dev/app/src/index.ts')
      const ref = h.world.machineForAnchor(inside.route.anchor)
      assert.equal(ref?.machine.id, 'wsl:Ubuntu')
      assert.equal(isWslMachine(ref!.machine), true)
    }
    assert.equal(h.world.classifyHostPath(path.join(dir, ANCHOR_META_FILE)).kind, 'meta')
    const remote = h.world.classifyRemotePath('/home/dev/app/src')
    assert.equal(remote?.remotePath, '/home/dev/app/src')
    assert.equal(h.world.machineForMeta(remote!.anchor.meta)?.machine.id, 'wsl:Ubuntu')
  } finally {
    teardown(h)
  }
})

test('built-in WSL machines are listed after saved SSH machines and never persisted', () => {
  const h = boot({ machines: [{ name: 'Box', host: 'box.example.com', username: 'dev', port: 22 }] })
  try {
    assert.deepEqual(h.world.listMachines().map((m) => m.id), [SSH.id, 'wsl:Ubuntu', 'wsl:Debian'])
    const persisted = readFileSync(path.join(h.root, 'machines.json'), 'utf8')
    assert.ok(!persisted.includes('wsl:'), 'WSL machines must not enter machines.json')
    assert.ok(!persisted.includes('"kind": "wsl"'))

    const reloaded = new RemoteWorld(baseConfig(h.root), DETECTION)
    assert.deepEqual(reloaded.listMachines().map((m) => m.id), [SSH.id, 'wsl:Ubuntu', 'wsl:Debian'])
    reloaded.dispose()
  } finally {
    teardown(h)
  }
})

test('built-in WSL machines refuse mutation and deletion', () => {
  const h = boot()
  try {
    assert.throws(
      () => h.world.upsertMachine({ id: 'wsl:Ubuntu', name: 'hijack', host: 'wsl' }),
      /built in|read-only|WSL machine/,
    )
    assert.throws(
      () => h.world.upsertMachine({ kind: 'wsl', distro: 'Ubuntu', name: 'new', host: 'wsl' }),
      /WSL machine|read-only/,
    )
    assert.equal(h.world.removeMachine('wsl:Ubuntu'), false)
    assert.equal(h.world.machineById('wsl:Ubuntu')?.machine.name, 'Ubuntu')
  } finally {
    teardown(h)
  }
})

test('defaultWslDistro prefers the configured distro over the detected default', () => {
  const detected = boot()
  const configured = boot({ distro: 'Debian' })
  const root = tempDir()
  const empty = new RemoteWorld(baseConfig(root))
  try {
    assert.equal(detected.world.defaultWslDistro, 'Ubuntu')
    assert.equal(configured.world.defaultWslDistro, 'Debian')
    assert.equal(empty.defaultWslDistro, '')
    assert.deepEqual(empty.listMachines(), [])
  } finally {
    empty.dispose()
    rmSync(root, { recursive: true, force: true })
    teardown(detected)
    teardown(configured)
  }
})

test('an anchor for an unavailable distro resolves to null with a WSL-specific message', () => {
  const root = tempDir()
  try {
    const creator = new RemoteWorld(baseConfig(root), DETECTION)
    const machine = creator.machineById('wsl:Ubuntu')!.machine
    const dir = creator.createAnchor(machine, '/home/dev/app')
    creator.dispose()

    const other: WslDetection = { available: true, distros: ['Debian'], defaultDistro: 'Debian', reason: '' }
    const world = new RemoteWorld(baseConfig(root), other)
    const anchor = world.anchors().find((a) => a.dir === dir)!
    assert.equal(world.machineForAnchor(anchor), null)
    assert.equal(world.machineById('wsl:Ubuntu'), null)
    const message = unconfiguredMachineMessage(anchor)
    assert.match(message, /WSL distribution/)
    assert.match(message, /Ubuntu/)
    assert.match(message, /no longer available/)
    world.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('world.audit formats a WSL target as wsl:<distro>', () => {
  const root = tempDir()
  try {
    const config = baseConfig(root)
    config.auditLog = true
    const world = new RemoteWorld(config, DETECTION)
    const ref = world.machineById('wsl:Ubuntu')!
    world.audit(ref, 'echo hi', 0)
    world.dispose()
    const line = readFileSync(path.join(root, 'audit.log'), 'utf8').trim()
    assert.match(line, /\| wsl:Ubuntu \|/)
    assert.ok(!line.includes('@wsl'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('service resolves WSL machines by id, name, wsl:default, and bare wsl', () => {
  const h = boot()
  try {
    const byId = h.service.ensureAnchor('wsl:Ubuntu', '/srv/by-id')
    assert.equal(byId.machine.id, 'wsl:Ubuntu')
    assert.equal(byId.machine.kind, 'wsl')
    assert.equal(byId.machine.distro, 'Ubuntu')
    assert.equal(readAnchorMeta(byId.dir)?.kind, 'wsl')

    const byName = h.service.ensureAnchor('Ubuntu', '/srv/by-name')
    assert.equal(byName.machine.id, 'wsl:Ubuntu')

    const byDefault = h.service.ensureAnchor('wsl:default', '/srv/by-default')
    assert.equal(byDefault.machine.id, 'wsl:Ubuntu')

    const byBare = h.service.ensureAnchor('wsl', '/srv/by-bare')
    assert.equal(byBare.machine.id, 'wsl:Ubuntu')

    const summaries = h.service.listMachines()
    assert.deepEqual(
      summaries.map((m) => [m.id, m.kind, m.distro]),
      [['wsl:Ubuntu', 'wsl', 'Ubuntu'], ['wsl:Debian', 'wsl', 'Debian']],
    )
    const anchorRows = h.service.listAnchors()
    assert.ok(anchorRows.every((row) => row.kind === 'wsl' && row.distro === 'Ubuntu'))
    assert.ok(anchorRows.some((row) => row.machineId === 'wsl:Ubuntu' && row.machineName === 'Ubuntu'))
  } finally {
    teardown(h)
  }
})

test('wsl:default follows the configured distro and wsl prefers an SSH machine named wsl', () => {
  const configured = boot({ distro: 'Debian' })
  try {
    assert.equal(configured.service.ensureAnchor('wsl:default', '/srv/a').machine.id, 'wsl:Debian')
    assert.equal(configured.service.ensureAnchor('wsl', '/srv/b').machine.id, 'wsl:Debian')
  } finally {
    teardown(configured)
  }

  const collision = boot({ machines: [{ name: 'wsl', host: 'box.example.com', username: 'dev', port: 22 }] })
  try {
    const viaName = collision.service.ensureAnchor('wsl', '/srv/c')
    assert.equal(viaName.machine.host, 'box.example.com')
    assert.equal(viaName.machine.kind, 'ssh')
    const viaDefault = collision.service.ensureAnchor('wsl:default', '/srv/d')
    assert.equal(viaDefault.machine.id, 'wsl:Ubuntu')
    assert.equal(viaDefault.machine.kind, 'wsl')
  } finally {
    teardown(collision)
  }
})
