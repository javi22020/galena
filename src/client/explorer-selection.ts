/** The paths from `anchor` to `target`, both included, in the order of `visible`; just `target` without a visible anchor. */
export function range(visible: string[], anchor: string | null, target: string): string[] {
  const from = anchor === null ? -1 : visible.indexOf(anchor)
  const to = visible.indexOf(target)
  if (from < 0 || to < 0) return [target]
  return visible.slice(Math.min(from, to), Math.max(from, to) + 1)
}

/** The paths that are not inside another of them: a folder takes what is in it along. */
export function topmost(paths: Iterable<string>): string[] {
  const all = new Set(paths)
  return [...all].filter((path) => {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      if (all.has(path.slice(0, end))) return false
    }
    return true
  })
}
