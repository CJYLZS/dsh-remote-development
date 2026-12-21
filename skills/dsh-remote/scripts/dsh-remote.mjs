#!/usr/bin/env node
/**
 * dsh-remote — zero-dependency CLI for the built-in loopback Remote Gateway.
 */

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, readFile, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const HELP_MAIN = `Usage: dsh-remote <command> [options]

Remote development CLI for the built-in loopback Remote Gateway.

Commands:
  status                   Show gateway status
  remotes                  List configured machines and anchors
  exec                     Run a command on a remote machine
  read [path]              Read a remote text file window
  edit [path]              Apply exact-match edits to a remote text file
  write [path]             Write full UTF-8 text to a remote file
  ls [path]                List a remote directory
  search <pattern>         Search remote files (alias: grep)
  grep <pattern>           Alias for search
  pull <local-path>        Download a remote file (overwrites by default)
  push <local-path>        Upload a local file
  install-shim             Install the dsh-remote launcher into a bin directory
  uninstall-shim           Remove the installed launcher
  help [command]           Show help

Common gateway options:
  --endpoint <path>        Gateway discovery file
  --dir <path>             Directory containing server.json
  --json                   Print single-line JSON instead of text
  -h, --help               Show help

Discovery order:
  --endpoint, $DSH_REMOTE_ENDPOINT, --dir/server.json,
  $DSH_REMOTE_DIR/server.json, $DSH_HOME/remote/server.json,
  ~/.dsh/remote/server.json

Run \`dsh-remote help <command>\` for command-specific options.
`

const HELP = {
  status: `Usage: dsh-remote status [--endpoint <path>] [--dir <path>] [--json]

Show gateway status:
  ok <url> pid=<pid> machines=<machineCount> anchors=<anchorCount>
`,
  remotes: `Usage: dsh-remote remotes [--endpoint <path>] [--dir <path>] [--json]

List configured machines and anchors as pipe tables:
  machines: N
  id | kind | name | target | workspace
  anchors: N
  kind | target | dir
`,
  exec: `Usage: dsh-remote exec --remote <machine>:/<abs-path> [options]

Run a command at an explicit remote path. The command comes from exactly one of:
  --base64 <b64>           Base64-encoded UTF-8 command (whitespace stripped)
  --command-file <path>    Local file containing the command
  stdin                    Piped command when no source flag is given

Options:
  --timeout <sec>          Remote command timeout in seconds
  --raw-eol                Preserve BOM/CRLF instead of normalizing them
  --max-chars <n>          Display body character budget (default 16000)
  --truncate middle|tail|head
                           middle (default): 40% head + 60% tail; tail: keep
                           end; head: keep start
  --out-file <local>       Write raw stdout (plus stderr unless --stderr-file)
                           and print a summary with the last 20 lines
  --stderr-file <local>    Write raw stderr to a separate local file
  --endpoint <path>, --dir <path>, --json

Refused: --cwd, --mode, --command, positional arguments.
Output: ok/error header, then ---, then the body (truncated if needed).
`,
  read: `Usage: dsh-remote read [path] --remote <machine>:/<abs-path> [options]

Read a remote text file window.

Options:
  --start <line>           First line (1-based)
  --end <line>             Last line (inclusive)
  --max-chars <n>          Character budget
  --endpoint <path>, --dir <path>, --json

Refused: --cwd, --mode.
`,
  edit: `Usage: dsh-remote edit [path] --remote <machine>:/<abs-path> [options]

Apply exact-match edits from --file <local-json> or stdin:
  {"edits":[{"target":"...","replacement":"...","replaceAll":false}]}
  {"target":"...","replacement":"...","replaceAll":false}

Options:
  --file <local-json>      Local edit JSON instead of stdin
  --expected-version <v>   Optimistic version guard
  --endpoint <path>, --dir <path>, --json

Refused: --cwd, --mode.
`,
  write: `Usage: dsh-remote write [path] --remote <machine>:/<abs-path> [options]

Write full UTF-8 text from --file <local> or stdin.

Options:
  --file <local>           Local file instead of stdin
  --create-only            Fail if the remote file already exists
  --expected-version <v>   Optimistic version guard
  --raw-eol                Preserve BOM/CRLF instead of normalizing them
  --endpoint <path>, --dir <path>, --json

Refused: --cwd, --mode.
`,
  ls: `Usage: dsh-remote ls [path] --remote <machine>:/<abs-path> [options]

List a remote directory. Optional [path] is a relative subdirectory.

Options:
  --all                    Include hidden entries
  --limit <n>              Maximum entries to return
  --endpoint <path>, --dir <path>, --json

Output: ok <path> entries=<shown>/<total> [truncated] [remote=<remote>]
        then a "type | size | name" pipe table when entries exist.
Refused: --cwd, --mode.
`,
  search: `Usage: dsh-remote search <pattern> --remote <machine>:/<abs-path> [options]

Search remote files with ripgrep, falling back to grep.

Options:
  --glob <pattern>         Restrict files by glob
  -F, --fixed              Treat the pattern as a fixed string
  -i, --ignore-case        Case-insensitive matching
  --max-results <n>        Maximum matches to return
  --timeout <sec>          Search timeout in seconds
  --endpoint <path>, --dir <path>, --json

Output: ok search engine=<engine> matches=<shown>/<total> [truncated] [remote=<remote>]
        then one <path>:<line>[:<column>]: <text> line per match.
Zero matches is success. Refused: --cwd, --mode.
`,
  grep: `Usage: dsh-remote grep <pattern> --remote <machine>:/<abs-path> [options]

Alias for search. Supports --glob, -F/--fixed, -i/--ignore-case,
--max-results, --timeout, --endpoint, --dir, and --json.
Zero matches is success. Refused: --cwd, --mode.
`,
  pull: `Usage: dsh-remote pull <local-path> --remote <machine>:/<abs-file> [options]

Download a remote file to <local-path>, overwriting it by default.
Creates parent directories and commits via an atomic rename.

Options:
  --endpoint <path>, --dir <path>, --json

Output: ok pull <remotePath> -> <localAbs> <bytes>B [v=<version>]
Refused: --cwd, --mode.
`,
  push: `Usage: dsh-remote push <local-path> --remote <machine>:/<abs-file> [options]

Upload a local regular file to a remote file, streaming the bytes.

Options:
  --create-only            Fail if the remote file already exists
  --expected-version <v>   Optimistic version guard
  --no-mkdirp              Do not create missing remote parent directories
  --mkdirp                 Create missing remote parents (server default)
  --endpoint <path>, --dir <path>, --json

Output: ok push <localAbs> -> <remote> <operation> <bytes>B v=<version>
Refused: --cwd, --mode.
`,
  'install-shim': `Usage: dsh-remote install-shim [--bin-dir <dir>] [--json]

Install the dsh-remote launcher without contacting the gateway.
Default bin directory: ~/.local/bin
On Windows writes <binDir>\\dsh-remote.cmd; elsewhere creates an executable
symlink (or wrapper fallback) at <binDir>/dsh-remote and checks PATH.
`,
  'uninstall-shim': `Usage: dsh-remote uninstall-shim [--bin-dir <dir>] [--json]

Remove the installed dsh-remote launcher without contacting the gateway.
`,
}

