import { toast } from 'sonner'
import { create } from 'zustand'
import { parentOf, resolveLink } from '../shared/links'
import { applyEvent } from '../shared/transcript'
import {
  defaultSettings,
  type AgentInfo,
  type AppState,
  type ChatState,
  type ContextRef,
  type Entry,
  type GitAction,
  type GitFile,
  type GitStatus,
  type NewEntryType,
  type ServerEvent,
  type SessionMeta,
  type Settings,
  type TranscriptionState,
} from '../shared/types'
import { api, ApiError, type GitBody } from './api'
import { AGENT_OVERLAY, EXPLORER_OVERLAY, PANEL_SHARE, type Side } from './lib/layout'
import {
  chatStep,
  lastWins,
  missedEvents,
  moveTabs,
  movedTabs,
  parseServerEvent,
  pathAfterMove,
  untitledPath,
} from './store-logic'

/** Where the window layout is kept. */
const LAYOUT_KEY = 'galena.layout'

export interface Layout {
  left: number
  right: number
  showLeft: boolean
  showRight: boolean
}

const defaultLayout: Layout = { left: 264, right: 384, showLeft: true, showRight: true }

/** An open note. The id stays the same when the note is renamed or moved. */
export interface Tab {
  id: number
  path: string
  /** Has edits that are not on disk yet. */
  dirty: boolean
  /** Changed on disk while it had unsaved edits. */
  conflict: boolean
}

/** Something attached to the message being written. `mention` is the `@label` that keeps it there. */
export type AttachedRef = ContextRef & { mention?: string }

export type FsEvent = Extract<ServerEvent, { type: 'fs' }>
type ChatMessage = Extract<ServerEvent, { type: 'chat' }>

interface State {
  phase: 'loading' | 'home' | 'workspace'
  vault: AppState['vault']
  recents: string[]
  entries: Entry[]
  /** Bumped whenever the vault changes on disk, to refresh derived views. */
  fsTick: number
  settings: Settings
  /** Agents published in the ACP registry. */
  agents: AgentInfo[]
  /** Voice dictation; null until loaded. */
  transcription: TranscriptionState | null
  /** The vault's repository; null until the server has looked at it. */
  git: GitStatus | null
  /** A Git action is running. */
  gitBusy: boolean
  /** The changed file whose diff or conflict is on screen. */
  gitFile: string | null
  /** The image the explorer is showing. */
  imageFile: string | null

  tabs: Tab[]
  active: number | null
  /** A line the editor should scroll to once the tab is shown. */
  reveal: { id: number; line: number } | null

  sessions: SessionMeta[]
  /** Agent used for the next new chat. */
  agentId: string
  /** The session shown in the agent panel, often the agent's draft; null when there is none. */
  chatId: string | null
  /** Transcript of `chatId`; null while it loads. */
  chat: (ChatState & { seq: number }) | null
  /** Attachments of the message being written. */
  attached: readonly AttachedRef[]
  /** Side panel widths and whether each is open beside the editor. */
  layout: Layout
  /** The side panel laid over the editor, on windows too narrow for it to fit beside. */
  drawer: Drawer | null
  /** Bumped to move the focus to the message box. */
  composerFocus: number

  modal: ModalName | null
}

export type Drawer = 'explorer' | 'agent'

export type ModalName = 'palette' | 'graph' | 'settings' | 'folders' | 'new-vault' | 'diff' | 'conflict' | 'image'

const emptyChat = { seq: 0, items: [], permissions: [] }

const emptyVault = {
  entries: [],
  git: null,
  gitBusy: false,
  gitFile: null,
  imageFile: null,
  tabs: [],
  active: null,
  reveal: null,
  sessions: [],
  chatId: null,
  chat: emptyChat,
  attached: [],
  drawer: null,
  modal: null,
} satisfies Partial<State>

export const useStore = create<State>(() => ({
  phase: 'loading',
  vault: null,
  recents: [],
  fsTick: 0,
  settings: defaultSettings,
  agents: [],
  transcription: null,
  agentId: '',
  layout: readLayout(),
  composerFocus: 0,
  ...emptyVault,
}))

