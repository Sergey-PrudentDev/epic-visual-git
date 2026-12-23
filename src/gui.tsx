import { createEffect, createMemo, createSignal, ErrorBoundary, For, onCleanup, Show, untrack } from "solid-js"
import { render } from "solid-js/web"
import { Command, MenuItem, Panel, Plugin, type PanelTab } from "@opencode/plugin/gui"
import { GitControl } from "./rpc.js"
import { GIT_SLASH_NAME } from "./names.js"
import { comboDisplacement, comboPlacement } from "./combo-placement.js"
import { finderAtTop, finderCrumbs, pathParent, pathSame } from "./paths.js"
import type { BranchesOut, CommitOut, DiffOut, LogOut, OperateOut, RepoSearchOut, RepoSelectOut, ShowOut, StatusOut } from "./rpc.js"

const CREDIT = "Epic Visual Git · PrudentDev · https://PrudentDev.com"

// Card collapse state, sticky per browser profile (the Desktop renderer's
// localStorage). Module-level so every panel instance and the finder card share
// one view of it; unavailable storage (non-browser hosts, private mode) simply
// degrades to session-only collapse.
const COLLAPSE_KEY = "ggc.collapsedCards.v1"
function readCollapsed(): Record<string, boolean> {
  try {
    const ls = (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage
    return ls ? (JSON.parse(ls.getItem(COLLAPSE_KEY) ?? "{}") as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}
const [collapsedCards, setCollapsedCards] = createSignal<Record<string, boolean>>(readCollapsed())
function toggleCard(id: string) {
  setCollapsedCards((prev) => {
    const next = { ...prev, [id]: !prev[id] }
    try {
      const ls = (globalThis as { localStorage?: { setItem(k: string, v: string): void } }).localStorage
      ls?.setItem(COLLAPSE_KEY, JSON.stringify(next))
    } catch {
      // storage unavailable: the collapse still applies for this session
    }
    return next
  })
}

/** Rename display paths like "a/{old => new}/b.txt" -> a usable pathspec. */
function realPath(display: string): string {
  const braces = display.replace(/\{[^}]* => ([^}]*)\}/g, "$1").replace(/\/\/+/g, "/")
  if (braces.includes(" => ")) return braces.split(" => ").pop()!.trim()
  return braces
}

const CSS = `
.ggc{display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.45;padding:12px 14px}
.ggc-root{height:100%;overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box}
.ggc-rootpath{font-family:ui-monospace,Consolas,monospace;font-size:11px;opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ggc-rootpath--sel{opacity:.92;color:#58a6ff}
.ggc-crumbs{display:flex;gap:3px;align-items:center;flex-wrap:wrap;font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
.ggc-crumb{appearance:none;border:none;background:none;color:inherit;opacity:.62;cursor:pointer;padding:1px 5px;border-radius:5px;font:inherit;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ggc-crumb:hover:not(:disabled){opacity:1;background:color-mix(in srgb,currentColor 10%,transparent)}
.ggc-crumb:disabled{cursor:default}
.ggc-crumb--cur{opacity:.95;color:#58a6ff;font-weight:700}
.ggc-sep{opacity:.35;padding:0 1px}
.ggc-root>*{flex-shrink:0}
.ggc-cardhead{appearance:none;border:none;background:none;color:inherit;display:flex;align-items:center;gap:7px;cursor:pointer;padding:0;margin:0;font:inherit;text-align:left;width:100%}
.ggc-cardhead:hover .ggc-label{opacity:.9}
.ggc-chev{flex:none;width:10px;font-size:10px;opacity:.55;text-align:center}
.ggc-card--off>*:not(.ggc-cardhead){display:none}
.ggc-card--off{padding-bottom:9px}
.ggc-sel-tag{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;color:#58a6ff;border:1px solid color-mix(in srgb,#58a6ff 45%,transparent);background:rgba(88,166,255,.12);cursor:default;white-space:nowrap;flex:none}
.ggc-card{position:relative;overflow:hidden;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:12px;padding:11px;display:flex;flex-direction:column;gap:8px;background:linear-gradient(168deg,color-mix(in srgb,currentColor 6%,transparent),transparent 65%),color-mix(in srgb,currentColor 2%,transparent);box-shadow:0 6px 18px -14px rgba(0,0,0,.7)}
.ggc-card::before{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:linear-gradient(90deg,transparent,#58a6ff,#3fb950,transparent);opacity:.7}
.ggc-label{display:flex;align-items:center;gap:6px;font-size:10.5px;letter-spacing:.09em;text-transform:uppercase;opacity:.6;font-weight:700}
.ggc-label::before{content:"";flex:none;width:3px;height:11px;border-radius:2px;background:linear-gradient(180deg,#58a6ff,#3fb950)}
.ggc-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.ggc-spacer{flex:1}
.ggc-btn{appearance:none;border:1px solid color-mix(in srgb,currentColor 22%,transparent);background:color-mix(in srgb,currentColor 7%,transparent);color:inherit;padding:4px 11px;border-radius:7px;font:inherit;font-size:12.5px;cursor:pointer;transition:background .12s,border-color .12s,transform .06s;box-shadow:0 1px 0 rgba(0,0,0,.25)}
.ggc-btn:hover:not(:disabled){background:color-mix(in srgb,currentColor 15%,transparent)}
.ggc-btn:active:not(:disabled){transform:translateY(1px)}
.ggc-btn:disabled{opacity:.45;cursor:default}
.ggc-btn--primary{background:linear-gradient(180deg,#3fb950,#2ea043);border-color:#2ea043;color:#fff;font-weight:600;text-shadow:0 1px 0 rgba(0,0,0,.25);box-shadow:0 1px 0 rgba(0,0,0,.25),0 0 14px rgba(46,160,67,.28)}
.ggc-btn--primary:hover:not(:disabled){background:linear-gradient(180deg,#4cc75e,#33ad4c)}
.ggc-btn--danger{color:#f85149;border-color:color-mix(in srgb,#f85149 40%,transparent)}
.ggc-btn--danger:hover:not(:disabled){background:color-mix(in srgb,#f85149 14%,transparent)}
.ggc-btn--armed{background:color-mix(in srgb,#f85149 22%,transparent);border-color:#f85149;color:#f85149;font-weight:600;animation:ggc-pulse 1.15s ease-out infinite}
@keyframes ggc-pulse{0%,100%{box-shadow:0 0 0 0 rgba(248,81,73,.5)}55%{box-shadow:0 0 0 5px rgba(248,81,73,0)}}
.ggc-btn:focus-visible,.ggc-act:focus-visible{outline:2px solid color-mix(in srgb,#58a6ff 55%,transparent);outline-offset:1px}
.ggc-pill{display:inline-flex;gap:3px;align-items:center;padding:1px 8px;border-radius:999px;font-size:11.5px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:color-mix(in srgb,currentColor 6%,transparent)}
.ggc-branch{font-weight:700;font-size:15px;background:linear-gradient(90deg,#58a6ff,#7ee787);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.ggc-upstream{opacity:.6;font-size:12px}
.ggc-warn{color:#d29922;font-size:12px}
.ggc-list{overflow:auto;margin:0 -4px;padding:0 4px}
.ggc ::-webkit-scrollbar{width:8px;height:8px}
.ggc ::-webkit-scrollbar-track{background:transparent}
.ggc ::-webkit-scrollbar-thumb{background:color-mix(in srgb,currentColor 16%,transparent);border-radius:8px}
.ggc ::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb,currentColor 26%,transparent)}
.ggc-file{display:flex;gap:7px;align-items:center;font-family:ui-monospace,Consolas,monospace;font-size:12px;padding:2px 5px;border-radius:6px;white-space:nowrap;cursor:pointer;transition:background .1s}
.ggc-file:hover{background:color-mix(in srgb,currentColor 9%,transparent)}
.ggc-fileacts{margin-left:auto;display:inline-flex;gap:4px;align-items:center;opacity:0;transition:opacity .12s ease}
.ggc-file:hover .ggc-fileacts,.ggc-file:focus-within .ggc-fileacts{opacity:1}
.ggc-act{width:17px;height:17px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:50%;font-size:12px;line-height:1;cursor:pointer;border:1px solid color-mix(in srgb,currentColor 25%,transparent);background:color-mix(in srgb,currentColor 8%,transparent);color:inherit;transition:color .1s,border-color .1s,background .1s,transform .05s}
.ggc-act:active{transform:scale(.9)}
.ggc-act--add:hover:not(:disabled){color:#3fb950;border-color:#3fb950;background:rgba(46,160,67,.18)}
.ggc-act--rm:hover:not(:disabled){color:#f85149;border-color:#f85149;background:rgba(248,81,73,.15)}
.ggc-refresh{width:20px;height:20px;flex:none;margin-left:2px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:50%;font-size:13px;line-height:1;cursor:pointer;border:1px solid color-mix(in srgb,currentColor 22%,transparent);background:color-mix(in srgb,currentColor 6%,transparent);color:inherit;opacity:.7;transition:opacity .1s,color .1s,border-color .1s}
.ggc-refresh:hover:not(:disabled){opacity:1;color:#58a6ff;border-color:color-mix(in srgb,#58a6ff 45%,transparent)}
.ggc-refresh:disabled{opacity:.4;cursor:default}
.ggc-refresh.ggc-spin{animation:ggc-rot .8s linear infinite}
@keyframes ggc-rot{to{transform:rotate(360deg)}}
.ggc-xy{flex:none;width:24px;text-align:center}
.ggc-path{overflow:hidden;text-overflow:ellipsis}
.ggc-input{background:color-mix(in srgb,currentColor 5%,transparent);border:1px solid color-mix(in srgb,currentColor 20%,transparent);color:inherit;border-radius:7px;padding:4px 8px;font:inherit;font-size:12.5px}
.ggc-input:focus-visible{outline:none;border-color:#58a6ff;box-shadow:0 0 0 2px color-mix(in srgb,#58a6ff 25%,transparent)}
.ggc select option{background:#ffffff;color:#14171a}
.ggc-combo{position:relative;display:inline-block}
.ggc-combopop{position:fixed;z-index:40;min-width:280px;max-width:360px;background:#161b22;border:1px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:9px;box-shadow:0 10px 28px rgba(0,0,0,.55);padding:6px}
.ggc-combolist{max-height:220px;overflow-y:auto;margin-top:6px;display:flex;flex-direction:column;gap:2px}
.ggc-comborow{appearance:none;border:none;background:none;color:inherit;font:inherit;font-size:12.5px;text-align:left;padding:4px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ggc-comborow--hl{background:color-mix(in srgb,#58a6ff 22%,transparent)}
.ggc-comboempty{font-size:12px;opacity:.7;padding:4px 8px}
.ggc-textarea{width:100%;box-sizing:border-box;min-height:46px;resize:vertical}
.ggc-check{display:flex;gap:5px;align-items:center;font-size:12px;opacity:.85;cursor:pointer}
.ggc-note{font-size:12px;min-height:15px;white-space:pre-line}
.ggc-ok{color:#3fb950}
.ggc-bad{color:#f85149}
.ggc-hint{font-size:11px;opacity:.55;line-height:1.35}
.ggc-sub{font-size:11px;opacity:.62;font-weight:600}
.ggc-log{position:relative;display:flex;gap:8px;align-items:center;font-size:12px;padding:2.5px 5px 2.5px 18px;border-radius:6px;white-space:nowrap;cursor:pointer;transition:background .1s}
.ggc-log::after{content:"";position:absolute;left:7.5px;top:0;bottom:0;width:1px;background:linear-gradient(180deg,color-mix(in srgb,#58a6ff 30%,transparent),color-mix(in srgb,#3fb950 26%,transparent))}
.ggc-log::before{content:"";position:absolute;left:5px;top:calc(50% - 3px);width:6px;height:6px;border-radius:50%;background:color-mix(in srgb,#58a6ff 45%,transparent);z-index:1}
.ggc-log:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.ggc-log--sel{background:color-mix(in srgb,#58a6ff 10%,transparent)}
.ggc-log--sel::before{background:#58a6ff;box-shadow:0 0 6px rgba(88,166,255,.8)}
.ggc-caret{flex:none;width:9px;opacity:.5;font-size:9px}
.ggc-hash{flex:none;font-family:ui-monospace,Consolas,monospace;color:#8b949e}
.ggc-subject{overflow:hidden;text-overflow:ellipsis}
.ggc-cdetail{border:1px solid color-mix(in srgb,#58a6ff 22%,transparent);border-radius:9px;padding:8px;display:flex;flex-direction:column;gap:5px;background:color-mix(in srgb,#58a6ff 5%,transparent);margin:2px 0 5px}
.ggc-cfile{display:flex;gap:6px;align-items:center;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;padding:2px 4px;border-radius:5px}
.ggc-cfile:hover{background:color-mix(in srgb,currentColor 7%,transparent)}
.ggc-stat{flex:none;font-size:11px;margin-left:auto;padding-left:6px}
.ggc-mini{padding:1px 8px;font-size:11px;border-radius:6px}
.ggc-diffwrap{overflow:auto;max-height:320px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);border-radius:8px;padding:6px 8px;background:color-mix(in srgb,currentColor 3%,transparent);font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:1.55}
.ggc-filespane{display:flex;gap:9px;align-items:flex-start;margin:0 -4px;padding:0 4px}
.ggc-split-left{flex:1 1 auto;min-width:0;margin:0}
.ggc-filespane--split .ggc-split-left{flex:0 0 38%;max-width:38%}
.ggc-split-right{flex:1 1 62%;min-width:0;display:flex;flex-direction:column;gap:4px}
.ggc-diffhead{display:flex;gap:6px;align-items:center}
.ggc-diffpath{font-family:ui-monospace,Consolas,monospace;font-size:11px;opacity:.75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.ggc-splitclose{flex:none;width:17px;height:17px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:50%;font-size:10px;line-height:1;cursor:pointer;border:1px solid color-mix(in srgb,currentColor 22%,transparent);background:color-mix(in srgb,currentColor 6%,transparent);color:inherit;opacity:.65;transition:opacity .1s,color .1s,border-color .1s}
.ggc-splitclose:hover{opacity:1;color:#f85149;border-color:#f85149}
.ggc-file--sel{background:color-mix(in srgb,#58a6ff 13%,transparent)}
.ggc-file--sel:hover{background:color-mix(in srgb,#58a6ff 17%,transparent)}
.ggc-diffline{white-space:pre;display:block}
.d-add{color:#3fb950;background:rgba(46,160,67,.15)}
.d-del{color:#f85149;background:rgba(248,81,73,.12)}
.d-hunk{color:#4c9aff;opacity:.85}
.d-meta{opacity:.55;color:#58a6ff}
.d-ctx{opacity:.75}
.ggc-credit{opacity:.4;font-size:10.5px;text-align:right}
.ggc-table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:12px}
.ggc-table th{font-size:10px;letter-spacing:.08em;text-transform:uppercase;opacity:.55;text-align:left;font-weight:700;padding:2px 6px;border-bottom:1px solid color-mix(in srgb,currentColor 16%,transparent)}
.ggc-table td{padding:3px 6px;border-bottom:1px solid color-mix(in srgb,currentColor 7%,transparent);overflow:hidden}
.ggc-rel{font-family:ui-monospace,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ggc-pager{justify-content:center}
`

// The branch-combobox popup lives in a body-level portal (0.5.15), outside the
// panel tree, so it carries its own copy of its rules — the panel's <style>
// tag can sit inside a shadow root the portal cannot see. The explicit color
// matters: outside the panel the popup no longer inherits the panel's
// light-on-dark text color. Kept in sync with the .ggc-combo* rules above.
const COMBO_POPUP_CSS = `
.ggc-combopop{position:fixed;z-index:40;min-width:280px;max-width:360px;background:#161b22;color:#e6edf3;border:1px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:9px;box-shadow:0 10px 28px rgba(0,0,0,.55);padding:6px;font-size:13px;line-height:1.45}
.ggc-combolist{max-height:220px;overflow-y:auto;margin-top:6px;display:flex;flex-direction:column;gap:2px}
.ggc-comborow{appearance:none;border:none;background:none;color:inherit;font:inherit;font-size:12.5px;text-align:left;padding:4px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ggc-comborow--hl{background:color-mix(in srgb,#58a6ff 22%,transparent)}
.ggc-comboempty{font-size:12px;opacity:.7;padding:4px 8px}
.ggc-input{background:color-mix(in srgb,currentColor 5%,transparent);border:1px solid color-mix(in srgb,currentColor 20%,transparent);color:inherit;border-radius:7px;padding:4px 8px;font:inherit;font-size:12.5px}
`

// The "Search subfolders…" card: discovers git repositories under a root with
// a budgeted server-side walk, shows them in a paged table, and lets the user
// make one the panel's root. Reopening (or changing root) resumes the cached
// session server-side, so the walk is not repeated inside the TTL.
const FINDER_PAGE = 10

type FinderRpc = () => {
  repoSearch: (input: { root: string; resume: boolean }) => Promise<RepoSearchOut>
  repoSelect: (input: { path: string; sessionID: string }) => Promise<RepoSelectOut>
}

/** A branch picker as a custom combobox: the trigger shows the picked branch,
 *  and the popup's FIRST ROW is the quick-search field — type a few letters and
 *  the list below narrows (the ask: the search lives INSIDE the dropdown, only
 *  while it is open; a native <select> popup cannot host an input at all).
 *  Keyboard: arrows move, Enter picks, Escape closes; click-outside closes.
 *
 *  v0.5.15 (Serge, 2026-12-23: the Switch and Merge dropdowns "are not
 *  showing"): the popup lives in a PORTAL under document.body, not inside the
 *  panel tree. A Desktop-host wrapper ancestor carrying transform/contain/
 *  content-visibility becomes the containing block for position:fixed, so
 *  0.5.14's in-panel fixed coordinates landed the popup off-panel (clipped to
 *  nothing), and 0.5.14's close-on-any-scroll killed it the instant the host
 *  scrolled. The portal escapes every in-panel ancestor; the placement
 *  geometry comes from the pure, unit-tested combo-placement helpers; scroll
 *  and resize REPOSITION the popup (it closes only when the trigger leaves
 *  the viewport); and a one-step displacement correction cancels any host
 *  that still shifts fixed coordinates even from body. */
export function BranchCombo(props: {
  placeholder: string
  value: () => string
  onPick: (name: string) => void
  local: () => { name: string; current?: boolean }[]
  remote: () => { name: string; current?: boolean }[]
  excludeCurrent?: boolean
}) {
  const [open, setOpen] = createSignal(false)
  const [q, setQ] = createSignal("")
  const [hl, setHl] = createSignal(0)
  // viewport coordinates for the popup: fixed positioning escapes the card's
  // overflow:hidden and the scroll column's overflow:auto, which clipped an
  // absolutely-positioned popup to a sliver (field-reported)
  const [pos, setPos] = createSignal<{ left: number; top: number; width: number } | null>(null)
  let el: HTMLSpanElement | undefined
  let trigger: HTMLButtonElement | undefined
  let pop: HTMLDivElement | undefined
  let searchInput: HTMLInputElement | undefined
  let portalEl: HTMLDivElement | undefined
  // how far a host displaced our fixed popup, measured once per open; every
  // placement we set is shifted by the inverse so the painted popup lands on
  // the intended viewport coordinates even under a displacing ancestor
  let shift = { left: 0, top: 0 }

  function openCombo() {
    if (typeof document !== "undefined" && el) {
      const r = el.getBoundingClientRect()
      setPos(comboPlacement(r, viewportSize(), 0))
    }
    setOpen(true)
  }

  function viewportSize() {
    return { width: window.innerWidth, height: window.innerHeight }
  }

  // re-derive the popup placement from the trigger's CURRENT viewport rect:
  // on scroll/resize this makes the popup follow the trigger (0.5.14 closed
  // it on any scroll instead); close only when the trigger has left the
  // viewport entirely and there is nothing left to anchor to
  function placeFromTrigger() {
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
      setOpen(false)
      return
    }
    const p = comboPlacement(r, viewportSize(), pop?.getBoundingClientRect().height ?? 0)
    const next = { left: p.left - shift.left, top: p.top - shift.top, width: p.width }
    // value-equality guarded: an unchanged placement must not notify, or every
    // scroll event would churn the popup's style bindings for nothing
    setPos((old) => (old && old.left === next.left && old.top === next.top && old.width === next.width ? old : next))
  }

  // the popup portals under document.body: no panel or host wrapper ancestor
  // can clip or displace it from there. It carries its own <style> copy
  // because the panel's style tag may live inside a shadow root the portal
  // cannot see.
  createEffect(() => {
    if (!open() || typeof document === "undefined") return
    const portal = document.createElement("div")
    portal.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:10000"
    document.body.appendChild(portal)
    portalEl = portal
    const dispose = render(() => <ComboPopup />, portal)
    // the quick-search field takes focus the moment the popup opens, so the
    // user can just type without clicking into it first (Serge, 2026-12-23).
    // preventScroll: focusing must never scroll the panel under an already
    // placed popup (the scroll handler would then have to chase it).
    searchInput?.focus({ preventScroll: true })
    onCleanup(() => {
      dispose()
      portal.remove()
      portalEl = undefined
      pop = undefined
      // hand focus back to the trigger on close (Escape, pick, click-away)
      trigger?.focus({ preventScroll: true })
    })
    // one paint-time refinement: flip with the now-known painted height, and
    // cancel any host displacement of the fixed coordinates in a single step.
    // The pos() read is untracked ON PURPOSE: this effect creates the portal,
    // so making pos a dependency here plus any setPos below re-runs it in a
    // loop that rebuilds the portal every frame — the 0.5.15 crash Serge hit
    // (renderer dies after ~5s) was exactly that.
    if (pop && el) {
      const r = pop.getBoundingClientRect()
      if (r.width > 0 || r.height > 0) {
        const inline = untrack(() => pos()) ?? { left: 0, top: 0 }
        shift = comboDisplacement({ left: r.left, top: r.top }, inline) ?? { left: 0, top: 0 }
        placeFromTrigger()
      }
    }
  })

  createEffect(() => {
    if (!open() || typeof document === "undefined") return
    const onDown = (e: Event) => {
      const t = e.target as Node
      // the popup lives in the portal now: a press inside it must not read
      // as click-outside on the trigger
      if (el?.contains(t) || portalEl?.contains(t)) return
      setOpen(false)
    }
    document.addEventListener("pointerdown", onDown)
    window.addEventListener("scroll", placeFromTrigger, true)
    window.addEventListener("resize", placeFromTrigger)
    onCleanup(() => {
      document.removeEventListener("pointerdown", onDown)
      window.removeEventListener("scroll", placeFromTrigger, true)
      window.removeEventListener("resize", placeFromTrigger)
    })
  })

  const rows = createMemo(() => {
    const needle = q().trim().toLowerCase()
    const match = (n: string) => !needle || n.toLowerCase().includes(needle)
    const out: { name: string; label: string }[] = []
    for (const b of props.local()) {
      if (props.excludeCurrent && b.current) continue
      if (match(b.name)) out.push({ name: b.name, label: b.name + (b.current ? " · current" : "") })
    }
    for (const b of props.remote()) {
      if (match(b.name)) out.push({ name: b.name, label: `${b.name} (remote)` })
    }
    return out
  })

  function pick(name: string) {
    props.onPick(name)
    setOpen(false)
    setQ("")
    setHl(0)
    setPos(null)
  }

  function ComboPopup() {
    return (
      <div
        class="ggc-combopop"
        ref={(r) => (pop = r)}
        style={{
          left: `${pos()?.left ?? 0}px`,
          top: `${pos()?.top ?? 0}px`,
          "min-width": `${pos()?.width ?? 280}px`,
        }}
      >
        <style>{COMBO_POPUP_CSS}</style>
        <input
          class="ggc-input"
          ref={(r) => (searchInput = r)}
          style={{ width: "100%", "box-sizing": "border-box" }}
          placeholder="Quick search branches…"
          value={q()}
          onInput={(e) => {
            setQ(e.currentTarget.value)
            setHl(0)
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault()
              setHl((h) => Math.min(h + 1, rows().length - 1))
            } else if (e.key === "ArrowUp") {
              e.preventDefault()
              setHl((h) => Math.max(h - 1, 0))
            } else if (e.key === "Enter") {
              e.preventDefault()
              const hit = rows()[hl()]
              if (hit) pick(hit.name)
            } else if (e.key === "Escape") {
              setOpen(false)
            }
          }}
        />
        <div class="ggc-combolist" role="listbox">
          <For each={rows()}>
            {(r, i) => (
              <button
                type="button"
                role="option"
                aria-selected={i() === hl()}
                class="ggc-comborow"
                classList={{ "ggc-comborow--hl": i() === hl() }}
                title={r.name}
                onMouseEnter={() => setHl(i())}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(r.name)
                }}
              >
                {r.label}
              </button>
            )}
          </For>
          <Show when={rows().length === 0}>
            <div class="ggc-comboempty">No branches match “{q()}”</div>
          </Show>
        </div>
      </div>
    )
  }

  return (
    <span class="ggc-combo" ref={(r) => (el = r)}>
      <button
        type="button"
        ref={(r) => (trigger = r)}
        class="ggc-btn"
        style={{ "max-width": "185px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}
        aria-haspopup="listbox"
        aria-expanded={open()}
        title={props.value() || props.placeholder}
        onClick={() => (open() ? setOpen(false) : openCombo())}
      >
        {props.value() || props.placeholder}
      </button>
    </span>
  )
}

export function RepoFinder(props: {
  root: () => string
  /** The project (workspace) folder — the top of the upward navigation. */
  projectRoot: () => string
  sessionID: () => string
  rpc: FinderRpc
  onPick: (path: string) => void
}) {
  const [out, setOut] = createSignal<RepoSearchOut | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [err, setErr] = createSignal("")
  const [page, setPage] = createSignal(0)
  // The folder currently being SEARCHED. Normally the panel root, but the user
  // can climb it toward the project root with the breadcrumb — searching a
  // selected repository's parents without re-rooting the panel.
  const [searchRoot, setSearchRoot] = createSignal(props.root())

  async function run(resume: boolean) {
    setBusy(true)
    setErr("")
    try {
      const r = await props.rpc().repoSearch({ root: searchRoot(), resume })
      setOut(r)
      setPage(0)
    } catch (e) {
      setErr(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  // Follow the panel root (Select re-roots the card here; Back to workspace
  // returns it to the workspace folder). Climbing does not touch props.root(),
  // so manual navigation persists until the panel root changes again.
  createEffect(() => {
    setSearchRoot(props.root())
  })

  // (re)search on mount and whenever the SEARCHED root changes (resume, so a
  // freshly opened card is served from the server-side cache when fresh)
  createEffect(() => {
    searchRoot()
    void run(true)
  })

  const crumbs = createMemo(() => finderCrumbs(searchRoot(), props.projectRoot()))
  const tail = createMemo(() => (crumbs().length > 5 ? crumbs().slice(-5) : crumbs()))
  const head = createMemo(() => (crumbs().length > 5 ? crumbs()[0] : null))

  const repos = createMemo(() => out()?.repos ?? [])
  const pages = createMemo(() => Math.max(1, Math.ceil(repos().length / FINDER_PAGE)))
  const paged = createMemo(() => repos().slice(page() * FINDER_PAGE, page() * FINDER_PAGE + FINDER_PAGE))

  async function pick(path: string) {
    setBusy(true)
    setErr("")
    try {
      const r = await props.rpc().repoSelect({ path, sessionID: props.sessionID() })
      if (r.ok) props.onPick(path)
      else setErr(r.message ?? "select failed")
    } catch (e) {
      setErr(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="ggc-card" classList={{ "ggc-card--off": !!collapsedCards()["finder"] }}>
      <button class="ggc-cardhead" aria-expanded={!collapsedCards()["finder"]} title="Collapse or expand the search card" onClick={() => toggleCard("finder")}>
        <span class="ggc-chev">{collapsedCards()["finder"] ? "▸" : "▾"}</span>
        <span class="ggc-label">Search subfolders…</span>
      </button>
      <div class="ggc-crumbs" style={{ "margin-top": "-4px" }}>
        <button
          class="ggc-btn ggc-mini"
          style={{ padding: "0 7px", "font-size": "12.5px" }}
          disabled={busy() || finderAtTop(searchRoot(), props.projectRoot())}
          title={`Go up one folder, toward the project root — currently: ${searchRoot()}`}
          onClick={() => setSearchRoot(pathParent(searchRoot()) ?? searchRoot())}
        >
          ↑
        </button>
        <Show when={head()}>
          <button class="ggc-crumb" title={head()?.path} onClick={() => head() && setSearchRoot(head()!.path)}>
            …
          </button>
          <span class="ggc-sep">›</span>
        </Show>
        <For each={tail()}>
          {(c, i) => (
            <>
              <Show when={i() > 0}>
                <span class="ggc-sep">›</span>
              </Show>
              <button
                class="ggc-crumb"
                classList={{ "ggc-crumb--cur": i() === tail().length - 1 }}
                title={c.path}
                disabled={i() === tail().length - 1 || busy()}
                onClick={() => setSearchRoot(c.path)}
              >
                {c.label}
              </button>
            </>
          )}
        </For>
      </div>
      <Show when={err()}>
        {(e) => <div class="ggc-note ggc-bad">{e()}</div>}
      </Show>
      <Show
        when={out()}
        fallback={
          <div class="ggc-hint">
            {busy()
              ? "Searching…"
              : "Looks for .git folders under this root. A pass searches as deep as it can in ~1 second; “Search deeper” continues where the budget stopped. Results stay cached for a minute."}
          </div>
        }
      >
        {(o) => (
          <>
            <Show
              when={o().repos.length > 0}
              fallback={
                <div class="ggc-row">
                  <span class="ggc-pill">None found</span>
                  <span class="ggc-spacer" />
                  <Show when={!o().done}>
                    <button class="ggc-btn ggc-mini" disabled={busy()} onClick={() => void run(true)}>
                      Search deeper
                    </button>
                  </Show>
                  <button class="ggc-btn ggc-mini" disabled={busy()} onClick={() => void run(false)}>
                    Rescan
                  </button>
                </div>
              }
            >
              <>
                <div class="ggc-hint">
                  {o().repos.length} repositor{o().repos.length === 1 ? "y" : "ies"} · {o().elapsedMs}ms · depth {o().depthReached}
                  <Show when={o().cached}> · cached {Math.max(0, Math.round(o().ageMs / 1000))}s ago</Show>
                  <Show when={o().capped}> · capped at 500</Show>
                </div>
                <table class="ggc-table">
                  <thead>
                    <tr>
                      <th>Repository</th>
                      <th style={{ width: "44px" }}>Depth</th>
                      <th style={{ width: "96px" }} />
                    </tr>
                  </thead>
                  <tbody>
                    <For each={paged()}>
                      {(hit) => (
                        <tr>
                          <td class="ggc-rel" title={hit.path}>
                            {hit.rel}
                          </td>
                          <td>
                            <span class="ggc-pill">{hit.depth}</span>
                          </td>
                          <td style={{ "text-align": "right" }}>
                            <Show
                              when={pathSame(hit.path, props.root())}
                              fallback={
                                <button
                                  class="ggc-btn ggc-mini ggc-btn--primary"
                                  disabled={busy()}
                                  title={`Make this repository the panel root: ${hit.path}`}
                                  onClick={() => void pick(hit.path)}
                                >
                                  Select
                                </button>
                              }
                            >
                              <span class="ggc-sel-tag" title="This is the panel's current root — every action acts on it">
                                ✓ Selected
                              </span>
                            </Show>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
                <Show when={pages() > 1}>
                  <div class="ggc-row ggc-pager">
                    <button class="ggc-btn ggc-mini" disabled={page() === 0} onClick={() => setPage(page() - 1)}>
                      ‹
                    </button>
                    <span class="ggc-sub">
                      {page() + 1} / {pages()}
                    </span>
                    <button class="ggc-btn ggc-mini" disabled={page() >= pages() - 1} onClick={() => setPage(page() + 1)}>
                      ›
                    </button>
                  </div>
                </Show>
                <div class="ggc-row">
                  <Show when={!o().done}>
                    <button class="ggc-btn ggc-mini" disabled={busy()} title="Continue the walk from where the last ~1s pass stopped" onClick={() => void run(true)}>
                      Search deeper
                    </button>
                  </Show>
                  <Show when={o().done}>
                    <button class="ggc-btn ggc-mini" disabled={busy()} title="Discard the cached session and walk again from scratch" onClick={() => void run(false)}>
                      Rescan
                    </button>
                  </Show>
                </div>
              </>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Git",
      "command.open": "Epic Visual Git: open control panel",
      "menu.open": "Epic Visual Git",
    },
  },
  setup(ctx) {
    // ctx.client changes when the server restarts, so read it lazily on every call.
    const rpc = () => ctx.client.rpc(GitControl)
    // Surface liveness beacon: when this runs, the GUI part is registered in the
    // Desktop host (panel + /git). doctor reads the ledger the server persists
    // to prove it instead of trusting log line counts.
    void rpc().ping({ surface: "gui" }).catch(() => {})

    const tab: PanelTab = {
      id: "main",
      get title() {
        return ctx.t("panel.title")
      },
      closable: "compact",
      fallback: true,
    }

    ctx.add(Panel, {
      id: "main",
      region: "side",
      width: "narrow",
      mobile: {
        get title() {
          return ctx.t("panel.title")
        },
        order: 45,
        kind: "menu",
        icon: "file-tree",
      },
      list: (input) => (input.open.includes("main") ? [tab] : []),
      render: (props) => (
        <ErrorBoundary
          fallback={(error) => (
            <div class="ggc">
              <div class="ggc-note ggc-bad">
                Git panel hit an error: {String((error as Error)?.message ?? error)} — close and reopen the panel to recover.
              </div>
            </div>
          )}
        >
          <GitView dir={() => props.session.directory} sessionID={() => props.session.id} />
        </ErrorBoundary>
      ),
    })

    ctx.add(
      Command,
      (): Command => ({
        id: "open",
        title: ctx.t("command.open"),
        keywords: "git branch commit push pull merge stage fetch",
        group: ctx.t("panel.title"),
        slash: { name: GIT_SLASH_NAME },
        enabled: !!ctx.sessions.current(),
        run: () => {
          const session = ctx.sessions.current()
          if (session) ctx.layout.toggle(`${ctx.id}:main`, session)
        },
      }),
    )

    ctx.add(
      MenuItem,
      (): MenuItem => {
        const session = ctx.sessions.current()
        const open = !!session && ctx.layout.state(`${ctx.id}:main`, session) !== "closed"
        return {
          menu: "session.panel",
          id: "main",
          title: ctx.t("menu.open"),
          icon: "file-tree",
          keybind: `${ctx.id}.open`,
          opened: open,
          run: () => {
            if (session) ctx.layout.open(`${ctx.id}:main`, session)
          },
        }
      },
    )

    function GitView(props: { dir: () => string; sessionID: () => string }) {
      // Panel root override: the repository the user picked through
      // "Search subfolders…". null = the workspace folder itself.
      const [repoRoot, setRepoRoot] = createSignal<string | null>(null)
      const dir = () => repoRoot() ?? props.dir()
      const [status, setStatus] = createSignal<StatusOut | null>(null)
      // The directory the current `status` belongs to. The view renders only a
      // status whose directory is still the panel root, so a stale answer — or a
      // last-good state kept alive across a re-root — can never masquerade as
      // the current folder's repository view (the "detached HEAD in a folder
      // that is not a repo" ghost after Back to workspace).
      const [statusDir, setStatusDir] = createSignal<string | null>(null)
      // Render only a status that belongs to the CURRENT root; anything else
      // falls through to the loading/error fallback until the new root's own
      // answer arrives.
      const view = createMemo(() => {
        const st = status()
        if (!st || statusDir() !== dir()) return null
        return st
      })
      const [branches, setBranches] = createSignal<BranchesOut>({ current: null, local: [], remote: [] })
      const [log, setLog] = createSignal<LogOut["commits"]>([])
      const [note, setNote] = createSignal("")
      const [busy, setBusy] = createSignal(false)
      const [message, setMessage] = createSignal("")
      const [stageAll, setStageAll] = createSignal(true)
      const [strategy, setStrategy] = createSignal<"ff" | "rebase" | "merge">("ff")
      const [switchSel, setSwitchSel] = createSignal("")
      const [mergeSel, setMergeSel] = createSignal("")
      const [newBranch, setNewBranch] = createSignal("")
      const [remoteUrl, setRemoteUrl] = createSignal("")
      const [diffPath, setDiffPath] = createSignal<string | null>(null)
      const [diffOut, setDiffOut] = createSignal("")
      const [diffBusy, setDiffBusy] = createSignal(false)

      const DIFF_MAX_LINES = 2500
      const diffLines = createMemo(() => diffOut().split(/\r?\n/).slice(0, DIFF_MAX_LINES))

      function lineClass(line: string) {
        if (line.startsWith("+") && !line.startsWith("+++")) return "ggc-diffline d-add"
        if (line.startsWith("-") && !line.startsWith("---")) return "ggc-diffline d-del"
        if (line.startsWith("@@")) return "ggc-diffline d-hunk"
        if (/^(diff --git|index |new file mode|deleted file mode|old mode|new mode|similarity |rename |copy |Binary files)/.test(line))
          return "ggc-diffline d-meta"
        return "ggc-diffline d-ctx"
      }

      async function openDiff(path: string, hash?: string) {
        setDiffPath(path)
        setDiffBusy(true)
        setDiffOut("")
        try {
          const d = (await rpc().diff({ directory: dir(), path, ...(hash ? { hash } : {}) })) as DiffOut
          setDiffOut(d.output || "(no textual diff — binary or mode-only change)")
        } catch (error) {
          setDiffOut(String((error as Error)?.message ?? error))
        } finally {
          setDiffBusy(false)
        }
      }

      const [expanded, setExpanded] = createSignal<string | null>(null)
      const [detail, setDetail] = createSignal<ShowOut | null>(null)
      const [detailBusy, setDetailBusy] = createSignal(false)
      const [armed, setArmed] = createSignal("")
      let armTimer: ReturnType<typeof setTimeout> | undefined
      onCleanup(() => clearTimeout(armTimer))

      /** Two-step confirm: first click arms the button, a second within 4 s runs it. */
      function arm(key: string, run: () => Promise<void>) {
        clearTimeout(armTimer)
        if (armed() === key) {
          setArmed("")
          void run()
          return
        }
        setArmed(key)
        armTimer = setTimeout(() => setArmed(""), 4000)
      }

      async function toggleCommit(hash: string) {
        if (expanded() === hash) {
          setExpanded(null)
          setDetail(null)
          return
        }
        setExpanded(hash)
        setDetail(null)
        setArmed("")
        setDetailBusy(true)
        try {
          setDetail((await rpc().show({ directory: dir(), hash })) as ShowOut)
        } catch (error) {
          setNote(`Commit ${hash}: ${String((error as Error)?.message ?? error)}`)
          setExpanded(null)
        } finally {
          setDetailBusy(false)
        }
      }

      const commitStatusColor = (status: string) =>
        ({ A: "color:#3fb950", D: "color:#f85149", M: "color:#d29922", R: "color:#58a6ff", C: "color:#58a6ff", T: "opacity:.6" }[status] ?? "opacity:.6")

      const firstLine = (text: string) => String(text ?? "").split(/\r?\n/).find(Boolean) ?? ""

      // Refresh results are stamped: a response is discarded when a newer
      // refresh has started since it was requested (a newer refresh means the
      // panel's root moved underneath it). Without this, a slow answer for the
      // OLD folder lands after a Select re-root and overwrites the new root's
      // state — and, critically, trips the "override vanished" auto-clear with
      // a stale not-a-repo answer, deleting the user's selection.
      let refreshSeq = 0
      async function refresh() {
        const seq = ++refreshSeq
        const directory = dir()
        try {
          // status answers for every folder (isRepo:false outside a repo), so it
          // loads first — otherwise branches/log rejecting with not_repo would
          // fail the whole refresh and hide the panel's real state.
          const s = (await rpc().status({ directory })) as StatusOut
          if (seq !== refreshSeq) return
          setStatus(s)
          setStatusDir(directory)
          if (!s.isRepo && repoRoot() && directory === repoRoot()) {
            // the overridden repository ITSELF answered not-a-repo — it truly
            // vanished: fall back to the workspace and drop the server-side
            // selection so it cannot resurrect
            setRepoRoot(null)
            void rpc().repoClear({ sessionID: props.sessionID() }).catch(() => {})
            return
          }
          if (!s.isRepo) {
            setBranches({ current: null, local: [], remote: [] })
            setLog([])
            return
          }
          const [b, l] = await Promise.all([
            rpc().branches({ directory }) as Promise<BranchesOut>,
            rpc().log({ directory, limit: 15 }) as Promise<LogOut>,
          ])
          if (seq !== refreshSeq) return
          setBranches(b)
          setLog(l.commits)
        } catch (error) {
          if (seq !== refreshSeq) return
          setNote(`git-control: ${String((error as Error)?.message ?? error)}`)
        }
      }

      async function clearRoot() {
        try {
          await rpc().repoClear({ sessionID: props.sessionID() })
        } catch {
          // best effort; the panel override still clears locally
        }
        setRepoRoot(null)
      }

      // Asks the server to open the rooted folder in the OS file manager (the
      // renderer cannot spawn processes; the server validates the folder first).
      async function openExplorer() {
        try {
          const r = await rpc().openFolder({ directory: dir() })
          if (!r.ok) setNote(`git-control: could not open ${dir()} — it may no longer exist`)
        } catch (e) {
          setNote(`git-control: ${String((e as Error)?.message ?? e)}`)
        }
      }

      // Asks the server to open a terminal AT the rooted folder. There is no
      // single cross-platform command for that, so the server walks a per-OS
      // chain (Windows: pwsh, then powershell, then cmd; macOS: Terminal.app;
      // Linux: the common emulators) and spawns the first one that exists.
      async function openTerminal() {
        try {
          const r = await rpc().openTerminal({ directory: dir() })
          if (!r.ok) setNote(`git-control: could not open a terminal at ${dir()}`)
        } catch (e) {
          setNote(`git-control: ${String((e as Error)?.message ?? e)}`)
        }
      }

      // The server holds the selection (the session instruction entry repoSelect
      // writes); every panel instance adopts it, so the choice survives reloads,
      // remounts, closed-then-reopened panels — and activations whose local
      // signal wiring went stale across a watcher reload.
      let adoptSeq = 0
      async function adoptSelection() {
        const seq = ++adoptSeq
        try {
          const r = (await rpc().repoSelected({ sessionID: props.sessionID() })) as {
            ok: boolean
            path?: string | null
          }
          // discard a late answer from a superseded adoption (e.g. one started
          // before "Back to workspace" cleared the override)
          if (seq !== adoptSeq) return
          if (r.ok && r.path && r.path !== repoRoot()) setRepoRoot(r.path)
        } catch {
          // best effort; the panel keeps whatever it already has
        }
      }

      async function act(label: string, run: () => Promise<OperateOut | CommitOut>) {
        setBusy(true)
        setNote("")
        try {
          const result = await run()
          setNote(result.ok ? `${label} ✓ ${firstLine(result.output)}` : `${label} ✗ ${firstLine(result.output)}`)
        } catch (error) {
          setNote(`${label} ✗ ${String((error as Error)?.message ?? error)}`)
        } finally {
          setBusy(false)
          await refresh()
        }
      }

      async function commitNow() {
        const text = message().trim()
        if (!text || busy()) return
        await act(status()?.merging ? "Merge commit" : "Commit", () =>
          rpc().commit({ directory: dir(), message: text, stageAll: stageAll() }),
        )
        if (!note().includes("✗")) setMessage("")
      }

      /** Read-only: ask the server for the host's PR URL, copy the title, open a browser tab. */
      async function openPullRequest() {
        if (busy()) return
        setBusy(true)
        setNote("")
        try {
          const r = await rpc().prLink({ directory: dir() })
          if (r.ok && r.url) {
            if (r.title) {
              try {
                await navigator.clipboard.writeText(r.title)
              } catch {
                // clipboard unavailable (insecure context?) — the note still tells the user what to do
              }
            }
            window.open(r.url, "_blank", "noopener")
            setNote(`Pull request ✓ ${firstLine(r.output)}`)
          } else {
            setNote(`Pull request ✗ ${firstLine(r.output)}`)
          }
        } catch (error) {
          setNote(`Pull request ✗ ${String((error as Error)?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }

      createEffect(() => {
        dir()
        setDiffPath(null)
        setExpanded(null)
        setDetail(null)
        // A new root is a new folder: drop the previous folder's status so the
        // loading fallback shows until this folder's own answer arrives.
        setStatus(null)
        setStatusDir(null)
        void adoptSelection()
        void refresh()
      })
      const unsubscribe = rpc().events.on("updated", () => {
        void adoptSelection()
        void refresh()
      })
      onCleanup(unsubscribe)

      const isConflict = (file: { index: string; worktree: string }) =>
        file.index === "U" ||
        file.worktree === "U" ||
        (file.index === "A" && file.worktree === "A") ||
        (file.index === "D" && file.worktree === "D")
      const conflictCount = (files: StatusOut["files"]) => files.filter(isConflict).length

      // Anything in the working tree that git can add: untracked (?), modified (M),
      // deleted (D) or conflicted (U — staging it marks the conflict resolved).
      const canStage = (file: { index: string; worktree: string }) => file.worktree !== ""
      // A staged change can be unstaged — except a conflict, which git refuses to
      // unstage; stage-and-commit or Abort is the path there.
      const canUnstage = (file: { index: string; worktree: string }) =>
        !isConflict(file) && file.index !== "" && file.index !== "?"

      const branchColor = (file: { index: string; worktree: string }) =>
        isConflict(file)
          ? "color:#f85149;font-weight:700"
          : file.index === "?" || file.worktree === "?"
            ? "opacity:.55"
            : file.index
              ? "color:#3fb950"
              : "color:#d29922"

      return (
        <div class="ggc ggc-root">
          <style>{CSS}</style>
          <Show
            when={view()}
            fallback={
              <div class="ggc">
                <div class="ggc-note" classList={{ "ggc-bad": !!note() }}>
                  {note() || "Loading git status…"}
                </div>
                <Show when={note()}>
                  <button class="ggc-btn" disabled={busy()} onClick={() => void refresh()}>
                    Retry
                  </button>
                </Show>
              </div>
            }
          >
            {(s) => (
              s().isRepo ? (
              <>
                <div class="ggc-row">
                  <span class="ggc-branch">⎇ {s().branch ?? "detached HEAD"}</span>
                  <Show when={s().upstream} fallback={<span class="ggc-pill" style={{ color: "#d29922" }}>no upstream</span>}>
                    <span class="ggc-upstream">↔ {s().upstream}</span>
                  </Show>
                  <span class="ggc-spacer" />
                  <Show when={s().ahead > 0}>
                    <span class="ggc-pill" style={{ color: "#4c9aff" }} title="commits ahead of upstream">
                      ↑ {s().ahead}
                    </span>
                  </Show>
                  <Show when={s().behind > 0}>
                    <span class="ggc-pill" style={{ color: "#d29922" }} title="commits behind upstream">
                      ↓ {s().behind}
                    </span>
                  </Show>
                  <Show when={s().files.length > 0}>
                    <span class="ggc-pill" title="changed files">± {s().files.length}</span>
                  </Show>
                  <Show when={conflictCount(s().files) > 0}>
                    <span class="ggc-pill ggc-bad" title="conflicted files that need resolution">⚠ {conflictCount(s().files)}</span>
                  </Show>
                  <button
                    class="ggc-refresh"
                    title="Open in File Explorer — the folder this panel is rooted at"
                    onClick={() => void openExplorer()}
                  >
                    📁
                  </button>
                  <button
                    class="ggc-refresh"
                    title="Open Terminal here — a shell at this folder (pwsh, PowerShell or cmd on Windows)"
                    onClick={() => void openTerminal()}
                  >
                    🖥️
                  </button>
                  <Show when={repoRoot()}>
                    <button
                      class="ggc-refresh"
                      title="Back to workspace — drop the panel's repository override and go back to the workspace folder (also clears the session instruction)"
                      onClick={() => void clearRoot()}
                    >
                      ⌂
                    </button>
                  </Show>
                  <button
                    class="ggc-refresh"
                    classList={{ "ggc-spin": busy() }}
                    disabled={busy()}
                    title="Refresh — reload status, branches and history right now"
                    onClick={() => void refresh()}
                  >
                    ⟳
                  </button>
                </div>

                <div class="ggc-rootpath" style={{ "margin-top": "-7px" }} title={dir()}>
                  {repoRoot() ? "◉ selected repository · " : "○ workspace · "}
                  {dir()}
                </div>

                <Show when={s().merging}>
                  <div class="ggc-card" style={{ "border-color": "rgba(248,81,73,.45)" }}>
                    <div style={{ "font-weight": "600", color: "#f85149" }}>
                      {conflictCount(s().files) > 0 ? `Conflicts — ${conflictCount(s().files)} file(s)` : "Undo in progress"}
                    </div>
                    <div class="ggc-hint">
                      {conflictCount(s().files) > 0
                        ? "Conflicted files are marked red in Changes below. Edit them to resolve the <<<<<<< ======= >>>>>>> markers, then Stage all and Commit to finish. Or discard the whole operation and go back to how things were."
                        : "Nothing left to resolve — Commit to finish recording it, or discard below."}
                    </div>
                    <div class="ggc-row">
                      <button
                        class="ggc-btn ggc-btn--danger"
                        disabled={busy()}
                        title="git merge/cherry-pick/revert --abort — cancels the operation and restores the state from before it"
                        onClick={() => act("Abort", () => rpc().abort({ directory: dir() }))}
                      >
                        Abort
                      </button>
                    </div>
                  </div>
                </Show>

                <div class="ggc-card" classList={{ "ggc-card--off": !!collapsedCards()["sync"] }}>
                  <button class="ggc-cardhead" aria-expanded={!collapsedCards()["sync"]} title="Collapse or expand the sync card" onClick={() => toggleCard("sync")}>
                    <span class="ggc-chev">{collapsedCards()["sync"] ? "▸" : "▾"}</span>
                    <span class="ggc-label">Sync</span>
                  </button>
                  <div class="ggc-row">
                    <button class="ggc-btn" disabled={busy()} onClick={() => act("Fetch", () => rpc().fetch({ directory: dir() }))}>
                      Fetch
                    </button>
                    <select
                      class="ggc-btn"
                      value={strategy()}
                      title="How Pull brings remote commits into your branch"
                      onInput={(e) => setStrategy(e.currentTarget.value as "ff" | "rebase" | "merge")}
                    >
                      <option value="ff">Fast forward only</option>
                      <option value="rebase">Rebase</option>
                      <option value="merge">Merge</option>
                    </select>
                    <button class="ggc-btn" disabled={busy()} onClick={() => act("Pull", () => rpc().pull({ directory: dir(), strategy: strategy() }))}>
                      Pull
                    </button>
                    <span class="ggc-spacer" />
                    {/* v0.5.15 (Serge, 2026-12-23): the PR button shares the
                        Fetch/Pull/Push action row instead of spending a whole
                        row of its own — the Sync card stays one row shorter */}
                    <Show when={s().remotes.length > 0}>
                      <button
                        class="ggc-btn"
                        disabled={busy()}
                        title="Open your git host's pull-request page in the browser with this branch selected"
                        onClick={() => void openPullRequest()}
                      >
                        Pull Request ↗
                      </button>
                    </Show>
                    <button
                      class="ggc-btn ggc-btn--primary"
                      disabled={busy()}
                      onClick={() => act(s().upstream ? "Push" : "Publish", () => rpc().push({ directory: dir(), setUpstream: !s().upstream }))}
                    >
                      {s().upstream ? (s().ahead > 0 ? `Push ↑${s().ahead}` : "Push") : "Publish (push -u)"}
                    </button>
                    <div class="ggc-hint" style={{ "flex-basis": "100%" }}>
                      {strategy() === "ff"
                        ? "Fast forward only: the safe default — pull fails instead of touching history if your branch has its own commits."
                        : strategy() === "rebase"
                          ? "Rebase: replays your unpushed commits on top of the remote branch — keeps history linear."
                          : "Merge: always joins the branches with a merge commit — easiest to undo, busier history."}
                    </div>
                  </div>
                  <Show when={s().remotes.length === 0}>
                    <div class="ggc-row">
                      <input
                        class="ggc-input"
                        style={{ "min-width": "0", flex: "1" }}
                        placeholder="Paste the clone URL from your git hosting page…"
                        value={remoteUrl()}
                        onInput={(e) => setRemoteUrl(e.currentTarget.value)}
                      />
                      <button
                        class="ggc-btn"
                        disabled={busy() || remoteUrl().trim() === ""}
                        title="git remote add origin <url> (or set-url if origin exists), then fetch once"
                        onClick={async () => {
                          const url = remoteUrl().trim()
                          await act("Set remote", () => rpc().setRemote({ directory: dir(), url }))
                          if (note().startsWith("Set remote ✓")) setRemoteUrl("")
                        }}
                      >
                        Set as origin
                      </button>
                    </div>
                  </Show>
                </div>

                <div class="ggc-card" classList={{ "ggc-card--off": !!collapsedCards()["changes"] }}>
                  <button class="ggc-cardhead" aria-expanded={!collapsedCards()["changes"]} title="Collapse or expand the changes card" onClick={() => toggleCard("changes")}>
                    <span class="ggc-chev">{collapsedCards()["changes"] ? "▸" : "▾"}</span>
                    <span class="ggc-label">
                      Changes · {s().staged} staged, {s().unstaged} modified, {s().untracked} untracked
                      <Show when={conflictCount(s().files) > 0}>
                        <span class="ggc-bad">, {conflictCount(s().files)} conflicted</span>
                      </Show>
                    </span>
                  </button>
                  <div class="ggc-row">
                    <button class="ggc-btn" disabled={busy()} onClick={() => act("Stage all", () => rpc().stage({ directory: dir(), paths: [] }))}>
                      Stage all
                    </button>
                    <button class="ggc-btn" disabled={busy()} onClick={() => act("Unstage all", () => rpc().unstage({ directory: dir(), paths: [] }))}>
                      Unstage all
                    </button>
                  </div>
                  <Show
                    when={s().files.length > 0 || diffPath() !== null}
                    fallback={
                      <div style={{ "text-align": "center", padding: "5px 0 3px" }}>
                        <span class="ggc-pill ggc-ok">✓ working tree clean</span>
                      </div>
                    }
                  >
                    <Show when={diffPath() === null}>
                      <div class="ggc-hint">Click a file to see its diff · hover a row to stage (+) or unstage (−) just that file</div>
                    </Show>
                    <div class="ggc-filespane" classList={{ "ggc-filespane--split": diffPath() !== null }}>
                      <div class="ggc-list ggc-split-left" style={{ "max-height": diffPath() !== null ? "341px" : "180px" }}>
                          <For each={s().files}>
                            {(file) => (
                              <div
                                class="ggc-file"
                                classList={{ "ggc-file--sel": diffPath() === file.path }}
                                title={isConflict(file) ? `Conflicted — click to see the diff: ${file.path}` : `View diff — ${file.path}`}
                                onClick={() => void openDiff(file.path)}
                              >
                                <span class="ggc-xy" style={branchColor(file)}>
                                  {file.index || " "}
                                  {file.worktree || " "}
                                </span>
                                <span class="ggc-path">{file.path}</span>
                                <span class="ggc-fileacts">
                                  <Show when={canStage(file)}>
                                    <button
                                      class="ggc-act ggc-act--add"
                                      disabled={busy()}
                                      aria-label={`Stage ${file.path}`}
                                      title={isConflict(file) ? "git add — mark this file resolved by staging it" : "git add — stage just this file for the next commit"}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        void act(`Stage ${file.path}`, () => rpc().stage({ directory: dir(), paths: [file.path] }))
                                      }}
                                    >
                                      +
                                    </button>
                                  </Show>
                                  <Show when={canUnstage(file)}>
                                    <button
                                      class="ggc-act ggc-act--rm"
                                      disabled={busy()}
                                      aria-label={`Unstage ${file.path}`}
                                      title="git restore --staged — take just this file out of the commit, your edits stay in the file"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        void act(`Unstage ${file.path}`, () => rpc().unstage({ directory: dir(), paths: [file.path] }))
                                      }}
                                    >
                                      −
                                    </button>
                                  </Show>
                                </span>
                              </div>
                            )}
                          </For>
                        </div>
                        <Show when={diffPath() !== null}>
                          <div class="ggc-split-right">
                            <div class="ggc-diffhead">
                              <span class="ggc-diffpath" title={diffPath() ?? ""}>{diffPath()}</span>
                              <button class="ggc-splitclose" title="Close the diff view" onClick={() => setDiffPath(null)}>✕</button>
                            </div>
                            <div class="ggc-diffwrap">
                              <Show when={!diffBusy()} fallback={<span class="ggc-diffline d-meta">Loading diff…</span>}>
                                <For each={diffLines()}>
                                  {(line) => <span class={lineClass(line)}>{line === "" ? " " : line}</span>}
                                </For>
                                <Show when={diffOut().split(/\r?\n/).length > DIFF_MAX_LINES}>
                                  <span class="ggc-diffline d-meta">… showing the first {DIFF_MAX_LINES} lines — open the file for the rest</span>
                                </Show>
                              </Show>
                            </div>
                          </div>
                        </Show>
                    </div>
                  </Show>
                  <textarea
                    class="ggc-input ggc-textarea"
                    rows={2}
                    placeholder="Write a commit message… (Ctrl+Enter to commit)"
                    value={message()}
                    onInput={(e) => setMessage(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                        e.preventDefault()
                        void commitNow()
                      }
                    }}
                  />
                  <div class="ggc-row">
                    <label class="ggc-check">
                      <input type="checkbox" checked={stageAll()} onInput={(e) => setStageAll(e.currentTarget.checked)} />
                      stage all first
                    </label>
                    <span class="ggc-spacer" />
                    <button class="ggc-btn ggc-btn--primary" disabled={busy() || message().trim() === ""} onClick={() => void commitNow()}>
                      {s().merging ? "Commit merge" : "Commit"}
                    </button>
                  </div>
                </div>

                <div class="ggc-card" classList={{ "ggc-card--off": !!collapsedCards()["branch"] }}>
                  <button class="ggc-cardhead" aria-expanded={!collapsedCards()["branch"]} title="Collapse or expand the branch card" onClick={() => toggleCard("branch")}>
                    <span class="ggc-chev">{collapsedCards()["branch"] ? "▸" : "▾"}</span>
                    <span class="ggc-label">Branch</span>
                  </button>
                  <div class="ggc-sub">Switch to another branch</div>
                  <div class="ggc-row">
                    <BranchCombo placeholder="Choose a branch…" value={switchSel} onPick={(n) => setSwitchSel(n)} local={() => branches().local} remote={() => branches().remote} />
                    <button
                      class="ggc-btn"
                      disabled={busy() || switchSel() === ""}
                      title="git switch — refuses if your uncommitted changes would be overwritten"
                      onClick={() => act("Switch", () => rpc().checkout({ directory: dir(), name: switchSel(), create: false, force: false }))}
                    >
                      Switch
                    </button>
                    <button
                      class="ggc-btn ggc-btn--danger"
                      disabled={busy() || switchSel() === ""}
                      title="git switch --discard-changes — destroys uncommitted changes"
                      onClick={() => act("Force switch", () => rpc().checkout({ directory: dir(), name: switchSel(), create: false, force: true }))}
                    >
                      Force
                    </button>
                  </div>
                  <div class="ggc-sub">Create a new branch from “{s().branch ?? "HEAD"}”</div>
                  <div class="ggc-row">
                    <input
                      class="ggc-input"
                      style={{ "min-width": "0", flex: "1" }}
                      placeholder="New branch name…"
                      value={newBranch()}
                      onInput={(e) => setNewBranch(e.currentTarget.value)}
                    />
                    <button
                      class="ggc-btn"
                      disabled={busy() || newBranch().trim() === ""}
                      title="git switch -c — creates the branch and checks it out"
                      onClick={async () => {
                        const name = newBranch().trim()
                        await act(`Create ${name}`, () => rpc().checkout({ directory: dir(), name, create: true, force: false }))
                        setNewBranch("")
                      }}
                    >
                      Create & switch
                    </button>
                  </div>
                  <div class="ggc-sub">Merge another branch into “{s().branch ?? "HEAD"}”</div>
                  <div class="ggc-row">
                    <BranchCombo placeholder="Choose a branch to merge…" value={mergeSel} onPick={(n) => setMergeSel(n)} local={() => branches().local} remote={() => branches().remote} excludeCurrent />
                    <button
                      class="ggc-btn"
                      disabled={busy() || mergeSel() === ""}
                      title="git merge --no-edit — if files conflict, the merge stays open in this panel for you to resolve"
                      onClick={() => act("Merge", () => rpc().merge({ directory: dir(), branch: mergeSel() }))}
                    >
                      Merge
                    </button>
                  </div>
                </div>

                <div class="ggc-card" classList={{ "ggc-card--off": !!collapsedCards()["history"] }}>
                  <button class="ggc-cardhead" aria-expanded={!collapsedCards()["history"]} title="Collapse or expand the history card" onClick={() => toggleCard("history")}>
                    <span class="ggc-chev">{collapsedCards()["history"] ? "▸" : "▾"}</span>
                    <span class="ggc-label">History</span>
                  </button>
                  <Show when={note()}>
                    <div class="ggc-note" classList={{ "ggc-ok": !!note() && !note().includes("✗"), "ggc-bad": note().includes("✗") }}>
                      {note()}
                    </div>
                  </Show>
                  <div class="ggc-list" style={{ "max-height": "280px" }}>
                    <For each={log()}>
                      {(commit) => (
                        <>
                          <div
                            class="ggc-log"
                            classList={{ "ggc-log--sel": expanded() === commit.hash }}
                            title={`${commit.subject} — ${commit.author}, ${commit.when}`}
                            onClick={() => void toggleCommit(commit.hash)}
                          >
                            <span class="ggc-caret">{expanded() === commit.hash ? "▾" : "▸"}</span>
                            <span class="ggc-hash">{commit.hash}</span>
                            <span class="ggc-subject">{commit.subject}</span>
                          </div>
                          <Show when={expanded() === commit.hash}>
                            <div class="ggc-cdetail">
                              <Show when={!detailBusy()} fallback={<span class="ggc-hint">Loading commit…</span>}>
                                <Show when={detail()}>
                                  {(d) => (
                                    <>
                                      <div class="ggc-row">
                                        <span
                                          class="ggc-pill"
                                          style={{ "min-width": "0", flex: "1", "white-space": "nowrap", overflow: "hidden", "text-overflow": "ellipsis" }}
                                          title={`Committed by ${d().author} on ${d().when}`}
                                        >
                                          {d().author} · {d().when}
                                        </span>
                                        <button
                                          class="ggc-btn ggc-mini"
                                          classList={{ "ggc-btn--armed": armed() === "apply" }}
                                          disabled={busy()}
                                          title="git cherry-pick -n — applies this commit's changes onto your current branch as pending changes (nothing is committed). Needs a clean working tree"
                                          onClick={() =>
                                            arm("apply", async () => {
                                              await act("Apply to branch", () => rpc().applyCommit({ directory: dir(), hash: d().hash }))
                                            })
                                          }
                                        >
                                          {armed() === "apply" ? "Confirm apply?" : "Apply to branch"}
                                        </button>
                                        <button
                                          class="ggc-btn ggc-btn--danger ggc-mini"
                                          classList={{ "ggc-btn--armed": armed() === "undo" }}
                                          disabled={busy()}
                                          title="git revert — creates a new commit that undoes all of this commit's changes. Needs a clean working tree"
                                          onClick={() =>
                                            arm("undo", async () => {
                                              await act("Undo commit", () => rpc().revertCommit({ directory: dir(), hash: d().hash }))
                                            })
                                          }
                                        >
                                          {armed() === "undo" ? "Confirm undo?" : "Undo commit"}
                                        </button>
                                      </div>
                                      <Show
                                        when={d().files.length > 0}
                                        fallback={<span class="ggc-hint">No file changes recorded in this commit</span>}
                                      >
                                        <div class="ggc-list" style={{ "max-height": "200px" }}>
                                          <For each={d().files}>
                                            {(f) => (
                                              <div
                                                class="ggc-cfile"
                                                style={{ cursor: "pointer" }}
                                                title={`View this commit's colored diff for ${f.path}`}
                                                onClick={() => void openDiff(realPath(f.path), d().hash)}
                                              >
                                                <span class="ggc-xy" style={commitStatusColor(f.status)}>{f.status}</span>
                                                <span class="ggc-path">{f.path}</span>
                                                <span class="ggc-stat">
                                                  {f.additions < 0 ? (
                                                    <span style={{ opacity: 0.55 }}>bin</span>
                                                  ) : (
                                                    <>
                                                      <span style={{ color: "#3fb950" }}>+{f.additions}</span>{" "}
                                                      <span style={{ color: "#f85149" }}>−{f.deletions}</span>
                                                    </>
                                                  )}
                                                </span>
                                                <button
                                                  class="ggc-btn ggc-mini"
                                                  classList={{ "ggc-btn--armed": armed() === f.path }}
                                                  disabled={busy()}
                                                  title={`Checkout ${f.path} from this commit into your working tree as a pending change (git restore --source) — see and tweak it in Changes first; needs the file clean`}
                                                  onClick={(e) => {
                                                    e.stopPropagation()
                                                    arm(f.path, async () => {
                                                      await act(`Checkout ${f.path}`, () =>
                                                        rpc().checkoutFile({ directory: dir(), hash: d().hash, path: f.path }),
                                                      )
                                                    })
                                                  }}
                                                >
                                                  {armed() === f.path ? "Confirm?" : "Checkout"}
                                                </button>
                                              </div>
                                            )}
                                          </For>
                                        </div>
                                      </Show>
                                    </>
                                  )}
                                </Show>
                              </Show>
                            </div>
                          </Show>
                        </>
                      )}
                    </For>
                  </div>
                </div>
                <RepoFinder root={() => dir()} projectRoot={props.dir} sessionID={props.sessionID} rpc={rpc} onPick={(p) => setRepoRoot(p)} />
              </>
              ) : (
                <>
                <div class="ggc-card" style={{ "border-color": "rgba(88,166,255,.4)" }}>
                  <div style={{ "font-weight": 600, color: "#58a6ff" }}>This folder isn't a Git repository</div>
                  <div class="ggc-hint">
                    Git can start watching this folder — nothing is changed or deleted, and nothing leaves this machine
                    until you add a remote and push. Want it back the way it was? Just delete the hidden .git folder.
                  </div>
                  <div class="ggc-row">
                    <button
                      class="ggc-btn ggc-btn--primary"
                      disabled={busy()}
                      title="git init — start tracking the files in this folder; creates a hidden .git folder and touches nothing else"
                      onClick={() => void act("Initialize repository", () => rpc().init({ directory: dir() }))}
                    >
                      Initialize repository
                    </button>
                    <button
                      class="ggc-refresh"
                      classList={{ "ggc-spin": busy() }}
                      disabled={busy()}
                      title="Refresh — check this folder again"
                      onClick={() => void refresh()}
                    >
                      ⟳
                    </button>
                  </div>
                </div>
                <RepoFinder root={() => props.dir()} projectRoot={props.dir} sessionID={props.sessionID} rpc={rpc} onPick={(p) => setRepoRoot(p)} />
                </>
              )
            )}
          </Show>
          <div class="ggc-credit">{CREDIT}</div>
        </div>
      )
    }
  },
})