class CliError extends Error {
  constructor(message, { code = 'error', exitCode = 2, status } = {}) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.exitCode = exitCode
    if (status !== undefined) this.status = status
  }
}

function usageError(message) {
  return new CliError(message, { code: 'usage', exitCode: 2 })
}

let jsonMode = false

function errorMessage(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable error>'
  }
}

function emitError(error) {
  const cli = error instanceof CliError
    ? error
    : new CliError(errorMessage(error), { code: 'error', exitCode: 2 })
  const message = cli.message.replace(/\r?\n/gu, ' ')
  if (jsonMode) {
    const payload = { ok: false, code: cli.code, error: message }
    if (cli.status !== undefined) payload.status = cli.status
    process.stderr.write(`${JSON.stringify(payload)}\n`)
  } else {
    const prefix = cli.code && cli.code !== 'error' ? `${cli.code}: ` : ''
    process.stderr.write(`error ${prefix}${message}\n`)
  }
  return cli.exitCode
}

function printHelp(command) {
  const text = command === undefined || command === null ? HELP_MAIN : HELP[command]
  process.stdout.write(text ?? HELP_MAIN)
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function parseCommandArgs(args, spec) {
  const valueOpts = spec.value ?? {}
  const boolOpts = spec.bool ?? {}
  const refused = spec.refused ?? {}
  const maxPositional = spec.maxPositional ?? 0
  const opts = {}
  const positionals = []
  let endOfOptions = false

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (!endOfOptions && token === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && (token === '--help' || token === '-h')) {
      opts.help = true
      continue
    }
    if (!endOfOptions && token.startsWith('-') && token !== '-') {
      let flag = token
      let inline
      const eq = token.indexOf('=')
      if (token.startsWith('--') && eq !== -1) {
        flag = token.slice(0, eq)
        inline = token.slice(eq + 1)
      }
      if (Object.prototype.hasOwnProperty.call(refused, flag)) {
        const reason = refused[flag]
        throw usageError(reason || `option ${flag} is not supported`)
      }
      if (Object.prototype.hasOwnProperty.call(valueOpts, flag)) {
        let value = inline
        if (value === undefined) {
          const next = args[i + 1]
          if (next === undefined || (next.startsWith('--') && next.length > 2)) {
            throw usageError(`option ${flag} requires a value`)
          }
          value = next
          i += 1
        }
        if (value === '') throw usageError(`option ${flag} requires a non-empty value`)
        opts[valueOpts[flag]] = value
        continue
      }
      if (Object.prototype.hasOwnProperty.call(boolOpts, flag)) {
        if (inline === undefined) {
          opts[boolOpts[flag]] = true
        } else if (inline === 'true' || inline === '1') {
          opts[boolOpts[flag]] = true
        } else if (inline === 'false' || inline === '0') {
          opts[boolOpts[flag]] = false
        } else {
          throw usageError(`option ${flag} expects true or false`)
        }
        continue
      }
      throw usageError(`unknown option ${flag}`)
    }
    positionals.push(token)
  }

  if (positionals.length > maxPositional) {
    throw usageError(
      maxPositional === 0
        ? `${spec.name ?? 'command'} takes no positional arguments`
        : `${spec.name ?? 'command'} accepts at most ${String(maxPositional)} positional argument(s)`,
    )
  }
  return { opts, positionals }
}

function stripBom(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function decodeUtf8(buffer, label) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
  } catch {
    throw usageError(`${label} is not valid UTF-8`)
  }
}

async function readLocalBuffer(filePath, label) {
  try {
    return await readFile(filePath)
  } catch (error) {
    throw new CliError(`cannot read ${label} ${filePath}: ${errorMessage(error)}`, {
      code: 'io',
      exitCode: 2,
    })
  }
}

async function writeLocalText(filePath, content) {
  const absolute = path.resolve(filePath)
  try {
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, content, 'utf8')
  } catch (error) {
    throw new CliError(`cannot write ${absolute}: ${errorMessage(error)}`, {
      code: 'io',
      exitCode: 2,
    })
  }
  return absolute
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks)
}

function resolveEndpointFile(opts, env) {
  if (opts.endpoint !== undefined) return opts.endpoint
  const envEndpoint = env.DSH_REMOTE_ENDPOINT?.trim()
  if (envEndpoint) return envEndpoint
  if (opts.dir !== undefined) return path.join(opts.dir, 'server.json')
  const remoteDir = env.DSH_REMOTE_DIR?.trim()
  if (remoteDir) return path.join(remoteDir, 'server.json')
  const dshHome = env.DSH_HOME?.trim()
  if (dshHome) return path.join(dshHome, 'remote', 'server.json')
  return path.join(homedir(), '.dsh', 'remote', 'server.json')
}