const { getState: get, setState: set } = useStore

const noEditor = { flush: async () => true, insert: () => false }

/** Lets the store reach the editor, which lives outside React state. */
export const editorHooks: {
  /** Saves a tab, by default the note on screen. False if the save failed or a conflict is open. */
  flush: (id?: number) => Promise<boolean>
  /** Puts text at the cursor of the note on screen; says whether there was one to put it in. */
  insert: (text: string) => boolean
} = { ...noEditor }

/** Detaches the editor from the store, unless another one has taken its place. */
export function releaseEditor(hooks: Partial<typeof editorHooks>): void {
  if (editorHooks.flush === hooks.flush) editorHooks.flush = noEditor.flush
  if (editorHooks.insert === hooks.insert) editorHooks.insert = noEditor.insert
}

/** Lets the dictation reach the agent's message box, whose text lives in its component. */
export const composerHooks: {
  /** Whether the message box has the focus and takes text. */
  hasFocus: () => boolean
  /** Puts text at the message box's cursor; says whether the box was there, on screen, to take it. */
  insert: (text: string) => boolean
} = { hasFocus: () => false, insert: () => false }

const fsListeners = new Set<(event: FsEvent) => void>()

/** Subscribes to file changes in the vault; returns the unsubscribe function. */
export function onFsEvent(listener: (event: FsEvent) => void): () => void {
  fsListeners.add(listener)
  return () => fsListeners.delete(listener)
}

export function showError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  // The same message twice shows once.
  toast.error(message, { id: message })
}

export function setModal(modal: State['modal']): void {
  set({ modal })
}

export function showImage(path: string): void {
  set({ imageFile: path, modal: 'image' })
}

// Startup and connection

let syncTimer: number | undefined

/** Tries again later, replacing any retry already waiting. */
function syncLater(ms: number): void {
  clearTimeout(syncTimer)
  syncTimer = window.setTimeout(() => void sync(), ms)
}

/**
 * Loads everything from the server; also used to recover after a reconnect.
 * A call while another is running waits for it, and asks for one more pass
 * afterwards, so what changed in between is not missed.
 */
export const sync = lastWins<void>(load)

async function load(): Promise<void> {
  // Tabs opened while everything loads are not checked against what was loaded before them.
  const tabsBefore = new Set(get().tabs.map((tab) => tab.id))
  try {
    const state = await api.state()
    if (!state.vault) return enterHome(state)
    // Listening before loading, so that nothing that happens meanwhile is missed.
    if (!connect(state.vault.id)) return
    // The chat on screen is stale from here on; its live events wait for its new snapshot.
    set({ chat: null })
    const [entries, settings, sessions, transcription] = await Promise.all([
      api.tree(),
      api.settings(),
      api.sessions(),
      api.transcription(),
    ])
    if (api.vaultId !== state.vault.id) return
    const agentId = get().agentId in settings.agents ? get().agentId : firstAgent(settings)
    savedSettings = settings
    set({
      phase: 'workspace',
      ...state,
      entries,
      settings,
      sessions,
      transcription,
      agentId,
      fsTick: get().fsTick + 1,
    })
    refreshGit()
    // Open notes may have changed while the connection was down.
    const notes = new Set(entries.map((entry) => entry.path))
    for (const event of missedEvents(get().tabs, notes, tabsBefore)) for (const listener of fsListeners) listener(event)
  } catch {
    syncLater(2000) // the server is unreachable; keep trying
    return
  }
  api.agents().then((agents) => set({ agents }), showError)
  // Back to the chat on screen, unless the server no longer has it (a restart drops drafts).
  const { chatId, sessions } = get()
  if (chatId && sessions.some((s) => s.id === chatId)) void selectChat(chatId)
  else void newChat()
}

let socket: WebSocket | undefined

/** A reconnect must never bind open tabs to a vault chosen by another window. */
function connect(id: string): boolean {
  if (api.vaultId && api.vaultId !== id) {
    showError(new Error('The open vault has changed. Copy any unsaved edits before reloading.'))
    return false
  }
  api.vaultId = id
  if (socket) return true
  const connection = new WebSocket(`ws://${location.host}/api/ws?vault=${id}`)
  socket = connection
  connection.onmessage = (message) => {
    if (socket !== connection) return
    const event = parseServerEvent(message.data)
    if (event) onServerEvent(event)
  }
  connection.onclose = () => {
    if (socket !== connection) return
    socket = undefined
    syncLater(1000)
  }
  return true
}

