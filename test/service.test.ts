import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyPlugin } from '../src/index.ts'
import { RemoteDevelopmentService, summarizeMachine } from '../src/service.ts'
import type { RemoteMachineSummary } from '../src/service.ts'
import { RemoteWorld } from '../src/world.ts'
import { ANCHOR_META_FILE, readAnchorMeta } from '../src/anchors.ts'
import { sanitizeMachine } from '../src/registry.ts'
import type { MachineInput } from '../src/registry.ts'
import type { Config } from '../src/config.ts'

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
    wsl: { enabled: false, distro: '' },
  }
}

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'rdv-service-'))
}

interface Harness {
  root: string
  world: RemoteWorld
  ctx: Context
  service: RemoteDevelopmentService
}

/** A world over a fresh temp anchor root, with the service mounted on a bare root context. */
function boot(machines: MachineInput[] = []): Harness {
  const root = tempDir()
  const world = new RemoteWorld(baseConfig(root))
  for (const machine of machines) world.upsertMachine(machine)
  const ctx = new Context()
  const service = new RemoteDevelopmentService(ctx, world)
  return { root, world, ctx, service }
}

function teardown(h: Harness): void {
  h.world.dispose()
  rmSync(h.root, { recursive: true, force: true })
}

/** Run `fn`, returning the Error it threw; fail the test when it does not throw. */
function errorOf(fn: () => unknown): Error {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof Error, 'expected an Error')
    return err
  }
  assert.fail('expected the call to throw')
  throw new Error('unreachable')
}

const SECRET_MACHINE: MachineInput = {
  id: 'id-alpha',
  name: 'Alpha',
  host: 'alpha.example.com',
  port: 2222,
  username: 'dev',
  password: 's3cret-pw',
  passphrase: 's3cret-pp',
  privateKeyPath: 'C:/keys/id_ed25519',
  workspace: '/srv/alpha',
  color: '#22c55e',
  proxy: { host: 'bastion.example.com', port: 22, username: 'bastion', password: 'proxy-secret' },
}

const ALPHA_SUMMARY: RemoteMachineSummary = {
  id: 'id-alpha',
  name: 'Alpha',
  kind: 'ssh',
  host: 'alpha.example.com',
  port: 2222,
  username: 'dev',
  workspace: '/srv/alpha',
  color: '#22c55e',
}

test('listMachines returns secret-free summaries', () => {
  const h = boot([SECRET_MACHINE])
  try {
    assert.deepEqual(h.service.listMachines(), [ALPHA_SUMMARY])
    const [summary] = h.service.listMachines()
    for (const key of ['password', 'passphrase', 'privateKeyPath', 'proxy']) {
      assert.ok(!(key in summary!), `summary must not carry "${key}"`)
    }
    const json = JSON.stringify(h.service.listMachines())
    for (const secret of ['s3cret-pw', 's3cret-pp', 'C:/keys/id_ed25519', 'proxy-secret', 'bastion.example.com']) {
      assert.ok(!json.includes(secret), `summary JSON must not leak "${secret}"`)
    }
  } finally {
    teardown(h)
  }
})

test('summarizeMachine projects exactly the public fields', () => {
  assert.deepEqual(summarizeMachine(sanitizeMachine(SECRET_MACHINE)), ALPHA_SUMMARY)
})

test('listMachines is empty without machines and keeps registry order', () => {
  const empty = boot()
  try {
    assert.deepEqual(empty.service.listMachines(), [])
    assert.deepEqual(empty.service.listAnchors(), [])
  } finally {
    teardown(empty)
  }

  const h = boot([
    { id: 'id-one', name: 'One', host: 'one.example.com', username: 'a' },
    { id: 'id-two', name: 'Two', host: 'two.example.com', username: 'b' },
  ])
  try {
    assert.deepEqual(h.service.listMachines().map((m) => m.id), ['id-one', 'id-two'])
  } finally {
    teardown(h)
  }
})