function validateLoopbackUrl(raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`url is not a valid URL: ${JSON.stringify(raw)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`url must use http or https, got ${parsed.protocol}`)
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  const loopback = host === 'localhost'
    || host === '::1'
    || /^127(?:\.\d{1,3}){3}$/u.test(host)
  if (!loopback) throw new Error(`url must point at a loopback host, got ${parsed.hostname}`)
  const pathname = parsed.pathname.replace(/\/+$/gu, '')
  return `${parsed.origin}${pathname}`
}

async function loadEndpoint(opts, env = process.env) {
  const file = resolveEndpointFile(opts, env)
  let rawText
  try {
    rawText = await readFile(file, 'utf8')
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT') {
      throw new CliError(
        `gateway discovery file not found: ${file} (start the gateway or pass --endpoint)`,
        { code: 'endpoint', exitCode: 2 },
      )
    }
    throw new CliError(`cannot read gateway discovery file ${file}: ${errorMessage(error)}`, {
      code: 'endpoint',
      exitCode: 2,
    })
  }
  let endpoint
  try {
    endpoint = JSON.parse(stripBom(rawText))
  } catch (error) {
    throw new CliError(`invalid gateway discovery file ${file}: ${errorMessage(error)}`, {
      code: 'endpoint',
      exitCode: 2,
    })
  }
  if (typeof endpoint !== 'object' || endpoint === null || Array.isArray(endpoint)) {
    throw new CliError(`invalid gateway discovery file ${file}: expected a JSON object`, {
      code: 'endpoint',
      exitCode: 2,
    })
  }
  if (typeof endpoint.url !== 'string' || endpoint.url.trim() === '') {
    throw new CliError(`invalid gateway discovery file ${file}: missing url`, {
      code: 'endpoint',
      exitCode: 2,
    })
  }
  if (typeof endpoint.token !== 'string' || endpoint.token.trim() === '') {
    throw new CliError(`invalid gateway discovery file ${file}: missing token`, {
      code: 'endpoint',
      exitCode: 2,
    })
  }
  let baseUrl
  try {
    baseUrl = validateLoopbackUrl(endpoint.url.trim())
  } catch (error) {
    throw new CliError(`invalid gateway discovery file ${file}: ${errorMessage(error)}`, {
      code: 'endpoint',
      exitCode: 2,
    })
  }
  return { file, baseUrl, url: baseUrl, token: endpoint.token.trim() }
}

function gatewayExitCode(status, code) {
  const isFsCode = typeof code === 'string' && code.startsWith('FS_')
  if (status === 400) return isFsCode ? 1 : 2
  if (status === 403) return isFsCode ? 1 : 2
  if (status === 401) return 2
  if (status === 404 || status === 409 || status === 413) return 1
  if (status === 502) return 2
  return 2
}

function sendHttpRequest(endpoint, method, routePath, body) {
  const url = new URL(`${endpoint.baseUrl}${routePath}`)
  const headers = {
    Authorization: `Bearer ${endpoint.token}`,
    Connection: 'close',
  }
  let payload
  if (body !== undefined) {
    payload = Buffer.from(JSON.stringify(body), 'utf8')
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(payload.length)
  }
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  return new Promise((resolve, reject) => {
    const req = transport({
      hostname,
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method,
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function gatewayErrorFrom(status, text) {
  let data
  let parsed = false
  if (text.trim() !== '') {
    try {
      data = JSON.parse(text)
      parsed = true
    } catch {
      parsed = false
    }
  }
  const code = parsed && data && typeof data === 'object' && typeof data.code === 'string'
    ? data.code
    : `http_${String(status)}`
  const message = parsed && data && typeof data === 'object' && typeof data.error === 'string'
    ? data.error
    : (text.trim() || `gateway returned HTTP ${String(status)}`)
  return new CliError(message, {
    code,
    exitCode: gatewayExitCode(status, code),
    status,
  })
}

function gatewayTransport(endpoint, routePath) {
  const url = new URL(`${endpoint.baseUrl}${routePath}`)
  return {
    transport: url.protocol === 'https:' ? httpsRequest : httpRequest,
    options: {
      hostname: url.hostname.replace(/^\[|\]$/gu, ''),
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
    },
  }
}

function gatewayHeaders(endpoint, extra = {}) {
  return {
    Authorization: `Bearer ${endpoint.token}`,
    Connection: 'close',
    ...extra,
  }
}

async function gatewayRequest(opts, method, routePath, body) {
  const endpoint = await loadEndpoint(opts)
  let response
  try {
    response = await sendHttpRequest(endpoint, method, routePath, body)
  } catch (error) {
    const detail = errorMessage(error)
    throw new CliError(`cannot reach remote gateway at ${endpoint.baseUrl}: ${detail}`, {
      code: 'unreachable',
      exitCode: 2,
    })
  }
  const text = response.text
  let data
  let parsed = false
  if (text.trim() !== '') {
    try {
      data = JSON.parse(text)
      parsed = true
    } catch {
      parsed = false
    }
  }
  if (response.status < 200 || response.status >= 300) {
    throw gatewayErrorFrom(response.status, text)
  }
  if (!parsed) {
    throw new CliError(`gateway returned a non-JSON response for ${routePath}`, {
      code: 'invalid_response',
      exitCode: 2,
      status: response.status,
    })
  }
  return { data, endpoint }
}

const COMMON_VALUE = { '--endpoint': 'endpoint', '--dir': 'dir' }
const COMMON_BOOL = { '--json': 'json' }
const REFUSE_LOCAL_TARGET = {
  '--cwd': 'option --cwd is not supported: the gateway targets explicit remote paths, not a local cwd',
  '--mode': 'option --mode is not supported by the remote gateway',
}

function commonSpec(extra = {}) {
  return {
    value: { ...COMMON_VALUE, ...(extra.value ?? {}) },
    bool: { ...COMMON_BOOL, ...(extra.bool ?? {}) },
    refused: { ...REFUSE_LOCAL_TARGET, ...(extra.refused ?? {}) },
    maxPositional: extra.maxPositional ?? 0,
    name: extra.name,
  }
}

function parseRemote(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError('--remote <machine>:/<abs-path> is required')
  }
  const raw = value.trim()
  const split = raw.indexOf(':/')
  if (split <= 0) {
    throw usageError('--remote must have the form <machine>:/<abs-path>')
  }
  const machine = raw.slice(0, split).trim()
  const remotePath = raw.slice(split + 1)
  if (machine === '') throw usageError('--remote machine must not be empty')
  if (!remotePath.startsWith('/')) {
    throw usageError('--remote path must be an absolute remote path starting with "/"')
  }
  return { machine, path: remotePath }
}

function parsePositiveInt(value, flag) {
  const text = String(value).trim()
  if (!/^\d+$/u.test(text)) throw usageError(`${flag} must be a positive integer`)
  const number = Number(text)
  if (!Number.isSafeInteger(number) || number < 1) {
    throw usageError(`${flag} must be a positive integer`)
  }
  return number
}

function tableCell(value) {
  if (value === undefined || value === null) return ''
  return String(value).replace(/\r?\n/gu, ' ').replace(/\|/gu, '\\|')
}

function machineTarget(machine) {
  if (machine.kind === 'wsl') {
    const distro = machine.distro
      || machine.name
      || (typeof machine.id === 'string' ? machine.id.replace(/^wsl:/u, '') : '')
      || 'default'
    return `wsl:${distro}`
  }
  const hostPart = machine.port !== undefined && machine.port !== null && machine.port !== ''
    ? `${machine.host}:${machine.port}`
    : String(machine.host ?? '')
  return `${machine.username ?? ''}@${hostPart}`
}

function anchorTarget(anchor) {
  if (anchor.kind === 'wsl') {
    const distro = anchor.distro
      || anchor.machineName
      || (typeof anchor.machineId === 'string' ? anchor.machineId.replace(/^wsl:/u, '') : '')
      || 'default'
    return `wsl:${distro}:${anchor.remotePath}`
  }
  const port = anchor.port !== undefined && anchor.port !== null && anchor.port !== ''
    && Number(anchor.port) !== 22
    ? `:${anchor.port}`
    : ''
  return `${anchor.username ?? ''}@${anchor.host ?? ''}${port}:${anchor.remotePath}`
}

async function cmdStatus(args) {
  const { opts } = parseCommandArgs(args, commonSpec({ name: 'status' }))
  if (opts.help) {
    printHelp('status')
    return 0
  }
  jsonMode = opts.json === true
  const { data, endpoint } = await gatewayRequest(opts, 'GET', '/v1/status')
  if (jsonMode) {
    printJson(data)
    return 0
  }
  const url = typeof data.url === 'string' && data.url !== '' ? data.url : endpoint.url
  process.stdout.write(
    `ok ${url} pid=${String(data.pid)} machines=${String(data.machineCount)} anchors=${String(data.anchorCount)}\n`,
  )
  return 0
}

async function cmdRemotes(args) {
  const { opts } = parseCommandArgs(args, commonSpec({ name: 'remotes' }))
  if (opts.help) {
    printHelp('remotes')
    return 0
  }
  jsonMode = opts.json === true
  const { data } = await gatewayRequest(opts, 'GET', '/v1/remotes')
  if (jsonMode) {
    printJson(data)
    return 0
  }
  const machines = Array.isArray(data.machines) ? data.machines : []
  const anchors = Array.isArray(data.anchors) ? data.anchors : []
  const lines = []
  lines.push(`machines: ${String(machines.length)}`)
  lines.push('id | kind | name | target | workspace')
  for (const machine of machines) {
    lines.push([
      tableCell(machine.id),
      tableCell(machine.kind),
      tableCell(machine.name),
      tableCell(machineTarget(machine)),
      tableCell(machine.workspace),
    ].join(' | '))
  }
  lines.push(`anchors: ${String(anchors.length)}`)
  lines.push('kind | target | dir')
  for (const anchor of anchors) {
    lines.push([
      tableCell(anchor.kind),
      tableCell(anchorTarget(anchor)),
      tableCell(anchor.dir),
    ].join(' | '))
  }
  process.stdout.write(`${lines.join('\n')}\n`)
  return 0
}

function decodeBase64Command(raw) {
  const compact = raw.replace(/\s+/gu, '')
  if (compact === '') throw usageError('--base64 command is empty')
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(compact)) {
    throw usageError('--base64 is not valid base64')
  }
  const buffer = Buffer.from(compact, 'base64')
  return decodeUtf8(buffer, '--base64 command')
}

function logicalLines(text) {
  if (text === '') return []
  const normalized = text.replace(/\r\n?/gu, '\n')
  const parts = normalized.split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return parts
}

function buildExecBody(stdout, stderr, hasStderrFile) {
  let body = stdout
  if (!hasStderrFile && stderr !== '') body += `\n[stderr]\n${stderr}`
  return body
}

function truncateExecBody(body, maxChars, mode) {
  const chars = Array.from(body)
  if (chars.length <= maxChars) return body
  const total = chars.length
  const omitted = total - maxChars
  const marker = `\n... [${String(omitted)} chars omitted; --truncate tail|head|middle, --max-chars <n>, --out-file <path>] ...\n`
  if (mode === 'head') return chars.slice(0, maxChars).join('') + marker
  if (mode === 'tail') return marker + chars.slice(total - maxChars).join('')
  const head = Math.floor(maxChars * 0.4)
  const tail = maxChars - head
  return chars.slice(0, head).join('') + marker + chars.slice(total - tail).join('')
}

function execHeader(result) {
  const stage = result.ok === true ? 'ok' : 'error'
  const exitCode = result.exitCode === null || result.exitCode === undefined
    ? 'null'
    : String(result.exitCode)
  const duration = Number.isFinite(result.durationMs) ? `${String(result.durationMs)}ms` : '0ms'
  const parts = [stage, `exit=${exitCode}`, duration]
  if (typeof result.remote === 'string' && result.remote !== '') {
    parts.push(`remote=${result.remote}`)
  }
  if (result.timedOut === true) parts.push('timed_out=true')
  if (result.aborted === true) parts.push('aborted=true')
  if (result.stdoutTruncated === true) parts.push('stdout_truncated=true')
  if (result.stderrTruncated === true) parts.push('stderr_truncated=true')
  if (typeof result.signal === 'string' && result.signal !== '') {
    parts.push(`signal=${result.signal}`)
  }
  return parts.join(' ')
}

async function cmdExec(args) {
  const { opts } = parseCommandArgs(args, commonSpec({
    name: 'exec',
    value: {
      '--remote': 'remote',
      '--base64': 'base64',
      '--command-file': 'commandFile',
      '--timeout': 'timeout',
      '--max-chars': 'maxChars',
      '--truncate': 'truncate',
      '--out-file': 'outFile',
      '--stderr-file': 'stderrFile',
    },
    bool: { '--raw-eol': 'rawEol' },
    refused: {
      '--command': 'option --command is not supported: use --base64, --command-file, or stdin',
    },
  }))
  if (opts.help) {
    printHelp('exec')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('exec requires --remote <machine>:/<abs-path>')
  const remote = parseRemote(opts.remote)

  const hasBase64 = opts.base64 !== undefined
  const hasCommandFile = opts.commandFile !== undefined
  if (hasBase64 && hasCommandFile) {
    throw usageError('choose exactly one command source: --base64, --command-file, or stdin')
  }

  const rawEol = opts.rawEol === true
  let commandText
  if (hasBase64) {
    commandText = decodeBase64Command(opts.base64)
  } else if (hasCommandFile) {
    const buffer = await readLocalBuffer(opts.commandFile, 'command file')
    commandText = decodeUtf8(buffer, `command file ${opts.commandFile}`)
  } else {
    if (process.stdin.isTTY) {
      throw usageError('exec needs a command: pass --base64, --command-file, or pipe it on stdin')
    }
    const buffer = await readStdin()
    commandText = decodeUtf8(buffer, 'stdin command')
  }
  if (!rawEol) commandText = stripBom(commandText)
  if (commandText.trim() === '') throw usageError('command is empty')

  let timeoutMs
  if (opts.timeout !== undefined) {
    const seconds = Number(opts.timeout)
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw usageError('--timeout must be a positive number of seconds')
    }
    timeoutMs = Math.round(seconds * 1000)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw usageError('--timeout is too small')
    }
  }
  let maxChars = 16000
  if (opts.maxChars !== undefined) {
    maxChars = parsePositiveInt(opts.maxChars, '--max-chars')
  }
  const truncate = opts.truncate ?? 'middle'
  if (truncate !== 'middle' && truncate !== 'tail' && truncate !== 'head') {
    throw usageError('--truncate must be middle, tail, or head')
  }

  const body = {
    remote: { machine: remote.machine, path: remote.path },
    command: commandText,
  }
  if (timeoutMs !== undefined) body.timeoutMs = timeoutMs
  if (rawEol) body.rawEol = true

  const { data } = await gatewayRequest(opts, 'POST', '/v1/exec', body)
  const stdout = typeof data.stdout === 'string' ? data.stdout : ''
  const stderr = typeof data.stderr === 'string' ? data.stderr : ''
  const outAbs = opts.outFile !== undefined ? path.resolve(opts.outFile) : undefined
  const errAbs = opts.stderrFile !== undefined ? path.resolve(opts.stderrFile) : undefined

  let savedContent
  let savedBytes
  let savedLines
  if (outAbs !== undefined) {
    savedContent = buildExecBody(stdout, stderr, errAbs !== undefined)
    await writeLocalText(outAbs, savedContent)
    savedBytes = Buffer.byteLength(savedContent, 'utf8')
    savedLines = logicalLines(savedContent).length
  }
  if (errAbs !== undefined) {
    await writeLocalText(errAbs, stderr)
  }

  if (jsonMode) {
    if (outAbs === undefined && errAbs === undefined) {
      printJson(data)
    } else {
      const payload = { ...data }
      if (outAbs !== undefined) {
        payload.saved = outAbs
        payload.savedBytes = savedBytes
        payload.savedLines = savedLines
      }
      if (errAbs !== undefined) payload.stderrFile = errAbs
      printJson(payload)
    }
  } else if (outAbs !== undefined) {
    const summary = `${execHeader(data)} saved=${outAbs} (${String(savedBytes)}B, ${String(savedLines)}L)`
    const previewLines = logicalLines(savedContent).slice(-20)
    let output = `${summary}\n--- tail (last 20 lines) ---\n`
    if (previewLines.length > 0) output += `${previewLines.join('\n')}\n`
    process.stdout.write(output)
  } else {
    const displayBody = buildExecBody(stdout, stderr, errAbs !== undefined)
    const truncated = truncateExecBody(displayBody, maxChars, truncate)
    let output = `${execHeader(data)}\n---\n${truncated}`
    if (!output.endsWith('\n')) output += '\n'
    process.stdout.write(output)
  }
  return data.ok === true ? 0 : 1
}

function formatReadOutput(data) {
  const pathText = typeof data.path === 'string' ? data.path : ''
  const start = data.startLine
  const end = data.endLine
  const total = data.totalLines
  const parts = ['ok', pathText, `L${String(start)}-${String(end)}/${String(total)}`]
  if (data.truncated === true) parts.push('truncated')
  if (data.version !== undefined && data.version !== null && data.version !== '') {
    parts.push(`v=${String(data.version)}`)
  }
  if (typeof data.remote === 'string' && data.remote !== '') {
    parts.push(`remote=${data.remote}`)
  }
  const content = typeof data.content === 'string' ? data.content : ''
  if (content === '') return `${parts.join(' ')}\n`
  const lines = content.split('\n')
  const first = Number.isFinite(start) ? start : 1
  const last = first + lines.length - 1
  const width = String(last).length
  const numbered = lines.map((line, index) => {
    const number = String(first + index).padStart(width, ' ')
    return `${number} | ${line}`
  })
  return `${parts.join(' ')}\n${numbered.join('\n')}\n`
}

async function cmdRead(args) {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: 'read',
    value: {
      '--remote': 'remote',
      '--start': 'start',
      '--end': 'end',
      '--max-chars': 'maxChars',
    },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp('read')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('read requires --remote <machine>:/<abs-path>')
  const remote = parseRemote(opts.remote)
  const body = { remote: { machine: remote.machine, path: remote.path } }
  if (positionals.length === 1) body.path = positionals[0]
  if (opts.start !== undefined) body.startLine = parsePositiveInt(opts.start, '--start')
  if (opts.end !== undefined) body.endLine = parsePositiveInt(opts.end, '--end')
  if (opts.maxChars !== undefined) body.maxChars = parsePositiveInt(opts.maxChars, '--max-chars')

  const { data } = await gatewayRequest(opts, 'POST', '/v1/fs/read', body)
  if (jsonMode) {
    printJson(data)
  } else {
    process.stdout.write(formatReadOutput(data))
  }
  return 0
}

function validateEditItem(raw, label) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw usageError(`${label} must be an object with "target" and "replacement"`)
  }
  if (typeof raw.target !== 'string' || raw.target.length === 0) {
    throw usageError(`${label}.target must be a non-empty string`)
  }
  if (typeof raw.replacement !== 'string') {
    throw usageError(`${label}.replacement must be a string`)
  }
  if (raw.replaceAll !== undefined && typeof raw.replaceAll !== 'boolean') {
    throw usageError(`${label}.replaceAll must be a boolean when provided`)
  }
  return {
    target: raw.target,
    replacement: raw.replacement,
    ...(raw.replaceAll === undefined ? {} : { replaceAll: raw.replaceAll }),
  }
}

function parseEditInput(rawText) {
  let parsed
  try {
    parsed = JSON.parse(stripBom(rawText))
  } catch (error) {
    throw usageError(`invalid edit JSON: ${errorMessage(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw usageError('edit JSON must be an object with {"edits":[...]} or {"target","replacement"}')
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'edits')) {
    if (!Array.isArray(parsed.edits) || parsed.edits.length === 0) {
      throw usageError('"edits" must be a non-empty array')
    }
    return parsed.edits.map((item, index) => validateEditItem(item, `edits[${String(index)}]`))
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'target')
    || Object.prototype.hasOwnProperty.call(parsed, 'replacement')) {
    return [validateEditItem(parsed, 'edit')]
  }
  throw usageError('edit JSON must be {"edits":[...]} or {"target","replacement","replaceAll?"}')
}

