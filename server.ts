/**
 * Hoppscotch for Dopame OS — app backend.
 *
 * The window is served by this module, and every backend call the SPA makes
 * (`/v1`, `/graphql`, `/mock`, `/proxy`) is relayed to the embedded NestJS
 * server from here. Because page and backend share one origin, the http-only
 * auth cookies work without CORS or SameSite exceptions, and the request
 * proxy can reach any host the machine can reach.
 *
 * Boot sequence (all of it on first run, none of it on later runs):
 *   1. initdb + start the bundled PostgreSQL on a free loopback port
 *   2. create the `hoppscotch` database and apply the schema
 *   3. start the NestJS server on another free loopback port
 *   4. serve the SPA and relay the traffic above
 */
import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { extname, join, normalize, resolve } from "node:path"
import { randomBytes, createHash } from "node:crypto"
import { Client } from "pg"

const APP_DIR = import.meta.dir
const DATA_DIR = process.env.ACDE_APP_DATA || join(APP_DIR, ".data")
const WEB_DIR = join(APP_DIR, "vendor", "web")
// acdev serves the package's static files itself (config "public"), so inside a
// Dopame package the shell travels on its own, in vendor/html; a checkout that
// still has vendor/web is served from there.
const SHELL_DIR = existsSync(join(WEB_DIR, "index.html")) ? WEB_DIR : join(APP_DIR, "vendor", "html")
const DB_DIR = join(APP_DIR, "vendor", "db")
const APP_ENTRY = join(APP_DIR, "vendor", "app", "main.js")
const ORIGIN = "http://acde.local"
const IS_WINDOWS = process.platform === "win32"

// Start-up is idempotent, but only once per process.
let nestPort = 0
/** Port of the Bun-native GraphQL subscription endpoint the backend starts. */
let subscriptionPort = 0
let bootPromise: Promise<void> | null = null

function log(...parts: unknown[]) {
  console.log("[hoppscotch]", ...parts)
}

function exe(name: string) {
  return IS_WINDOWS ? `${name}.exe` : name
}

/** PostgreSQL refuses to run as root, so root hands it to an unprivileged uid. */
const IS_ROOT =
  !IS_WINDOWS && typeof process.getuid === "function" && process.getuid() === 0

type DatabaseOwner = { uid: number; gid: number; name: string }

/**
 * The account the database runs as when the app itself was started by root.
 *
 * Nothing here needs a password or a login shell: the data directory is simply
 * handed over (`chown`) and the server is started through `setpriv`, which is
 * part of util-linux and present on every distribution Dopame targets.
 */
function databaseOwner(): DatabaseOwner | null {
  if (!IS_ROOT) return null

  const candidates: DatabaseOwner[] = []
  try {
    const passwd = readFileSync("/etc/passwd", "utf8")
    for (const line of passwd.split("\n")) {
      const fields = line.split(":")
      if (fields.length < 4) continue
      const [name, , uid, gid] = fields
      const numericUid = Number(uid)
      if (numericUid === 0) continue
      candidates.push({ name, uid: numericUid, gid: Number(gid) })
    }
  } catch {
    // fall through to the fixed nobody account below
  }

  return (
    candidates.find((user) => user.name === "postgres") ??
    candidates.find((user) => user.uid === 1000) ??
    candidates.find((user) => user.name === "nobody") ??
    (candidates.length > 0 ? candidates[0] : null) ?? { name: "nobody", uid: 65534, gid: 65534 }
  )
}

const DB_OWNER = databaseOwner()

/** `setpriv` wrapper: run a bundled PostgreSQL binary as {@link DB_OWNER}. */
function databaseCommand(command: string, args: string[]) {
  if (DB_OWNER === null) return { command, args }
  return {
    command: "setpriv",
    args: [
      `--reuid=${DB_OWNER.uid}`,
      `--regid=${DB_OWNER.gid}`,
      "--clear-groups",
      command,
      ...args,
    ],
  }
}

/** Give the database directory to {@link DB_OWNER} (only meaningful as root). */
function ownDatabaseDirectory() {
  if (DB_OWNER === null) return
  ensureDir(DATA_DIR)
  const result = spawnSync("chown", ["-R", `${DB_OWNER.uid}:${DB_OWNER.gid}`, DATA_DIR])
  if (result.status !== 0) {
    throw new Error(`could not hand ${DATA_DIR} to uid ${DB_OWNER.uid}`)
  }
}

function ensureDir(path: string) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true })
}

/** Whether something already accepts connections on this loopback port. */
function portTaken(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const socket = connect({ host: "127.0.0.1", port })
    let settled = false
    const finish = (taken: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePort(taken)
    }
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
    setTimeout(() => finish(false), 500).unref?.()
  })
}

/**
 * Pick a loopback port for one of our own child processes.
 *
 * Deliberately not `listen(0)`: when the app runs inside acdev, that call is
 * answered by the runtime's own socket layer, which hands back the *virtual*
 * port (0) instead of an OS one — PostgreSQL then refuses to start. Probing by
 * connecting stays inside plain TCP, so it works on a bare machine and in acdev
 * alike. The first candidate is fixed per role, so restarting the app reuses
 * the same numbers instead of drifting.
 */
async function freePort(first = Number(process.env.HOPP_PORT_BASE ?? 0) || 55432): Promise<number> {
  for (let port = first; port < first + 200; port++) {
    if (!(await portTaken(port))) return port
  }
  throw new Error(`no free loopback port between ${first} and ${first + 199}`)
}

/** A 32-byte key for the backend's secret encryption, stable across restarts. */
function encryptionKey(): string {
  const file = join(DATA_DIR, "secret.key")
  if (existsSync(file)) return readFileSync(file, "utf8").trim()

  const key = randomBytes(32).toString("hex").slice(0, 32)
  writeFileSync(file, key, { mode: 0o600 })
  return key
}

function pgBinaryDir() {
  if (process.env.HOPP_PG_BIN) return resolve(process.env.HOPP_PG_BIN)

  const platformDir = IS_WINDOWS ? "windows-x64" : "linux-x64"
  return join(APP_DIR, "vendor", "pg", platformDir, "bin")
}

function run(command: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; output: string }>((resolveRun) => {
    const wrapped = databaseCommand(command, args)
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: DATA_DIR,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout?.on("data", (data) => (output += data.toString()))
    child.stderr?.on("data", (data) => (output += data.toString()))
    child.on("error", (error) => resolveRun({ code: -1, output: String(error) }))
    child.on("close", (code) => resolveRun({ code: code ?? -1, output }))
  })
}

async function connectAs(database: string, port: number) {
  const client = new Client({ host: "127.0.0.1", port, user: "postgres", database })
  await client.connect()
  return client
}

async function waitForDatabase(port: number, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null

  while (Date.now() < deadline) {
    try {
      const client = await connectAs("postgres", port)
      await client.end()
      return
    } catch (error) {
      lastError = error
      await new Promise((r) => setTimeout(r, 400))
    }
  }

  throw new Error(`postgres did not accept connections: ${String(lastError)}`)
}

/**
 * Start (or reuse) the bundled PostgreSQL.
 *
 * The data directory lives in the app's data directory, so the collections,
 * history and environments a user creates survive restarts and reinstalls.
 */