let treeTimer: number | undefined

function onServerEvent(event: ServerEvent): void {
  switch (event.type) {
    case 'fs':
      for (const listener of fsListeners) listener(event)
      // A burst of file events (a git checkout, say) refreshes the tree once.
      clearTimeout(treeTimer)
      treeTimer = window.setTimeout(() => {
        api.tree().then((entries) => set({ entries, fsTick: get().fsTick + 1 }), showError)
      }, 80)
      break
    case 'git':
      set({ git: event.status })
      break
    case 'session': {
      const others = get().sessions.filter((s) => s.id !== event.meta.id)
      set({ sessions: [event.meta, ...others].sort((a, b) => b.updatedAt - a.updatedAt) })
      break
    }
    case 'session-deleted':
      set({ sessions: get().sessions.filter((s) => s.id !== event.id) })
      if (get().chatId === event.id) void newChat()
      break
    case 'chat':
      onChatMessage(event)
  }
}

// Vault and files

/** Leaving the workspace destroys the editor, including the drafts in background tabs. */
export async function goHome(): Promise<void> {
  for (const tab of get().tabs) {
    if (!(await editorHooks.flush(tab.id))) {
      // Write failures already show their error.
      if (tab.conflict) showError(new Error(`Resolve the conflict in ${tab.path} before leaving this vault.`))
      return
    }
  }
  enterHome()
}

function enterHome(state?: AppState): void {
  // Edits can arrive while a save is in flight, or the server can restart without a vault.
  const pending = get().tabs.find((tab) => tab.dirty)
  if (pending) return showError(new Error(`${pending.path} still has unsaved edits.`))
  set({ phase: 'home', ...state })
}

export async function openVault(path: string): Promise<void> {
  await switchVault(() => api.openVault(path))
}

/** Makes a new folder inside `parent` and opens it as a vault. */
export async function createVault(parent: string, name: string): Promise<void> {
  await switchVault(() => api.createVault(parent, name))
}

async function switchVault(open: () => Promise<{ id: string }>): Promise<void> {
  try {
    const { id } = await open()
    api.vaultId = id
  } catch (error) {
    // The vault that was open may have been closed on the way: if so, nothing
    // is left to go back to, and the user stays where vaults are chosen.
    const state = await api.state().catch(() => null)
    if (state && !state.vault) set({ ...emptyVault, ...state })
    throw error
  }
  clearTimeout(syncTimer)
  clearTimeout(treeTimer)
  socket?.close()
  socket = undefined
  set({ ...emptyVault, vault: null })
  await sync()
}

/** Takes a vault off the list of recent ones; its folder is left alone. */
export async function forgetVault(path: string): Promise<void> {
  await api.forgetVault(path)
  set({ recents: get().recents.filter((r) => r !== path) })
}

let nextTabId = 1

export function openNote(path: string, line?: number): void {
  let tab = get().tabs.find((t) => t.path === path)
  if (!tab) {
    tab = { id: nextTabId++, path, dirty: false, conflict: false }
    set({ tabs: [...get().tabs, tab] })
  }
  set({
    active: tab.id,
    reveal: line === undefined ? null : { id: tab.id, line },
    // The note is what the user wants to see next, not the explorer laid over it.
    ...(get().drawer === 'explorer' && { drawer: null }),
  })
}

export async function closeTab(id: number): Promise<void> {
  // Even a background tab may still be saving, or waiting for a conflict to be resolved.
  const saved = await editorHooks.flush(id)
  const { tabs, active } = get()
  const index = tabs.findIndex((t) => t.id === id)
  if (index < 0) return
  const tab = tabs[index]!
  // Another edit may have arrived while the previous version was being written.
  if (!saved || tab.dirty) {
    if (tab.conflict) showError(new Error('This note has a conflict to resolve before it can be closed.'))
    else if (saved) showError(new Error('This note still has unsaved edits.'))
    return
  }
  const rest = tabs.filter((t) => t.id !== id)
  const neighbour = rest[Math.min(index, rest.length - 1)]
  set({ tabs: rest, active: active === id ? (neighbour?.id ?? null) : active })
}