test('listAnchors joins each anchor with its configured machine', () => {
  // No explicit ids: an anchor joins its machine by the derived
  // host|port|username identity its metadata records.
  const h = boot([
    { name: 'Alpha', host: 'alpha.example.com', port: 22, username: 'dev' },
    { name: 'Beta', host: 'beta.example.com', port: 2200, username: 'ops' },
  ])
  try {
    const [alpha, beta] = h.world.listMachines()
    h.world.createAnchor(alpha!, '/home/dev/myapp')
    h.world.createAnchor(beta!, '/srv/beta')

    const rows = h.service.listAnchors()
    assert.equal(rows.length, 2)
    const myapp = rows.find((r) => r.remotePath === '/home/dev/myapp')!
    assert.equal(myapp.host, 'alpha.example.com')
    assert.equal(myapp.port, 22)
    assert.equal(myapp.username, 'dev')
    assert.equal(myapp.dir, h.world.anchors().find((a) => a.remoteRoot === '/home/dev/myapp')!.dir)
    assert.equal(myapp.machineId, alpha!.id)
    assert.equal(myapp.machineName, 'Alpha')

    // Removing the machine orphans the anchor: coordinates survive, the join does not.
    h.world.removeMachine(beta!.id)
    const orphaned = h.service.listAnchors().find((r) => r.remotePath === '/srv/beta')!
    assert.equal(orphaned.host, 'beta.example.com')
    assert.equal(orphaned.port, 2200)
    assert.equal(orphaned.username, 'ops')
    assert.equal(orphaned.machineId, '')
    assert.equal(orphaned.machineName, '')
  } finally {
    teardown(h)
  }
})

test('ensureAnchor resolves by id, name, coordinate, user@host, and host', () => {
  const h = boot([
    { id: 'id-alpha', name: 'Alpha', host: 'alpha.example.com', port: 22, username: 'dev', password: 'pw' },
    { id: 'id-beta-ops', name: 'Beta Ops', host: 'beta.example.com', port: 2200, username: 'ops' },
    { id: 'id-beta-dev', name: 'Beta Dev', host: 'beta.example.com', port: 22, username: 'dev' },
    { id: 'id-sam-22', name: 'Sam A', host: 'multi.example.com', port: 22, username: 'sam' },
    { id: 'id-sam-2222', name: 'Sam B', host: 'multi.example.com', port: 2222, username: 'sam' },
  ])
  try {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['id-alpha', 'id-alpha'],
      ['  id-alpha  ', 'id-alpha'],
      ['ALPHA', 'id-alpha'],
      ['alpha', 'id-alpha'],
      ['ops@beta.example.com:2200', 'id-beta-ops'],
      // user@host beats the shared host (two machines on beta.example.com).
      ['dev@beta.example.com', 'id-beta-dev'],
      // user@host:port beats the shared user@host (two ports for sam).
      ['sam@multi.example.com:2222', 'id-sam-2222'],
      ['alpha.example.com', 'id-alpha'],
    ]
    cases.forEach(([query, expectedId], i) => {
      const result = h.service.ensureAnchor(query!, `/srv/case-${i}`)
      assert.equal(result.machine.id, expectedId, `query "${query}"`)
      assert.equal(result.remotePath, `/srv/case-${i}`)
      assert.ok(existsSync(result.dir), `anchor dir for "${query}" must exist`)
      assert.equal(readAnchorMeta(result.dir)?.remotePath, `/srv/case-${i}`)
    })
  } finally {
    teardown(h)
  }
})

test('ensureAnchor gives an exact id precedence over another machine\'s name', () => {
  const h = boot([
    { id: 'beta', name: 'First', host: 'first.example.com', port: 22, username: 'dev' },
    { id: 'id-second', name: 'beta', host: 'second.example.com', port: 22, username: 'dev' },
  ])
  try {
    const result = h.service.ensureAnchor('beta', '/srv/x')
    assert.equal(result.machine.id, 'beta')
    assert.equal(result.machine.host, 'first.example.com')
  } finally {
    teardown(h)
  }
})

test('ensureAnchor throws a listing ambiguity error for a duplicated name', () => {
  const h = boot([
    { id: 'id-one', name: 'Shared', host: 'one.example.com', port: 22, username: 'a' },
    { id: 'id-two', name: 'shared', host: 'two.example.com', port: 22, username: 'b' },
  ])
  try {
    const err = errorOf(() => h.service.ensureAnchor('SHARED', '/srv/x'))
    assert.match(err.message, /ambiguous/)
    assert.ok(err.message.includes('id-one'), err.message)
    assert.ok(err.message.includes('id-two'), err.message)
    assert.ok(err.message.includes('one.example.com'), err.message)
    assert.ok(err.message.includes('two.example.com'), err.message)
    assert.deepEqual(h.service.listAnchors(), [], 'an ambiguous query must not create an anchor')
  } finally {
    teardown(h)
  }
})

