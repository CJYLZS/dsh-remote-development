import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { Stats, SFTPWrapper } from 'ssh2'
import { isDeadChannelError, samePoolTarget, SshPool } from '../src/pool.ts'
import type { ClientChannel, PoolTarget, SshClientLike } from '../src/pool.ts'
import { statPath } from '../src/remote-io.ts'

/** Fake channel emitting one data chunk and an immediate close. */
function fakeStream(): ClientChannel {
  const listeners = new Map<string, (v?: unknown) => void>()
  return {
    on(event: string, fn: (v?: unknown) => void): void { listeners.set(event, fn) },
    stderr: { on(): void {} },
    signal(): void {},
    close(): void {},
    end(): void {},
    emit(event: string, v?: unknown): void { listeners.get(event)?.(v) },
  } as unknown as ClientChannel
}

test('platform detection runs once and never re-enters itself', async () => {
  const commands: string[] = []
  const client = (): SshClientLike => {
    const handlers = new Map<string, (v?: unknown) => void>()
    return {
      on(event: string, fn: (v?: unknown) => void): unknown { handlers.set(event, fn); return undefined },
      connect(): void { queueMicrotask(() => handlers.get('ready')?.()) },
      exec(command: string, _o: unknown, cb: (err: Error | undefined, stream: ClientChannel) => void): void {
        commands.push(command)
        const stream = fakeStream()
        queueMicrotask(() => {
          cb(undefined, stream)
          queueMicrotask(() => stream.emit('data', Buffer.from('Linux\n')))
          queueMicrotask(() => stream.emit('close', 0, undefined))
        })
      },
      sftp(cb: (err: Error | undefined, sftp: unknown) => void): void { cb(new Error('unused'), undefined) },
      forwardOut(): void {},
      end(): void {},
    } as unknown as SshClientLike
  }

  const pool = new SshPool(
    { host: 'h', port: 22, username: 'u', password: 'p', privateKeyPath: '', passphrase: '', useAgent: false, keyboardInteractive: false, hostKeyMode: 'accept-new' },
    { connectTimeoutMs: 1000, commandTimeoutMs: 1000, maxOutputChars: 100, maxFileBytes: 100 },
    { read: () => ({}), write: () => {} },
    client,
  )

  // Two execs: the first detects the platform, the second must reuse it. The
  // detection command itself must not re-enter detection — the pre-fix
  // self-recursion ran ~1300 levels deep before the stack overflow healed.
  await pool.exec('echo one')
  await pool.exec('echo two')
  assert.deepEqual(commands, ['uname -s', 'echo one', 'echo two'])
})

/**
 * One fake client per connection. `alive` models ssh2's own socket guard:
 * exec on a client whose socket is gone throws the bare "Not connected" that
 * the real library throws.
 */
function fakeClientFactory(): { factory: () => SshClientLike; opens: () => number; kill: () => void } {
  let opens = 0
  let liveHandlers: Map<string, (v?: unknown) => void> | null = null
  let alive = false
  const factory = (): SshClientLike => {
    opens += 1
    alive = false
    const handlers = new Map<string, (v?: unknown) => void>()
    liveHandlers = handlers
    return {
      on(event: string, fn: (v?: unknown) => void): unknown { handlers.set(event, fn); return undefined },
      connect(): void { alive = true; queueMicrotask(() => handlers.get('ready')?.()) },
      exec(_c: string, _o: unknown, cb: (err: Error | undefined, stream: ClientChannel) => void): void {
        if (!alive) throw new Error('Not connected')
        const stream = fakeStream()
        queueMicrotask(() => {
          cb(undefined, stream)
          queueMicrotask(() => {
            stream.emit('data', Buffer.from('Linux\n'))
            stream.emit('close', 0, undefined)
          })
        })
      },
      sftp(cb: (err: Error | undefined, sftp: unknown) => void): void { cb(new Error('unused'), undefined) },
      forwardOut(): void {},
      end(): void { alive = false },
    } as unknown as SshClientLike
  }
  return {
    factory,
    opens: () => opens,
    kill: () => {
      alive = false
      liveHandlers?.get('close')?.()
    },
  }
}

const TARGET = {
  host: 'h', port: 22, username: 'u', password: 'p', privateKeyPath: '', passphrase: '',
  useAgent: false, keyboardInteractive: false, hostKeyMode: 'accept-new',
}
const TUNABLES = { connectTimeoutMs: 1000, commandTimeoutMs: 1000, maxOutputChars: 100, maxFileBytes: 100 }

/** Poll-free wait for the age-cap tests (the timers are real). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** A stats-shaped value carrying the accessors the io layer calls. */
function fakeStats(size: number): Stats {
  return {
    mtime: 1,
    size,
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
  } as unknown as Stats
}