async function startDatabase(): Promise<number> {
  const binDir = pgBinaryDir()
  const dataDir = join(DATA_DIR, "postgres")
  const portFile = join(dataDir, "..", "postgres.port")
  const sockDir = join(DATA_DIR, "socket")

  if (!existsSync(join(binDir, exe("postgres")))) {
    throw new Error(
      `PostgreSQL binaries are missing at ${binDir}. ` +
        `The bundled PostgreSQL was not shipped with this checkout; see the ` +
        `"Building" section of README.md (or set HOPP_PG_BIN to an existing install).`,
    )
  }

  // Reuse the instance another window already started.
  if (existsSync(portFile)) {
    const runningPort = Number(readFileSync(portFile, "utf8").trim())
    if (runningPort > 0) {
      try {
        const client = await connectAs("postgres", runningPort)
        await client.end()
        log(`reusing the running PostgreSQL on 127.0.0.1:${runningPort}`)
        return runningPort
      } catch {
        // it went away; fall through and start a new one
      }
    }
  }

  ownDatabaseDirectory()

  if (!existsSync(join(dataDir, "PG_VERSION"))) {
    ensureDir(dataDir)
    ensureDir(sockDir)
    ownDatabaseDirectory()

    // A half-written cluster from an interrupted first start cannot be used
    // and cannot be initialised into either (initdb refuses a non-empty
    // directory), so clear it out and start over.
    const leftovers = readdirSync(dataDir).filter((entry) => entry !== "." && entry !== "..")
    if (leftovers.length > 0) {
      log("removing an unfinished database directory")
      for (const entry of leftovers) rmSync(join(dataDir, entry), { recursive: true, force: true })
    }

    log("initialising the database cluster (first run, this takes a few seconds)")
    const init = await run(join(binDir, exe("initdb")), [
      "-D",
      dataDir,
      "-U",
      "postgres",
      "-A",
      "trust",
      "-E",
      "UTF8",
      "--locale=C",
    ])

    if (init.code !== 0) {
      throw new Error(`initdb failed:\n${init.output}`)
    }
  }

  ownDatabaseDirectory()
  ensureDir(sockDir)
  const port = await freePort()

  const args = [
    "-D",
    dataDir,
    "-p",
    String(port),
    "-c",
    "listen_addresses=127.0.0.1",
    "-c",
    "shared_buffers=128MB",
    "-c",
    "max_connections=60",
    "-c",
    "log_min_messages=warning",
  ]

  // Unix sockets keep the loopback namespace tidy on macOS and Linux; Windows
  // builds of PostgreSQL have no unix sockets at all.
  if (!IS_WINDOWS) args.push("-c", `unix_socket_directories=${sockDir}`)

  // Its working directory is the data directory: a child that keeps the app's
  // own folder open would stop `acdev dev` from rebuilding it.
  const postgres = databaseCommand(join(binDir, exe("postgres")), args)
  const child = spawn(postgres.command, postgres.args, {
    cwd: DATA_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  })

  child.stdout?.on("data", (data) => process.stdout.write(`[postgres] ${data}`))
  child.stderr?.on("data", (data) => process.stdout.write(`[postgres] ${data}`))

  // If PostgreSQL is killed from outside (an out-of-memory kill, a user with a
  // shell), nothing else in the app can accept a request. The backend keeps its
  // Prisma pool and reconnects on its own, so bringing the server back is
  // enough; the data directory is already on disk and recovers itself.
  let restarts = 0
  const supervise = (running: ReturnType<typeof spawn>) => {
    running.on("exit", (code) => {
      databaseChild = null
      if (shuttingDown) return
      if (code === 0) return

      restarts += 1
      if (restarts > 5) {
        log(`PostgreSQL exited ${restarts} times, giving up (code ${code})`)
        return
      }

      const delay = Math.min(1000 * restarts, 5000)
      log(`PostgreSQL exited (code ${code}), restarting it in ${delay} ms`)
      setTimeout(() => {
        launchPostgres()
        waitForDatabase(port)
          .then(() => log(`PostgreSQL is back on 127.0.0.1:${port}`))
          .catch((error) => log(`PostgreSQL did not come back: ${String(error)}`))
      }, delay)
    })
  }
  const launchPostgres = () => {
    const next = spawn(postgres.command, postgres.args, {
      cwd: DATA_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    })
    next.stdout?.on("data", (data) => process.stdout.write(`[postgres] ${data}`))
    next.stderr?.on("data", (data) => process.stdout.write(`[postgres] ${data}`))
    databaseChild = next
    supervise(next)
  }
  databaseChild = child
  supervise(child)

  await waitForDatabase(port)
  writeFileSync(portFile, String(port))
  log(`PostgreSQL is ready on 127.0.0.1:${port}`)

  return port
}

/** Create the application database and, on first run, its schema. */
async function prepareDatabase(port: number) {
  const admin = await connectAs("postgres", port)

  try {
    const existing = await admin.query(
      "select 1 from pg_database where datname = 'hoppscotch'",
    )

    if (existing.rowCount === 0) {
      log("creating the hoppscotch database")
      await admin.query("create database hoppscotch")
    }
  } finally {
    await admin.end()
  }

  const app = await connectAs("hoppscotch", port)

  try {
    await app.query("create extension if not exists pg_trgm")

    const table = await app.query(
      `select 1 from information_schema.tables
        where table_schema = 'public' and table_name = 'User'`,
    )

    if (table.rowCount === 0) {
      log("applying the schema (first run)")
      const schema = readFileSync(join(DB_DIR, "schema.sql"), "utf8")
      await app.query(schema)
      log("schema applied")
    }

    // The only sign-in this build offers is the local account, and the backend
    // reads that from its own settings table rather than from the environment.
    // A machine upgraded from an older build may also carry a stale list, so
    // the value is written on every start.
    // The rate limiter reads its window from the same table; without these rows
    // it starts with a NaN window (and logs a warning on every request).
    await app.query(`
      insert into "InfraConfig" ("id", "name", "value", "updatedOn", "isEncrypted", "lastSyncedEnvFileValue")
      values (gen_random_uuid()::text, 'VITE_ALLOWED_AUTH_PROVIDERS', 'LOCAL', now(), false, 'LOCAL')
      on conflict ("name") do update
        set "value" = 'LOCAL',
            "updatedOn" = now(),
            "lastSyncedEnvFileValue" = 'LOCAL'
    `)

    // A single person on one machine talks to this backend from one address, so
    // the upstream window (100 requests per 10s) would throttle ordinary use.
    for (const [name, value] of [
      ["RATE_LIMIT_TTL", "60000"],
      ["RATE_LIMIT_MAX", "10000"],
    ]) {
      await app.query(
        `insert into "InfraConfig" ("id", "name", "value", "updatedOn", "isEncrypted")
         values (gen_random_uuid()::text, $1, $2, now(), false)
         on conflict ("name") do update
           set "value" = $2, "updatedOn" = now()`,
        [name, value],
      )
    }
  } finally {
    await app.end()
  }
}

let nestChild: ChildProcessWithoutNullStreams | null = null
let shuttingDown = false
/** The live PostgreSQL process, so a restart replaces the right handle. */
let databaseChild: ReturnType<typeof spawn> | null = null

