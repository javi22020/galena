import { EditorState, type TransactionSpec } from '@codemirror/state'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

// Keep the real editor state and tab store. The view forwards edits without needing a DOM.
const { views, api, updates } = vi.hoisted(() => ({
  views: [] as { state: EditorState; dispatch: (spec: TransactionSpec) => void }[],
  api: {
    read: vi.fn<(path: string) => Promise<string>>(),
    write: vi.fn<(path: string, text: string) => Promise<void>>(),
    state: async () => ({ vault: null, recents: [] }),
  },
  updates: {} as { notify: (update: { docChanged: boolean }) => void },
}))
vi.mock('@codemirror/view', async (original) => {
  const { EditorView } = await original<typeof import('@codemirror/view')>()
  return {
    EditorView: class {
      static editable = EditorView.editable
      state = EditorState.create()
      constructor() {
        views.push(this)
      }
      setState(state: EditorState) {
        this.state = state
      }
      dispatch(spec: TransactionSpec) {
        const transaction = this.state.update(spec)
        this.state = transaction.state
        updates.notify({ docChanged: transaction.docChanged })
      }
      focus() {}
      destroy() {}
    },
  }
})
vi.mock('./codemirror', async () => ({
  lineWrap: new (await import('@codemirror/state')).Compartment(),
  noteExtensions: (notify: typeof updates.notify) => {
    updates.notify = notify
    return []
  },
}))
vi.mock('./preview', () => ({}))
vi.mock('./api', () => ({ api }))
vi.mock('sonner', () => ({ toast: { error: vi.fn<() => void>() } }))

vi.stubGlobal('window', { addEventListener: () => {}, setTimeout: (run: () => void, ms: number) => setTimeout(run, ms) })
vi.stubGlobal('matchMedia', () => ({ addEventListener: () => {} }))
vi.stubGlobal('localStorage', { getItem: () => null })
const { NoteEditor } = await import('./editor')
const { activeTab, closeTab, goHome, openNote, patchTab, sync, useStore } = await import('./store')

let editor: InstanceType<typeof NoteEditor>
let id: number

beforeEach(async () => {
  useStore.setState({ phase: 'workspace', tabs: [], active: null })
  views.length = 0
  api.read.mockReset().mockResolvedValue('hello')
  api.write.mockReset().mockResolvedValue(undefined)
  editor = new NoteEditor({} as HTMLElement)
  openNote('note.md')
  id = activeTab()!.id
  await vi.waitFor(() => {
    if (views[0]!.state.doc.toString() !== 'hello') throw new Error('The note is not loaded yet')
  })
  views[0]!.dispatch({ changes: { from: 5, insert: '!' } })
})

afterEach(() => {
  useStore.setState({ tabs: [], active: null })
  editor.destroy()
  vi.useRealTimers()
})

test('while another note loads the old text cannot take edits that would be lost', async () => {
  openNote('other.md')
  expect(views[0]!.state.readOnly).toBe(true)
  await vi.waitFor(() => expect(views[0]!.state.readOnly).toBe(false))
  expect(api.write).toHaveBeenCalledWith('note.md', 'hello!')
})

test('closing a background tab with a conflict keeps the local text', async () => {
  patchTab(id, { conflict: true })
  openNote('other.md')
  await closeTab(id)
  expect(useStore.getState().tabs).toContainEqual(expect.objectContaining({ id, dirty: true, conflict: true }))
  openNote('note.md')
  expect(views[0]!.state.doc.toString()).toBe('hello!')
  expect(api.write).not.toHaveBeenCalled()
})

test('closing a background tab does not cancel the active note’s autosave', async () => {
  openNote('other.md')
  await vi.waitFor(() => expect(views[0]!.state.doc.toString()).toBe('hello'))
  vi.useFakeTimers()
  views[0]!.dispatch({ changes: { from: 5, insert: ' again' } })
  await closeTab(id)
  expect(activeTab()?.dirty).toBe(true)
  await vi.advanceTimersByTimeAsync(800)
  expect(api.write).toHaveBeenLastCalledWith('other.md', 'hello again')
  expect(activeTab()?.dirty).toBe(false)
})

test('closing a background tab waits for its save and keeps the tab on failure', async () => {
  api.write.mockRejectedValue(new Error('Disk full'))
  openNote('other.md')
  await closeTab(id)
  expect(activeTab()?.path).toBe('other.md')
  expect(useStore.getState().tabs).toContainEqual(expect.objectContaining({ id, dirty: true }))
  api.write.mockResolvedValue(undefined)
  await closeTab(id)
  expect(api.write).toHaveBeenLastCalledWith('note.md', 'hello!')
  expect(useStore.getState().tabs.map((tab) => tab.path)).toEqual(['other.md'])
})

test('edits made during a close survive the first save', async () => {
  let finish!: () => void
  api.write.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
  const closing = closeTab(id)
  await vi.waitFor(() => expect(api.write).toHaveBeenCalledWith('note.md', 'hello!'))
  views[0]!.dispatch({ changes: { from: 6, insert: ' more' } })
  finish()
  await closing
  expect(activeTab()).toMatchObject({ id, dirty: true })
  await closeTab(id)
  expect(api.write).toHaveBeenLastCalledWith('note.md', 'hello! more')
  expect(activeTab()).toBeUndefined()
})

test('a reconnect with no vault cannot send a draft back to the home screen', async () => {
  await sync()
  expect(useStore.getState().phase).toBe('workspace')
  expect(activeTab()?.dirty).toBe(true)
  expect(views[0]!.state.doc.toString()).toBe('hello!')
})

test('going home keeps a background draft with a conflict until it is saved', async () => {
  patchTab(id, { conflict: true })
  openNote('other.md')
  await goHome()
  expect(useStore.getState().phase).toBe('workspace')
  expect(api.write).not.toHaveBeenCalled()
  openNote('note.md')
  expect(views[0]!.state.doc.toString()).toBe('hello!')
  await editor.resolveConflict(id, 'mine')
  await goHome()
  expect(api.write).toHaveBeenCalledWith('note.md', 'hello!')
  expect(useStore.getState().phase).toBe('home')
})

test('going home retries a failed background save and only leaves once all notes are saved', async () => {
  api.write.mockRejectedValue(new Error('Disk full'))
  openNote('other.md')
  await goHome()
  expect(useStore.getState().phase).toBe('workspace')
  api.write.mockResolvedValue(undefined)
  views[0]!.dispatch({ changes: { from: 5, insert: ' again' } })
  await goHome()
  expect(api.write.mock.calls.slice(-2)).toEqual([['note.md', 'hello!'], ['other.md', 'hello again']])
  expect(useStore.getState().phase).toBe('home')
})

test('going home checks for edits made while the save was in flight', async () => {
  let finish!: () => void
  api.write.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
  const leaving = goHome()
  await vi.waitFor(() => expect(api.write).toHaveBeenCalledWith('note.md', 'hello!'))
  views[0]!.dispatch({ changes: { from: 6, insert: ' more' } })
  finish()
  await leaving
  expect(useStore.getState().phase).toBe('workspace')
  expect(activeTab()?.dirty).toBe(true)
  await goHome()
  expect(api.write).toHaveBeenLastCalledWith('note.md', 'hello! more')
  expect(useStore.getState().phase).toBe('home')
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
