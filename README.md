# nuwax-file-server

Cross-platform file service deployment tooling for Windows, Linux, and macOS.

## Features

- **CLI**: `start`, `stop`, `restart`, `status`
- **Cross-platform**: Windows, Linux, and macOS
- **Configuration**: Environment variables and CLI flags
- **Health endpoint**: `GET /health` for liveness checks
- **PID file**: Tracks and manages the server process
- **Sandbox file manager**: `/api/sandbox-files` — list / CRUD / upload / download / preview / search under a configurable root (cloud computer UI)

## Installation

### Local development

```bash
git clone <repository-url>
cd nuwax-file-server

npm install

# Development mode
npm run dev

# Production mode (local)
npm run prod
```

### Global CLI install

```bash
# From the project root
npm install -g .

# Then run from anywhere
nuwax-file-server --help
```

### Requirements

- Node.js >= 22.0.0 (native ES modules)
- zip/unzip (for project archives)
- pnpm (recommended) or npm/yarn

## CLI

Available commands:

### Basics

```bash
# Start (defaults to env.production)
nuwax-file-server start

# Start with a specific env
nuwax-file-server start --env development
nuwax-file-server start --env production
nuwax-file-server start --env test

# Stop
nuwax-file-server stop

# Force stop
nuwax-file-server stop --force

# Restart
nuwax-file-server restart

# Status
nuwax-file-server status
```

### Advanced

```bash
# Custom port
nuwax-file-server start --port 8080

# Custom config file
nuwax-file-server start --config /path/to/config.json

# Combined
nuwax-file-server start --env development --port 3000
```

### npm scripts

```bash
npm run cli:start
npm run cli:start:dev    # development
npm run cli:start:prod   # production
npm run cli:start:test   # test

npm run cli:stop
npm run cli:restart
npm run cli:status
```

## Environment variables

Full reference: [Environment variables](./docs/ENV.md)

### Quick example

```bash
# Defaults from env.production (typical)
nuwax-file-server start --env production --port 60000

# Override paths (trim to what you need)
nuwax-file-server start --env production --port 60000 \
  PROJECT_SOURCE_DIR=/data/projects \
  DIST_TARGET_DIR=/var/www/html \
  UPLOAD_PROJECT_DIR=/data/uploads
```

### Core path variables

| Variable | Purpose |
| -------- | ------- |
| `INIT_PROJECT_DIR` | Scaffold / init project directory |
| `UPLOAD_PROJECT_DIR` | Uploaded project archives |
| `PROJECT_SOURCE_DIR` | Project source tree |
| `DIST_TARGET_DIR` | Build output (e.g. nginx root) |
| `LOG_BASE_DIR` | Log directory root |
| `COMPUTER_WORKSPACE_DIR` | “Computer” workspace |
| `COMPUTER_LOG_DIR` | “Computer” logs |
| `RCODER_AGENT_BOUND_USER_ID` | Owner of a per-agent volume; non-empty switches the computer workspace to the single-user layout |

More options and scenarios: [Environment variables](./docs/ENV.md)

### CLI precedence

```bash
# Port: CLI > env > default
nuwax-file-server start --env production --port 8080
```

## Health check

The server exposes `GET /health` for monitoring and probes.

### Request

```bash
curl http://localhost:60000/health
```

### Example response

```json
{
  "status": "ok",
  "timestamp": 1738600000000,
  "uptime": 3600,
  "version": "1.0.0",
  "platform": "darwin",
  "nodeVersion": "v22.0.0",
  "pid": 12345,
  "memory": {
    "heapUsed": 25.5,
    "heapTotal": 50.0,
    "rss": 100.0,
    "external": 5.0
  },
  "env": "production"
}
```

### Response fields

| Field | Type | Description |
| ----- | ---- | ----------- |
| status | string | `"ok"` when healthy |
| timestamp | number | Unix time (ms) |
| uptime | number | Uptime in seconds |
| version | string | Server version |
| platform | string | `darwin` / `linux` / `win32` |
| nodeVersion | string | Node.js version |
| pid | number | Process ID |
| memory | object | Memory usage (MB) |
| env | string | Active environment name |

## Sandbox file manager (云电脑管理)

`/api/sandbox-files/*` manages files under one configurable root (`SANDBOX_FILE_ROOT_DIR`, default `/home/user`). The same build runs inside cloud sandbox containers and on personal machines; authentication and sandbox ownership are enforced by the Java gateway (`agent-platform`), which resolves the target machine's file-server per `sandboxId` and proxies the call.

**Path model.** Every `path` parameter is relative to the root (`""` = root, `/`-separated, taken verbatim from list responses). Two boundaries apply: literal (absolute paths, `..`, NUL rejected) and realpath-level (any symlink on the path that resolves outside the root is rejected; for writes, the nearest existing ancestor is checked). Mutations are JSON bodies, batch operations return per-item results.

