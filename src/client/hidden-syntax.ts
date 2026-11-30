// The syntax of images and links that the live preview hides. Kept apart from
// preview.ts, which needs a browser to load.

import type { EditorState, Range } from '@codemirror/state'
import { Decoration } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { shownImage } from './images'

export const hidden = Decoration.replace({})

/**
 * Hides a range, one piece per line: a decoration from a view plugin may not
 * replace a line break, and a link or an image may be written over several lines.
 */
export function hide(state: EditorState, from: number, to: number): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = []
  for (let line = state.doc.lineAt(from); line.from < to; line = state.doc.line(line.number + 1)) {
    const start = Math.max(from, line.from)
    const end = Math.min(to, line.to)
    if (start < end) ranges.push(hidden.range(start, end))
    if (line.number === state.doc.lines) break
  }
  return ranges
}

/** The syntax of an `Image` node, hidden unless the cursor is on it; its picture is below the line (see `blockDecorations`). */
export function imageRanges(state: EditorState, node: SyntaxNode, shown: boolean): Range<Decoration>[] {
  return !shown && shownImage(state, node) ? hide(state, node.from, node.to) : []
}

/** What the preview makes of an inline `Link` node, `[text](url)`: the text is styled, the rest hidden unless the cursor is on it. */
export function linkRanges(state: EditorState, node: SyntaxNode, shown: boolean): Range<Decoration>[] {
  // Reference links have no URL to hide.
  const [open, close, paren] = node.getChildren('LinkMark')
  const url = node.getChild('URL')
  if (!open || !close || !url || !paren || open.to === close.from) return []
  const link = Decoration.mark({
    class: 'cm-link',
    attributes: { 'data-href': state.sliceDoc(url.from, url.to), title: 'Ctrl/Cmd + click to open' },
  })
  const ranges = [link.range(open.to, close.from)]
  if (!shown) ranges.push(...hide(state, node.from, open.to), ...hide(state, close.from, node.to))
  return ranges
}
