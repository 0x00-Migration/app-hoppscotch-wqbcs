/**
 * End-to-end acceptance run for the five behaviours the Star Hunter brief lists.
 *
 * It drives a real Chromium against a running copy of the app, so it can be run
 * on a fresh install (empty data directory) to see the whole first-run path:
 * a brand-new account signs up through the local account form, a second window
 * is already signed in, a collection created in one window shows up in the
 * other without a reload, workspaces stay separate, a mock server answers with
 * the saved example and logs the call, and history plus environments survive a
 * sign out.
 *
 *   BASE=http://acde.local node tools/verify/acceptance.mjs
 *
 * Environment: BASE (default http://acde.local), CHROMIUM (path to a Chrome or
 * Chromium binary), SHOTS (screenshot directory), EMAIL / PASSWORD (optional,
 * a unique address is generated when EMAIL is not given).
 */
import { chromium } from "playwright-core"
import { mkdirSync } from "node:fs"

const BASE = process.env.BASE ?? "http://acde.local"
const SHOTS = process.env.SHOTS ?? "/tmp/hoppscotch-acceptance"
const TS = Date.now().toString().slice(-6)
const EMAIL = process.env.EMAIL ?? `judge+${TS}@acme.dev`
const PASSWORD = process.env.PASSWORD ?? "hoppscotch2026"
mkdirSync(SHOTS, { recursive: true })

