import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { SandboxPwshExecutor } from '@deepseek-ai/dsh-pwsh-sandbox'
import {
  WslExecution, WslNeedsFullAccessError, WslPathUnmappableError, cleanWslText, composeWslScript,
  decodeWslText, parseDistroTable, registerShellToolFact, toWindowsPath, toWslPath, wslChildEnv, wslEnvironment,
} from '../src/wsl.ts'
import type { WslRuntime } from '../src/wsl.ts'
import { RoutingPwshExecutor } from '../src/shell-router.ts'
import type { RemoteWorld } from '../src/world.ts'
import { SHELL_TOOL_ENV_KEY } from '../src/wsl.ts'
import type { ShellExecSpec } from '@deepseek-ai/dsh-shell'

test('parseDistroTable reads the star as WSL\'s default and keeps spaced names', () => {
  const table = [
    '  NAME            STATE           VERSION',
    '* Ubuntu          Running         2',
    '  Debian Bookworm   Stopped         2',
    '',
  ].join('\r\n')
  const parsed = parseDistroTable(table)
  assert.deepEqual(parsed.distros, ['Ubuntu', 'Debian Bookworm'])
  assert.equal(parsed.defaultDistro, 'Ubuntu')
})

test('parseDistroTable ignores a localized header and a UTF-16 BOM+NULs', () => {
  const table = cleanWslText('\uFEFF\u0000 \u0000名\u0000称\u0000 \u0000 \u0000状\u0000态\u0000 \u0000 \u0000版\u0000本\u0000\n* Ubuntu    Running   2\n')
  const parsed = parseDistroTable(table)
  assert.deepEqual(parsed.distros, ['Ubuntu'])
  assert.equal(parsed.defaultDistro, 'Ubuntu')
})

test('toWslPath maps drive letters, UNC wsl paths, and leaves Linux paths alone', () => {
  assert.equal(toWslPath('D:\\code\\rea'), '/mnt/d/code/rea')
  assert.equal(toWslPath('d:/code/rea/src'), '/mnt/d/code/rea/src')
  assert.equal(toWslPath('D:\\'), '/mnt/d')
  assert.equal(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\rookie\\voice'), '/home/rookie/voice')
  assert.equal(toWslPath('/home/rookie/voice'), '/home/rookie/voice')
  assert.equal(toWslPath('relative\\dir'), null)
  assert.equal(toWslPath('\\\\server\\share'), null)
})

test('toWindowsPath maps drvfs mounts and refuses Linux-only paths', () => {
  assert.equal(toWindowsPath('/mnt/d/code/rea'), 'D:\\code\\rea')
  assert.equal(toWindowsPath('/mnt/D'), 'D:\\')
  assert.equal(toWindowsPath('/home/rookie/voice'), null)
  assert.equal(toWindowsPath('/mnt'), null)
})

test('registerShellToolFact publishes the calling tool name as a managed fact', () => {
  const published: Array<{
    name: string
    variables: Record<string, unknown>
    resolve: (execution: { name: string }) => Record<string, string>
  }> = []
  registerShellToolFact({
    register: (contributor) => {
      published.push(contributor)
      return () => {}
    },
  })
  assert.equal(published.length, 1)
  assert.deepEqual(Object.keys(published[0]!.variables), [SHELL_TOOL_ENV_KEY])
  assert.deepEqual(published[0]!.resolve({ name: 'bash' }), { [SHELL_TOOL_ENV_KEY]: 'bash' })
  assert.deepEqual(published[0]!.resolve({ name: 'pwsh' }), { [SHELL_TOOL_ENV_KEY]: 'pwsh' })
})

test('composeWslScript quotes the cd guard, the PID marker, the env, and the command', () => {
  const script = composeWslScript('/mnt/d/code/rea', 'echo "it\'s"', { FOO: 'a b', 'bad-key': 'x' })
  assert.ok(script.startsWith(`cd '/mnt/d/code/rea' || { printf '%s\\n' '@@RDV_CD_FAIL@@' >&2; exit 125; }`))
  assert.ok(script.includes(`printf '@@RDV_PID:%s\\n' "$$"`))
  assert.ok(script.includes(`export FOO='a b'`))
  assert.ok(!script.includes('bad-key'), 'an invalid env name must not reach the shell')
  assert.ok(script.endsWith('echo "it\'s"\n'))
})

test('wslEnvironment keeps identity facts, translates drive paths, and drops Windows-only paths', () => {
  const env = wslEnvironment({
    ...spec('/mnt/d/code/rea', 'true'),
    env: { FOO: 'kept as-is' },
    dshEnv: {
      DSH_SHELL: '1',
      DSH_SESSION_ID: 'session-1',
      DSH_SHELL_TOOL: 'bash',
      DSH_WEB_URL: 'http://127.0.0.1:7294',
      DSH_PROFILE: 'web',
      DSH_HOME: 'C:\\Users\\rookie\\.dsh',
      DSH_PROFILE_DIR: 'C:\\Users\\rookie\\.dsh\\profiles\\web',
      DSH_INSTALL_DIR: 'D:\\tools\\dsh\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh',
      DSH_NODE_EXECUTABLE: 'D:\\tools\\dsh\\DeepSeek Harness.exe',
    },
  })
  assert.deepEqual(env, {
    FOO: 'kept as-is',
    DSH_SHELL: '1',
    DSH_SESSION_ID: 'session-1',
    DSH_SHELL_TOOL: 'bash',
    DSH_WEB_URL: 'http://127.0.0.1:7294',
    DSH_PROFILE: 'web',
    DSH_HOME: '/mnt/c/Users/rookie/.dsh',
    DSH_PROFILE_DIR: '/mnt/c/Users/rookie/.dsh/profiles/web',
  })
  // A drive path with no /mnt counterpart is omitted rather than guessed.
  assert.equal(wslEnvironment({ ...spec('/mnt/d/code/rea', 'true'), dshEnv: { DSH_HOME: '\\\\server\\share\\.dsh' } }), undefined)
})

test('wslChildEnv keeps WSL_UTF8 and strips every inherited DSH_* entry', () => {
  assert.deepEqual(
    wslChildEnv({ DSH_HOME: 'C:\\x', DSH_SESSION_ID: 'stale', PATH: 'p' }),
    { PATH: 'p', WSL_UTF8: '1' },
  )
})

test('decodeWslText keeps UTF-8 and rescues UTF-16LE diagnostics', () => {  assert.equal(decodeWslText(Buffer.from('wsl: ok ✓', 'utf8')), 'wsl: ok ✓')
  assert.equal(decodeWslText(Buffer.from('wsl: 警告', 'utf16le')), 'wsl: 警告')
})

/** A child-process double whose streams the test script drives. */
function fakeChild(options: { stdout?: readonly string[]; stderr?: readonly string[]; code?: number; stayOpen?: boolean }): ChildProcess {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    stdin: { write: () => boolean; end: () => void }
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { write: () => true, end: () => {} }
  queueMicrotask(() => {
    for (const chunk of options.stdout ?? []) child.stdout.emit('data', Buffer.from(chunk))
    for (const chunk of options.stderr ?? []) child.stderr.emit('data', Buffer.from(chunk))
    if (options.stayOpen !== true) queueMicrotask(() => child.emit('close', options.code ?? 0, null))
  })
  return child as unknown as ChildProcess
}

function spec(workdir: string, command: string): ShellExecSpec {
  return {
    command,
    workdir,
    timeoutMs: 120_000,
    onExpiry: 'kill',
    stdoutMaxBytes: 64_000,
    sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: 'D:\\code\\rea' },
  }
}

