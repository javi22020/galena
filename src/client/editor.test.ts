import { EditorState, type TransactionSpec } from '@codemirror/state'
import { beforeEach, expect, test, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'

// The editor without a DOM: a view that only holds its state, and a store with just what the editor reads.
const { views, api, store } = vi.hoisted(() => ({
  views: [] as { state: EditorState; dispatch: (spec: TransactionSpec) => void }[],
  api: { read: vi.fn<(path: string) => Promise<string>>(), write: vi.fn<(path: string, text: string) => Promise<void>>() },
  store: { tabs: [{ id: 1, path: 'note.md', dirty: false, conflict: false }], active: 1, settings: { editor: {} } },
}))
vi.mock('@codemirror/view', () => ({
  EditorView: class {
    state = EditorState.create()
    constructor() {
      views.push(this)
    }
    setState(state: EditorState) {
      this.state = state
    }
    dispatch(spec: TransactionSpec) {
      this.state = this.state.update(spec).state
    }
    focus() {}
  },
}))
vi.mock('./codemirror', async () => ({ lineWrap: new (await import('@codemirror/state')).Compartment(), noteExtensions: () => [] }))
vi.mock('./preview', () => ({}))
vi.mock('./api', () => ({ api }))
vi.mock('./store', () => {
  const useStore = createStore(() => store)
  return {
    useStore,
    editorHooks: {},
    onFsEvent: () => () => {},
    patchTab: (id: number, patch: object) =>
      useStore.setState({ tabs: useStore.getState().tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }),
    showError: vi.fn<(error: unknown) => void>(),
  }
})

const { NoteEditor } = await import('./editor')
const { useStore } = (await import('./store')) as unknown as { useStore: StoreApi<typeof store> }

let editor: InstanceType<typeof NoteEditor>

beforeEach(async () => {
  useStore.setState(store, true)
  views.length = 0
  api.read.mockResolvedValue('hello')
  api.write.mockReset()
  editor = new NoteEditor({} as HTMLElement)
  await vi.waitFor(() => {
    if (views[0]!.state.doc.toString() !== 'hello') throw new Error('The note is not loaded yet')
  })
  views[0]!.dispatch({ changes: { from: 5, insert: '!' } }) // an unsaved edit
})

test('a save while a write is under way waits for it, and writes again if it failed', async () => {
  let fail!: (error: Error) => void
  api.write.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject))).mockResolvedValueOnce(undefined)
  const autosave = editor.save()
  await vi.waitFor(() => expect(api.write).toHaveBeenCalledTimes(1))
  const flush = editor.save() // closing the tab
  fail(new Error('Disk full'))
  expect(await autosave).toBe(false)
  expect(await flush).toBe(true)
  expect(api.write).toHaveBeenCalledTimes(2)
})

test('a save while a write is under way reports the edits unsaved if both fail', async () => {
  api.write.mockRejectedValue(new Error('Disk full'))
  const autosave = editor.save()
  expect(await editor.save()).toBe(false)
  expect(await autosave).toBe(false)
  expect(useStore.getState().tabs[0]!.dirty).toBe(true)
})