async function cmdEdit(args) {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: 'edit',
    value: {
      '--remote': 'remote',
      '--file': 'file',
      '--expected-version': 'expectedVersion',
    },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp('edit')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('edit requires --remote <machine>:/<abs-path>')
  const remote = parseRemote(opts.remote)

  let rawText
  if (opts.file !== undefined) {
    const buffer = await readLocalBuffer(opts.file, 'edit file')
    rawText = decodeUtf8(buffer, `edit file ${opts.file}`)
  } else {
    if (process.stdin.isTTY) throw usageError('edit needs edit JSON: pass --file <path> or pipe it on stdin')
    rawText = decodeUtf8(await readStdin(), 'stdin edit JSON')
  }
  const edits = parseEditInput(rawText)

  const body = {
    remote: { machine: remote.machine, path: remote.path },
    edits,
  }
  if (positionals.length === 1) body.path = positionals[0]
  if (opts.expectedVersion !== undefined) body.expectedVersion = opts.expectedVersion

  const { data } = await gatewayRequest(opts, 'POST', '/v1/fs/edit', body)
  if (jsonMode) {
    printJson(data)
    return 0
  }
  const parts = [
    'ok',
    String(data.path ?? ''),
    `edits=${String(data.editsApplied)}`,
    `v=${String(data.version)}`,
  ]
  if (typeof data.remote === 'string' && data.remote !== '') parts.push(`remote=${data.remote}`)
  let output = parts.join(' ')
  if (typeof data.diff === 'string' && data.diff !== '') output += `\n${data.diff}`
  process.stdout.write(`${output}\n`)
  return 0
}

