---
name: dsh-remote
description: >-
  Run direct, non-LLM commands, file operations, directory listings, searches,
  and binary transfers on SSH hosts and local WSL distributions through the
  built-in loopback Remote Gateway of dsh-remote-development. Zero cold-start
  SSH handshakes, zero anchor clutter, and compact token-efficient output.
---

# Direct Remote Operations (`dsh-remote`)

Use `dsh-remote` (or `node <skill-dir>/scripts/dsh-remote.mjs`) for direct, non-LLM operations on remote SSH machines and local WSL distributions managed by `dsh-remote-development`.

**Core design principles:**
- **Zero LLM turns & zero anchor clutter**: talks to `dsh-remote-development`'s loopback gateway (`127.0.0.1`), reusing live SSH/SFTP pools, jump hosts, host keys, WSL runtime, and per-file write locks without creating local anchor directories.
- **Remote targets only (`--remote`)**: local host files and commands stay with native local tools (`--cwd` is refused).
- **No `--mode` flag**: remote SSH/WSL shells have no local kernel sandbox; commands execute directly as the configured remote user.
- **Overwrite semantics**: `pull` overwrites the local destination by default (atomic via temp file + rename, like `scp`); `push` and `write` overwrite the remote file by default unless `--create-only` or `--expected-version` is passed.

## Short Command Setup (One-Time)

Install a launcher shim so you never need to repeat the script path:

```sh
node <skill-dir>/scripts/dsh-remote.mjs install-shim
```

- **Windows**: writes `%USERPROFILE%\.local\bin\dsh-remote.cmd` (ensure `%USERPROFILE%\.local\bin` is in `PATH`).
- **macOS / Linux**: symlinks `~/.local/bin/dsh-remote`.
- Pass `--bin-dir <dir>` to override; run `uninstall-shim` to remove.

## Common Conventions

- **Discovery order (`server.json`)**: `--endpoint <path>` > `$DSH_REMOTE_ENDPOINT` > `--dir <dir>/server.json` > `$DSH_REMOTE_DIR/server.json` > `$DSH_HOME/remote/server.json` > `~/.dsh/remote/server.json`.
- **Target syntax**: `--remote <machine>:/<abs-path>` (split on the first `:/`):
  - SSH by name, id, or coordinate: `ascend0:/srv/app`, `root@10.0.0.8:2222:/srv/app`
  - WSL distro: `wsl:Ubuntu:/home/dev/app`, `wsl:default:/tmp`
- **Output format**:
  - **Default (recommended)**: compact text starting with a fixed first-line stage token (`ok` or `error`), pipe tables for lists, and raw unescaped output after `---`.
  - **`--json`**: lossless single-line JSON on stdout (errors on stderr).
- **Exit codes**:
  - `0`: success (including `search`/`grep` with 0 matches)
  - `1`: remote command non-zero exit / timeout / abort, or file refusal (`FS_NOT_FOUND`, `FS_EDIT_NOT_FOUND`, `FS_AMBIGUOUS_EDIT`, `FS_STALE_VERSION`, `FS_NOT_OBSERVED`, `413` size limit, etc.)
  - `2`: gateway unreachable, auth failure, CLI usage error, local I/O error, or transport error (`exec_failed` / `fs_failed`)

## Commands

### 1. Probe Gateway & List Nodes

```sh
dsh-remote status
dsh-remote remotes
```

### 2. Direct Remote Command Execution (`exec`)

The command must come from **stdin**, **`--command-file <path>`**, or **`--base64 <b64>`** (never inline args). Batch related read-only checks into one script.

```sh
# POSIX shell (bash / zsh):
dsh-remote exec --remote "ascend0:/srv/app" <<'EOF'
git status -s
git log -n 5 --oneline
EOF

# Windows PowerShell 5.1 (pure ASCII scripts):
@'
git status -s
git log -n 5 --oneline
'@ | dsh-remote exec --remote "ascend0:/srv/app"

# Windows PowerShell 5.1 (non-ASCII / Chinese text or complex quoting):
# Avoid PS 5.1 pipe ANSI mojibake with --command-file or --base64:
dsh-remote exec --remote "ascend0:/srv/app" --command-file check.sh
dsh-remote exec --remote "ascend0:/srv/app" --base64 "ZWNobyAi5L2g5aW9Ig=="
```