test('ensureAnchor throws an ambiguity error for user@host on multiple ports', () => {
  const h = boot([
    { id: 'id-sam-22', name: 'Sam A', host: 'multi.example.com', port: 22, username: 'sam' },
    { id: 'id-sam-2222', name: 'Sam B', host: 'multi.example.com', port: 2222, username: 'sam' },
  ])
  try {
    const err = errorOf(() => h.service.ensureAnchor('sam@multi.example.com', '/srv/x'))
    assert.match(err.message, /ambiguous/)
    assert.ok(err.message.includes('id-sam-22'), err.message)
    assert.ok(err.message.includes('id-sam-2222'), err.message)
  } finally {
    teardown(h)
  }
})

test('ensureAnchor throws an ambiguity error for a host shared by several machines', () => {
  const h = boot([
    { id: 'id-beta-ops', name: 'Beta Ops', host: 'beta.example.com', port: 2200, username: 'ops' },
    { id: 'id-beta-dev', name: 'Beta Dev', host: 'beta.example.com', port: 22, username: 'dev' },
  ])
  try {
    const err = errorOf(() => h.service.ensureAnchor('beta.example.com', '/srv/x'))
    assert.match(err.message, /ambiguous/)
    assert.ok(err.message.includes('id-beta-ops'), err.message)
    assert.ok(err.message.includes('id-beta-dev'), err.message)
  } finally {
    teardown(h)
  }
})

test('ensureAnchor rejects empty queries, unknown machines, and relative paths', () => {
  const h = boot([{ id: 'id-alpha', name: 'Alpha', host: 'alpha.example.com', port: 22, username: 'dev' }])
  try {
    for (const query of ['', '   ']) {
      assert.match(errorOf(() => h.service.ensureAnchor(query, '/srv/x')).message, /machine query is required/)
    }
    const unknown = errorOf(() => h.service.ensureAnchor('nope.example.com', '/srv/x'))
    assert.match(unknown.message, /unknown remote machine/)
    assert.ok(unknown.message.includes('nope.example.com'), unknown.message)

    for (const badPath of ['', '   ', 'srv/app', './app', '../app']) {
      const err = errorOf(() => h.service.ensureAnchor('id-alpha', badPath))
      assert.match(err.message, /absolute remote path/)
    }
    assert.deepEqual(h.service.listAnchors(), [], 'rejected calls must not create anchors')
  } finally {
    teardown(h)
  }
})

test('ensureAnchor normalizes the remote path, is idempotent, and returns a sanitized machine', () => {
  const h = boot([SECRET_MACHINE])
  try {
    const result = h.service.ensureAnchor('dev@alpha.example.com:2222', '  /srv//app/../app/  ')
    assert.equal(result.remotePath, '/srv/app')
    assert.deepEqual(result.machine, ALPHA_SUMMARY)
    assert.ok(!JSON.stringify(result).includes('s3cret-pw'), 'the result must not leak secrets')
    assert.ok(existsSync(result.dir))
    assert.equal(readAnchorMeta(result.dir)?.remotePath, '/srv/app')

    const again = h.service.ensureAnchor('Alpha', '/srv/app')
    assert.equal(again.dir, result.dir, 'ensuring the same origin reuses the anchor directory')
    assert.equal(h.service.listAnchors().length, 1)
  } finally {
    teardown(h)
  }
})

