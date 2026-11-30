// What a Ctrl/Cmd+click on a link in a note may do with its address.

const SCHEME = /^([a-z][a-z\d+.-]*):/i
const OPENABLE = new Set(['http:', 'https:', 'mailto:'])

/**
 * `web` for an address the browser may open, `blocked` for any other scheme
 * (`javascript:`, `data:`, `file:`, ...), `note` for a relative link to another note.
 */
export function linkKind(href: string): 'web' | 'blocked' | 'note' {
  const scheme = SCHEME.exec(href)
  if (!scheme) return 'note'
  return OPENABLE.has(`${scheme[1]!.toLowerCase()}:`) ? 'web' : 'blocked'
}
