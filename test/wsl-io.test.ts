import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import {
  editWslText, listWslDir, lstatWslPath, readWslByteRange, readWslBytes, readWslText, statWslPath,
  streamWslText, wslHostPath, writeWslText,
} from '../src/wsl-io.ts'
import type { WslIoOptions, WslPathResolver } from '../src/wsl-io.ts'

/** Map the Linux path onto the same relative path under a temp root. */
function resolverFor(root: string): WslPathResolver {
  return (_distro, linuxPath) => path.join(root, ...linuxPath.split('/').filter(Boolean))
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'rdv-wsl-io-'))
}

async function collect(iterable: AsyncIterable<string>): Promise<string> {
  let text = ''
  for await (const chunk of iterable) text += chunk
  return text
}

test('wslHostPath maps /mnt/<drive> directly and everything else through wsl.localhost', () => {
  assert.equal(wslHostPath('Ubuntu', '/mnt/c/Users/dev/app'), 'C:\\Users\\dev\\app')
  assert.equal(wslHostPath('Ubuntu', '/mnt/D'), 'D:\\')
  assert.equal(wslHostPath('Ubuntu', '/mnt/d/a/b'), 'D:\\a\\b')
  assert.equal(wslHostPath('Ubuntu', '/home/dev/app'), '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app')
  assert.equal(wslHostPath('Ubuntu', '/'), '\\\\wsl.localhost\\Ubuntu\\')
  assert.equal(wslHostPath('Ubuntu', '/mnt/cfoo/x'), '\\\\wsl.localhost\\Ubuntu\\mnt\\cfoo\\x')
  assert.equal(wslHostPath('Ubuntu', '/home//dev/./app/../app'), '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app')
})

