import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { expect, test } from 'vitest'
import { hidden, imageRanges, linkRanges } from './hidden-syntax'

/** The ranges the preview hides for the images and links of a note, with the cursor away from them. */
function hiddenRanges(doc: string): { from: number; to: number }[] {
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) })
  const found: { from: number; to: number }[] = []
  ensureSyntaxTree(state, doc.length, 5000)!.iterate({
    enter(node) {
      const ranges =
        node.name === 'Image'
          ? imageRanges(state, node.node, false)
          : node.name === 'Link'
            ? linkRanges(state, node.node, false)
            : []
      for (const range of ranges) if (range.value === hidden) found.push({ from: range.from, to: range.to })
    },
  })
  return found
}

/** Plugins may not replace line breaks, or CodeMirror throws. */
const spansLines = (doc: string, ranges: { from: number; to: number }[]) =>
  ranges.some(({ from, to }) => doc.slice(from, to).includes('\n'))

test('the syntax of a single-line image and link is hidden', () => {
  expect(hiddenRanges('![alt](img.png)')).toEqual([{ from: 0, to: 15 }])
  expect(hiddenRanges('[text](https://example.com)')).toEqual([
    { from: 0, to: 1 },
    { from: 5, to: 27 },
  ])
})

test('an image whose syntax spans lines is hidden line by line', () => {
  const doc = '![alt\nline2](img.png)'
  const ranges = hiddenRanges(doc)
  expect(ranges).toEqual([
    { from: 0, to: 5 },
    { from: 6, to: 21 },
  ])
  expect(spansLines(doc, ranges)).toBe(false)
})

test('a link whose URL is on its own line is hidden line by line', () => {
  const doc = '[text](\nhttps://example.com\n)'
  const ranges = hiddenRanges(doc)
  expect(ranges.length).toBeGreaterThan(1)
  expect(spansLines(doc, ranges)).toBe(false)
})