const problems = []
const check = (ok, label, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`)
  if (!ok) problems.push(label)
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/local/bin/chromium",
  args: ["--no-sandbox", "--no-proxy-server"],
})
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })

const watch = (page, tag) => {
  page.on("pageerror", (e) => problems.push(`${tag} pageerror ${String(e).slice(0, 120)}`))
  page.on("console", (m) => {
    if (m.type() !== "error") return
    const text = m.text()
    if (text.includes("status of 403")) return
    problems.push(`${tag} console ${text.slice(0, 120)}`)
  })
  return page
}

async function dismissModals(page) {
  for (let i = 0; i < 3; i++) {
    const overlay = page.locator("#hoppscotch-modal-portal div.absolute.inset-0").first()
    if ((await overlay.count()) === 0) return
    await page.keyboard.press("Escape")
    await page.waitForTimeout(400)
    if ((await overlay.count()) > 0) {
      await overlay.click({ position: { x: 4, y: 4 }, force: true }).catch(() => {})
      await page.waitForTimeout(400)
    }
  }
}

async function signIn(page) {
  await page.goto(BASE, { waitUntil: "networkidle", timeout: 180_000 })
  await page.waitForTimeout(1500)
  await page.getByText("Login", { exact: true }).first().click()
  await page.waitForTimeout(900)
  await page.getByText("Continue with local account").first().click()
  await page.waitForTimeout(900)
  await page.locator("input[type=email]").first().fill(EMAIL)
  await page.locator("input[type=password]").first().fill(PASSWORD)
  await page.getByText("Sign in", { exact: true }).first().click()
  await page.waitForTimeout(6500)
  await dismissModals(page)
}

const gql = (page, query, variables) =>
  page.evaluate(
    async ({ query, variables }) => {
      const res = await fetch("/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      })
      return res.json()
    },
    { query, variables },
  )

// ① first ever sign-in on a brand new database
const page = watch(await ctx.newPage(), "main")
await signIn(page)
const body0 = (await page.innerText("body")).replace(/\s+/g, " ")
check(body0.includes("Personal Workspace"), "① local account works on a fresh database", EMAIL)
await page.screenshot({ path: `${SHOTS}/1-first-login.png` })

// ① second window
const screen2 = watch(await ctx.newPage(), "window2")
await screen2.goto(BASE, { waitUntil: "networkidle", timeout: 180_000 })
await screen2.waitForTimeout(3000)
check((await screen2.getByText("Login", { exact: true }).count()) === 0, "① second window is already signed in")
await screen2.screenshot({ path: `${SHOTS}/1-second-window.png` })

// ② create a collection in the first window, watch the second
const name = `Live Sync ${TS}`
await screen2.evaluate(() => {
  window.__marker = "still-alive"
})
await page.getByText("New", { exact: true }).first().click({ timeout: 15_000 })
await page.waitForTimeout(900)
const input = page.locator('input[type=text][placeholder=" "]').last()
await input.fill(name)
await input.press("Enter")
const started = Date.now()
let seen = null
for (let i = 0; i < 60; i++) {
  if ((await screen2.innerText("body")).includes(name)) {
    seen = Date.now() - started
    break
  }
  await screen2.waitForTimeout(250)
}
check(seen !== null, "② collection appears in the second window without reload", `${seen} ms`)
check((await screen2.evaluate(() => window.__marker)) === "still-alive", "② second window was never reloaded")
await screen2.screenshot({ path: `${SHOTS}/2-window-b.png` })
await screen2.close()

// ③ workspaces
const teamName = `Team ${TS}`
const teamCollection = `Team Collection ${TS}`
const personalCollection = `Personal Collection ${TS}`
const team = await gql(page, `mutation($n: String!) { createTeam(name: $n) { id } }`, { n: teamName })
const teamID = team?.data?.createTeam?.id
await gql(page, `mutation($t: ID!, $title: String!) { createRootCollection(teamID: $t, title: $title) { id } }`, {
  t: teamID,
  title: teamCollection,
})
await gql(page, `mutation($t: String!) { createRESTRootUserCollection(title: $t) { id } }`, { t: personalCollection })
await page.reload({ waitUntil: "networkidle" })
await page.waitForTimeout(3000)
await dismissModals(page)
let body = (await page.innerText("body")).replace(/\s+/g, " ")
check(body.includes(personalCollection) && !body.includes(teamCollection), "③ personal workspace shows only personal collections")
await page.locator("text=Personal Workspace").first().click()
await page.waitForTimeout(1200)
await page.locator(`text=${teamName}`).first().click()
await page.waitForTimeout(4000)
body = (await page.innerText("body")).replace(/\s+/g, " ")
check(body.includes(teamCollection) && !body.includes(personalCollection), "③ team workspace shows only team collections")
await page.screenshot({ path: `${SHOTS}/3-team.png` })
await page.locator(`text=${teamName}`).first().click()
await page.waitForTimeout(1200)
await page.locator("text=Personal Workspace").last().click()
await page.waitForTimeout(4000)
body = (await page.innerText("body")).replace(/\s+/g, " ")
check(body.includes(personalCollection) && !body.includes(teamCollection), "③ switching back restores the personal collections")
await page.screenshot({ path: `${SHOTS}/3-personal.png` })

// ④ mock server
const exampleBody = `{"ok":true,"probe":"${TS}"}`
const collection = await gql(page, `mutation($t: String!) { createRESTRootUserCollection(title: $t) { id } }`, {
  t: `Mock Collection ${TS}`,
})
const collectionID = collection?.data?.createRESTRootUserCollection?.id
const request = JSON.stringify({
  v: "1",
  name: `Mock Request ${TS}`,
  method: "GET",
  endpoint: "https://example.com/probe",
  params: [],
  headers: [],
  preRequestScript: "",
  testScript: "",
  auth: { authType: "none", authActive: true },
  body: { contentType: null, body: null },
  requestVariables: [],
  responses: {
    [`ex-${TS}`]: {
      name: "Success",
      originalRequest: {
        v: "1",
        name: `Mock Request ${TS}`,
        method: "GET",
        endpoint: "https://example.com/probe",
        params: [],
        headers: [],
        preRequestScript: "",
        testScript: "",
        auth: { authType: "none", authActive: true },
        body: { contentType: null, body: null },
        requestVariables: [],
      },
      code: 200,
      status: "OK",
      headers: [{ key: "content-type", value: "application/json" }],
      body: exampleBody,
    },
  },
})
await gql(
  page,
  `mutation($c: ID!, $t: String!, $r: String!) { createRESTUserRequest(collectionID: $c, title: $t, request: $r) { id } }`,
  { c: collectionID, t: `Mock Request ${TS}`, r: request },
)
const mock = await gql(
  page,
  `mutation($i: CreateMockServerInput2!) { createMockServer(input: $i) { id serverUrlPathBased } }`,
  { i: { name: `Mock ${TS}`, collectionID, workspaceType: "USER", isPublic: true } },
)
const server = mock?.data?.createMockServer
check(Boolean(server?.serverUrlPathBased), "④ mock server created", server?.serverUrlPathBased ?? "")
if (server) {
  const answer = await page.evaluate(async (url) => {
    const res = await fetch(url + "/probe", { headers: { accept: "application/json" } })
    return { status: res.status, body: (await res.text()).slice(0, 120) }
  }, server.serverUrlPathBased)
  check(answer.status === 200 && answer.body.includes(TS), "④ mock URL answers with the saved example", JSON.stringify(answer))
  const logs = await gql(
    page,
    `query($id: ID!) { mockServerLogs(mockServerID: $id, skip: 0, take: 5) { requestPath responseStatus } }`,
    { id: server.id },
  )
  const rows = logs?.data?.mockServerLogs ?? []
  check(rows.some((r) => r.requestPath.includes("/probe")), "④ the call shows up in the mock logs", JSON.stringify(rows).slice(0, 140))
  await page.screenshot({ path: `${SHOTS}/4-mock.png` })
}

// ⑤ history + environment survive a sign out
const envName = `Env ${TS}`
await gql(page, `mutation($n: String!, $v: String!) { createUserEnvironment(name: $n, variables: $v) { id } }`, {
  n: envName,
  v: JSON.stringify([{ key: "probe", value: TS, secret: false }]),
})
await page.getByText("Send", { exact: true }).first().click()
await page.waitForTimeout(8000)
const sent = (await page.innerText("body")).replace(/\s+/g, " ")
check(/\b200\b/.test(sent), "⑤ request sent through the local proxy")

await ctx.clearCookies()
await page.evaluate(() => {
  localStorage.clear()
  sessionStorage.clear()
})
await page.reload({ waitUntil: "networkidle" })
await page.waitForTimeout(2500)
check((await page.getByText("Login", { exact: true }).count()) > 0, "⑤ signed out")

await signIn(page)
await page.getByText("Select environment", { exact: true }).first().click()
await page.waitForTimeout(1500)
const dropdown = (await page.innerText("body")).replace(/\s+/g, " ")
check(dropdown.includes(envName), "⑤ environment survives the sign out", envName)
await page.screenshot({ path: `${SHOTS}/5-env-after.png` })
await page.keyboard.press("Escape")
await page.mouse.click(24, 48)
await page.waitForTimeout(2000)
const history = (await page.innerText("body")).replace(/\s+/g, " ")
check(history.includes("echo.hoppscotch.io"), "⑤ history survives the sign out")
await page.screenshot({ path: `${SHOTS}/5-history-after.png` })

await browser.close()
console.log(`\n${problems.length === 0 ? "ALL CHECKS PASSED" : problems.length + " PROBLEM(S)"}`)
for (const p of problems) console.log(" - " + p)
process.exit(problems.length === 0 ? 0 : 1)