test('anchorForPath maps the anchor root and child paths, and refuses local/meta paths', () => {
  const h = boot([{ name: 'Alpha', host: 'alpha.example.com', port: 22, username: 'dev' }])
  try {
    const machine = h.world.listMachines()[0]!
    h.world.createAnchor(machine, '/home/dev/myapp')
    const anchor = h.world.anchors()[0]!

    const atRoot = h.service.anchorForPath(anchor.dir)
    assert.deepEqual(atRoot, {
      dir: anchor.dir,
      kind: 'ssh',
      host: 'alpha.example.com',
      port: 22,
      username: 'dev',
      remotePath: '/home/dev/myapp',
      machineId: machine.id,
      machineName: 'Alpha',
    })

    const child = h.service.anchorForPath(path.join(anchor.dir, 'src', 'index.ts'))
    assert.equal(child?.remotePath, '/home/dev/myapp/src/index.ts')
    assert.equal(child?.dir, anchor.dir)
    assert.equal(child?.machineId, machine.id)

    assert.equal(h.service.anchorForPath(path.join(anchor.dir, ANCHOR_META_FILE)), null)
    assert.equal(h.service.anchorForPath(path.join(h.root, 'elsewhere', 'file.txt')), null)

    // An orphaned anchor still maps its paths; only the machine join empties.
    h.world.removeMachine(machine.id)
    const orphaned = h.service.anchorForPath(path.join(anchor.dir, 'src', 'index.ts'))
    assert.equal(orphaned?.remotePath, '/home/dev/myapp/src/index.ts')
    assert.equal(orphaned?.machineId, '')
    assert.equal(orphaned?.machineName, '')
  } finally {
    teardown(h)
  }
})

test('construction registers the service for ctx.get(\'remoteDevelopment\')', () => {
  const h = boot([SECRET_MACHINE])
  try {
    // ctx.get returns Cordis's traced wrapper around the service, never the
    // raw instance, so identity is checked through behavior, not reference.
    const viaGet: RemoteDevelopmentService | undefined = h.ctx.get('remoteDevelopment')
    assert.ok(viaGet instanceof RemoteDevelopmentService)
    assert.deepEqual(viaGet?.listMachines(), [ALPHA_SUMMARY])
    assert.deepEqual(viaGet?.listMachines(), h.service.listMachines())
  } finally {
    teardown(h)
  }
})

test('a sibling plugin reads the service via ctx.get and disposal removes it cleanly', async () => {
  const root = tempDir()
  const world = new RemoteWorld(baseConfig(root))
  world.upsertMachine(SECRET_MACHINE)
  const ctx = new Context()
  try {
    let provided: RemoteDevelopmentService | undefined
    const provider = (pluginCtx: Context): void => {
      provided = new RemoteDevelopmentService(pluginCtx, world)
    }
    const fiber = await ctx.plugin(provider)
    assert.ok(provided instanceof RemoteDevelopmentService)
    // ctx.get hands back a traced wrapper (see the construction test), so
    // compare the reachable service by type and behavior, not reference.
    const viaGet = ctx.get('remoteDevelopment')
    assert.ok(viaGet instanceof RemoteDevelopmentService)
    assert.deepEqual(viaGet?.listMachines(), provided!.listMachines())

    // A sibling fiber with no inject declaration probes optionally through
    // ctx.get(...), exactly as an optional peer consumer would.
    let seen: RemoteDevelopmentService | undefined
    let seenMachines: RemoteMachineSummary[] | undefined
    const sibling = (siblingCtx: Context): void => {
      seen = siblingCtx.get('remoteDevelopment')
      seenMachines = seen?.listMachines()
    }
    const siblingFiber = await ctx.plugin(sibling)
    assert.ok(seen instanceof RemoteDevelopmentService)
    assert.deepEqual(seenMachines, [ALPHA_SUMMARY])

    await siblingFiber.dispose()
    await fiber.dispose()
    assert.equal(ctx.get('remoteDevelopment'), undefined)
  } finally {
    world.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply surfaces a friendly restart error when core services are already occupied', () => {
  const root = tempDir()
  const ctx = new Context()
  // Simulate a hot install while built-in fs-sandbox is still active.
  ctx.provide('fs', {} as never)
  try {
    const err = errorOf(() => applyPlugin(ctx, baseConfig(root)))
    assert.match(err.message, /Restart DSH/)
    assert.match(err.message, /\(fs\)/)
    assert.equal(ctx.get('remoteDevelopment'), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply catches Cordis duplicate-service error even when ctx.get returns undefined', () => {
  const root = tempDir()
  const ctx = new Context()
  // Registered with value=undefined: ctx.get('fs', false) returns undefined,
  // yet Cordis provide('fs', ...) still throws "service \"fs\" has been registered".
  ctx.provide('fs')
  try {
    const err = errorOf(() => applyPlugin(ctx, baseConfig(root)))
    assert.match(err.message, /Restart DSH/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