/** Start the NestJS server, and bring it back if it stops on its own. */
async function startBackend(port: number, dbPort: number) {
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    DATABASE_URL: `postgresql://postgres@127.0.0.1:${dbPort}/hoppscotch`,
    DATA_ENCRYPTION_KEY: encryptionKey(),
    WHITELISTED_ORIGINS: ORIGIN,
    PRODUCTION: "false",
    VITE_BASE_URL: ORIGIN,
    VITE_SHORTCODE_BASE_URL: ORIGIN,
    VITE_ADMIN_URL: `${ORIGIN}/admin`,
    VITE_BACKEND_API_URL: `${ORIGIN}/v1`,
    VITE_BACKEND_GQL_URL: `${ORIGIN}/graphql`,
    VITE_BACKEND_WS_URL: `ws://acde.local/graphql`,
    VITE_ALLOWED_AUTH_PROVIDERS: "LOCAL",
    PROXY_APP_URL: `${ORIGIN}/proxy`,
    MAILER_SMTP_URL: "",
    MAILER_ADDRESS_FROM: "no-reply@acde.local",
  }

  // A backend that dies and comes back is a normal thing to survive; a
  // backend that dies the moment it starts is a broken install that hammering
  // will not fix. The two are told apart by how long the last one lasted.
  let restarts = 0
  let startedAt = 0
  const STABLE_AFTER_MS = 60_000
  const MAX_QUICK_RESTARTS = 8

  const launch = () => {
    const child = spawn(process.execPath, [APP_ENTRY], {
      cwd: join(APP_DIR, "vendor", "app"),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })

    nestChild = child
    startedAt = Date.now()

    child.stdout.on("data", (data: Buffer) => {
      const text = String(data)
      const match = text.match(/\[bun-graphql-ws\] listening on 127\.0\.0\.1:(\d+)/)
      if (match) subscriptionPort = Number(match[1])
      process.stdout.write(`[app] ${data}`)
    })
    child.stderr.on("data", (data: Buffer) => process.stdout.write(`[app:err] ${data}`))

    child.on("exit", (code) => {
      if (shuttingDown) return

      // The port the subscriptions were served on belongs to the process that
      // just died: a socket opened now must not be pointed at it.
      subscriptionPort = 0

      // The backend stops itself once to persist freshly generated infra
      // configuration (JWT secret, cookie policy, …); restarting is the
      // supported way to finish that bootstrap. A run that lasted a minute
      // counts as healthy, so a crash months later is not "the ninth restart".
      const lived = Date.now() - startedAt
      if (lived > STABLE_AFTER_MS) restarts = 0

      restarts += 1
      if (restarts > MAX_QUICK_RESTARTS) {
        log(`the backend exited ${restarts} times within ${STABLE_AFTER_MS / 1000}s of starting, giving up (code ${code})`)
        return
      }

      // 1s, 2s, 4s … capped at 10s: enough backoff to survive a database that
      // is still starting, short enough that nobody notices.
      const wait = Math.min(1000 * 2 ** (restarts - 1), 10_000)
      log(`the backend exited (code ${code}) after ${Math.round(lived / 1000)}s, restarting in ${wait / 1000}s`)
      setTimeout(launch, wait)
    })
  }

  // Whether this start already finds signing secrets. The very first start does
  // not: it generates them, writes them, and stops so the next start reads
  // them back. A process that began without them keeps an empty secret in
  // memory and fails every sign-in with "secretOrPrivateKey must have a value",
  // so the session is only ready once a start that began *with* them is up.
  const secretBeforeStart = await hasSigningSecret(dbPort)

  const deadline = Date.now() + 240_000

  const healthy = async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      return response.ok
    } catch {
      return false
    }
  }

  const waitHealthy = async () => {
    while (Date.now() < deadline && !(await healthy())) {
      await new Promise((r) => setTimeout(r, 500))
    }
  }

  launch()
  await waitHealthy()

  if (!secretBeforeStart) {
    // Wait for the run that writes the configuration to stop on its own, then
    // for the restart the exit handler starts.
    while (Date.now() < deadline) {
      const child = nestChild
      if (!child || child.exitCode !== null) break
      await new Promise((r) => setTimeout(r, 500))
    }
    await new Promise((r) => setTimeout(r, 1200))
    await waitHealthy()
  }

  if (!(await hasSigningSecret(dbPort))) {
    throw new Error("the backend never wrote its signing secrets to the database")
  }

  log(`the backend is ready on 127.0.0.1:${port}`)
}

/** Whether the backend already has the JWT secret it signs sessions with. */
async function hasSigningSecret(dbPort: number) {
  try {
    const client = await connectAs("hoppscotch", dbPort)
    try {
      const result = await client.query(
        `select 1 from "InfraConfig" where "name" = 'JWT_SECRET' and coalesce("value", '') <> ''`,
      )
      return (result.rowCount ?? 0) > 0
    } finally {
      await client.end()
    }
  } catch {
    return false
  }
}

/**
 * Loopback port the bundled PostgreSQL ended up on, kept for the status page
 * and the backup export: both ask the database questions later, outside boot.
 */
let databasePort = 0

/** Bytes under `path`. Good enough for "how big is the data directory". */
function directorySize(path: string): number {
  let total = 0
  const stack = [path]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) break
    let entries: ReturnType<typeof readdirSync>
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      entries = readdirSync(current, { withFileTypes: true }) as any
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        try {
          total += statSync(full).size
        } catch {
          // A file that vanished mid-walk only means the size is approximate.
        }
      }
    }
  }
  return total
}

type HealthCheck = { name: string; ok: boolean; detail: string }

/**
 * What someone asks when the app misbehaves: is the database up, is the
 * backend up, is the data still there. Every answer here is measured at call
 * time, nothing is cached from boot, so a stale answer is impossible.
 */
async function healthReport() {
  const checks: HealthCheck[] = []
  const uptimeSeconds = Math.round(process.uptime())

  checks.push({
    name: "app",
    ok: true,
    detail: `pid ${process.pid}, up ${uptimeSeconds}s, ${Math.round(process.memoryUsage().rss / 1048576)} MB resident`,
  })

  const counts: Record<string, number> = {}

  if (databasePort === 0) {
    checks.push({ name: "database", ok: false, detail: "not started yet" })
  } else {
    const started = Date.now()
    try {
      const client = await connectAs("hoppscotch", databasePort)
      try {
        const version = await client.query("select current_setting('server_version') as version")
        checks.push({
          name: "database",
          ok: true,
          detail: `PostgreSQL ${version.rows[0].version} on port ${databasePort}, answered in ${Date.now() - started} ms`,
        })

        const tally = await client.query(
          `select
             (select count(*) from "User") as users,
             (select count(*) from "UserCollection") as personal_collections,
             (select count(*) from "UserRequest") as personal_requests,
             (select count(*) from "Team") as teams,
             (select count(*) from "MockServer") as mock_servers,
             (select count(*) from "UserHistory") as history_entries`,
        )
        for (const [key, value] of Object.entries(tally.rows[0] ?? {})) {
          counts[key] = Number(value)
        }
      } finally {
        await client.end()
      }
    } catch (error) {
      checks.push({ name: "database", ok: false, detail: String(error) })
    }
  }

  if (nestPort === 0) {
    checks.push({ name: "backend", ok: false, detail: "not started yet" })
  } else {
    const alive = await portTaken(nestPort)
    // Memory is the number that tells a slow leak from a busy moment, so the
    // two processes that hold the data report their own.
    const nest = residentMb(nestChild?.pid)
    const pg = residentMb(postgresPid())
    const sizes = [
      nest ? `backend ${nest} MB` : null,
      pg ? `PostgreSQL ${pg} MB` : null,
    ].filter(Boolean)
    checks.push({
      name: "backend",
      ok: alive,
      detail:
        (alive ? `NestJS accepting on 127.0.0.1:${nestPort}` : `nothing accepting on 127.0.0.1:${nestPort}`) +
        (sizes.length > 0 ? `, ${sizes.join(", ")}` : ""),
    })
  }

  let dataDir = "unavailable"
  try {
    dataDir = `${Math.round(directorySize(DATA_DIR) / 1048576)} MB in ${DATA_DIR}`
  } catch {
    // An unreadable data directory is already reported by the database check.
  }

  const kept = diskBackups()
  const backups = {
    kept: kept.length,
    newest: kept[0] ? new Date(kept[0].savedAt).toISOString() : null,
    directory: BACKUP_DIR,
  }

  return {
    ok: checks.every((check) => check.ok),
    checkedAt: new Date().toISOString(),
    uptimeSeconds,
    counts,
    dataDir,
    backups,
    checks,
  }
}

