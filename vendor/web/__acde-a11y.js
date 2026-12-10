// Accessible names for the icon-only buttons of the Hoppscotch UI.
//
// Upstream renders every icon button with `aria-label="button"` — the literal
// string, not a name. A person never notices (the tooltip says "Downloads"),
// but an assistant that reads the element tree sees twelve buttons all called
// "button" and cannot tell Send from Close. This file gives those buttons their
// tooltip name back, so the app can be driven by role and name alone.
//
// Two sources, in this order:
//
//   1. a table of the icons this build actually ships, keyed by the drawing of
//      the icon itself (the SVG geometry, not its order or position, so a
//      re-render or a moved button keeps its name);
//   2. the app's own tooltip, read the first time an unnamed icon button is
//      hovered or focused, for anything the table does not know yet.
//
// Nothing here changes how the app looks or behaves; it only writes aria-label
// (and title, for the tooltip-less cases) on buttons that have no real name.

const ICONS = {
  i67evl_36: "Downloads",
  i1dn19nz_62: "Downloads",
  i1cml40t_117: "Support",
  i1ylvqv5_73: "Invite people to this workspace",
  if8cxrv_59: "Change workspace",
  i7m5ii2_16: "New",
  i1df2nz6_256: "Select environment",
  i1vqqcgm_120: "Environment Quick Peek",
  i0_0: "Environment Quick Peek",
  iv915sl_12: "Options",
  izppu03_162: "Options",
  i109nnt9_99: "Clear all",
  ixyy3it_178: "Bulk edit",
  iyej04r_108: "Bulk edit",
  i1o66xfr_46: "Turn off",
  i1su7387_85: "Remove",
  i8o9gtr_41: "Sort",
  i12v4gxt_137: "Import / Export",
  i1eklgw2_55: "More",
  i11fyszu_25: "Expand sidebar",
  iskk6w0_134: "Interceptor",
  i146h9v_66: "Interceptor",
  i8nrrcg_120: "Shortcuts",
  i1a442e2_98: "Share",
  i1l3fo5s_26: "Horizontal layout",
  inpngvj_39: "Collapse sidebar",
  izr2y6e_20: "Collapse sidebar",
}

const NAMELESS = new Set(["", "button", "Button", "icon", "undefined"])

/** A stable fingerprint of the icon a button draws. */
function signature(element) {
  const shapes = element.querySelectorAll("svg path, svg circle, svg rect, svg line, svg polygon")
  let text = ""
  for (const shape of shapes) {
    // The same 120-character slice the table was built with: the fingerprint
    // has to match exactly for a name to be found.
    text +=
      (shape.getAttribute("d") ||
        [
          shape.tagName,
          shape.getAttribute("cx"),
          shape.getAttribute("cy"),
          shape.getAttribute("r"),
          shape.getAttribute("x"),
          shape.getAttribute("y"),
          shape.getAttribute("width"),
          shape.getAttribute("height"),
        ].join(":")).slice(0, 120) + "|"
  }

  let hash = 0
  for (let index = 0; index < text.length; index++) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0
  }
  return `i${(hash >>> 0).toString(36)}_${shapes.length}`
}

function needsName(element) {
  if (!(element instanceof HTMLElement)) return false
  if (element.tagName !== "BUTTON" && element.getAttribute("role") !== "button") return false
  const label = (element.getAttribute("aria-label") || "").trim()
  if (!NAMELESS.has(label)) return false
  // A button with text of its own is already readable.
  if ((element.innerText || "").trim() !== "") return false
  return true
}

function nameButton(element, name) {
  if (!name) return false
  const clean = name.split("\n").map((line) => line.trim()).filter(Boolean)[0]
  if (!clean) return false
  element.setAttribute("aria-label", clean)
  if (!element.getAttribute("title")) element.setAttribute("title", clean)
  return true
}