/** Opens the note a wikilink points to, creating it if it does not exist yet. */
export async function followLink(target: string): Promise<void> {
  const notes = get().entries.filter((e) => e.type === 'file').map((e) => e.path)
  const path = resolveLink(target, notes)
  if (path) openNote(path)
  else await createEntry(`${target.replace(/\.md$/i, '')}.md`, 'file').catch(showError)
}

/** The tab on screen, if any. */
export function activeTab(): Tab | undefined {
  const { tabs, active } = get()
  return tabs.find((tab) => tab.id === active)
}

export function patchTab(id: number, patch: Partial<Tab>): void {
  set({ tabs: get().tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)) })
}

export async function createEntry(path: string, type: NewEntryType): Promise<void> {
  await api.create(path, type)
  if (type === 'file') openNote(path)
}

const MAX_NAME_TRIES = 20

/** Creates an empty note at the vault root and opens it. */
export async function newNote(): Promise<void> {
  const taken = new Set(get().entries.map((entry) => entry.path))
  for (let attempt = 1; ; attempt++) {
    const path = untitledPath(taken)
    try {
      return await createEntry(path, 'file')
    } catch (error) {
      // `entries` lags behind the disk: a name that looked free may just have been taken.
      const nameTaken = error instanceof ApiError && error.status === 409 && error.message.startsWith('Already exists')
      if (!nameTaken || attempt >= MAX_NAME_TRIES) throw error
      taken.add(path)
    }
  }
}

/** Renames or moves a note or folder, keeping its open tabs. */
export async function movePath(from: string, to: string): Promise<void> {
  if (from === to) return
  // Pending edits must reach the old path before it moves.
  if (!(await editorHooks.flush())) {
    const shown = activeTab()
    if (shown && pathAfterMove(shown.path, from, to) !== shown.path) {
      throw new Error('The open note has unsaved changes that could not be saved, so it was not moved.')
    }
  }
  const moved = movedTabs(get().tabs, from, to)
  set({ tabs: moveTabs(get().tabs, from, to) })
  try {
    await api.move(from, to)
  } catch (error) {
    // Only the tabs this move changed go back: one that was already at `to`
    // stays there, and so does what happened to the others meanwhile.
    set({ tabs: moveTabs(get().tabs, to, from, moved) })
    throw error
  }
}

export async function removePath(path: string): Promise<void> {
  await api.remove(path)
}

/** What the server last gave, to go back to when a save fails. */
let savedSettings = defaultSettings

// One request at a time, so they reach the server in order and it ends on the latest value.
const sendSettings = lastWins<Settings>(async (settings, isLatest) => {
  try {
    const confirmed = await api.saveSettings(settings)
    savedSettings = confirmed
    // Of several saves in a row (a slider drag), the last one decides what is shown.
    if (isLatest()) set({ settings: confirmed })
  } catch (error) {
    showError(error)
    if (isLatest()) set({ settings: savedSettings })
  }
})

export async function saveSettings(settings: Settings): Promise<void> {
  set({ settings }) // optimistic; the server answers with the normalised version
  await sendSettings(settings)
  if (!(get().agentId in get().settings.agents)) {
    set({ agentId: firstAgent(get().settings) })
    // A chat from history stays on screen; an empty one follows the agent.
    const chat = get().sessions.find((s) => s.id === get().chatId)
    if (!chat || chat.draft) void newChat()
  }
}

function firstAgent(settings: Settings): string {
  return Object.keys(settings.agents)[0] ?? ''
}

// Git

/** Asks the server to look at the repository again. */
export function refreshGit(): void {
  // Quietly: this runs unasked, and a failure leaves the last known status.
  api.gitRun('refresh').then(
    (git) => set({ git }),
    () => {},
  )
}

