import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { PromptContext, PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { RemoteWorld } from '../src/world.ts'
import { sanitizeMachine } from '../src/registry.ts'
import { registerPrompt, wslContextFor } from '../src/prompt.ts'
import type { Config } from '../src/config.ts'
import type { WslRuntime } from '../src/wsl.ts'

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

const MACHINE = sanitizeMachine({ host: 'dev.example.com', username: 'dev', port: 22 })

/** A world with one anchor, for the remote-side prompt assertions. */
function remoteWorld(): { world: RemoteWorld; anchorDir: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-prompt-'))
  const world = new RemoteWorld(baseConfig(root))
  world.upsertMachine(MACHINE)
  world.createAnchor(MACHINE, '/home/dev/myapp')
  const anchorDir = world.anchors()[0]!.dir
  return { world, anchorDir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A world with no anchors: every drive-letter path is local. */
function localWorld(): { world: RemoteWorld; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-prompt-'))
  return { world: new RemoteWorld(baseConfig(root)), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A Windows workspace path every host in the suite can map into WSL. */
const WINDOWS_CWD = 'D:\\code\\proj'

/** A resolved WSL runtime, as `createWslRuntime` would return on Windows. */
const WSL: WslRuntime = {
  distro: 'Ubuntu',
  detection: { available: true, distros: ['Ubuntu'], defaultDistro: 'Ubuntu', reason: '' },
  maxChars: 1000,
}

/** A session stand-in carrying just the durable header the providers read. */
function fakeAgent(cwd: string | undefined): Agent {
  return { session: { header: { cwd } } } as unknown as Agent
}

/** What one fake prompt registry captured from `registerPrompt`. */
interface PromptCapture {
  readonly ctx: Context
  readonly sections: PromptSection[]
  readonly contexts: PromptContext[]
  readonly warnings: string[]
  /** Effective mode the policy service answers with. */
  mode: SandboxMode
}

/**
 * Build a prompt registry that records the contributions instead of assembling
 * them, so a provider can be called directly with one session.
 * @param mode - the effective sandbox mode the policy service reports.
 * @returns the captured registry and its plugin context.
 */
function capturePrompt(mode: SandboxMode = 'danger-full-access'): PromptCapture {
  const sections: PromptSection[] = []
  const contexts: PromptContext[] = []
  const warnings: string[] = []
  const state: { mode: SandboxMode } = { mode }
  const ctx = {
    systemPrompt: {
      section: (section: PromptSection) => { sections.push(section); return () => {} },
      context: (context: PromptContext) => { contexts.push(context); return () => {} },
      variable: () => () => {},
    },
    agents: { list: () => [] },
    on: () => () => false,
    logger: { warn: (message: string) => { warnings.push(message) } },
    sandboxPolicy: { resolve: () => ({ mode: state.mode }) },
  }
  return {
    ctx: ctx as unknown as Context,
    sections,
    contexts,
    warnings,
    get mode() { return state.mode },
    set mode(value: SandboxMode) { state.mode = value },
  }
}

/** Resolve one section's provider for one session. */
function sectionText(section: PromptSection, cwd: string | undefined): string {
  return typeof section.text === 'function' ? section.text({ agent: fakeAgent(cwd) }) : section.text
}

/** Resolve one runtime context's provider for one session. */
function contextText(context: PromptContext, cwd: string | undefined): string {
  return typeof context.text === 'function' ? context.text({ agent: fakeAgent(cwd) }) : context.text
}

/* -------------------------------------------------------------------------- */
/* The pure gate                                                               */
/* -------------------------------------------------------------------------- */

test('the WSL description appears only under danger-full-access', () => {
  const { world, cleanup } = localWorld()
  try {
    assert.equal(wslContextFor(world, WSL, 'win32', WINDOWS_CWD, 'read-only'), '')
    assert.equal(wslContextFor(world, WSL, 'win32', WINDOWS_CWD, 'workspace-write'), '')
    assert.equal(wslContextFor(world, WSL, 'win32', WINDOWS_CWD, undefined), '')

    const text = wslContextFor(world, WSL, 'win32', WINDOWS_CWD, 'danger-full-access')
    assert.match(text, /^## WSL shell/)
    assert.match(text, /Ubuntu/)
    assert.match(text, /\/mnt\/d\/code\/proj/, 'the model is told the Linux spelling of its workspace')
    assert.match(text, /danger-full-access/)
  } finally {
    cleanup()
  }
})

test('the WSL description needs this host, a runtime, and a mappable workspace', () => {
  const { world, cleanup } = localWorld()
  try {
    assert.equal(wslContextFor(world, undefined, 'win32', WINDOWS_CWD, 'danger-full-access'), '', 'no WSL runtime')
    assert.equal(wslContextFor(world, WSL, 'linux', '/home/dev/proj', 'danger-full-access'), '', 'POSIX host')
    assert.equal(wslContextFor(world, WSL, 'win32', '\\\\server\\share\\proj', 'danger-full-access'), '', 'UNC share')
    assert.equal(wslContextFor(world, WSL, 'win32', undefined, 'danger-full-access'), '', 'no cwd')
  } finally {
    cleanup()
  }
})

test('a remote workspace never gets the WSL description', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    assert.equal(wslContextFor(world, WSL, 'win32', anchorDir, 'danger-full-access'), '')
  } finally {
    cleanup()
  }
})

/* -------------------------------------------------------------------------- */
/* The registered contributions                                                */
/* -------------------------------------------------------------------------- */

test('the stable section describes only the remote workspace', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    const capture = capturePrompt()
    registerPrompt(capture.ctx, world, WSL, 'win32')
    const section = capture.sections.find((entry) => entry.name === 'dsh-remote-development')
    assert.ok(section, 'the remote section must still be registered')

    const remote = sectionText(section, anchorDir)
    assert.match(remote, /^## Remote workspace/)
    assert.match(remote, /\/home\/dev\/myapp/)
    assert.equal(sectionText(section, WINDOWS_CWD), '', 'a local workspace must carry no remote section')

    // The workspace outlived its machine: the model is told why operations fail.
    world.removeMachine(MACHINE.id)
    assert.match(sectionText(section, anchorDir), /^## Remote workspace \(unavailable\)/)
  } finally {
    cleanup()
  }
})

test('the WSL facts are runtime context, not a static section', () => {
  const { world, cleanup } = localWorld()
  try {
    const capture = capturePrompt('workspace-write')
    registerPrompt(capture.ctx, world, WSL, 'win32')
    assert.deepEqual(capture.sections.map((entry) => entry.name), ['dsh-remote-development'])
    assert.deepEqual(capture.contexts.map((entry) => entry.name), ['dsh-remote-development:wsl'])

    // The section stays silent for a local session; only the context speaks.
    const section = capture.sections[0]!
    assert.equal(sectionText(section, WINDOWS_CWD), '')
    assert.equal(contextText(capture.contexts[0]!, WINDOWS_CWD), '')

    capture.mode = 'danger-full-access'
    assert.match(contextText(capture.contexts[0]!, WINDOWS_CWD), /^## WSL shell/)
  } finally {
    cleanup()
  }
})

test('a remote session gets no WSL context while the section still explains it', () => {
  const { world, anchorDir, cleanup } = remoteWorld()
  try {
    const capture = capturePrompt('danger-full-access')
    registerPrompt(capture.ctx, world, WSL, 'win32')
    assert.equal(contextText(capture.contexts[0]!, anchorDir), '')
    assert.match(sectionText(capture.sections[0]!, anchorDir), /^## Remote workspace/)
  } finally {
    cleanup()
  }
})

test('a non-Windows host keeps the WSL context empty', () => {
  const { world, cleanup } = localWorld()
  try {
    const capture = capturePrompt('danger-full-access')
    registerPrompt(capture.ctx, world, WSL, 'linux')
    assert.equal(contextText(capture.contexts[0]!, WINDOWS_CWD), '')
  } finally {
    cleanup()
  }
})

test('without a WSL runtime the context stays empty even unconfined', () => {
  const { world, cleanup } = localWorld()
  try {
    const capture = capturePrompt('danger-full-access')
    registerPrompt(capture.ctx, world, undefined, 'win32')
    assert.equal(contextText(capture.contexts[0]!, WINDOWS_CWD), '')
  } finally {
    cleanup()
  }
})

test('a WSL anchor gets a dedicated WSL workspace section and no dynamic WSL shell context', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rdv-prompt-wsl-'))
  const world = new RemoteWorld(baseConfig(root), {
    available: true, distros: ['Ubuntu'], defaultDistro: 'Ubuntu', reason: '',
  })
  try {
    const machine = world.machineById('wsl:Ubuntu')!.machine
    const anchorDir = world.createAnchor(machine, '/home/dev/app')
    const capture = capturePrompt('workspace-write')
    registerPrompt(capture.ctx, world, WSL, 'win32')

    const section = capture.sections.find((entry) => entry.name === 'dsh-remote-development')
    assert.ok(section)
    const text = sectionText(section, anchorDir)
    assert.match(text, /^## WSL workspace/)
    assert.match(text, /Ubuntu/)
    assert.match(text, /\/home\/dev\/app/)
    assert.match(text, /bash/)
    assert.match(text, /wsl\.exe/)
    assert.match(text, /pwsh/)
    assert.match(text, /file tools/i)
    assert.equal(contextText(capture.contexts[0]!, anchorDir), '', 'the dynamic WSL shell context is for local Windows sessions only')
  } finally {
    world.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