/**
 * A fake SFTP session whose `stat` answers with `failure` when one is given,
 * otherwise with a 5-byte regular file. Session death clears itself like the
 * real wrapper does on a channel close.
 */
function fakeSftpSession(failure: Error | null): SFTPWrapper {
  const listeners = new Map<string, () => void>()
  return {
    on(event: string, fn: () => void): void { listeners.set(event, fn) },
    end(): void { listeners.get('close')?.() },
    stat(_p: string, cb: (err: Error | null, stats?: Stats) => void): void {
      queueMicrotask(() => failure ? cb(failure) : cb(null, fakeStats(5)))
    },
  } as unknown as SFTPWrapper
}

/**
 * A client factory whose SFTP subsystem hands out the session `sessionFor`
 * builds for the n-th open (1-based), so a test can model a cached session the
 * host already reset and the session the reopen then gets.
 */
function sftpClientFactory(sessionFor: (attempt: number) => SFTPWrapper): {
  factory: () => SshClientLike
  opens: () => number
  sftpOpens: () => number
} {
  let opens = 0
  let sftpOpens = 0
  const factory = (): SshClientLike => {
    opens += 1
    const handlers = new Map<string, (v?: unknown) => void>()
    return {
      on(event: string, fn: (v?: unknown) => void): unknown { handlers.set(event, fn); return undefined },
      connect(): void { queueMicrotask(() => handlers.get('ready')?.()) },
      exec(_c: string, _o: unknown, cb: (err: Error | undefined, stream: ClientChannel) => void): void {
        const stream = fakeStream()
        queueMicrotask(() => {
          cb(undefined, stream)
          queueMicrotask(() => {
            stream.emit('data', Buffer.from('Linux\n'))
            stream.emit('close', 0, undefined)
          })
        })
      },
      sftp(cb: (err: Error | undefined, sftp: SFTPWrapper) => void): void {
        sftpOpens += 1
        const session = sessionFor(sftpOpens)
        queueMicrotask(() => cb(undefined, session))
      },
      forwardOut(): void {},
      end(): void { /* the faked socket just goes away */ },
    } as unknown as SshClientLike
  }
  return { factory, opens: () => opens, sftpOpens: () => sftpOpens }
}

test('a live connection that dies is dropped, so the next exec reconnects', async () => {
  const fake = fakeClientFactory()
  const pool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, fake.factory)

  await pool.exec('echo one')
  assert.equal(fake.opens(), 1)

  // The server restart / idle NAT drop that leaves the cached client a corpse.
  fake.kill()
  const second = await pool.exec('echo two')

  assert.equal(second.code, 0)
  assert.equal(fake.opens(), 2, 'a dead live connection is replaced, not reused')
})

test('ssh2 "Not connected" is a dead-connection message and retries once', async () => {
  const fake = fakeClientFactory()
  let calls = 0
  const factory = (): SshClientLike => {
    const client = fake.factory()
    const exec = client.exec.bind(client)
    client.exec = ((c: string, o: Record<string, unknown>, cb: (err: Error | undefined, stream: ClientChannel) => void): void => {
      calls += 1
      // The death notice has not been processed yet: ssh2's own guard speaks
      // instead of a channel error, and the pool must still retry.
      if (calls === 2) throw new Error('Not connected')
      exec(c, o, cb)
    }) as SshClientLike['exec']
    return client
  }
  const pool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, factory)

  const result = await pool.exec('echo after death')
  assert.equal(result.code, 0)
  assert.equal(fake.opens(), 2, 'the retry ran on a fresh connection')
})

test('sftp reuses one channel per pool and reopens only after invalidation', async () => {
  let sftpOpens = 0
  let ended = 0
  const client = (): SshClientLike => {
    const handlers = new Map<string, (v?: unknown) => void>()
    return {
      on(event: string, fn: (v?: unknown) => void): unknown { handlers.set(event, fn); return undefined },
      connect(): void { queueMicrotask(() => handlers.get('ready')?.()) },
      exec(_c: string, _o: unknown, cb: (err: Error | undefined, stream: ClientChannel) => void): void {
        const stream = fakeStream()
        queueMicrotask(() => cb(undefined, stream))
      },
      sftp(cb: (err: Error | undefined, sftp: unknown) => void): void {
        sftpOpens += 1
        const listeners = new Map<string, () => void>()
        const session = {
          on(event: string, fn: () => void): void { listeners.set(event, fn) },
          end(): void { ended += 1; listeners.get('close')?.() },
          emit(event: string): void { listeners.get(event)?.() },
        }
        queueMicrotask(() => cb(undefined, session))
      },
      forwardOut(): void {},
      end(): void {},
    } as unknown as SshClientLike
  }

  const pool = new SshPool(
    { host: 'h', port: 22, username: 'u', password: 'p', privateKeyPath: '', passphrase: '', useAgent: false, keyboardInteractive: false, hostKeyMode: 'accept-new' },
    { connectTimeoutMs: 1000, commandTimeoutMs: 1000, maxOutputChars: 100, maxFileBytes: 100 },
    { read: () => ({}), write: () => {} },
    client,
  )

  const first = await pool.sftp()
  const second = await pool.sftp()
  assert.equal(sftpOpens, 1, 'concurrent sftp calls share one channel')
  assert.equal(first, second)
  pool.invalidate()
  assert.equal(ended, 1, 'invalidation ends the cached channel')
  await pool.sftp()
  assert.equal(sftpOpens, 2, 'a fresh session opens after invalidation')
})