async function cmdWrite(args) {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: 'write',
    value: {
      '--remote': 'remote',
      '--file': 'file',
      '--expected-version': 'expectedVersion',
    },
    bool: {
      '--create-only': 'createOnly',
      '--raw-eol': 'rawEol',
    },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp('write')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('write requires --remote <machine>:/<abs-path>')
  const remote = parseRemote(opts.remote)

  let content
  if (opts.file !== undefined) {
    const buffer = await readLocalBuffer(opts.file, 'content file')
    content = decodeUtf8(buffer, `content file ${opts.file}`)
  } else {
    if (process.stdin.isTTY) throw usageError('write needs content: pass --file <path> or pipe it on stdin')
    content = decodeUtf8(await readStdin(), 'stdin content')
  }

  const body = {
    remote: { machine: remote.machine, path: remote.path },
    content,
  }
  if (positionals.length === 1) body.path = positionals[0]
  if (opts.createOnly === true) body.createOnly = true
  if (opts.expectedVersion !== undefined) body.expectedVersion = opts.expectedVersion
  if (opts.rawEol === true) body.rawEol = true

  const { data } = await gatewayRequest(opts, 'POST', '/v1/fs/write', body)
  if (jsonMode) {
    printJson(data)
    return 0
  }
  const parts = [
    'ok',
    String(data.operation ?? ''),
    String(data.path ?? ''),
    `${String(data.bytes)}B`,
    `${String(data.lines)}L`,
    `v=${String(data.version)}`,
  ]
  if (typeof data.remote === 'string' && data.remote !== '') parts.push(`remote=${data.remote}`)
  process.stdout.write(`${parts.join(' ')}\n`)
  return 0
}