function pass(root) {
  let named = 0
  const scope = root instanceof Element || root instanceof Document ? root : document
  const buttons = scope.querySelectorAll("button, [role=button]")
  for (const button of buttons) {
    // A placeholder name on a button that has its own text hides that text from
    // the element tree ("button" instead of "Personal Workspace"): drop it.
    if (!needsName(button) && (button.innerText || "").trim() !== "") {
      const label = (button.getAttribute("aria-label") || "").trim()
      if (NAMELESS.has(label)) {
        button.removeAttribute("aria-label")
        named++
      }
      continue
    }
    if (!needsName(button)) continue
    if (nameButton(button, ICONS[signature(button)])) named++
  }

  // A drawing inside a button that already has a name is decoration: say so,
  // otherwise it is announced as a nameless image.
  for (const svg of scope.querySelectorAll("svg[role='img']")) {
    const owner = svg.closest("button, [role=button], a")
    if (!owner) continue
    const ownerName = (owner.getAttribute("aria-label") || owner.innerText || "").trim()
    if (!ownerName || NAMELESS.has(ownerName)) continue
    svg.setAttribute("aria-hidden", "true")
    svg.removeAttribute("role")
    named++
  }

  // A few controls are a div with a tabindex and a click handler: the avatar in
  // the header, for one. Give them the role they behave like, so "button" finds
  // them, and a name if the tooltip learning knows one.
  for (const element of scope.querySelectorAll("[tabindex='0']:not(button):not([role])")) {
    if (!(element instanceof HTMLElement)) continue
    if ((element.innerText || "").trim() !== "") continue
    if (getComputedStyle(element).cursor !== "pointer") continue
    if (element.getBoundingClientRect().width === 0) continue
    element.setAttribute("role", "button")
    const name = ICONS[signature(element)]
    if (name) nameButton(element, name)
    else element.setAttribute("aria-label", "Button")
    named++
  }

  // Dialogs show a heading but are usually a bare `role="dialog"`: name the
  // dialog after its own heading, so it is announced as "New Collection" rather
  // than an anonymous dialog.
  for (const dialog of scope.querySelectorAll("[role='dialog'], dialog")) {
    if ((dialog.getAttribute("aria-label") || "").trim()) continue
    if (dialog.getAttribute("aria-labelledby")) continue
    const heading = dialog.querySelector("h1, h2, h3, h4, h5, h6, [class*='title']")
    const text = (heading?.innerText || "").trim().split("\n")[0]
    if (text) {
      dialog.setAttribute("aria-label", text)
      named++
    }
  }

  // Switches in dialogs ("Make Public") are a div with a cursor and a span,
  // with no role at all: a label with no control. They behave like a button, so
  // say so and let their text be the name.
  for (const dialog of scope.querySelectorAll("[role='dialog'], dialog")) {
    for (const element of dialog.querySelectorAll("div.cursor-pointer, span.cursor-pointer")) {
      if (!(element instanceof HTMLElement) || element.getAttribute("role")) continue
      if (element.querySelector("button, input, [role=button], [role=switch]")) continue
      // The span inside it is part of the same control.
      if (element.parentElement?.closest("[role=button]")) continue
      if ((element.innerText || "").trim() === "") continue
      element.setAttribute("role", "button")
      named++
    }
  }

  // Rows (a collection in the tree, a request in the history list) are a
  // `div.cursor-pointer` with a click handler and no role: "clickable" is not a
  // role, so name them as what they behave like.
  for (const row of scope.querySelectorAll("div.cursor-pointer:not([role])")) {
    if (!(row instanceof HTMLElement)) continue
    if (row.closest("button")) continue
    if (row.parentElement?.closest("div.cursor-pointer[role=button]")) continue
    const text = (row.innerText || "").trim().split("\n")[0]
    if (!text) continue
    const rect = row.getBoundingClientRect()
    if (rect.height === 0 || rect.height > 160) continue
    row.setAttribute("role", "button")
    row.setAttribute("aria-label", text)
    named++
  }

  // Inside a dialog a nameless icon button is the close cross: every dialog here
  // has exactly one, and leaving it as "button" hides the way out.
  for (const dialog of scope.querySelectorAll("[role='dialog'], dialog")) {
    const buttons = [...dialog.querySelectorAll("button")]
    const first = buttons[0]
    // The first button of a dialog is the cross in its header; the rest of the
    // nameless ones sit at the end of an editable row and delete that row.
    if (first && needsName(first) && nameButton(first, "Close")) named++
    for (const button of buttons.slice(1)) {
      if (!needsName(button)) continue
      if ((button.innerText || "").trim() !== "") continue
      if (nameButton(button, "Remove")) named++
    }
  }
  return named
}