test('samePoolTarget compares every field that decides authentication', () => {
  const base: PoolTarget = {
    host: 'h', port: 22, username: 'u', password: 'p', privateKeyPath: '',
    passphrase: '', useAgent: false, keyboardInteractive: false, hostKeyMode: 'accept-new',
  }
  assert.equal(samePoolTarget(base, { ...base }), true)
  assert.equal(samePoolTarget(base, { ...base, password: 'other' }), false)
  assert.equal(samePoolTarget(base, { ...base, privateKeyPath: 'C:/k' }), false)
  assert.equal(samePoolTarget(base, { ...base, passphrase: 'pp' }), false)
  assert.equal(samePoolTarget(base, { ...base, username: 'v' }), false)
  assert.equal(samePoolTarget(base, { ...base, hostKeyMode: 'verify' }), false)
  assert.equal(samePoolTarget(base, { ...base, keyboardInteractive: true }), false)
  assert.equal(samePoolTarget(base, { ...base, useAgent: true }), false)

  const proxied: PoolTarget = { ...base, proxy: { host: 'b', port: 22, username: 'pu', password: 'pp', privateKeyPath: '', passphrase: '' } }
  assert.equal(samePoolTarget(proxied, { ...proxied, proxy: { ...proxied.proxy! } }), true)
  assert.equal(samePoolTarget(proxied, { ...proxied, proxy: { ...proxied.proxy!, password: 'x' } }), false)
  assert.equal(samePoolTarget(proxied, base), false, 'dropping the bastion is a change')
  assert.equal(samePoolTarget(base, { ...base, proxy: { host: '', port: 22, username: '', password: '', privateKeyPath: '', passphrase: '' } }), true)
})

test('isDeadChannelError recognizes the messages a hard-reset host leaves behind', () => {
  for (const message of ['No response from server', 'Broken pipe', 'read ECONNRESET', 'write EPIPE', 'Keepalive timeout']) {
    assert.equal(isDeadChannelError(new Error(message)), true, message)
  }
  assert.equal(isDeadChannelError('write EPIPE'), true, 'a bare string is inspected too')
  // mapSftpError wraps the wire error in an FsError whose cause carries the text.
  assert.equal(
    isDeadChannelError(new FsError('stat failed: socket hang up', 'FS_IO_ERROR', { cause: new Error('No response from server') })),
    true,
    'the cause is inspected when the wrapper message says nothing',
  )
  assert.equal(isDeadChannelError(new Error('FS_NOT_FOUND: no such file')), false)
  assert.equal(isDeadChannelError(new FsError('EACCES', 'FS_PERMISSION_DENIED')), false)
  assert.equal(isDeadChannelError(undefined), false)
  assert.equal(isDeadChannelError({ code: 'ENOENT' }), false)
})

test('exec invalidates and retries once on each dead-channel message', async () => {
  for (const message of ['No response from server', 'Broken pipe', 'read ECONNRESET', 'write EPIPE', 'Keepalive timeout']) {
    const fake = fakeClientFactory()
    let calls = 0
    const factory = (): SshClientLike => {
      const client = fake.factory()
      const exec = client.exec.bind(client)
      client.exec = ((c: string, o: Record<string, unknown>, cb: (err: Error | undefined, stream: ClientChannel) => void): void => {
        calls += 1
        // Call 1 is platform detection; the first real command hits the corpse.
        if (calls === 2) {
          cb(new Error(message), undefined as never)
          return
        }
        exec(c, o, cb)
      }) as SshClientLike['exec']
      return client
    }
    const pool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, factory)

    const result = await pool.exec('echo after death')
    assert.equal(result.code, 0, message)
    assert.equal(fake.opens(), 2, `${message}: the retry ran on a fresh connection`)
  }
})