// The server watches the repository, but file events do not arrive everywhere
// (network drives) and say nothing of what a terminal did meanwhile to files
// Galena does not show. Coming back to the window is a good moment to check.
window.addEventListener('focus', () => {
  if (get().phase === 'workspace') refreshGit()
})

/** Runs a Git action; false if it failed, in which case the error is on screen. */
export async function runGit<A extends GitAction>(action: A, ...body: GitBody<A>): Promise<boolean> {
  if (get().gitBusy) return false
  set({ gitBusy: true })
  try {
    // What is being typed must be on disk before it is committed or merged over.
    await editorHooks.flush()
    set({ git: await api.gitRun(action, ...body) })
    return true
  } catch (error) {
    showError(error)
    return false
  } finally {
    set({ gitBusy: false })
  }
}

/** Shows what happened to a changed file: its diff, or the conflict to resolve. */
export function showGitFile(file: GitFile): void {
  set({ gitFile: file.path, modal: file.status === 'conflict' ? 'conflict' : 'diff' })
}

/**
 * The note in the tree that Git named, if it is one: a changed file may be
 * anything, hidden folders included, and only the tree's notes can be opened.
 * Git may spell a path with other Unicode code points than the file system
 * does (macOS decomposes accents), so the tree's spelling is the one returned.
 */
export function gitNote(path: string, entries = get().entries): string | undefined {
  const wanted = path.normalize('NFC')
  return entries.find((entry) => entry.type === 'file' && entry.path.normalize('NFC') === wanted)?.path
}

/** Opens a note that Git named. */
export function openGitFile(path: string): void {
  const note = gitNote(path)
  if (note) openNote(note)
}

// Agent chat

/** Live events for a session whose snapshot is still loading. */
let buffered: ChatMessage[] = []

/** Counts the chats asked for, so that only the last one may change the screen. */
let chatLoad = 0

export async function selectChat(id: string): Promise<void> {
  const load = ++chatLoad
  buffered = []
  set({ chatId: id, chat: null })
  try {
    const detail = await api.session(id)
    // Choosing A, then B, then A again must not let the first answer in,
    // and neither must a chat that was left without choosing another.
    if (load !== chatLoad || get().chatId !== id) return
    set({ chat: detail })
    buffered.splice(0).forEach(onChatMessage)
  } catch (error) {
    showError(error)
    if (load === chatLoad) set({ chatId: null, chat: emptyChat })
  }
}

/** Shows the empty chat of the selected agent and starts the agent, so it is ready to type to. */
export function newChat(): Promise<void> {
  const { agentId } = get()
  // Two passes asking at once make one draft, not two.
  if (drafting?.agentId === agentId) return drafting.done
  const done = draftChat().finally(() => {
    if (drafting?.done === done) drafting = undefined
  })
  drafting = { agentId, done }
  return done
}

let drafting: { agentId: string; done: Promise<void> } | undefined

async function draftChat(): Promise<void> {
  const { agentId } = get()
  if (!agentId) return set({ chatId: null, chat: emptyChat })
  const meta = await api.draft(agentId).catch(showError)
  if (get().agentId !== agentId) return // another agent was picked meanwhile
  if (!meta) return set({ chatId: null, chat: emptyChat }) // the failure is on screen; no chat to show
  if (!get().sessions.some((s) => s.id === meta.id)) set({ sessions: [meta, ...get().sessions] })
  await selectChat(meta.id)
  if (get().chatId !== meta.id) return // another chat was chosen while this one loaded
  try {
    await api.start(meta.id)
  } catch (error) {
    // The failure also shows in the chat; the toast is for someone still looking at it.
    if (get().chatId === meta.id) showError(error)
  }
}

export function pickAgent(agentId: string): void {
  set({ agentId })
  void newChat()
}

/** Opens the chat's ACP session if it is closed, as when a chat from history is about to be used. */
export function startChat(session: SessionMeta): void {
  if (session.status === 'stopped') void api.start(session.id).catch(showError)
}

// The message being written

const sameRef = (a: ContextRef, b: ContextRef) =>
  a.path === b.path && a.selection === b.selection && a.lines?.from === b.lines?.from