test('stat and lstat report file metadata; a missing path is undefined', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'home', 'dev', 'app'), { recursive: true })
    await writeFile(path.join(root, 'home', 'dev', 'app', 'hello.txt'), 'hello')

    const info = await statWslPath('Ubuntu', '/home/dev/app/hello.txt', undefined, opts)
    assert.equal(info?.type, 'file')
    assert.equal(info?.size, 5)
    const link = await lstatWslPath('Ubuntu', '/home/dev/app/hello.txt', undefined, opts)
    assert.equal(link?.type, 'file')
    assert.equal(link?.version, info?.version)
    assert.equal(await statWslPath('Ubuntu', '/home/dev/app/missing.txt', undefined, opts), undefined)
    assert.equal(await lstatWslPath('Ubuntu', '/home/dev/app/missing.txt', undefined, opts), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a root override maps Linux paths onto a temp tree without UNC', async () => {
  const root = await tempRoot()
  try {
    await mkdir(path.join(root, 'home', 'dev'), { recursive: true })
    await writeFile(path.join(root, 'home', 'dev', 'hello.txt'), 'hello')
    const info = await statWslPath('Ubuntu', '/home/dev/hello.txt', undefined, { root })
    assert.equal(info?.type, 'file')
    assert.equal(await readWslText('Ubuntu', '/home/dev/hello.txt', undefined, 0, { root }), 'hello')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readWslText rejects binary and over-cap files and decodes UTF-8 strictly', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'data'), { recursive: true })
    await writeFile(path.join(root, 'data', 'binary.bin'), Buffer.from([0x61, 0x00, 0x62]))
    await writeFile(path.join(root, 'data', 'text.txt'), 'héllo wörld')
    await writeFile(path.join(root, 'data', 'big.txt'), '0123456789')

    assert.equal(await readWslText('Ubuntu', '/data/text.txt', undefined, 0, opts), 'héllo wörld')
    await assert.rejects(
      () => readWslText('Ubuntu', '/data/binary.bin', undefined, 0, opts),
      (err: FsError) => err.code === 'FS_NOT_TEXT',
    )
    await assert.rejects(
      () => readWslText('Ubuntu', '/data/big.txt', undefined, 5, opts),
      (err: FsError) => err.code === 'FS_TOO_LARGE',
    )
    const bytes = await readWslBytes('Ubuntu', '/data/text.txt', undefined, 0, opts)
    assert.equal(new TextDecoder().decode(bytes), 'héllo wörld')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readWslByteRange returns only the requested window and truncates at EOF', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'data'), { recursive: true })
    await writeFile(path.join(root, 'data', 'bytes.txt'), 'abcdefgh')
    const text = async (offset: number, length: number): Promise<string> =>
      Buffer.from(await readWslByteRange('Ubuntu', '/data/bytes.txt', { offset, length }, undefined, opts)).toString('utf8')
    assert.equal(await text(2, 3), 'cde')
    assert.equal(await text(6, 10), 'gh')
    assert.equal(await text(20, 4), '')
    assert.equal(await text(0, 0), '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('streamWslText streams text, rejects binary and over-cap files, and honors abort', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'data'), { recursive: true })
    await writeFile(path.join(root, 'data', 'text.txt'), 'stream ✓ me')
    await writeFile(path.join(root, 'data', 'binary.bin'), Buffer.from([0x61, 0x00, 0x62]))
    await writeFile(path.join(root, 'data', 'big.txt'), '0123456789')

    assert.equal(await collect(streamWslText('Ubuntu', '/data/text.txt', undefined, 0, opts)), 'stream ✓ me')
    await assert.rejects(
      () => collect(streamWslText('Ubuntu', '/data/binary.bin', undefined, 0, opts)),
      (err: FsError) => err.code === 'FS_NOT_TEXT',
    )
    await assert.rejects(
      () => collect(streamWslText('Ubuntu', '/data/big.txt', undefined, 5, opts)),
      (err: FsError) => err.code === 'FS_TOO_LARGE',
    )
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      () => collect(streamWslText('Ubuntu', '/data/text.txt', aborted.signal, 0, opts)),
      (err: FsError) => err.code === 'FS_ABORTED',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('listWslDir reports names, types, sizes, and versions', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'app', 'sub'), { recursive: true })
    await writeFile(path.join(root, 'app', 'file.txt'), 'abc')
    const rows = await listWslDir('Ubuntu', '/app', undefined, opts)
    const byName = new Map(rows.map((row) => [row.name, row]))
    assert.equal(byName.get('sub')?.type, 'directory')
    assert.equal(byName.get('file.txt')?.type, 'file')
    assert.equal(byName.get('file.txt')?.size, 3)
    assert.ok(byName.get('file.txt')?.version !== undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('writeWslText guards creation and version, and publishes atomically', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    const created = await writeWslText('Ubuntu', '/srv/app/a.txt', 'hello', { kind: 'createIfAbsent' }, undefined, opts)
    assert.equal(created.operation, 'create')
    assert.equal(created.before, null)
    assert.equal(await readFile(path.join(root, 'srv', 'app', 'a.txt'), 'utf8'), 'hello')

    await assert.rejects(
      () => writeWslText('Ubuntu', '/srv/app/a.txt', 'again', { kind: 'createIfAbsent' }, undefined, opts),
      (err: FsError) => err.code === 'FS_NOT_OBSERVED',
    )
    await assert.rejects(
      () => writeWslText('Ubuntu', '/srv/app/a.txt', 'again', { kind: 'replaceIfVersion', version: 'stale' as never }, undefined, opts),
      (err: FsError) => err.code === 'FS_STALE_VERSION',
    )

    const updated = await writeWslText(
      'Ubuntu', '/srv/app/a.txt', 'world', { kind: 'replaceIfVersion', version: created.version }, undefined, opts,
    )
    assert.equal(updated.operation, 'update')
    assert.equal(updated.before, 'hello')
    assert.equal(updated.after, 'world')
    assert.notEqual(updated.version, created.version)
    assert.equal(await readFile(path.join(root, 'srv', 'app', 'a.txt'), 'utf8'), 'world')
    assert.deepEqual(await readdir(path.join(root, 'srv', 'app')), ['a.txt'], 'the temp file is renamed away')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('editWslText normalizes LF for matching and restores CRLF on write-back', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'app'), { recursive: true })
    await writeFile(path.join(root, 'app', 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n')

    const outcome = await editWslText(
      'Ubuntu', '/app/crlf.txt',
      { oldString: 'one\ntwo', newString: 'ONE\nTWO', replaceAll: false },
      undefined, undefined, opts,
    )
    assert.equal(outcome.before, 'one\ntwo\nthree\n')
    assert.equal(outcome.after, 'ONE\nTWO\nthree\n')
    assert.equal(await readFile(path.join(root, 'app', 'crlf.txt'), 'utf8'), 'ONE\r\nTWO\r\nthree\r\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('editWslText reports stale versions, misses, and ambiguity with stable codes', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    await mkdir(path.join(root, 'app'), { recursive: true })
    await writeFile(path.join(root, 'app', 'a.txt'), 'same same')
    const info = await statWslPath('Ubuntu', '/app/a.txt', undefined, opts)
    assert.ok(info)

    await assert.rejects(
      () => editWslText('Ubuntu', '/app/a.txt', { oldString: 'same', newString: 'x', replaceAll: false }, { version: 'old' as never }, undefined, opts),
      (err: FsError) => err.code === 'FS_STALE_VERSION',
    )
    await assert.rejects(
      () => editWslText('Ubuntu', '/app/a.txt', { oldString: 'same', newString: 'x', replaceAll: false }, { version: info.version }, undefined, opts),
      (err: FsError) => err.code === 'FS_AMBIGUOUS_EDIT',
    )
    await assert.rejects(
      () => editWslText('Ubuntu', '/app/a.txt', { oldString: 'nope', newString: 'x', replaceAll: false }, undefined, undefined, opts),
      (err: FsError) => err.code === 'FS_EDIT_NOT_FOUND',
    )
    await assert.rejects(
      () => editWslText('Ubuntu', '/app/missing.txt', { oldString: 'a', newString: 'b', replaceAll: false }, undefined, undefined, opts),
      (err: FsError) => err.code === 'FS_NOT_FOUND',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an aborted WSL read refuses before touching the path', async () => {
  const root = await tempRoot()
  try {
    const opts: WslIoOptions = { resolve: resolverFor(root) }
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => statWslPath('Ubuntu', '/whatever', controller.signal, opts),
      (err: FsError) => err.code === 'FS_ABORTED',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
