import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { EditorView, type DecorationSet } from '@codemirror/view'
import { beforeEach, expect, test, vi } from 'vitest'

const note = vi.hoisted(() => ({ path: 'a/note.md' }))
vi.mock('./diagram', () => ({ showDiagram: vi.fn<() => void>() }))
vi.mock('./store', () => ({ activeTab: () => note, followLink: vi.fn<() => void>() }))

const { livePreview, redrawPreview } = await import('./preview')

/** Where the images the preview shows are loaded from. */
function imageSources(state: EditorState): (string | null)[] {
  const sources: (string | null)[] = []
  for (const source of state.facet(EditorView.decorations)) {
    if (typeof source === 'function') continue // view plugins, which need a view
    ;(source as DecorationSet).between(0, state.doc.length, (_from, _to, decoration) => {
      const widget = decoration.spec.widget as { src?: string | null } | undefined
      if (widget && 'src' in widget) sources.push(widget.src ?? null)
    })
  }
  return sources
}

beforeEach(() => {
  note.path = 'a/note.md'
})

test('an image is drawn again from where the note moved to', () => {
  const doc = '![x](img.png)\n\ntext'
  let state = EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [markdown({ base: markdownLanguage }), livePreview],
  })
  expect(imageSources(state)).toEqual(['/api/image?path=a%2Fimg.png'])

  note.path = 'b/note.md'
  state = state.update({}).state
  expect(imageSources(state)).toEqual(['/api/image?path=a%2Fimg.png'])
  state = state.update({ effects: redrawPreview.of(null) }).state
  expect(imageSources(state)).toEqual(['/api/image?path=b%2Fimg.png'])
})
