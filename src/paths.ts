// Pure path helpers for the finder's upward navigation (the "Search
// subfolders…" card): climbing from the searched root toward the project root.
// No Node imports — this module ends up in the GUI bundle, so it must stay
// environment-agnostic. Windows and POSIX separators are both handled; the
// case-insensitive comparisons match Windows filesystem semantics.

const strip = (p: string) => p.trim().replace(/[\\/]+$/, "")

/** Parent directory, or null when already at a filesystem boundary (a Windows
 *  drive root or "/"). */
export function pathParent(p: string): string | null {
  let s = p.trim()
  while (s.length > 1 && (s.endsWith("\\") || s.endsWith("/"))) s = s.slice(0, -1)
  if (!s) return null
  if (/^[A-Za-z]:$/.test(s)) return null // "C:" — drive root
  if (s === "/") return null
  const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"))
  if (i < 0) return null // bare relative name — no parent
  if (i === 0) return s[0] === "/" ? "/" : null
  const head = s.slice(0, i)
  if (/^[A-Za-z]:$/.test(head)) return head + "\\"
  return head
}

/** True when two paths denote the same folder (Windows: case-insensitive,
 *  trailing separators ignored). */
export function pathSame(a: string, b: string): boolean {
  const x = strip(a)
  const y = strip(b)
  if (!x || !y) return false
  return x.toLowerCase() === y.toLowerCase()
}

/** True when child is strictly inside parent. Case-insensitive (Windows). */
export function pathInside(child: string, parent: string): boolean {
  const c = strip(child).toLowerCase()
  const p = strip(parent).toLowerCase()
  if (!c || !p || c === p) return false
  return c.startsWith(p + "\\") || c.startsWith(p + "/")
}

/** True when the searched root is at the top of its upward navigation: the
 *  project root itself, or — when the root sits outside the project — the
 *  drive root. */
export function finderAtTop(searchRoot: string, projectRoot: string): boolean {
  const s = strip(searchRoot)
  const p = strip(projectRoot)
  if (!s || !p) return true
  if (s.toLowerCase() === p.toLowerCase()) return true
  if (pathInside(s, p)) return false
  return pathParent(s) === null
}

function crumbLabel(path: string): string {
  const s = strip(path)
  if (s === "/") return "/"
  const m = /^([A-Za-z]):/.exec(s)
  if (m && pathParent(s) === null) return m[1] + ":" // "C:\" — the drive-root crumb
  const parts = s.split(/[\\/]/)
  return parts[parts.length - 1] || s
}

/** The breadcrumb chain from the navigation top down to the searched root:
 *  the project root when the searched root lives inside it, otherwise the
 *  drive root. Each crumb carries its absolute path for jumping. */
export function finderCrumbs(searchRoot: string, projectRoot: string): { label: string; path: string }[] {
  const s = strip(searchRoot)
  const p = strip(projectRoot)
  const top = pathInside(s, p) ? p : null
  const chain: string[] = []
  let cur = s
  for (let guard = 0; guard < 64; guard++) {
    if (!cur) break
    chain.push(cur)
    if (top && cur.toLowerCase() === top.toLowerCase()) break
    const parent = pathParent(cur)
    if (!parent) break
    cur = strip(parent)
  }
  chain.reverse()
  return chain.map((path) => ({ path, label: crumbLabel(path) }))
}