async function cmdLs(args) {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: 'ls',
    value: { '--remote': 'remote', '--limit': 'limit' },
    bool: { '--all': 'all' },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp('ls')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('ls requires --remote <machine>:/<abs-path>')
  const remote = parseRemote(opts.remote)
  const body = { remote: { machine: remote.machine, path: remote.path } }
  if (positionals.length === 1) body.path = positionals[0]
  if (opts.all === true) body.showHidden = true
  if (opts.limit !== undefined) body.limit = parsePositiveInt(opts.limit, '--limit')

  const { data } = await gatewayRequest(opts, 'POST', '/v1/fs/list', body)
  if (jsonMode) {
    printJson(data)
    return 0
  }
  const entries = Array.isArray(data.entries) ? data.entries : []
  const total = data.total === undefined ? entries.length : data.total
  const parts = ['ok', String(data.path ?? ''), `entries=${String(entries.length)}/${String(total)}`]
  if (data.truncated === true) parts.push('truncated')
  if (typeof data.remote === 'string' && data.remote !== '') parts.push(`remote=${data.remote}`)
  let output = `${parts.join(' ')}\n`
  if (entries.length > 0) {
    const rows = ['type | size | name']
    for (const entry of entries) {
      const type = String(entry.type ?? 'other')
      const size = type === 'directory' || entry.size === undefined || entry.size === null
        ? '-'
        : String(entry.size)
      rows.push(`${tableCell(type)} | ${tableCell(size)} | ${tableCell(entry.name)}`)
    }
    output += `${rows.join('\n')}\n`
  }
  process.stdout.write(output)
  return 0
}

async function cmdSearch(args, commandName = 'search') {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: commandName,
    value: {
      '--remote': 'remote',
      '--glob': 'glob',
      '--max-results': 'maxResults',
      '--timeout': 'timeout',
    },
    bool: {
      '-F': 'fixedStrings',
      '--fixed': 'fixedStrings',
      '-i': 'ignoreCase',
      '--ignore-case': 'ignoreCase',
    },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp(commandName)
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError(`${commandName} requires --remote <machine>:/<abs-path>`)
  const remote = parseRemote(opts.remote)
  if (positionals.length !== 1) {
    throw usageError(`${commandName} requires exactly one <pattern> positional argument`)
  }
  const pattern = positionals[0]
  if (pattern === '') throw usageError(`${commandName} pattern must not be empty`)

  const body = {
    remote: { machine: remote.machine, path: remote.path },
    pattern,
  }
  if (opts.glob !== undefined) body.glob = opts.glob
  if (opts.fixedStrings === true) body.fixedStrings = true
  if (opts.ignoreCase === true) body.ignoreCase = true
  if (opts.maxResults !== undefined) body.maxResults = parsePositiveInt(opts.maxResults, '--max-results')
  if (opts.timeout !== undefined) {
    const seconds = Number(opts.timeout)
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw usageError('--timeout must be a positive number of seconds')
    }
    const timeoutMs = Math.round(seconds * 1000)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw usageError('--timeout is too small')
    body.timeoutMs = timeoutMs
  }

  const { data } = await gatewayRequest(opts, 'POST', '/v1/fs/search', body)
  if (jsonMode) {
    printJson(data)
    return 0
  }
  const matches = Array.isArray(data.matches) ? data.matches : []
  const total = data.total === undefined ? matches.length : data.total
  const parts = [
    'ok search',
    `engine=${String(data.engine ?? '')}`,
    `matches=${String(matches.length)}/${String(total)}`,
  ]
  if (data.truncated === true) parts.push('truncated')
  if (typeof data.remote === 'string' && data.remote !== '') parts.push(`remote=${data.remote}`)
  let output = `${parts.join(' ')}\n`
  for (const match of matches) {
    const location = match.column === undefined || match.column === null
      ? `${String(match.path)}:${String(match.line)}`
      : `${String(match.path)}:${String(match.line)}:${String(match.column)}`
    output += `${location}: ${String(match.text ?? '')}\n`
  }
  process.stdout.write(output)
  return 0
}

