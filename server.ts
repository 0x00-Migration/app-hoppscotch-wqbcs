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

  let restarts = 0

  const launch = () => {
    const child = spawn(process.execPath, [APP_ENTRY], {
      cwd: join(APP_DIR, "vendor", "app"),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })

    nestChild = child

    child.stdout.on("data", (data: Buffer) => {
      const text = String(data)
      const match = text.match(/\[bun-graphql-ws\] listening on 127\.0\.0\.1:(\d+)/)
      if (match) subscriptionPort = Number(match[1])
      process.stdout.write(`[app] ${data}`)
    })
    child.stderr.on("data", (data: Buffer) => process.stdout.write(`[app:err] ${data}`))

    child.on("exit", (code) => {
      if (shuttingDown) return

      // The backend stops itself once to persist freshly generated infra
      // configuration (JWT secret, cookie policy, …); restarting is the
      // supported way to finish that bootstrap.
      restarts += 1
      if (restarts > 4) {
        log(`the backend exited ${restarts} times, giving up (code ${code})`)
        return
      }

      log(`the backend exited (code ${code}), restarting it`)
      setTimeout(launch, 1000)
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

let booted = false
let bootError: string | null = null

async function boot() {
  ensureDir(DATA_DIR)

  const dbPort = await startDatabase()
  await prepareDatabase(dbPort)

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
          box.querySelector("h1").textContent = "Hoppscotch could not start"
          box.querySelector("p").textContent = await r.text()
          box.querySelector(".dot").style.animation = "none"
          return
        }
        if (r.ok) {
          box.classList.add("acde-gone")
          setTimeout(() => box.remove(), 400)
          return
        }
      } catch {}
      if (Date.now() - started > 20000)
        box.querySelector("p").textContent = "Still starting: the database is being prepared for the first time."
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

  // No extension means a SPA route (/collections, /settings, …).
  if (!extname(pathname)) return serveShell()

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
void bootOnce().catch((error) => {
  bootError = String(error)
  log("boot failed:", error)
})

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