const RESTORE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Restore Hoppscotch data</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0f14; color:#dfe6ef;
         font:15px/1.6 ui-sans-serif, system-ui, sans-serif; }
  main { width:min(38rem, 92vw); }
  h1 { font-size:1.15rem; font-weight:600; margin:0 0 .4rem; }
  p { color:#8b98a9; margin:0 0 1.2rem; }
  form { display:grid; gap:.8rem; }
  input[type=file] { padding:.7rem; border:1px dashed #263241; border-radius:.6rem; background:#0f151c; color:#dfe6ef; }
  label { display:flex; gap:.5rem; align-items:center; color:#8b98a9; }
  button { justify-self:start; padding:.6rem 1.2rem; border-radius:.5rem; border:0; background:#2ec4b6; color:#04110f;
           font-weight:600; cursor:pointer; }
  button:disabled { opacity:.5; cursor:default; }
  pre { margin:1.2rem 0 0; padding:1rem; border-radius:.6rem; background:#0f151c; color:#cdd7e3;
        white-space:pre-wrap; max-height:20rem; overflow:auto; font-size:13px; }
</style></head>
<body><main>
  <h1>Restore Hoppscotch data</h1>
  <p>Pick the <code>hoppscotch-migration-*.json</code> file from <code>/__backup?full=1</code>. Accounts, collections,
     requests, environments, history, teams and mock servers come back with it. Colours and the page check first.</p>
  <form id="f">
    <input id="file" type="file" accept="application/json,.json" aria-label="Migration file" />
    <label><input id="replace" type="checkbox" /> overwrite what is already here</label>
    <button id="go" type="submit">Restore</button>
  </form>
  <pre id="out" hidden></pre>
  <script>
    const form = document.getElementById("f")
    form.addEventListener("submit", async (event) => {
      event.preventDefault()
      const file = document.getElementById("file").files[0]
      const out = document.getElementById("out")
      out.hidden = false
      if (!file) { out.textContent = "Choose the migration file first."; return }
      const button = document.getElementById("go")
      button.disabled = true
      out.textContent = "Restoring " + file.name + "..."
      try {
        const query = document.getElementById("replace").checked ? "?replace=1" : ""
        const response = await fetch("/__restore" + query, { method: "POST", body: await file.text() })
        const body = await response.text()
        try { out.textContent = JSON.stringify(JSON.parse(body), null, 2) } catch { out.textContent = body }
      } catch (error) {
        out.textContent = String(error)
      } finally {
        button.disabled = false
      }
    })
  </script>
</main></body></html>
`

const HEALTH_PAGE = (report: Awaited<ReturnType<typeof healthReport>>) => `<!doctype html>
<meta charset="utf-8">
<title>Hoppscotch - self check</title>
<style>
  body { font: 15px/1.6 system-ui, sans-serif; margin: 3rem auto; max-width: 46rem; padding: 0 1.5rem; color: #1c1c1c; }
  h1 { font-size: 1.3rem; margin-bottom: .25rem; }
  p.meta { color: #666; margin-top: 0; }
  table { border-collapse: collapse; width: 100%; }
  td { border-bottom: 1px solid #e6e6e6; padding: .55rem .5rem; vertical-align: top; }
  td:first-child { width: 7rem; font-weight: 600; }
  .ok { color: #147d3f; }
  .bad { color: #b42318; }
  code { background: #f4f4f5; padding: .1rem .3rem; border-radius: 3px; }
</style>
<h1>Self check</h1>
<p class="meta">${report.ok ? "Everything answered." : "Something is not answering."} Checked ${report.checkedAt}.</p>
<table>
${report.checks
  .map(
    (check) =>
      `<tr><td class="${check.ok ? "ok" : "bad"}">${check.name}</td><td>${check.ok ? "ok" : "failed"} - ${check.detail
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")}</td></tr>`,
  )
  .join("\n")}
<tr><td>data</td><td>${Object.entries(report.counts)
  .map(([key, value]) => `${value} ${key.replace(/_/g, " ")}`)
  .join(", ")}</td></tr>
<tr><td>storage</td><td>${report.dataDir}</td></tr>
<tr><td>backups</td><td>${
  report.backups && report.backups.newest
    ? `${report.backups.kept} kept, newest ${report.backups.newest} in <code>${report.backups.directory.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code>`
    : "none yet - one is written within a minute of the first start of each day"
}</td></tr>
</table>
<p class="meta">Machine-readable: <code>?format=json</code>. Data export: <a href="/__backup">/__backup</a>, everything including credentials: <a href="/__backup?full=1">/__backup?full=1</a>, put one back: <a href="/__restore">/__restore</a>.</p>
`

/** Every table a person would be upset to lose, keyed by a readable name. */
const BACKUP_TABLES: Record<string, string> = {
  users: `select uid, email, "displayName", "createdOn" from "User" order by "createdOn"`,
  personalCollections: `select id, "parentID", "userUid", title, "orderIndex", type, "createdOn", "updatedOn" from "UserCollection" order by "orderIndex"`,
  personalRequests: `select id, "collectionID", "userUid", title, request, type, "orderIndex", "createdOn", "updatedOn" from "UserRequest" order by "orderIndex"`,
  personalEnvironments: `select id, "userUid", name, variables, "isGlobal" from "UserEnvironment"`,
  history: `select id, "userUid", "reqType", request, "responseMetadata", "isStarred", "executedOn" from "UserHistory" order by "executedOn"`,
  teams: `select id, name from "Team"`,
  teamMembers: `select id, role, "userUid", "teamID" from "TeamMember"`,
  teamCollections: `select id, "parentID", "teamID", title, "orderIndex", "createdOn", "updatedOn" from "TeamCollection" order by "orderIndex"`,
  teamRequests: `select id, "collectionID", "teamID", title, request, "orderIndex", "createdOn", "updatedOn" from "TeamRequest" order by "orderIndex"`,
  teamEnvironments: `select id, "teamID", name, variables from "TeamEnvironment"`,
  mockServers: `select id, name, subdomain, "creatorUid", "collectionID", "workspaceType", "workspaceID", "delayInMs", "isPublic", "isActive", "hitCount", "createdOn" from "MockServer" where "deletedAt" is null`,
  mockServerLogs: `select id, "mockServerID", "requestMethod", "requestPath", "responseStatus", "responseTime", "executedAt" from "MockServerLog" order by "executedAt"`,
}

/**
 * Everything the account owns, as one JSON file. Signing in again on a fresh
 * machine is not the same thing as having a copy, and a migration is exactly
 * the moment someone wants the copy. Credentials and instance secrets are
 * deliberately absent: this file is meant to be moved around.
 */
async function backupDump() {
  if (databasePort === 0) throw new Error("the database is not running")
  const client = await connectAs("hoppscotch", databasePort)
  try {
    const tables: Record<string, unknown[]> = {}
    for (const [name, sql] of Object.entries(BACKUP_TABLES)) {
      const result = await client.query(
        `select coalesce(json_agg(row_to_json(rows)), '[]'::json) as data from (${sql}) rows`,
      )
      tables[name] = result.rows[0]?.data ?? []
    }
    return {
      app: "hoppscotch",
      exportedAt: new Date().toISOString(),
      note: "Collections, requests, environments, history, teams and mock servers. No passwords, no tokens, no instance secrets.",
      counts: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length])),
      tables,
    }
  } finally {
    await client.end()
  }
}

/** PostgreSQL writes its own pid into the data directory; that is the truth. */
function postgresPid() {
  try {
    const first = readFileSync(join(DATA_DIR, "postgres", "postmaster.pid"), "utf8").split("\n")[0]
    const pid = Number(first.trim())
    return Number.isFinite(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/** Resident set of a pid, read from the kernel rather than guessed. */
function residentMb(pid: number | undefined) {
  if (!pid) return 0
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const match = status.match(/VmRSS:\s+(\d+)\s+kB/)
    return match ? Math.round(Number(match[1]) / 1024) : 0
  } catch {
    return 0
  }
}

function quoteIdent(name: string) {
  return `"${name.replace(/"/g, '""')}"`
}

/** Every table the schema created, read from the catalogue rather than hard-coded. */
async function baseTables(client: Client) {
  const result = await client.query(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name`,
  )
  return result.rows.map((row: { table_name: string }) => row.table_name)
}

/**
 * The same export, but complete: every column of every table, credentials
 * included. This is the file you carry to the new machine - it is a
 * migration, not a share link, so it has to be the whole database.
 */
async function backupDumpFull() {
  if (databasePort === 0) throw new Error("the database is not running")
  const client = await connectAs("hoppscotch", databasePort)
  try {
    const tables: Record<string, unknown[]> = {}
    for (const name of await baseTables(client)) {
      const result = await client.query(
        `select coalesce(json_agg(row_to_json(rows)), '[]'::json) as data
           from (select * from ${quoteIdent(name)}) rows`,
      )
      tables[name] = result.rows[0]?.data ?? []
    }
    return {
      app: "hoppscotch",
      kind: "migration",
      exportedAt: new Date().toISOString(),
      note: "Every column of every table, including password hashes. Treat it like a password file.",
      counts: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length])),
      tables,
    }
  } finally {
    await client.end()
  }
}

/**
 * A copy of the database that the app takes by itself.
 *
 * `/__backup?full=1` and `/__restore` only help someone who remembered to
 * export before the machine went away. Once a day the launcher writes the same
 * file into the app data directory and keeps the last seven, so "I forgot" costs
 * at most a day of requests instead of everything.
 *
 * It is the migration file, credentials included — it sits next to the database
 * it copies, with 0600, which is the same exposure as the database itself.
 */
const BACKUP_DIR = join(DATA_DIR, "backups")
const KEEP_BACKUPS = 7
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000

type DiskBackup = { path: string; bytes: number; savedAt: string }

/** Kept backups, newest first. Unreadable directory reads as "none". */
function diskBackups(): { path: string; bytes: number; savedAt: number }[] {
  try {
    return readdirSync(BACKUP_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const path = join(BACKUP_DIR, name)
        const stats = statSync(path)
        return { path, bytes: stats.size, savedAt: stats.mtimeMs }
      })
      .sort((left, right) => right.savedAt - left.savedAt)
  } catch {
    return []
  }
}

async function writeBackupToDisk(): Promise<DiskBackup> {
  const body = JSON.stringify(await backupDumpFull(), null, 2)
  mkdirSync(BACKUP_DIR, { recursive: true })
  // Milliseconds in the name: two saves in the same second are two files, not one
  // silently overwriting the other.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const path = join(BACKUP_DIR, `hoppscotch-migration-${stamp}.json`)
  writeFileSync(path, body, { mode: 0o600 })
  for (const old of diskBackups().slice(KEEP_BACKUPS)) {
    try {
      rmSync(old.path, { force: true })
    } catch {
      // A file that will not go is not a reason to fail the backup that worked.
    }
  }
  log(`backup written: ${path} (${Math.round(body.length / 1024)} KB)`)
  return { path, bytes: body.length, savedAt: new Date().toISOString() }
}

/** One backup a day, taken a moment after the boot that finds the old one stale. */
async function autoBackup(): Promise<void> {
  try {
    const newest = diskBackups()[0]
    if (newest && Date.now() - newest.savedAt < BACKUP_INTERVAL_MS) return
    await writeBackupToDisk()
  } catch (error) {
    // The app must run even when the disk is full or the database is mid-move.
    log("automatic backup skipped:", error)
  }
}

/**
 * Instance-scoped rows: the signing secret, the encryption key, mail settings.
 * They belong to this install, not to the account being moved, and taking
 * another machine's copy would leave fields this machine cannot decrypt. The
 * migration file still carries them (it is a copy of the database); restore
 * simply leaves the local ones alone and says so.
 */
const INSTANCE_TABLES = new Set(["InfraConfig"])

type RestoreReport = {
  ok: boolean
  replaced: boolean
  skippedTables?: string[]
  tables: Record<string, { inserted: number; skipped: number; error?: string }>
  leftover: string[]
  message: string
}

/**
 * Put a full export back. Rows go in one statement at a time so a row that
 * points at a row not yet inserted can simply be retried on the next pass
 * instead of failing the whole restore; whatever is still unplaceable after a
 * few passes is reported, not silently dropped.
 */
async function restoreDump(dump: unknown, options: { replace: boolean }): Promise<RestoreReport> {
  if (databasePort === 0) throw new Error("the database is not running")
  const payload = dump as { kind?: string; tables?: Record<string, Record<string, unknown>[]> }
  if (!payload || payload.kind !== "migration" || !payload.tables)
    throw new Error("this is not a migration export - use the file that GET /__backup?full=1 gives you")

  const client = await connectAs("hoppscotch", databasePort)
  try {
    const present = new Set(await baseTables(client))
    const incoming = Object.entries(payload.tables).filter(
      ([name, rows]) =>
        present.has(name) && !INSTANCE_TABLES.has(name) && Array.isArray(rows) && rows.length > 0,
    )
    if (incoming.length === 0) throw new Error("the file carries no rows")

    const users = await client.query(`select count(*)::int as n from ${quoteIdent("User")}`)
    const existing = (users.rows[0]?.n as number) ?? 0
    if (existing > 0 && !options.replace)
      return {
        ok: false,
        replaced: false,
        tables: {},
        leftover: [],
        message: `this install already has ${existing} account(s); pass ?replace=1 to overwrite, or restore into a fresh install`,
      }
    if (options.replace) {
      const all = (await baseTables(client)).filter((name) => !INSTANCE_TABLES.has(name))
      await client.query(`truncate table ${all.map(quoteIdent).join(", ")} cascade`)
    }

    const report: RestoreReport = {
      ok: false,
      replaced: options.replace,
      tables: {},
      leftover: [],
      message: "",
    }
    let pending = incoming.map(([name, rows]) => ({ name, rows: [...rows] }))

    for (let pass = 0; pass < 6 && pending.length > 0; pass++) {
      let progress = 0
      const still: typeof pending = []
      for (const { name, rows } of pending) {
        const entry = (report.tables[name] ??= { inserted: 0, skipped: 0 })
        const blocked: Record<string, unknown>[] = []
        for (const row of rows) {
          const columns = Object.keys(row)
          if (columns.length === 0) continue
          try {
            // No ON CONFLICT here: some of these tables carry deferrable unique
            // constraints, which cannot be used as conflict arbiters. A row
            // that is already there is recognised by its unique violation.
            await client.query(
              `insert into ${quoteIdent(name)} (${columns.map(quoteIdent).join(", ")})
               values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`,
              // pg turns a JS array into a Postgres array literal, which is
              // not what a jsonb column wants; objects and arrays go in as JSON
              // text and let the column parse them.
              columns.map((column) => {
                const value = row[column]
                return value !== null && typeof value === "object" ? JSON.stringify(value) : value
              }),
            )
            entry.inserted += 1
            entry.error = undefined
            progress += 1
          } catch (error) {
            const code = (error as { code?: string }).code
            if (code === "23505") {
              // Already present (a duplicate of a local row).
              entry.skipped += 1
              continue
            }
            entry.error = String((error as Error).message || error).slice(0, 200)
            // 23503 is a foreign key pointing at a row not inserted yet: keep
            // the row for the next pass. Anything else is a real refusal.
            if (code === "23503") blocked.push(row)
          }
        }
        if (blocked.length > 0) still.push({ name, rows: blocked })
      }
      // A later pass can only help rows that a foreign key held back; once a
      // pass places nothing at all, stop instead of spinning.
      if (progress === 0) break
      pending = still
    }

    const verify = await client.query(`select count(*)::int as n from ${quoteIdent("User")}`)
    const inserted = Object.values(report.tables).reduce((sum, entry) => sum + entry.inserted, 0)
    report.leftover = Object.entries(report.tables)
      .filter(([, entry]) => entry.error && entry.inserted === 0 && entry.skipped === 0)
      .map(([name]) => name)
    report.skippedTables = [...INSTANCE_TABLES].filter((name) => present.has(name))
    report.ok = (verify.rows[0]?.n as number) > 0
    report.message = report.ok
      ? `restored ${inserted} row(s); ${verify.rows[0]?.n} account(s) can sign in with their old password`
      : "no account came back - the file may be from a different app"
    return report
  } finally {
    await client.end()
  }
}

let booted = false
let bootError: string | null = null

async function boot() {
  ensureDir(DATA_DIR)

  const dbPort = await startDatabase()
  await prepareDatabase(dbPort)

  databasePort = dbPort
  nestPort = await freePort()
  await startBackend(nestPort, dbPort)
  booted = true
}

function bootOnce() {
  if (!bootPromise) {
    // A failed boot (a half-written database, a port taken by something else)
    // is retried by the next request rather than cached for the session.
    bootPromise = boot().catch((error) => {
      bootPromise = null
      throw error
    })
  }
  return bootPromise
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
}

/** Paths the SPA owns the rest of the origin for. */
const BACKEND_PREFIXES = ["/v1", "/graphql", "/mock", "/proxy"]

const APP_BASE = "/app/hoppscotch"

/**
 * Drawn over the window while the first start prepares PostgreSQL. It is not a
 * page of its own: the SPA loads underneath it and the overlay lifts once
 * /__ready says the database and the backend are up. A separate startup page
 * would have to navigate to the app, and a page navigation is what makes
 * `acdev dev` restart the backend, which in turn would show the startup page
 * again: a loop. An overlay stays in one document.
 */
const BOOT_OVERLAY = `
<style id="acde-boot-style">
  #acde-boot {
    position: fixed; inset: 0; z-index: 2147483647;
    display: grid; place-items: center;
    background: #0b0f14; color: #dfe6ef; font: 15px/1.5 ui-sans-serif, system-ui, sans-serif;
    transition: opacity .25s ease;
  }
  #acde-boot.acde-gone { opacity: 0; pointer-events: none; }
  #acde-boot main { text-align: center; max-width: 32rem; padding: 2rem; }
  #acde-boot h1 { margin: 0 0 .5rem; font-size: 1.1rem; font-weight: 600; letter-spacing: .02em; }
  #acde-boot p { margin: 0; color: #8b98a9; white-space: pre-wrap; }
  #acde-boot .dot {
    width: 2rem; height: 2rem; margin: 0 auto 1.25rem;
    border-radius: 50%; border: 3px solid #1f2937; border-top-color: #2ec4b6;
    animation: acde-spin .9s linear infinite;
  }
  @keyframes acde-spin { to { transform: rotate(360deg); } }
</style>
<div id="acde-boot" role="status" aria-live="polite">
  <main>
    <div class="dot"></div>
    <h1>Hoppscotch is starting</h1>
    <p>Preparing its database. The first start takes a few seconds.</p>
  </main>
</div>
<script>
  (() => {
    const box = document.getElementById("acde-boot")
    const started = Date.now()
    const poll = async () => {
      try {
        const r = await fetch("/__ready", { cache: "no-store" })
        if (r.status === 500) {
          // A start that failed for good says why, and offers the one page that
          // can tell a person what is wrong with the database behind it.
          box.querySelector(".dot").style.animation = "none"
          box.querySelector("h1").textContent = "Hoppscotch could not start"
          const text = await r.text()
          box.querySelector("p").innerHTML = ""
          const reason = document.createElement("span")
          reason.textContent = text
          const link = document.createElement("a")
          link.href = "/__health"
          link.textContent = "Open the self check"
          link.style.cssText = "display:inline-block;margin-top:1rem;color:#2ec4b6"
          box.querySelector("p").append(reason, document.createElement("br"), link)
          return
        }
        if (r.ok) {
          box.classList.add("acde-gone")
          setTimeout(() => box.remove(), 400)
          return
        }
      } catch {}
      const seconds = Math.round((Date.now() - started) / 1000)
      if (seconds > 8)
        box.querySelector("p").textContent =
          "Preparing its database - " + seconds + "s. The first start creates the database from scratch; later starts are quicker."
      setTimeout(poll, 500)
    }
    setTimeout(poll, 200)
  })()
</script>
`

function serveBootOverlay(): Promise<Response> {
  return serveShellFile().then(
    (html) =>
      new Response(
        html.replace("</body>", `${BOOT_OVERLAY}</body>`),
        { headers: { "content-type": MIME[".html"], "cache-control": "no-cache" } },
      ),
  )
}

async function serveShellFile(): Promise<string> {
  return Bun.file(join(SHELL_DIR, "index.html")).text()
}

function serveShell(): Promise<Response> {
  if (!booted) return serveBootOverlay()

  return Promise.resolve(
    new Response(Bun.file(join(SHELL_DIR, "index.html")), {
      headers: { "content-type": MIME[".html"], "cache-control": "no-cache" },
    }),
  )
}

/**
 * Shared requests. The app hands out short links (`/D3MDenFvfgCQ`), but their
 * landing page lives on h.hoppscotch.io, which does not exist offline: opening
 * one used to drop the reader on the app's home page with nothing to see. This
 * answers the link here instead, with the request laid out and a Copy as cURL
 * button, and leaves every other path to the app.
 */
const SPA_ROUTES = new Set([
  "/settings",
  "/profile",
  "/import",
  "/join-team",
  "/oauth",
  "/enter",
  "/enter-redirect",
  "/device-login",
  "/realtime",
  "/admin",
])
const SHORTCODE_RE = /^\/([A-Za-z0-9_-]{8,24})$/

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function asList(value: unknown): { key: string; value: string }[] {
  return Array.isArray(value)
    ? value
        .filter((entry) => entry && typeof entry === "object" && (entry as any).active !== false)
        .map((entry: any) => ({ key: String(entry.key ?? ""), value: String(entry.value ?? "") }))
    : []
}

function sharedRequestPage(document: any, code: string): string {
  const request = (document ?? {}) as Record<string, any>
  const name = String(request.name ?? "Shared request")
  const method = String(request.method ?? "GET").toUpperCase()
  const endpoint = String(request.endpoint ?? "")
  const headers = asList(request.headers)
  const params = asList(request.params)
  const body = typeof request.body === "string" ? request.body : (request.body?.body ?? "")
  const auth = request.auth?.authType && request.auth.authType !== "none" ? String(request.auth.authType) : ""

  const curl = [
    "curl",
    method === "GET" && !body ? "" : `-X ${method}`,
    ...headers.map((h) => (h.key ? `-H ${JSON.stringify(`${h.key}: ${h.value}`)}` : "")),
    body ? `--data ${JSON.stringify(body)}` : "",
    JSON.stringify(params.length ? `${endpoint}?${params.map((p) => `${p.key}=${p.value}`).join("&")}` : endpoint),
  ]
    .filter(Boolean)
    .join(" ")

  const rows = (list: { key: string; value: string }[]) =>
    list.length === 0
      ? `<p class="empty">none</p>`
      : `<table>${list
          .map((entry) => `<tr><th>${esc(entry.key)}</th><td>${esc(entry.value)}</td></tr>`)
          .join("")}</table>`

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(name)} — shared request</title>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; padding: 3rem 1.5rem; font: 15px/1.55 ui-sans-serif, system-ui, sans-serif;
        background: Canvas; color: CanvasText; }
      main { max-width: 46rem; margin: 0 auto; }
      h1 { margin: 0 0 .25rem; font-size: 1.35rem; }
      .code { color: GrayText; font-size: .85rem; margin-bottom: 2rem; }
      .line { display: flex; gap: .6rem; align-items: baseline; flex-wrap: wrap; margin-bottom: 1.5rem; }
      .method { font-weight: 700; letter-spacing: .04em; }
      .url { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
      h2 { font-size: .8rem; text-transform: uppercase; letter-spacing: .08em; color: GrayText;
        margin: 2rem 0 .5rem; }
      table { border-collapse: collapse; width: 100%; }
      th, td { text-align: left; padding: .3rem .5rem; border-bottom: 1px solid color-mix(in srgb, CanvasText 12%, transparent);
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85rem; vertical-align: top; }
      th { width: 12rem; font-weight: 600; }
      pre { background: color-mix(in srgb, CanvasText 6%, transparent); padding: .75rem 1rem; border-radius: 8px;
        overflow: auto; font-size: .85rem; }
      .empty { color: GrayText; margin: 0; }
      .actions { display: flex; gap: .5rem; margin-top: 2.5rem; }
      button, a.button { font: inherit; padding: .45rem .9rem; border-radius: 8px; cursor: pointer;
        border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); background: transparent; color: inherit;
        text-decoration: none; }
      button:hover, a.button:hover { background: color-mix(in srgb, CanvasText 8%, transparent); }
      .note { margin-top: 2rem; color: GrayText; font-size: .85rem; }
    </style>
  </head>
  <body>
    <main>
      <h1>${esc(name)}</h1>
      <p class="code">shared request <code>${esc(code)}</code></p>
      <div class="line"><span class="method">${esc(method)}</span><span class="url">${esc(endpoint)}</span></div>
      ${auth ? `<p class="note">Auth: ${esc(auth)} (values are not part of a shared request)</p>` : ""}
      <h2>Query parameters</h2>
      ${rows(params)}
      <h2>Headers</h2>
      ${rows(headers)}
      <h2>Body</h2>
      ${body ? `<pre id="body">${esc(body)}</pre>` : `<p class="empty">none</p>`}
      <div class="actions">
        <button id="copy" type="button" aria-label="Copy this request as a cURL command">Copy as cURL</button>
        <a class="button" href="/" aria-label="Open Hoppscotch and build this request there">Open Hoppscotch</a>
      </div>
      <p class="note">This page is served by the app itself: the short link the app hands out has no other
        landing page offline. The request comes from the link's own database row, so it is what the sender shared.</p>
    </main>
    <script type="module" src="/__acde-status.js"></script>
    <script>
      const curl = ${JSON.stringify(curl)};
      document.getElementById("copy").addEventListener("click", async () => {
        const button = document.getElementById("copy");
        try {
          await navigator.clipboard.writeText(curl);
          button.textContent = "Copied";
        } catch {
          button.textContent = "Select the cURL below";
        }
        setTimeout(() => (button.textContent = "Copy as cURL"), 2500);
      });
    </script>
  </body>
</html>`
}

/** The page for a short link, or null when the code is not one of ours. */
async function serveShortcode(code: string): Promise<Response | null> {
  if (!booted || !databasePort) return null
  let client: Awaited<ReturnType<typeof connectAs>> | null = null
  try {
    client = await connectAs("hoppscotch", databasePort)
    const found = await client.query('SELECT "request" FROM "Shortcode" WHERE "id" = $1', [code])
    if (found.rowCount === 0) return null
    return new Response(sharedRequestPage(found.rows[0].request, code), {
      headers: { "content-type": MIME[".html"], "cache-control": "no-cache" },
    })
  } catch (error) {
    log("short link lookup failed:", error)
    return null
  } finally {
    await client?.end().catch(() => {})
  }
}

function serveStatic(url: URL): Promise<Response> {
  let pathname = decodeURIComponent(url.pathname)

  // A Dopame desktop can mount the app under /app/<id>. The page and its assets
  // are served from this same origin at the root (the build uses absolute
  // /assets/... URLs), so the mount prefix is dropped before anything else. The
  // bare mount point redirects: the SPA router only knows the root routes.
  if (pathname === APP_BASE || pathname === `${APP_BASE}/`) {
    return Promise.resolve(new Response(null, { status: 302, headers: { location: "/" } }))
  }

  if (pathname.startsWith(`${APP_BASE}/`)) {
    pathname = pathname.slice(APP_BASE.length)
  }

  // The shell itself: in a Dopame package the runtime serves the assets, and
  // only this module has the HTML (vendor/html), so answer it here.
  if (pathname === "/" || pathname === "/index.html") return serveShell()

  const target = normalize(join(WEB_DIR, pathname))

  if (!target.startsWith(WEB_DIR)) {
    return new Response("forbidden", { status: 403 })
  }

  if (existsSync(target) && statSync(target).isFile()) {
    const file = Bun.file(target)
    const headers: Record<string, string> = {
      "content-type": MIME[extname(target).toLowerCase()] ?? "application/octet-stream",
    }

    // Hashed build output never changes; the shell and the service worker must.
    if (pathname.startsWith("/assets/")) {
      headers["cache-control"] = "public, max-age=31536000, immutable"
    } else {
      headers["cache-control"] = "no-cache"
    }

    return new Response(file, { headers })
  }

  // No extension means a SPA route (/collections, /settings, …) or a short
  // link the app handed out. A short link gets its own page; anything else is
  // the app.
  if (!extname(pathname)) {
    const match = pathname.match(SHORTCODE_RE)
    if (match && !SPA_ROUTES.has(pathname)) {
      return serveShortcode(match[1]).then((page) => page ?? serveShell())
    }
    return serveShell()
  }

  return new Response("not found", { status: 404 })
}

/** Relay one HTTP call to the embedded NestJS server, unchanged. */
async function relayToBackend(request: Request, url: URL): Promise<Response> {
  const target = `http://127.0.0.1:${nestPort}${url.pathname}${url.search}`
  const headers = new Headers(request.headers)
  headers.delete("host")
  headers.delete("content-length")

  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "manual",
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer()
  }

  try {
    return await fetch(target, init)
  } catch (error) {
    return Response.json(
      { message: `the Hoppscotch backend is not reachable: ${String(error)}` },
      { status: 502 },
    )
  }
}

type ProxyRequest = {
  url: string
  method?: string
  headers?: Record<string, string>
  params?: Record<string, string>
  data?: unknown
  wantsBinary?: boolean
  auth?: { username: string; password: string }
}

/**
 * `POST /proxy` — a proxyscotch-compatible request relay.
 *
 * The page cannot call third-party APIs directly (CORS), and Dopame OS has no
 * browser extension or desktop agent to do it instead, so the app relays the
 * request from this backend and hands the response back verbatim.
 */
async function handleProxy(request: Request): Promise<Response> {
  let payload: ProxyRequest

  try {
    payload = (await request.json()) as ProxyRequest
  } catch {
    return Response.json({ success: false, message: "invalid proxy payload" }, { status: 400 })
  }

  let target: URL
  try {
    target = new URL(payload.url)
  } catch {
    return Response.json({ success: false, message: "invalid target url" }, { status: 400 })
  }

  for (const [key, value] of Object.entries(payload.params ?? {})) {
    target.searchParams.append(key, value)
  }

  const headers = new Headers()
  for (const [key, value] of Object.entries(payload.headers ?? {})) {
    const lower = key.toLowerCase()
    // Hop-by-hop and browser-owned headers cannot be forwarded.
    if (["host", "content-length", "connection", "accept-encoding", "origin", "referer"].includes(lower)) {
      continue
    }
    headers.set(key, value)
  }

  if (payload.auth?.username !== undefined) {
    const token = Buffer.from(
      `${payload.auth.username}:${payload.auth.password ?? ""}`,
    ).toString("base64")
    headers.set("authorization", `Basic ${token}`)
  }

  const method = (payload.method ?? "GET").toUpperCase()
  const init: RequestInit = { method, headers, redirect: "manual" }

  if (method !== "GET" && method !== "HEAD" && payload.data !== undefined) {
    if (payload.data instanceof Object && !(payload.data instanceof ArrayBuffer)) {
      init.body = JSON.stringify(payload.data)
    } else {
      init.body = payload.data as BodyInit
    }
  }

  const started = Date.now()

  // A URL that points at this very app (a mock server's address, for example)
  // must not leave the machine: the runtime resolves its own hostname to a
  // gateway, so fetching it from here answers 502 instead of the saved example.
  // Those paths are relayed to the backend directly, exactly as the page's own
  // requests are.
  // The runtime serves the app under a private name (`acde.local`) and rewrites
  // the incoming Host header to `localhost`, so neither side can be trusted on
  // its own: any loopback name, the Host header itself, and the reserved `.local`
  // space all count as "this machine".
  const ownHost = (request.headers.get("host") ?? "").split(":")[0].toLowerCase()
  const selfHosts = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]", ownHost])
  const hostname = target.hostname.toLowerCase()
  const isSelfHost = selfHosts.has(hostname) || hostname.endsWith(".local")
  const isOwnBackendPath =
    isSelfHost &&
    BACKEND_PREFIXES.some(
      (prefix) => target.pathname === prefix || target.pathname.startsWith(`${prefix}/`),
    )

  try {
    const response = isOwnBackendPath
      ? await relayToBackend(new Request(target, init), target)
      : await fetch(target, { ...init, signal: AbortSignal.timeout(120_000) })
    const buffer = new Uint8Array(await response.arrayBuffer())

    const responseHeaders: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      if (["content-encoding", "content-length", "transfer-encoding"].includes(key)) return
      responseHeaders[key] = value
    })

    log(`${method} ${target.origin}${target.pathname} -> ${response.status} (${Date.now() - started} ms)`)

    return Response.json({
      success: true,
      isBinary: true,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      data: Buffer.from(buffer).toString("base64"),
    })
  } catch (error) {
    log(`${method} ${target.origin}${target.pathname} failed: ${String(error)}`)
    return Response.json({
      success: false,
      message: `request to ${target.origin} failed: ${String(error)}`,
    })
  }
}

type BridgeData = { cookie: string }

const peers = new Map<unknown, { upstream: WebSocket | null; queue: string[] }>()

const server = Bun.serve<BridgeData, {}>({
  port: Number(process.env.PORT ?? 3000),
  idleTimeout: 0,

  async fetch(request, srv) {
    const url = new URL(request.url)

    // GraphQL subscriptions: the page talks to this origin; bridge the socket
    // to the backend's graphql-ws endpoint, cookies included.
    if (
      url.pathname === "/graphql" &&
      (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket"
    ) {
      // No `headers` here: Bun already echoes the negotiated subprotocol, and
      // adding our own produced a duplicated `Sec-WebSocket-Protocol` header.
      const upgraded = srv.upgrade(request, {
        data: { cookie: request.headers.get("cookie") ?? "" },
      })

      if (upgraded) return undefined
      return new Response("websocket upgrade failed", { status: 400 })
    }

    // What the startup page polls: a plain 503 while the database is still
    // being prepared, so the page knows when to reload.
    if (url.pathname === "/__ready") {
      if (!booted && !bootError) {
        void bootOnce().catch((error) => {
          bootError = String(error)
          log("boot failed:", error)
        })
      }
      const body = booted ? "ready" : (bootError ?? "starting")
      return new Response(body, {
        status: booted ? 200 : bootError ? 500 : 503,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      })
    }

    // The self check and the data export need the database, so they boot the
    // same way the API does; they exist because "is my data still there" is
    // the first question after a migration.
    if (url.pathname === "/__health") {
      try {
        await bootOnce()
      } catch (error) {
        return new Response(`not ready: ${String(error)}\n`, {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        })
      }
      const report = await healthReport()
      if (url.searchParams.get("format") === "json") {
        return new Response(JSON.stringify(report, null, 2), {
          status: report.ok ? 200 : 500,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        })
      }
      return new Response(HEALTH_PAGE(report), {
        status: report.ok ? 200 : 500,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      })
    }

    if (url.pathname === "/__backup") {
      try {
        await bootOnce()
        const full = url.searchParams.get("full") === "1"
        // `save=1` is the same export, written to the app data directory
        // instead of handled to the browser - the way to take one on a machine
        // with no downloads folder, and what the daily job uses.
        if (url.searchParams.get("save") === "1") {
          const saved = await writeBackupToDisk()
          return new Response(JSON.stringify({ ok: true, ...saved }, null, 2), {
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          })
        }
        const body = JSON.stringify(full ? await backupDumpFull() : await backupDump(), null, 2)
        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")
        const name = full ? `hoppscotch-migration-${stamp}.json` : `hoppscotch-backup-${stamp}.json`
        return new Response(body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": `attachment; filename="${name}"`,
            "cache-control": "no-store",
          },
        })
      } catch (error) {
        return new Response(`could not export: ${String(error)}\n`, {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        })
      }
    }

    // The other half of a migration: put an export back. GET shows a form a
    // person can use; POST takes the file itself.
    if (url.pathname === "/__restore") {
      if (request.method === "POST" || request.method === "PUT") {
        try {
          await bootOnce()
          const raw = await request.text()
          const replace = url.searchParams.get("replace") === "1"
          const report = await restoreDump(JSON.parse(raw), { replace })
          return new Response(JSON.stringify(report, null, 2), {
            status: report.ok ? 200 : 409,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          })
        } catch (error) {
          return new Response(`${String(error)}\n`, {
            status: 400,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          })
        }
      }
      return new Response(RESTORE_PAGE, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      })
    }

    // Pages are answered right away: before the backend is up that is the
    // startup page, which reloads itself once /__ready says so.
    const isApi = BACKEND_PREFIXES.some(
      (prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
    )
    if (!isApi) return serveStatic(url)

    try {
      await bootOnce()
    } catch (error) {
      log("boot failed:", error)
      return new Response(
        `Hoppscotch could not start its backend.\n\n${String(error)}\n`,
        { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
      )
    }

    if (url.pathname === "/proxy" && request.method === "POST") {
      return handleProxy(request)
    }

    if (BACKEND_PREFIXES.some((prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) {
      return relayToBackend(request, url)
    }

    return serveStatic(url)
  },

  websocket: {
    open(ws) {
      log("subscription channel opened")
      const state: { upstream: WebSocket | null; queue: string[] } = {
        upstream: null,
        queue: [],
      }
      peers.set(ws, state)

      if (!subscriptionPort) {
        log("subscription endpoint is not ready yet, closing the channel")
        ws.close(1013, "subscriptions unavailable")
        return
      }

      // The subscriptions live on the Bun-native WebSocket server inside the
      // backend process (Nest's node:http based one cannot flush upgrades under
      // Bun). Cookies are forwarded so the JWT guard authenticates as usual.
      // Note: Bun drops the custom `headers` option as soon as a protocols
      // array is passed as the second argument, so the subprotocol negotiation
      // happens on the browser side only and this hop stays header-carrying.
      const upstream = new WebSocket(
        `ws://127.0.0.1:${subscriptionPort}/graphql`,
        { headers: { cookie: ws.data.cookie, origin: ORIGIN } }
      )

      state.upstream = upstream

      upstream.addEventListener("open", () => {
        for (const message of state.queue) upstream.send(message)
        state.queue = []
      })

      upstream.addEventListener("message", (event) => {
        try {
          ws.send(event.data as string)
        } catch {
          upstream.close()
        }
      })

      upstream.addEventListener("close", () => {
        peers.delete(ws)
        try {
          ws.close()
        } catch {
          // already closed
        }
      })

      upstream.addEventListener("error", () => {
        peers.delete(ws)
        try {
          ws.close()
        } catch {
          // already closed
        }
      })
    },

    message(ws, message) {
      const state = peers.get(ws)
      if (!state) return

      if (state.upstream && state.upstream.readyState === WebSocket.OPEN) {
        state.upstream.send(message as string)
      } else {
        state.queue.push(message as string)
      }
    },

    close(ws) {
      log("subscription channel closed")
      const state = peers.get(ws)
      peers.delete(ws)
      state?.upstream?.close()
    },
  },
})

log(`serving on port ${server.port}`)

// Boot in the background: the window opens on the startup page and reloads
// into the app as soon as the database and the backend are up.
// Start the database and the backend right away: the window shows the startup
// page meanwhile, and the page swaps in the app as soon as /__ready says so.
void bootOnce()
  .then(() => autoBackup())
  .catch((error) => {
    bootError = String(error)
    log("boot failed:", error)
  })

// An install that stays open for weeks would otherwise back up once and then
// never again: the boot trigger only fires on start. Every six hours is a
// cheap "is today's backup there yet" question, and autoBackup does the writing
// only when the newest file is a day old, so a long-running install gets its
// daily copy too.
const backupTimer = setInterval(() => {
  if (booted) void autoBackup()
}, 6 * 60 * 60 * 1000)
// A timer must not be the reason the process stays alive when it is asked to go.
backupTimer.unref?.()

function shutdown() {
  shuttingDown = true
  try {
    nestChild?.kill("SIGTERM")
  } catch {
    // already gone
  }
  setTimeout(() => process.exit(0), 200)
}

process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)