async function downloadRemoteFile(endpoint, remote, localAbs) {
  const tmpPath = `${localAbs}.dsh-remote-tmp-${randomBytes(6).toString('hex')}`
  let committed = false
  try {
    const { transport, options } = gatewayTransport(endpoint, '/v1/fs/download')
    const payload = Buffer.from(JSON.stringify({
      remote: { machine: remote.machine, path: remote.path },
    }), 'utf8')
    const headers = gatewayHeaders(endpoint, {
      'Content-Type': 'application/json',
      'Content-Length': String(payload.length),
    })
    const responseHeaders = await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        fn(value)
      }
      const req = transport({ ...options, method: 'POST', headers }, (res) => {
        const status = res.statusCode ?? 0
        if (status !== 200) {
          const chunks = []
          res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
          res.on('end', () => {
            finish(reject, gatewayErrorFrom(status, Buffer.concat(chunks).toString('utf8')))
          })
          res.on('error', (error) => { finish(reject, error) })
          return
        }
        const out = createWriteStream(tmpPath)
        pipeline(res, out).then(() => { finish(resolve, res.headers) }, (error) => { finish(reject, error) })
      })
      req.on('error', (error) => {
        finish(reject, new CliError(
          `cannot reach remote gateway at ${endpoint.baseUrl}: ${errorMessage(error)}`,
          { code: 'unreachable', exitCode: 2 },
        ))
      })
      req.end(payload)
    })
    const info = await stat(tmpPath)
    await rename(tmpPath, localAbs)
    committed = true
    let remotePath = remote.path
    const remoteHeader = responseHeaders['x-remote-path']
    if (typeof remoteHeader === 'string' && remoteHeader !== '') {
      try {
        remotePath = decodeURIComponent(remoteHeader)
      } catch {
        // Keep the requested path when the header is malformed.
      }
    }
    const versionHeader = responseHeaders['x-file-version']
    const version = typeof versionHeader === 'string' && versionHeader !== '' ? versionHeader : undefined
    return {
      remotePath,
      bytes: info.size,
      ...(version === undefined ? {} : { version }),
    }
  } finally {
    if (!committed) await unlink(tmpPath).catch(() => {})
  }
}

async function cmdPull(args) {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: 'pull',
    value: { '--remote': 'remote' },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp('pull')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('pull requires --remote <machine>:/<abs-file>')
  const remote = parseRemote(opts.remote)
  if (positionals.length !== 1) throw usageError('pull requires exactly one <local-path> positional argument')
  if (positionals[0] === '') throw usageError('pull local path must not be empty')
  const localAbs = path.resolve(positionals[0])
  const endpoint = await loadEndpoint(opts)
  try {
    await mkdir(path.dirname(localAbs), { recursive: true })
  } catch (error) {
    throw new CliError(`cannot create local directory for ${localAbs}: ${errorMessage(error)}`, {
      code: 'io',
      exitCode: 2,
    })
  }
  let result
  try {
    result = await downloadRemoteFile(endpoint, remote, localAbs)
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(`pull failed: ${errorMessage(error)}`, { code: 'io', exitCode: 2 })
  }
  if (jsonMode) {
    printJson({
      ok: true,
      command: 'pull',
      path: result.remotePath,
      local: localAbs,
      bytes: result.bytes,
      ...(result.version === undefined ? {} : { version: result.version }),
    })
    return 0
  }
  let output = `ok pull ${result.remotePath} -> ${localAbs} ${String(result.bytes)}B`
  if (result.version !== undefined) output += ` v=${result.version}`
  process.stdout.write(`${output}\n`)
  return 0
}

async function uploadLocalFile(endpoint, remote, localAbs, size, options) {
  const params = new URLSearchParams()
  params.set('machine', remote.machine)
  params.set('path', remote.path)
  if (options.createOnly === true) params.set('createOnly', '1')
  if (options.expectedVersion !== undefined) params.set('expectedVersion', options.expectedVersion)
  if (options.mkdirp !== undefined) params.set('mkdirp', options.mkdirp ? '1' : '0')
  const { transport, options: requestOptions } = gatewayTransport(
    endpoint,
    `/v1/fs/upload?${params.toString()}`,
  )
  const headers = gatewayHeaders(endpoint, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(size),
  })
  return await new Promise((resolve, reject) => {
    let settled = false
    let responseReceived = false
    let readStream
    let failureTimer
    const cleanup = () => {
      if (failureTimer !== undefined) clearTimeout(failureTimer)
      if (readStream !== undefined) readStream.destroy()
    }
    const finishReject = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const finishResolve = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const req = transport({ ...requestOptions, method: 'POST', headers }, (res) => {
      responseReceived = true
      if (failureTimer !== undefined) clearTimeout(failureTimer)
      const chunks = []
      res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        const text = Buffer.concat(chunks).toString('utf8')
        if (status < 200 || status >= 300) {
          finishReject(gatewayErrorFrom(status, text))
          return
        }
        let data
        try {
          data = JSON.parse(text)
        } catch (error) {
          finishReject(new CliError(
            `gateway returned invalid JSON for /v1/fs/upload: ${errorMessage(error)}`,
            { code: 'invalid_response', exitCode: 2, status },
          ))
          return
        }
        finishResolve(data)
      })
      res.on('error', (error) => { finishReject(error) })
    })
    req.on('error', (error) => {
      if (responseReceived || settled) return
      if (failureTimer !== undefined) return
      if (readStream !== undefined) readStream.destroy()
      // A guard may answer with an error response while the body is still
      // streaming; give that response a moment to arrive before treating the
      // request error as an unreachable gateway.
      failureTimer = setTimeout(() => {
        if (responseReceived || settled) return
        finishReject(new CliError(
          `cannot reach remote gateway at ${endpoint.baseUrl}: ${errorMessage(error)}`,
          { code: 'unreachable', exitCode: 2 },
        ))
      }, 50)
    })
    readStream = createReadStream(localAbs)
    readStream.on('error', (error) => {
      finishReject(new CliError(`cannot read local file ${localAbs}: ${errorMessage(error)}`, {
        code: 'io',
        exitCode: 2,
      }))
    })
    readStream.pipe(req)
  })
}

async function cmdPush(args) {
  const { opts, positionals } = parseCommandArgs(args, commonSpec({
    name: 'push',
    value: {
      '--remote': 'remote',
      '--expected-version': 'expectedVersion',
    },
    bool: {
      '--create-only': 'createOnly',
      '--no-mkdirp': 'noMkdirp',
      '--mkdirp': 'mkdirp',
    },
    maxPositional: 1,
  }))
  if (opts.help) {
    printHelp('push')
    return 0
  }
  jsonMode = opts.json === true
  if (opts.remote === undefined) throw usageError('push requires --remote <machine>:/<abs-file>')
  const remote = parseRemote(opts.remote)
  if (positionals.length !== 1) throw usageError('push requires exactly one <local-path> positional argument')
  if (positionals[0] === '') throw usageError('push local path must not be empty')
  const localAbs = path.resolve(positionals[0])
  let stats
  try {
    stats = await stat(localAbs)
  } catch (error) {
    throw new CliError(`local file not found or unreadable: ${localAbs}: ${errorMessage(error)}`, {
      code: 'io',
      exitCode: 2,
    })
  }
  if (!stats.isFile()) {
    throw new CliError(`local path is not a regular file: ${localAbs}`, { code: 'io', exitCode: 2 })
  }
  let mkdirp
  if (opts.noMkdirp === true) mkdirp = false
  else if (opts.mkdirp === true) mkdirp = true
  const endpoint = await loadEndpoint(opts)
  let data
  try {
    data = await uploadLocalFile(endpoint, remote, localAbs, stats.size, {
      createOnly: opts.createOnly === true,
      expectedVersion: opts.expectedVersion,
      mkdirp,
    })
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(`push failed: ${errorMessage(error)}`, { code: 'io', exitCode: 2 })
  }
  if (jsonMode) {
    printJson({ ok: true, command: 'push', local: localAbs, ...data })
    return 0
  }
  const remoteText = typeof data.remote === 'string' && data.remote !== '' ? data.remote : remote.path
  process.stdout.write(
    `ok push ${localAbs} -> ${remoteText} ${String(data.operation)} ${String(data.bytes)}B v=${String(data.version)}\n`,
  )
  return 0
}

