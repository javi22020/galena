import type {
  AgentInfo,
  AppState,
  ContextRef,
  Entry,
  FolderListing,
  GitAction,
  GitActions,
  GitConflict,
  GitDiff,
  GitStatus,
  Graph,
  LineMatch,
  NewEntryType,
  SessionDetail,
  SessionMeta,
  Settings,
  ShortcutOverrides,
  TranscriptionModel,
  TranscriptionState,
} from '../shared/types'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The message of a failed response: the server's own, else the status line, else the bare code. */
export function errorMessage(data: unknown, response: { status: number; statusText: string }): string {
  const error = typeof data === 'object' && data !== null ? (data as { error?: unknown }).error : undefined
  if (typeof error === 'string' && error) return error
  return response.statusText || `HTTP ${response.status}`
}

/** A file in the body is sent as it is; anything else as JSON. */
async function request<T = void>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const json = body !== undefined && !(body instanceof Blob)
  const headers = new Headers()
  if (json) headers.set('content-type', 'application/json')
  if (api.vaultId) headers.set('x-galena-vault', api.vaultId)
  const response = await fetch(`/api/${path}`, {
    method,
    headers,
    body: json ? JSON.stringify(body) : (body as Blob | undefined),
    signal,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new ApiError(response.status, errorMessage(data, response))
  return data as T
}

const query = (params: Record<string, string>) => new URLSearchParams(params).toString()
const imageQuery = (params: Record<string, string>) => query(api.vaultId ? { ...params, vault: api.vaultId } : params)

/** What follows the action when calling it: its body, for the ones that take one. */
export type GitBody<A extends GitAction> = GitActions[A] extends void ? [] : [body: GitActions[A]]

export const api = {
  /** Bound to this window on startup and when it explicitly opens another vault. */
  vaultId: '',
  state: () => request<AppState>('GET', 'state'),
  openVault: (path: string) => request<{ id: string }>('POST', 'vault', { path }),
  /** Makes the folder `name` inside `parent` and opens it. */
  createVault: (parent: string, name: string) => request<{ id: string }>('POST', 'vault/new', { parent, name }),
  /** Takes a vault off the list of recent ones. */
  forgetVault: (path: string) => request('DELETE', `recents?${query({ path })}`),
  /** Without a path, the home folder. */
  folders: (path?: string) =>
    request<FolderListing>('GET', path === undefined ? 'folders' : `folders?${query({ path })}`),

  tree: () => request<Entry[]>('GET', 'tree'),
  read: (path: string) =>
    request<{ content: string }>('GET', `file?${query({ path })}`).then((file) => file.content),
  write: (path: string, content: string) => request('PUT', 'file', { path, content }),
  create: (path: string, type: NewEntryType) => request('POST', 'file', { path, type }),
  move: (from: string, to: string) => request('POST', 'move', { from, to }),
  remove: (path: string) => request('DELETE', `file?${query({ path })}`),

  /** Where the browser loads an image of the vault from. */
  imageUrl: (path: string) => `/api/image?${imageQuery({ path })}`,
  /** Stores an image in the vault's `assets/` folder; answers with the path it was given. */
  uploadImage: (file: File) =>
    request<{ path: string }>('POST', `image?${query({ name: file.name })}`, file).then((image) => image.path),

  backlinks: (path: string) => request<LineMatch[]>('GET', `backlinks?${query({ path })}`),
  graph: () => request<Graph>('GET', 'graph'),
  searchNames: (q: string) => request<string[]>('GET', `search?${query({ q, kind: 'name' })}`),
  searchText: (q: string) => request<LineMatch[]>('GET', `search?${query({ q, kind: 'text' })}`),

  settings: () => request<Settings>('GET', 'settings'),
  saveSettings: (settings: Settings) => request<Settings>('PUT', 'settings', settings),
  agents: () => request<AgentInfo[]>('GET', 'agents'),

  shortcuts: () => request<ShortcutOverrides>('GET', 'shortcuts'),
  /** All the changes at once: a shortcut left out goes back to its default keys. */
  setShortcuts: (overrides: ShortcutOverrides) => request<ShortcutOverrides>('PUT', 'shortcuts', overrides),

  transcription: () => request<TranscriptionState>('GET', 'transcription'),
  /** A new key is checked before it is stored; null removes the key or unsets the model. */
  setTranscription: (change: { key?: string | null; model?: string | null }) =>
    request<TranscriptionState>('PUT', 'transcription', change),
  transcriptionModels: () => request<TranscriptionModel[]>('GET', 'transcription/models'),
  /**
   * The recording goes as it is, with its media type. Aborting closes the
   * connection, and the server stops waiting on the provider and trying again.
   */
  transcribe: (audio: Blob, signal?: AbortSignal) =>
    request<{ text: string }>('POST', 'transcribe', audio, signal).then((result) => result.text),

  gitDiff: (path: string) => request<GitDiff>('GET', `git/diff?${query({ path })}`),
  /** Where the browser loads a changed image from, as it was in the last commit or as it is now. */
  gitImageUrl: (path: string, side: 'before' | 'after') => `/api/git/image?${imageQuery({ path, side })}`,
  gitConflict: (path: string) => request<GitConflict>('GET', `git/conflict?${query({ path })}`),
  /** Answers with the status the action leaves. */
  gitRun: <A extends GitAction>(action: A, ...[body]: GitBody<A>) =>
    request<GitStatus>('POST', `git/${action}`, body ?? {}),

  sessions: () => request<SessionMeta[]>('GET', 'sessions'),
  /** The agent's empty chat, created if it has none. */
  draft: (agentId: string) => request<SessionMeta>('POST', 'sessions', { agentId }),
  session: (id: string) => request<SessionDetail>('GET', `sessions/${id}`),
  deleteSession: (id: string) => request('DELETE', `sessions/${id}`),
  start: (id: string) => request('POST', `sessions/${id}/start`),
  setConfig: (id: string, configId: string, value: string | boolean) =>
    request('POST', `sessions/${id}/config`, { configId, value }),
  /** `activeNote` is the note on screen, sent as a path only. */
  prompt: (id: string, text: string, context: ContextRef[], activeNote?: string) =>
    request('POST', `sessions/${id}/prompt`, { text, context, activeNote }),
  cancel: (id: string) => request('POST', `sessions/${id}/cancel`),
  answerPermission: (id: string, requestId: string, optionId: string | null) =>
    request('POST', `sessions/${id}/permission`, { requestId, optionId }),
  authenticate: (id: string, methodId: string) =>
    request('POST', `sessions/${id}/authenticate`, { methodId }),
}
