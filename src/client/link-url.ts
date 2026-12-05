// Which addresses a link may open.

const SCHEME = /^([a-z][a-z\d+.-]*):/i
const OPENABLE = new Set(['http:', 'https:', 'mailto:'])

/**
 * What a Ctrl/Cmd+click on a link in a note does with its address: `web` for
 * one the browser may open, `blocked` for any other scheme (`javascript:`,
 * `data:`, `file:`, ...), `note` for a relative link to another note.
 */
export function linkKind(href: string): 'web' | 'blocked' | 'note' {
  const scheme = SCHEME.exec(href)
  if (!scheme) return 'note'
  return OPENABLE.has(`${scheme[1]!.toLowerCase()}:`) ? 'web' : 'blocked'
}

/** The address if it is an absolute http(s) one, which is all a link taken from outside may open. */
export function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:' ? value : undefined
  } catch {
    return undefined
  }
}
