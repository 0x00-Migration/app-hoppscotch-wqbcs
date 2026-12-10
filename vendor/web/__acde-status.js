// A small bar that leads to the three things this port adds to the app.
//
// The self check, the backup and the restore page exist as URLs, but a URL that
// nobody can find is not a feature: the person who just moved their data to a
// new machine has no way of knowing `/__backup?full=1` is there. This bar puts
// them one click away and, while it is at it, shows whether the install is
// healthy right now — a green dot means the launcher answered `/__health` with
// `ok: true`.
//
// It sits in the corner, collapses to a dot, and never takes the pointer away
// from the app: no overlay, no modal, nothing that can block a click.

const BAR_ID = "acde-status-bar"

const LINKS = [
  {
    label: "Self check",
    href: "/__health",
    title: "Processes, database and row counts for this install",
  },
  {
    label: "Backup",
    href: "/__backup",
    title: "Download everything this account owns as JSON",
  },
  {
    label: "Move",
    href: "/__backup?full=1",
    title: "Whole database, credentials included — for moving to another machine",
  },
  {
    label: "Restore",
    href: "/__restore",
    title: "Load a migration file back into this install",
  },
]

const STYLE = `
#${BAR_ID} {
  position: fixed;
  right: 10px;
  bottom: 10px;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px 4px;
  border-radius: 999px;
  font: 11px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #e8e8e8;
  background: rgba(24, 24, 24, 0.82);
  box-shadow: 0 1px 6px rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(6px);
  opacity: 0.55;
  transition: opacity 120ms ease;
}
#${BAR_ID}:hover, #${BAR_ID}:focus-within { opacity: 1; }
#${BAR_ID} a {
  color: inherit;
  text-decoration: none;
  padding: 2px 7px;
  border-radius: 999px;
  white-space: nowrap;
}
#${BAR_ID} a:hover, #${BAR_ID} a:focus-visible {
  background: rgba(255, 255, 255, 0.14);
  outline: none;
}
#${BAR_ID} .acde-dot {
  width: 7px;
  height: 7px;
  margin: 0 5px 0 7px;
  border-radius: 50%;
  background: #8a8a8a;
  flex: none;
}
#${BAR_ID} .acde-dot[data-state="ok"] { background: #2ecc71; }
#${BAR_ID} .acde-dot[data-state="bad"] { background: #e74c3c; }
#${BAR_ID}[data-collapsed="1"] a, #${BAR_ID}[data-collapsed="1"] .acde-save { display: none; }
#${BAR_ID} button {
  font: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 2px 6px;
  border-radius: 999px;
  cursor: pointer;
}
#${BAR_ID} button:hover, #${BAR_ID} button:focus-visible {
  background: rgba(255, 255, 255, 0.14);
  outline: none;
}
#${BAR_ID} button:disabled { cursor: default; opacity: 0.7; }
`

function build() {
  const bar = document.createElement("div")
  bar.id = BAR_ID
  bar.setAttribute("role", "complementary")
  bar.setAttribute("aria-label", "Install tools")

  const dot = document.createElement("span")
  dot.className = "acde-dot"
  dot.setAttribute("role", "img")
  dot.setAttribute("aria-label", "Checking the install")
  dot.title = "Checking the install…"
  bar.append(dot)

  for (const link of LINKS) {
    const anchor = document.createElement("a")
    anchor.href = link.href
    anchor.textContent = link.label
    anchor.title = link.title
    anchor.setAttribute("aria-label", `${link.label} — ${link.title}`)
    bar.append(anchor)
  }

  const save = document.createElement("button")
  save.type = "button"
  save.className = "acde-save"
  save.textContent = "Save"
  save.title = "Write a backup to the app data folder now"
  save.setAttribute("aria-label", "Save a backup now — writes a copy into the app data folder")
  save.addEventListener("click", async () => {
    // The daily copy is automatic; this is for the moment before a move, when
    // someone wants today's data on disk and has no shell to run it from.
    const label = save.textContent
    save.disabled = true
    try {
      const response = await fetch("/__backup?full=1&save=1", { method: "POST" })
      const body = await response.json()
      const kb = Math.round((body.bytes ?? 0) / 1024)
      save.textContent = response.ok ? `Saved ${kb} KB` : "Failed"
      save.title = body.path ? `Written to ${body.path}` : "The backup was not written"
      save.setAttribute("aria-label", response.ok ? `Saved ${kb} KB to ${body.path}` : "The backup could not be written")
    } catch {
      save.textContent = "Failed"
      save.title = "The launcher did not answer"
      save.setAttribute("aria-label", "The backup could not be written")
    }
    setTimeout(() => {
      save.textContent = label
      save.disabled = false
      save.title = "Write a backup to the app data folder now"
      save.setAttribute("aria-label", "Save a backup now — writes a copy into the app data folder")
    }, 4000)
  })
  bar.append(save)

  const fold = document.createElement("button")
  fold.type = "button"
  fold.className = "acde-fold"
  fold.textContent = "–"
  fold.title = "Hide these links"
  fold.setAttribute("aria-label", "Hide the install tools")
  fold.addEventListener("click", () => {
    const collapsed = bar.dataset.collapsed === "1"
    bar.dataset.collapsed = collapsed ? "0" : "1"
    fold.textContent = collapsed ? "–" : "?"
    fold.setAttribute("aria-label", collapsed ? "Hide the install tools" : "Show the install tools")
    fold.title = collapsed ? "Hide these links" : "Show these links"
  })
  bar.append(fold)

  const style = document.createElement("style")
  style.textContent = STYLE

  return { bar, dot, style }
}

async function check(dot) {
  try {
    const response = await fetch("/__health?format=json", { cache: "no-store" })
    const report = await response.json()
    const ok = response.ok && report?.ok === true
    dot.dataset.state = ok ? "ok" : "bad"
    dot.setAttribute("aria-label", ok ? "The install is healthy" : "The install reported a failure")
    dot.title = ok
      ? `Healthy${report.backend?.detail ? ` — ${report.backend.detail}` : ""}`
      : "A check failed — open Self check"
    return ok
  } catch {
    dot.dataset.state = "bad"
    dot.setAttribute("aria-label", "The launcher did not answer")
    dot.title = "The launcher did not answer — open Self check"
    return false
  }
}

function mount() {
  if (document.getElementById(BAR_ID)) return
  const { bar, dot, style } = build()
  document.head.append(style)
  document.body.append(bar)

  check(dot)
  // Five minutes: often enough to catch a host that went quiet, rare enough
  // that the check itself never shows up in the request list.
  setInterval(() => check(dot), 300_000)
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", mount, { once: true })
} else {
  mount()
}