test('sftp() reopens once when the subsystem request itself dies', async () => {
  let opens = 0
  const factory = (): SshClientLike => {
    opens += 1
    const attempt = opens
    const handlers = new Map<string, (v?: unknown) => void>()
    return {
      on(event: string, fn: (v?: unknown) => void): unknown { handlers.set(event, fn); return undefined },
      connect(): void { queueMicrotask(() => handlers.get('ready')?.()) },
      exec(): void {},
      sftp(cb: (err: Error | undefined, sftp: SFTPWrapper) => void): void {
        // The cached client's subsystem channel is dead: the host reset the
        // session without a close notice, so the request names the corpse.
        if (attempt === 1) {
          cb(new Error('No response from server'), undefined as never)
          return
        }
        queueMicrotask(() => cb(undefined, fakeSftpSession(null)))
      },
      forwardOut(): void {},
      end(): void {},
    } as unknown as SshClientLike
  }
  const pool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, factory)

  const sftp = await pool.sftp()
  assert.ok(sftp)
  assert.equal(opens, 2, 'the dead client was replaced before the session opened')
})

test('withSftp retires a dead cached session and retries the operation once', async () => {
  const fake = sftpClientFactory((attempt) => fakeSftpSession(attempt === 1 ? new Error('No response from server') : null))
  const pool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, fake.factory)

  const stats = await pool.withSftp((sftp) => statPath(sftp, '/srv/a.txt', undefined, 1000))
  assert.equal(stats?.type, 'file')
  assert.equal(stats?.size, 5)
  assert.equal(fake.opens(), 2, 'the connection that hosted the corpse was dropped')
  assert.equal(fake.sftpOpens(), 2, 'the retry opened a fresh session')
})

test('withSftp does not retry an ordinary SFTP refusal, nor an aborted call', async () => {
  const denied = sftpClientFactory(() => fakeSftpSession(Object.assign(new Error('permission denied'), { code: 3 })))
  const deniedPool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, denied.factory)
  await assert.rejects(
    () => deniedPool.withSftp((sftp) => statPath(sftp, '/srv/a.txt', undefined, 1000)),
    (err: FsError) => err.code === 'FS_PERMISSION_DENIED',
  )
  assert.equal(denied.sftpOpens(), 1, 'a refusal is not a dead channel')

  const dead = sftpClientFactory(() => fakeSftpSession(new Error('No response from server')))
  const deadPool = new SshPool(TARGET, TUNABLES, { read: () => ({}), write: () => {} }, dead.factory)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => deadPool.withSftp((sftp) => statPath(sftp, '/srv/a.txt', controller.signal, 1000), controller.signal),
    (err: FsError) => err.code === 'FS_ABORTED',
  )
  assert.equal(dead.sftpOpens(), 1, 'an aborted operation is never retried')
})

test('maxConnectionAgeMs retires a pooled connection before the host resets it', async () => {
  const fake = fakeClientFactory()
  const pool = new SshPool(TARGET, { ...TUNABLES, maxConnectionAgeMs: 25 }, { read: () => ({}), write: () => {} }, fake.factory)

  await pool.exec('echo one')
  assert.equal(fake.opens(), 1)
  await sleep(80)
  await pool.exec('echo two')
  assert.equal(fake.opens(), 2, 'the over-age connection is replaced, not reused')
  pool.close()
})

test('maxConnectionAgeMs 0 keeps a connection alive indefinitely', async () => {
  const fake = fakeClientFactory()
  const pool = new SshPool(TARGET, { ...TUNABLES, maxConnectionAgeMs: 0 }, { read: () => ({}), write: () => {} }, fake.factory)

  await pool.exec('echo one')
  await sleep(80)
  await pool.exec('echo two')
  assert.equal(fake.opens(), 1, '0 disables the cap')
  pool.close()
})

test('an age timer is cleared when the cap is retuned to 0, and by close()', async () => {
  const fake = fakeClientFactory()
  const pool = new SshPool(TARGET, { ...TUNABLES, maxConnectionAgeMs: 25 }, { read: () => ({}), write: () => {} }, fake.factory)

  await pool.exec('echo one')
  pool.retune({ ...TUNABLES, maxConnectionAgeMs: 0 })
  await sleep(80)
  await pool.exec('echo two')
  assert.equal(fake.opens(), 1, 'the cleared timer did not drop the live connection')

  pool.close()
  await sleep(80)
  await pool.exec('echo three')
  assert.equal(fake.opens(), 2, 'close() freed the connection and left no timer behind')
  pool.close()
})

test("a retired connection's age timer cannot invalidate its successor", async () => {
  const fake = fakeClientFactory()
  const pool = new SshPool(TARGET, { ...TUNABLES, maxConnectionAgeMs: 25 }, { read: () => ({}), write: () => {} }, fake.factory)

  await pool.exec('echo one')
  pool.invalidate()
  // The successor's cap is far out, so only the retired client's timer could
  // fire while it is the pooled connection.
  pool.retune({ ...TUNABLES, maxConnectionAgeMs: 60_000 })
  await pool.exec('echo two')
  assert.equal(fake.opens(), 2)

  await sleep(80)
  await pool.exec('echo three')
  assert.equal(fake.opens(), 2, 'the successor survived the retired connection\'s deadline')
  pool.close()
})