**Visibility rules.** Dot-entries are hidden unless `showHidden=1`. Protected entries (`SANDBOX_FILE_PROTECTED_ENTRIES`: `.tmp`, `.logs`, `.claude`, `.agents`, `.nuwax-harness`, `.opencode`, `.agent-store`) are hidden at any depth and are off-limits to the file manager entirely: no delete / rename / move / overwrite / write into, and no reading either — `list` into them, `stat`, `download`, `download-multi`, `content` and `search` starting inside them all return `PROTECTED` (upload staging lives in `.tmp/uploads`, harness config in `.claude`). With `showHidden=1` they appear marked `isProtected` so users know they exist. Symlinks whose target resolves outside the root are not listed (they cannot be opened and would only leak the target's size/mtime); dangling symlinks stay listed so they can be deleted. Deletion is permanent (no trash) — sandboxes and personal machines behave the same.

| Method | Path | Params | Returns |
| ------ | ---- | ------ | ------- |
| GET | `/list` | `path`, `type=all\|dir\|file`, `showHidden`, `limit` | `entries[]` (name, path, isDir, isSymlink, size, mtimeMs, extension, mimeType, childCount, isHidden, isProtected), `counts{total,dirs,files}`, `truncated`, `exists` |
| GET | `/stat` | `path` | `entry` |
| POST | `/mkdir` | `{parentPath, name}` | `entry` |
| POST | `/create-file` | `{parentPath, name}` | `entry` (exclusive create, `EEXIST` if present) |
| POST | `/rename` | `{path, newName}` | `entry` |
| POST | `/move` | `{paths[], destDir, conflictPolicy?}` | `results[]`, `succeeded`, `failed` |
| POST | `/copy` | `{paths[], destDir, conflictPolicy?}` | `results[]`, `succeeded`, `failed` |
| POST | `/delete` | `{paths[]}` | `results[]`, `succeeded`, `failed` |
| POST | `/upload` | multipart `files[]`, `path` (destination directory), `relativePaths[]` (per-file target path, same order as files; its leaf is the authoritative file name) — accepted either as repeated fields or as one JSON array string (the Java gateway exposes the JSON form to browsers, because Spring splits single-valued list params on commas). **Pick one form**: `path` set → `relativePaths` are relative to it (folder upload: `webkitRelativePath`); `path` omitted → `relativePaths` are relative to the root. Mixing both nests the file one level deeper. Gateways that re-encode multipart filenames must always send `relativePaths`. `conflictPolicy?` | `results[]` (per file) |
| GET | `/download` | `path`, `disposition=inline\|attachment` | file stream (Range supported) or zip for directories |
| POST | `/download-multi` | `{paths[], zipName?}` | zip stream |
| GET / PUT | `/content` | `path` / `{path, content}` | text content (`{content, size, mtimeMs}`), size-capped, binary rejected |
| GET | `/search` | `path`, `kw`, `type`, `limit`, `maxVisit`, `timeoutMs` | `entries[]`, `truncated`, `visited` |
| GET | `/config` | — | limits, conflict policy, protected entries, `rootName` (basename only — the absolute root is never echoed) |

**Conflict policy** (`reject` default, `overwrite`, `rename` → `name (2).txt`) applies to upload / move / copy; per-request `conflictPolicy` overrides `SANDBOX_FILE_CONFLICT_POLICY`. `overwrite` only replaces like with like (file over file, directory over directory) — a file never replaces a directory tree (`EISDIR`) and vice versa (`ENOTDIR`). Under `reject` / `rename`, files are placed exclusively (hard link + unlink, falling back to `COPYFILE_EXCL` where hard links are unsupported), so concurrent uploads of the same name never silently overwrite each other. Batch endpoints (`move` / `copy` / `delete` / `download-multi`) accept at most 1000 paths per request. JSON bodies are capped before the global 2000 MB parser (`413 TOO_LARGE`, limit = max(4 × `SANDBOX_FILE_CONTENT_MAX_BYTES`, 4 MB)); multipart uploads are not affected. On Windows, reserved device names (`CON`, `NUL.txt`, `COM1`…) and names ending with a dot or space are rejected as `INVALID_PARAM`.

**Error codes.** Validation errors return the standard envelope with `code` (`error.details.code`): `ILLEGAL_PATH`, `ROOT_FORBIDDEN`, `PROTECTED`, `EEXIST`, `ENOENT`, `ENOTDIR`, `EISDIR`, `CYCLE`, `TOO_LARGE`, `TOO_MANY_FILES`, `UNSUPPORTED_TYPE`, `BINARY_FILE`, `INVALID_PARAM`, `IO_ERROR`.

**Zip downloads** skip protected entries and symlinks *inside* directories (escape / cycle safety); a top-level symlink the user selected explicitly is resolved to its target (file content / directory walk), consistent with `/download`. Hidden non-protected entries (`.git`, `.env`, `.gitignore`) are included because download is an export. Multi-select uses each entry's basename as its zip root, switching to the entry's relative path when basenames collide (`a/x.txt` + `b/x.txt`); the root itself cannot be zipped. Size (`SANDBOX_FILE_DOWNLOAD_MAX_BYTES`) and entry count (200 000) limits are checked during the walk and abort early. Entry names are sanitized on generation (backslashes / control characters replaced, `..` / `.` / empty segments and drive-letter prefixes neutralized — mirrors the extractor-side `assertSafeZipEntryPath` rule) so a POSIX file literally named `..\..\evil.txt` cannot become a Zip Slip on Windows clients; the on-disk file is untouched. Entry names with non-ASCII characters carry the zip UTF-8 flag (bit 11).

**Gateway.** Calls normally arrive through the Java gateway (`agent-platform`, `/api/sandbox-files/*`), which enforces sandbox ownership (cloud `GLOBAL` sandboxes allowed, personal `USER` sandboxes only for their owner) and forwards container-routing headers (`x-user-id`, `x-service-type`, `x-workspace-type`) that the rcoder forwarding layer uses to reach the user's container; file-server ignores them. The gateway also re-encodes multipart filenames, so it always sends `relativePaths` — the file name source of truth. file-server performs no authentication for this module, exactly like its other routes: `x-api-key` is validated at the container entry layer and sandbox ownership / login state at the Java gateway; operations must keep the file-server port reachable only from the internal network.

## Cross-platform notes

### Windows

- PID file under `%TEMP%\nuwax-file-server\`
- Stop uses `taskkill /F /PID`
- Paths use backslashes `\`

### Linux / macOS

- PID file under `/tmp/nuwax-file-server/`
- Stop uses signals (SIGTERM / SIGKILL)
- Paths use `/`

### General

- Paths built with `path.join()`
- Temp dir from `os.tmpdir()`
- Shell commands via `cross-spawn`
- Process trees via `tree-kill`

## pnpm disk usage

Created, uploaded, or copied projects get an optimized `.npmrc` to reduce pnpm disk footprint.

### Automatic injection

`.npmrc` is applied when:

- **Create project** (`/create-project`)
- **Upload project** (`/upload-project`)
- **Copy project** (`/copy-project`)

### Inspect disk usage

```bash
npm run pnpm:check

npm run pnpm:check:dev   # development
npm run pnpm:check:prod  # production
npm run pnpm:check:test  # test

bash scripts/pnpm-check.sh /path/to/projects
```

### Prune unused packages

```bash
npm run pnpm:prune

npm run pnpm:prune:log
```

### Scheduled prune (built-in)

The app can run a cron-style prune job. Configure with env vars, for example:

```yaml
# docker-compose.yml or .env
environment:
  PNPM_PRUNE_ENABLED: "true"
  PNPM_PRUNE_SCHEDULE: "0 2 * * 0"
  PNPM_PRUNE_TIMEZONE: "Asia/Shanghai"
  PNPM_PRUNE_RUN_ON_START: "false"
```

**Example schedules:**

```bash
"0 2 * * 0"    # Sunday 02:00
"0 3 * * *"    # Daily 03:00
"0 2 1 * *"    # 1st of month 02:00
"0 */6 * * *"  # Every 6 hours
```

### Expected benefits

- Lower disk use when many projects share dependencies (often a large share of savings vs naive installs)
- Faster installs when using a nearby registry mirror
- Automated `.npmrc`; periodic store maintenance when enabled

## Troubleshooting

### Server will not start

1. Check the port is free
2. Check log directory permissions
3. Confirm env files exist

```bash
nuwax-file-server start --env development
```

### Server will not stop

```bash
nuwax-file-server stop --force

ps aux | grep nuwax-file-server
kill -9 <pid>
```

### Health check fails

1. Confirm the process is running
2. Confirm host/port
3. Check firewall rules

```bash
nuwax-file-server status
curl http://localhost:60000/health
```

## Development

### Adding a command

In `src/cli.js`, use Commander:

```javascript
program
  .command("newcommand")
  .description("Description of the new command")
  .option("--option", "Option description")
  .action((options) => {
    // handler
  });
```

### Adding a setting

1. Add variables to `src/env.development` / `src/env.production` / `src/env.test`
2. Wire them through `src/appConfig/index.js` as needed
3. Document the change

## License

ISC
