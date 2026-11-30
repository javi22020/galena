import type { ServerEvent } from '../shared/types'

/** What to do with a live chat event, given the `seq` of the last one applied. */
export function chatStep(have: number, got: number): 'apply' | 'stale' | 'gap' {
  if (got <= have) return 'stale' // the snapshot already contains it
  return got === have + 1 ? 'apply' : 'gap' // events were missed in between
}

/** The first `Untitled N.md` at the vault root that is not in `taken`. */
export function untitledPath(taken: ReadonlySet<string>): string {
  let name = 'Untitled'
  for (let n = 1; taken.has(`${name}.md`); n++) name = `Untitled ${n}`
  return `${name}.md`
}

export function socketUrl(protocol: string, host: string): string {
  return `${protocol === 'https:' ? 'wss' : 'ws'}://${host}/api/ws`
}

/** The event a WebSocket message carries; null if it is not one. */
export function parseServerEvent(data: unknown): ServerEvent | null {
  if (typeof data !== 'string') return null
  try {
    const event = JSON.parse(data)
    return event !== null && typeof event === 'object' && typeof event.type === 'string' ? event : null
  } catch {
    return null
  }
}

/** Numbers the requests of one kind, so that only the last one sent may change the screen. */
export function latest() {
  let last = 0
  return {
    begin: () => ++last,
    isCurrent: (ticket: number) => ticket === last,
  }
}

/** Where `path` is after `from` is renamed or moved to `to`. */
export function pathAfterMove(path: string, from: string, to: string): string {
  return path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path
}

/** The tabs with their paths after a move. */
export function moveTabs<T extends { path: string }>(tabs: T[], from: string, to: string): T[] {
  return tabs.map((tab) => {
    const path = pathAfterMove(tab.path, from, to)
    return path === tab.path ? tab : { ...tab, path }
  })
}

/**
 * Undoes a move on the tabs it changed, leaving alone what happened to the
 * others (opened, closed, edited) while the request was running.
 */
export function revertMove<T extends { path: string }>(tabs: T[], from: string, to: string): T[] {
  return moveTabs(tabs, to, from)
}

/**
 * What the vault may have done to the open notes while the connection was
 * down, as fs events, so that the editor treats them like live ones.
 */
export function missedEvents(
  tabs: readonly { id: number; path: string }[],
  notes: ReadonlySet<string>,
  before: ReadonlySet<number>,
): Extract<ServerEvent, { type: 'fs' }>[] {
  // A tab opened while the notes were loading may be for a note those do not list yet.
  return tabs
    .filter(({ id }) => before.has(id))
    .map(({ path }) => ({ type: 'fs', event: notes.has(path) ? 'change' : 'unlink', path }))
}

/** What is left of the box after `sent` went: what was typed after it, or all of it if it changed. */
export function unsentText(current: string, sent: string): string {
  return current.startsWith(sent) ? current.slice(sent.length).replace(/^\s+/, '') : current
}

/**
 * Sends one value at a time. While one is in flight, newer values replace
 * each other and only the latest goes next, so the receiver ends on the last
 * value given. `send` is told whether it is the latest, and must not throw.
 * The returned promise settles once everything given so far has been dealt with.
 */
export function lastWins<T>(send: (value: T, isLatest: () => boolean) => Promise<void>): (value: T) => Promise<void> {
  let running: Promise<void> | undefined
  let waiting: { value: T } | undefined
  return (value) => {
    waiting = { value }
    return (running ??= (async () => {
      try {
        while (waiting) {
          const { value: next } = waiting
          waiting = undefined
          await send(next, () => !waiting)
        }
      } finally {
        running = undefined
      }
    })())
  }
}