Options:
- `--timeout <sec>`: command timeout in seconds (default `30`, range `1`–`600`).
- `--raw-eol`: preserve leading UTF-8 BOM and `\r\n` instead of normalizing to POSIX `\n` (default normalizes BOM + CRLF → LF).
- `--max-chars <n>`: character budget for rendered body in compact mode (default `16000`; `--json` is lossless).
- `--truncate middle|tail|head`: truncation mode when over `--max-chars` (default `middle`: **40% head + 60% tail**; use `tail` for build/test failure logs).
- `--out-file <local>`: write full captured stdout (plus `[stderr]` unless `--stderr-file` is set) locally and print a compact summary + last 20 lines.
- `--stderr-file <local>`: write raw stderr to a separate local file.

### 3. Direct Text File Read / Edit / Write (`read` / `edit` / `write`)

All three accept **either** a single full remote file path (`--remote host:/abs/path/to/file`) **or** a directory + relative path (`--remote host:/abs/dir rel/file`).

```sh
# Read a line window (returns line numbers and version v=...):
dsh-remote read --remote "ascend0:/srv/app/docs/TODO.md" --start 1 --end 120

# Edit with exact-match JSON (stdin or --file; single or atomic multi-edit):
@'
{"edits":[{"target":"port: 8000","replacement":"port: 9000"}]}
'@ | dsh-remote edit --remote "ascend0:/srv/app/config.yaml" --expected-version "<v>"

# Write / create a UTF-8 text file (stdin or --file; defaults to LF normalization):
dsh-remote write --remote "ascend0:/srv/app/scripts/check.sh" --create-only --file local-check.sh
```

Options:
- `read`: `--start <line>` (1-based, default `1`), `--end <line>` (inclusive, default `start + 199`), `--max-chars <n>` (default `16000`).
- `edit`: `--file <local-json>` (or stdin), `--expected-version <v>`. Multi-edits validate and apply atomically in memory and return a compact unified diff.
- `write`: `--file <local>` (or stdin), `--create-only` (fail with `409` if target exists), `--expected-version <v>`, `--raw-eol` (preserve BOM/CRLF instead of normalizing to LF).

### 4. Directory Listing & Search (`ls` / `search` / `grep`)

```sh
# List directory (directories first, hidden entries omitted unless --all):
dsh-remote ls --remote "ascend0:/srv/app/docs" --all --limit 200

# Search remote files (prefers remote rg, auto-falls back to grep; 0 matches exits 0):
dsh-remote search "CUDA_VISIBLE_DEVICES" --remote "ascend0:/srv/app" --glob "*.py" -i --max-results 50
dsh-remote grep -F "exact_symbol" --remote "ascend0:/srv/app"
```

Options:
- `ls [rel-subdir]`: `--all` (include dotfiles), `--limit <n>` (default `500`, max `5000`).
- `search <pattern>` (alias `grep`): `--glob <pattern>`, `-F` / `--fixed`, `-i` / `--ignore-case`, `--max-results <n>` (default `100`, max `1000`), `--timeout <sec>` (default `30`). No matches returns `ok search ... matches=0/0` with exit code `0`.

### 5. Streaming Binary File Transfer (`pull` / `push`)

Streams raw bytes directly over SFTP / WSL without base64 overhead or the 2 MiB JSON limit (capped only by `dsh-remote-development`'s `maxFileBytes`, default 50 MiB, `0` = unlimited).

```sh
# Download remote file to local path (overwrites local file by default; atomic temp+rename):
dsh-remote pull ./bench.tar.gz --remote "ascend0:/srv/app/bench.tar.gz"

# Upload local file to remote path (creates missing remote parent dirs by default):
dsh-remote push ./model.bin --remote "ascend0:/srv/app/weights/model.bin"
dsh-remote push ./run.bin --remote "ascend0:/srv/app/run.bin" --create-only --no-mkdirp
```

Options & behavior:
- `pull <local-path> --remote <machine>:/<abs-file>`: **overwrites `<local-path>` by default** and creates missing local parent directories. Streams into a sibling temp file first so a failed transfer never corrupts an existing local file.
- `push <local-path> --remote <machine>:/<abs-file>`: streams a local regular file atomically to the remote target. Overwrites by default unless `--create-only` (`409` if exists) or `--expected-version <v>` (`409` on mismatch) is given; creates missing remote parent directories unless `--no-mkdirp` is passed.

## Gateway Control Inside DSH

When the DSH `commands` service is mounted, operators can control the listener interactively with `/remote-gateway status`, `/remote-gateway on [port]`, and `/remote-gateway off`.