test('WslExecution consumes the PID line, decodes both streams, and reports the exit code', async () => {
  const killed: Array<{ pid: number; signal: string }> = []
  let spawnedEnv: NodeJS.ProcessEnv | undefined
  let spawnedArgs: readonly string[] | undefined
  const execution = new WslExecution({
    distro: 'Ubuntu',
    script: 'true',
    spec: spec('/mnt/d/code/rea', 'true'),
    maxChars: 10_000,
    spawnProcess: (args, env) => {
      spawnedArgs = args
      spawnedEnv = env
      return fakeChild({ stdout: ['@@RDV_PID:4242\n', 'linux ok\n'], stderr: ['warn\n'], code: 0 })
    },
    killProcess: (pid, signal) => killed.push({ pid, signal }),
  })
  const result = await execution.result()
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.text, 'linux ok\n', 'the marker line is consumed, not shown')
  assert.equal(result.stderr.text, 'warn\n')
  assert.equal(result.sandbox?.mode, 'danger-full-access')
  assert.equal(execution.observed.stdout.readFrom(0).text, 'linux ok\n')
  assert.equal(execution.readOutput().delta, 'linux ok\n[stderr]\nwarn\n')
  assert.equal(killed.length, 0)
  assert.equal(spawnedEnv?.WSL_UTF8, '1')
  assert.deepEqual(
    Object.keys(spawnedEnv ?? {}).filter(key => key.startsWith('DSH_')),
    [],
    'the ambient DSH_* snapshot must not reach wsl.exe',
  )
  assert.deepEqual([...(spawnedArgs ?? [])], ['-d', 'Ubuntu', '-e', 'bash', '-c', 'true'])
})