function pathContainsDirectory(binDir, env) {
  const raw = env.PATH ?? env.Path ?? ''
  if (typeof raw !== 'string' || raw === '') return false
  const target = path.resolve(binDir)
  const normalize = (entry) => {
    let value = entry.trim()
    if (process.platform === 'win32') value = value.replace(/^"+|"+$/gu, '')
    if (value === '') return undefined
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const wanted = process.platform === 'win32' ? target.toLowerCase() : target
  return raw.split(path.delimiter).some(entry => normalize(entry) === wanted)
}

function shimPaths(opts) {
  const binDir = path.resolve(opts.binDir ?? path.join(homedir(), '.local', 'bin'))
  const isWin = process.platform === 'win32'
  const shimPath = isWin ? path.join(binDir, 'dsh-remote.cmd') : path.join(binDir, 'dsh-remote')
  return { binDir, isWin, shimPath }
}

async function cmdInstallShim(args) {
  const { opts } = parseCommandArgs(args, {
    name: 'install-shim',
    value: { '--bin-dir': 'binDir' },
    bool: { '--json': 'json' },
    maxPositional: 0,
  })
  if (opts.help) {
    printHelp('install-shim')
    return 0
  }
  jsonMode = opts.json === true
  const { binDir, isWin, shimPath } = shimPaths(opts)
  const scriptPath = fileURLToPath(import.meta.url)
  await mkdir(binDir, { recursive: true })

  if (isWin) {
    const content = `@echo off\r\nnode "${scriptPath}" %*\r\n`
    await writeFile(shimPath, content, 'utf8')
  } else {
    try {
      const existing = await lstat(shimPath)
      if (existing.isDirectory()) {
        throw new CliError(`cannot install shim over directory ${shimPath}`, { code: 'io', exitCode: 2 })
      }
      await unlink(shimPath)
    } catch (error) {
      if (error instanceof CliError) throw error
      if (!error || typeof error !== 'object' || error.code !== 'ENOENT') throw error
    }
    try {
      await symlink(scriptPath, shimPath)
      await chmod(scriptPath, 0o755).catch(() => {})
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOSYS'
        && code !== 'EOPNOTSUPP' && code !== 'EXDEV') {
        throw error
      }
      const quoted = scriptPath.replaceAll("'", "'\\''")
      const wrapper = `#!/bin/sh\nexec node '${quoted}' "$@"\n`
      await writeFile(shimPath, wrapper, 'utf8')
      await chmod(shimPath, 0o755)
    }
  }

  const inPath = pathContainsDirectory(binDir, process.env)
  if (jsonMode) {
    printJson({
      ok: true,
      command: 'install-shim',
      path: shimPath,
      target: scriptPath,
      inPath,
      in_path: inPath,
    })
  } else {
    let output = `ok install-shim path=${shimPath} in_path=${String(inPath)}\n`
    if (!inPath) {
      output += `hint: add ${binDir} to PATH to run \`dsh-remote\` directly\n`
    }
    process.stdout.write(output)
  }
  return 0
}

async function cmdUninstallShim(args) {
  const { opts } = parseCommandArgs(args, {
    name: 'uninstall-shim',
    value: { '--bin-dir': 'binDir' },
    bool: { '--json': 'json' },
    maxPositional: 0,
  })
  if (opts.help) {
    printHelp('uninstall-shim')
    return 0
  }
  jsonMode = opts.json === true
  const { isWin, shimPath } = shimPaths(opts)
  const label = isWin ? 'cmd' : 'launcher'
  let removed = false
  try {
    const existing = await lstat(shimPath)
    if (existing.isDirectory()) {
      throw new CliError(`cannot remove ${label} directory ${shimPath}`, { code: 'io', exitCode: 2 })
    }
    await unlink(shimPath)
    removed = true
  } catch (error) {
    if (error instanceof CliError) throw error
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      removed = false
    } else {
      throw error
    }
  }
  if (jsonMode) {
    printJson({ ok: true, command: 'uninstall-shim', path: shimPath, removed })
  } else {
    process.stdout.write(`ok uninstall-shim path=${shimPath} removed=${String(removed)}\n`)
  }
  return 0
}

const COMMANDS = {
  status: cmdStatus,
  remotes: cmdRemotes,
  exec: cmdExec,
  read: cmdRead,
  edit: cmdEdit,
  write: cmdWrite,
  ls: cmdLs,
  search: args => cmdSearch(args, 'search'),
  grep: args => cmdSearch(args, 'grep'),
  pull: cmdPull,
  push: cmdPush,
  'install-shim': cmdInstallShim,
  'uninstall-shim': cmdUninstallShim,
}

async function main(argv) {
  jsonMode = argv.includes('--json')
  const prefixArgs = []
  let index = 0
  while (index < argv.length) {
    const token = argv[index]
    if (token === '--help' || token === '-h') {
      printHelp(null)
      return 0
    }
    if (token === '--json') {
      prefixArgs.push(token)
      index += 1
      continue
    }
    if (token === '--endpoint' || token === '--dir') {
      const next = argv[index + 1]
      if (next === undefined || (next.startsWith('--') && next.length > 2)) {
        throw usageError(`option ${token} requires a value`)
      }
      prefixArgs.push(token, next)
      index += 2
      continue
    }
    if (token.startsWith('--endpoint=') || token.startsWith('--dir=')) {
      prefixArgs.push(token)
      index += 1
      continue
    }
    if (token.startsWith('-')) {
      throw usageError(`unknown option ${token.split('=')[0]} (put command-specific options after the subcommand)`)
    }
    break
  }
  if (index >= argv.length) {
    throw usageError('missing command (try --help)')
  }
  const command = argv[index]
  if (command === 'help') {
    const target = argv[index + 1]
    if (target === undefined) {
      printHelp(null)
      return 0
    }
    if (!Object.prototype.hasOwnProperty.call(COMMANDS, target)) {
      throw usageError(`unknown command ${target}`)
    }
    printHelp(target)
    return 0
  }
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, command)) {
    throw usageError(`unknown command ${command} (try --help)`)
  }
  const rest = [...prefixArgs, ...argv.slice(index + 1)]
  return await COMMANDS[command](rest)
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.exitCode = emitError(error)
})