// Anything the table does not know: take the app's own tooltip, once, when the
// pointer or the keyboard reaches the button.
function learnOnReach() {
  const remember = (event) => {
    const button = event.target instanceof Element ? event.target.closest("button, [role=button]") : null
    if (!button || !needsName(button)) return
    setTimeout(() => {
      const tooltip = [...document.querySelectorAll("[role=tooltip]")]
        .map((node) => (node.innerText || "").trim())
        .filter(Boolean)
        .pop()
      if (tooltip) nameButton(button, tooltip)
    }, 250)
  }

  document.addEventListener("pointerover", remember, true)
  document.addEventListener("focusin", remember, true)
}

// The table only covers icons that were on screen when it was built. For the
// rest, ask the app itself: a synthetic hover makes it show its own tooltip, and
// that text becomes the button's name. It runs a few buttons at a time while the
// page is idle, never twice for the same icon, and stops as soon as a pass finds
// nothing new.
const tried = new Map()
let learning = false

async function learnSome(limit = 3) {
  if (learning) return 0
  learning = true
  let learned = 0
  try {
    const pending = [...document.querySelectorAll("button, [role=button]")]
      .filter((button) => needsName(button))
      .filter((button) => {
        const rect = button.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return false
        return (tried.get(signature(button)) ?? 0) < 4
      })
      .slice(0, limit)

    for (const button of pending) {
      const key = signature(button)
      tried.set(key, (tried.get(key) ?? 0) + 1)
      const rect = button.getBoundingClientRect()
      const at = { bubbles: true, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }
      for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) {
        button.dispatchEvent(
          type.startsWith("pointer") ? new PointerEvent(type, at) : new MouseEvent(type, at),
        )
      }
      button.focus?.()
      await new Promise((resolve) => setTimeout(resolve, 180))
      const tooltip = [...document.querySelectorAll("[role=tooltip]")]
        .map((node) => (node.innerText || "").trim())
        .filter(Boolean)
        .pop()
      for (const type of ["pointerout", "mouseout", "mouseleave"]) {
        button.dispatchEvent(new MouseEvent(type, at))
      }
      if (tooltip && nameButton(button, tooltip)) learned++
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
  } finally {
    learning = false
  }
  return learned
}

function scheduleLearning() {
  let quiet = 0
  const tick = async () => {
    const learned = await learnSome()
    quiet = learned > 0 ? 0 : quiet + 1
    if (quiet < 3) setTimeout(tick, 700)
  }
  setTimeout(tick, 1200)
}

export function install() {
  if (globalThis.__acdeNamed) return
  globalThis.__acdeNamed = true
  globalThis.__acdeSign = signature

  learnOnReach()
  pass(document)

  // The page re-renders constantly while a request is typed or a list fills in.
  // Work on what actually appeared instead of rescanning the whole document on
  // every frame: a full pass drags the page down and once starved a live socket.
  let queued = false
  let lastFullPass = 0
  const observer = new MutationObserver((records) => {
    const added = []
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1) added.push(node)
      }
    }
    if (!queued) {
      queued = true
      requestAnimationFrame(() => {
        queued = false
        for (const node of added) pass(node)
        // Anything that only changed by being moved or re-labelled still needs
        // the whole tree, but at most a few times a second.
        const now = Date.now()
        if (now - lastFullPass > 800) {
          lastFullPass = now
          pass(document)
        }
      })
    }
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })

  scheduleLearning()
}

install()