test('WslExecution hands the script to bash through -e, so WSL adds no shell above it', async () => {
  let spawnedArgs: readonly string[] = []
  const script = 'X=1; echo "v=$X"'
  const execution = new WslExecution({
    distro: 'Ubuntu',
    script,
    spec: spec('/mnt/d/code/rea', script),
    maxChars: 1_000,
    spawnProcess: (args) => {
      spawnedArgs = args
      return fakeChild({ stdout: ['@@RDV_PID:9\n'], code: 0 })
    },
    killProcess: () => {},
  })
  await execution.result()
  assert.deepEqual([...spawnedArgs], ['-d', 'Ubuntu', '-e', 'bash', '-c', script])
  assert.ok(!spawnedArgs.includes('--'), '`--` runs the script through WSL\'s default shell, which expands it')
})

test('WslExecution kills the Linux process group through the reported PID', async () => {
  const killed: Array<{ pid: number; signal: string }> = []
  const child = fakeChild({ stdout: ['@@RDV_PID:777\n'], stayOpen: true })
  const execution = new WslExecution({
    distro: 'Ubuntu',
    script: 'sleep 30',
    spec: spec('/mnt/d/code/rea', 'sleep 30'),
    maxChars: 1_000,
    spawnProcess: () => child,
    killProcess: (pid, signal) => killed.push({ pid, signal }),
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(execution.kill(), true)
  assert.deepEqual(killed, [{ pid: 777, signal: 'TERM' }])
  // Close the double so the armed deadline disarms and the test can exit.
  ;(child as unknown as EventEmitter).emit('close', null, 'SIGTERM')
  const result = await execution.result()
  assert.equal(result.signal, 'SIGTERM')
  assert.equal(execution.status, 'killed')
})

/** Minimal context: the sandbox policy fake satisfies the executor constructor. */
function harness(): Context {
  const ctx = new Context()
  ctx.provide('sandboxPolicy', { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'D:\\code\\rea' }) })
  return ctx
}

function fakeWorld(): RemoteWorld {
  return {
    config: { remoteRipgrep: 'rg' },
    classifyHostPath: () => ({ kind: 'local' }),
    classifyRemotePath: () => null,
    machineForAnchor: () => null,
    poolFor: () => { throw new Error('no pool expected') },
    execOn: async () => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false }),
    audit: () => {},
    anchors: () => [],
  } as unknown as RemoteWorld
}

const WSL: WslRuntime = {
  distro: 'Ubuntu',
  detection: { available: true, distros: ['Ubuntu'], defaultDistro: 'Ubuntu', reason: '' },
  maxChars: 10_000,
}

const BUDGETS = {
  cwd: 'D:\\code\\rea',
  timeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  maxOutputBytes: 64_000,
  maxSpillBytes: 64 * 1024 * 1024,
  graceMs: 3_000,
}

function pwshConfig(): ConstructorParameters<typeof SandboxPwshExecutor>[1] {
  return SandboxPwshExecutor.Config(BUDGETS) as unknown as ConstructorParameters<typeof SandboxPwshExecutor>[1]
}

test('a bash call resolves its Windows workdir into WSL coordinates; a pwsh call keeps it', () => {
  const executor = new RoutingPwshExecutor(harness(), pwshConfig(), fakeWorld(), WSL)
  const bashSpec = executor.resolve({
    command: 'uname -a',
    workdir: 'D:\\code\\rea',
    dshEnv: { [SHELL_TOOL_ENV_KEY]: 'bash' },
  })
  assert.equal(bashSpec.workdir, '/mnt/d/code/rea')

  const pwshSpec = executor.resolve({
    command: 'Get-Location',
    workdir: 'D:\\code\\rea',
    dshEnv: { [SHELL_TOOL_ENV_KEY]: 'pwsh' },
  })
  assert.equal(pwshSpec.workdir, 'D:\\code\\rea')
})

test('a bash call in a confined session refuses instead of dropping the sandbox', async () => {
  const executor = new RoutingPwshExecutor(harness(), pwshConfig(), fakeWorld(), WSL)
  const resolved = executor.resolve({
    command: 'uname -a',
    workdir: 'D:\\code\\rea',
    dshEnv: { [SHELL_TOOL_ENV_KEY]: 'bash' },
  })
  await assert.rejects(executor.execute(resolved), WslNeedsFullAccessError)
})

test('a workspace with no WSL path reports the mapping failure', async () => {
  const executor = new RoutingPwshExecutor(harness(), pwshConfig(), fakeWorld(), WSL)
  const resolved = executor.resolve({
    command: 'uname -a',
    workdir: '\\\\server\\share\\repo',
    dshEnv: { [SHELL_TOOL_ENV_KEY]: 'bash' },
  })
  await assert.rejects(executor.execute(resolved), WslPathUnmappableError)
})