/** Attaches something to the message being written, once. */
export function attach(ref: AttachedRef): void {
  set(({ attached }) => (attached.some((other) => sameRef(other, ref)) ? {} : { attached: [...attached, ref] }))
}

export function setAttached(attached: readonly AttachedRef[]): void {
  set({ attached })
}

/**
 * Attaches text selected in a note, if any, and takes the user to the message
 * box, opening the agent panel when it is closed.
 */
export function addToChat(ref?: AttachedRef): void {
  if (ref) attach(ref)
  set(({ composerFocus }) => ({ ...showAgent(true), composerFocus: composerFocus + 1 }))
}

// Window layout

/** A panel's width as shown beside the editor, between 200 and 720 pixels and within its share. */
const fit = (side: Side, width: number) =>
  Math.min(720, innerWidth * PANEL_SHARE[side], Math.max(200, width))

function readLayout(): Layout {
  try {
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}')
    return {
      left: typeof saved.left === 'number' ? saved.left : defaultLayout.left,
      right: typeof saved.right === 'number' ? saved.right : defaultLayout.right,
      showLeft: typeof saved.showLeft === 'boolean' ? saved.showLeft : defaultLayout.showLeft,
      showRight: typeof saved.showRight === 'boolean' ? saved.showRight : defaultLayout.showRight,
    }
  } catch {
    return defaultLayout
  }
}

function patchLayout(patch: Partial<Layout>): Layout {
  const current = get().layout
  const next = { ...current, ...patch }
  if (
    next.left === current.left &&
    next.right === current.right &&
    next.showLeft === current.showLeft &&
    next.showRight === current.showRight
  ) {
    return current
  }
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(next))
  } catch {
    // Storage is unavailable or full; the layout still changes, it is just not remembered.
  }
  return next
}

/** Resizes a side panel by `dx` pixels from its width on screen. */
export function resizePanel(side: Side, dx: number): void {
  const width = fit(side, fit(side, get().layout[side]) + dx)
  set({ layout: patchLayout({ [side]: width }) })
}

/** Opens or closes the explorer: beside the editor where it fits, over it where it does not. */
export function toggleExplorer(): void {
  const { drawer, layout } = get()
  if (matchMedia(EXPLORER_OVERLAY).matches) set({ drawer: drawer === 'explorer' ? null : 'explorer' })
  else set({ layout: patchLayout({ showLeft: !layout.showLeft }) })
}

/** Opens or closes the agent panel: beside the editor where it fits, over it where it does not. */
export function toggleAgent(): void {
  const { drawer, layout } = get()
  set(showAgent(matchMedia(AGENT_OVERLAY).matches ? drawer !== 'agent' : !layout.showRight))
}

function showAgent(show: boolean): Partial<State> {
  if (!matchMedia(AGENT_OVERLAY).matches) return { layout: patchLayout({ showRight: show }) }
  return { drawer: show ? 'agent' : null }
}

export function setDrawer(drawer: Drawer | null): void {
  set({ drawer })
}

// A panel laid over the editor that now fits beside it stays open there.
matchMedia(EXPLORER_OVERLAY).addEventListener('change', (event) => {
  if (!event.matches && get().drawer === 'explorer') {
    set({ layout: patchLayout({ showLeft: true }), drawer: null })
  }
})
matchMedia(AGENT_OVERLAY).addEventListener('change', (event) => {
  if (!event.matches && get().drawer === 'agent') {
    set({ layout: patchLayout({ showRight: true }), drawer: null })
  }
})

function onChatMessage(message: ChatMessage): void {
  const { chatId, chat } = get()
  if (message.sessionId !== chatId) return
  if (!chat) return void buffered.push(message)
  const step = chatStep(chat.seq, message.seq)
  if (step === 'stale') return
  // Events were missed: what is on screen cannot be trusted, so load it again.
  if (step === 'gap') return void selectChat(message.sessionId)
  set({ chat: { ...applyEvent(chat, message.event), seq: message.seq } })
}

/** Folders that contain the given path, outermost first. */
export function ancestors(path: string): string[] {
  const parent = parentOf(path)
  return parent ? [...ancestors(parent), parent] : []
}
