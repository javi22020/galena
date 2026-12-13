import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { upgradeWebSocket, type HttpBindings } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { WSContext } from 'hono/ws'
import { serial } from '../shared/serial'
import type {
  AppState,
  ContextRef,
  NewEntryType,
  GitAction,
  GitResolution,
  GitStatus,
  ServerEvent,
} from '../shared/types'
import { createFolder, listFolders } from './folders'
import { imageHeaders, imageType, MAX_IMAGE_SIZE, saveImage } from './images'
import { listAgents } from './registry'
import { Shortcuts } from './shortcuts'
import { MAX_AUDIO_SIZE, Transcription } from './transcription'
import { configDir, errorMessage, expandHome, hasCode, HttpError, isRecord, readJsonOr, writeJson } from './util'
import { Workspace } from './workspace'

export interface GalenaOptions {
  /** Vault to open at startup; without it the app shows the home screen. */
  vault?: string
  /** Folder with the built SPA. Omitted in development, where Vite serves it. */
  clientDir?: string
}

type Env = { Bindings: HttpBindings }

export interface Galena {
  app: Hono<Env>
  close(): Promise<void>
}

const RECENTS_FILE = path.join(configDir, 'recents.json')
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
// Far above any note anyone writes, yet the most one request can make the server hold in memory.
const MAX_JSON_SIZE = 32 * 1024 * 1024
// These take their body as it is, with limits of their own.
const RAW_BODY_ROUTES = new Set(['/api/image', '/api/transcribe'])

export async function createGalena(options: GalenaOptions): Promise<Galena> {
  const sockets = new Set<WSContext>()
  const broadcast = (event: ServerEvent) => {
    const data = JSON.stringify(event)
    for (const socket of sockets) {
      // A socket that is closing, or that fails, must not keep the others from the event.
      if (socket.readyState !== 1) continue
      try {
        socket.send(data)
      } catch {
        sockets.delete(socket)
      }
    }
  }

  let opened: { id: string; workspace: Workspace } | null = null
  const current = (c: Context): Workspace => {
    if (!opened) throw new HttpError(409, 'No vault is open')
    // Images and WebSockets carry the id in their URL. Check at the point of use,
    // since the vault can change before the request arrives or while its body is read.
    const id = c.req.header('x-galena-vault') ?? c.req.query('vault')
    if (id !== opened.id) throw new HttpError(409, 'The open vault has changed. Copy any unsaved edits before reloading.')
    return opened.workspace
  }
  const exclusively = serial()
  const recentsExclusively = serial()
  const closeWorkspace = async () => {
    const old = opened
    opened = null
    for (const socket of sockets) socket.close()
    sockets.clear()
    await old?.workspace.close()
  }
  // The list is a convenience: an unreadable file starts it over instead of
  // keeping every vault from opening.
  const readRecents = async () => {
    const recents = await readJsonOr<unknown>(RECENTS_FILE, [])
    return Array.isArray(recents) ? recents.filter((r): r is string => typeof r === 'string') : []
  }
  // The old workspace goes first: it may be the same vault, and the new one
  // must find there what the old one saved while closing. If the new one does
  // not open, none is: the user stays where vaults are chosen and tries again.
  const openVault = (dir: string) =>
    exclusively(async () => {
      await closeWorkspace()
      const id = randomUUID()
      const workspace = await Workspace.open(dir, (event) => {
        if (opened?.id === id) broadcast(event)
      })
      opened = { id, workspace }
      const { root } = workspace.vault
      // The vault is open by now: a list that cannot be kept does not undo that.
      await recentsExclusively(async () => {
        const recents = await readRecents()
        await writeJson(RECENTS_FILE, [root, ...recents.filter((r) => r !== root)].slice(0, 10))
      }).catch((error) => console.error('Could not save the recent vaults:', error))
      return { id }
    })
  if (options.vault) await openVault(options.vault)

  const app = new Hono<Env>()

  app.onError((error, c) => {
    // The browser gave up (a discarded dictation): there is no one to answer.
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status)
    if (hasCode(error, 'ENOENT')) return c.json({ error: 'Not found' }, 404)
    console.error(error)
    return c.json({ error: errorMessage(error) }, 500)
  })

  // Other sites may not embed an answer, or tell from it what is in the vault.
  // Only `frame-ancestors`: a fuller policy could break the app. First of all,
  // so that it also covers what the guard below refuses and what fails.
  app.use(async (c, next) => {
    await next()
    const { headers } = c.res
    headers.set('cross-origin-resource-policy', 'same-origin')
    headers.set('x-frame-options', 'DENY')
    if (!headers.has('content-security-policy')) headers.set('content-security-policy', "frame-ancestors 'none'")
  })

  // The server is only meant for this machine's browser, and it has no login.
  // Requiring a loopback Host defeats DNS rebinding. Browsers send Origin on
  // every request that can change something, and on WebSocket handshakes, so
  // demanding a same-origin one stops other sites from using the API. Only
  // plain reads may come without it, as other sites cannot see their
  // responses; a WebSocket handshake is a GET too, but its socket could be read.
  app.use(async function guard(c, next) {
    const host = (c.req.header('host') ?? '').toLowerCase()
    if (!LOOPBACK.has(host.replace(/:\d+$/, ''))) throw new HttpError(403, 'Forbidden host')
    const origin = c.req.header('origin')
    const read = (c.req.method === 'GET' || c.req.method === 'HEAD') && !c.req.header('upgrade')
    if (origin ? origin !== `http://${host}` : !read) throw new HttpError(403, 'Forbidden origin')
    await next()
  })

  app.use('/api/*', (c, next) => {
    if (RAW_BODY_ROUTES.has(c.req.path)) return next()
    return bodyLimit({
      maxSize: MAX_JSON_SIZE,
      onError: () => {
        throw new HttpError(413, `Requests can be ${MAX_JSON_SIZE / 1024 / 1024} MB at most`)
      },
    })(c, next)
  })

  app.get(
    '/api/ws',
    upgradeWebSocket((c) => {
      const workspace = current(c)
      return {
        onOpen: (_event, socket) => {
          if (opened?.workspace === workspace) sockets.add(socket)
          else socket.close()
        },
        onClose: (_event, socket) => void sockets.delete(socket),
      }
    }),
  )

  // Vault

  app.get('/api/state', async (c) => {
    const vault = opened && { id: opened.id, path: opened.workspace.vault.root, name: opened.workspace.vault.name }
    const state: AppState = { vault, recents: await readRecents() }
    return c.json(state)
  })

  app.post('/api/vault', async (c) => {
    const body = await jsonBody(c)
    return c.json(await openVault(expandHome(text(body.path, 'path'))))
  })

  // A new vault is a new, empty folder, opened right away.
  app.post('/api/vault/new', async (c) => {
    const body = await jsonBody(c)
    const folder = await createFolder(text(body.parent, 'parent'), text(body.name, 'name'))
    return c.json(await openVault(folder))
  })

  // Only the entry in the list goes: the folder and its notes stay where they are.
  app.delete('/api/recents', async (c) => {
    const gone = text(c.req.query('path'), 'path')
    await recentsExclusively(async () => {
      const recents = await readRecents()
      await writeJson(
        RECENTS_FILE,
        recents.filter((r) => r !== gone),
      )
    })
    return c.json({})
  })

  // Any folder on this machine can become a vault, so the picker may list them all.
  app.get('/api/folders', async (c) => c.json(await listFolders(c.req.query('path'))))

  // Files

  app.get('/api/tree', async (c) => c.json(await current(c).vault.list()))

  app.get('/api/file', async (c) => {
    return c.json({ content: await current(c).vault.read(text(c.req.query('path'), 'path')) })
  })

  app.put('/api/file', async (c) => {
    const body = await jsonBody(c)
    await current(c).vault.write(text(body.path, 'path'), text(body.content, 'content', true))
    return c.json({})
  })

  app.post('/api/file', async (c) => {
    const body = await jsonBody(c)
    const type: NewEntryType = body.type === 'dir' ? 'dir' : 'file'
    await current(c).vault.create(text(body.path, 'path'), type)
    return c.json({})
  })

  app.post('/api/move', async (c) => {
    const body = await jsonBody(c)
    await current(c).vault.move(text(body.from, 'from'), text(body.to, 'to'))
    return c.json({})
  })

  app.delete('/api/file', async (c) => {
    await current(c).vault.remove(text(c.req.query('path'), 'path'))
    return c.json({})
  })

  // Images

  app.get('/api/image', async (c) => {
    const rel = text(c.req.query('path'), 'path')
    const headers = imageHeaders(rel)
    return new Response(await current(c).vault.readBytes(rel), { headers })
  })

  // The image is the body, as it is; the server picks where it goes and answers with its path.
  app.post(
    '/api/image',
    bodyLimit({
      maxSize: MAX_IMAGE_SIZE,
      onError: () => {
        throw new HttpError(413, `Images can be ${MAX_IMAGE_SIZE / 1024 / 1024} MB at most`)
      },
    }),
    async (c) => {
      const name = c.req.query('name') ?? ''
      // Before the image is read: a body that will be refused need not be held.
      if (!imageType(name)) throw new HttpError(415, 'Only PNG, JPEG, GIF, WEBP and SVG images can be added')
      const bytes = new Uint8Array(await c.req.arrayBuffer())
      return c.json({ path: await saveImage(current(c).vault, name, bytes) })
    },
  )

  // Index

  app.get('/api/backlinks', (c) => {
    return c.json(current(c).index.backlinks(text(c.req.query('path'), 'path')))
  })

  app.get('/api/graph', (c) => c.json(current(c).index.graph()))

  app.get('/api/search', (c) => {
    const { index } = current(c)
    const query = c.req.query('q') ?? ''
    return c.json(c.req.query('kind') === 'text' ? index.searchText(query) : index.searchNames(query))
  })

  // Settings and agents

  app.get('/api/settings', (c) => c.json(current(c).settings))
  app.put('/api/settings', async (c) => c.json(await current(c).saveSettings(await jsonBody(c))))
  // Dictation. The key goes in and is never sent back; the audio is the body, as it is.

  const transcription = new Transcription()
  app.get('/api/transcription', async (c) => c.json(await transcription.state()))
  app.put('/api/transcription', async (c) => {
    const body = await jsonBody(c)
    const change: { key?: string | null; model?: string | null } = {}
    if (body.key === null || typeof body.key === 'string') change.key = body.key
    if (body.model === null || typeof body.model === 'string') change.model = body.model
    return c.json(await transcription.update(change))
  })
  app.get('/api/transcription/models', async (c) => c.json(await transcription.models()))
  app.post(
    '/api/transcribe',
    bodyLimit({
      maxSize: MAX_AUDIO_SIZE,
      onError: () => {
        throw new HttpError(413, `Recordings can be ${MAX_AUDIO_SIZE / 1024 / 1024} MB at most`)
      },
    }),
    async (c) => {
      const audio = new Uint8Array(await c.req.arrayBuffer())
      const type = c.req.header('content-type') ?? ''
      return c.json({ text: await transcription.transcribe(audio, type, c.req.raw.signal) })
    },
  )

  // Keyboard shortcuts the user changed; they hold for every vault.
  const shortcuts = new Shortcuts()
  app.get('/api/shortcuts', async (c) => c.json(await shortcuts.get()))
  app.put('/api/shortcuts', async (c) => c.json(await shortcuts.set(await jsonBody(c))))

  app.get('/api/agents', async (c) => c.json(await listAgents()))

  // Git

  app.get('/api/git/diff', async (c) => {
    return c.json(await current(c).git.diff(text(c.req.query('path'), 'path')))
  })

  app.get('/api/git/image', async (c) => {
    const side = c.req.query('side') === 'before' ? 'before' : 'after'
    const rel = text(c.req.query('path'), 'path')
    const headers = imageHeaders(rel)
    return new Response(await current(c).git.raw(rel, side), { headers })
  })

  app.get('/api/git/conflict', async (c) => {
    return c.json(await current(c).git.conflict(text(c.req.query('path'), 'path')))
  })

  // Every action answers with the status it leaves.
  app.post('/api/git/:action', async (c) => {
    const { git } = current(c)
    const body = await jsonBody(c)
    const message = typeof body.message === 'string' ? body.message : ''
    const actions: Record<GitAction, () => Promise<GitStatus>> = {
      // Not a GET: looking again can write `.git/info/exclude`, and it tells
      // every open tab what it finds.
      refresh: () => git.refresh(),
      init: () => git.init(),
      remote: () => git.addRemote(text(body.url, 'url').trim()),
      untrack: () => git.untrackGalena(),
      commit: () => git.commit(message),
      sync: () => git.sync(message),
      fetch: () => git.fetch(),
      pull: () => git.pull(),
      push: () => git.push(),
      discard: () => git.discard(Array.isArray(body.paths) ? body.paths.map(String) : []),
      resolve: () => git.resolveConflict(text(body.path, 'path'), resolution(body)),
      abort: () => git.abortMerge(),
      finish: () => git.finishMerge(),
    }
    const name = c.req.param('action')
    // Not `actions[name]` alone: that also finds what every object inherits.
    if (!Object.hasOwn(actions, name)) throw new HttpError(404, 'Not found')
    return c.json(await actions[name as GitAction]())
  })

  // Agent sessions

  app.get('/api/sessions', (c) => c.json(current(c).sessions.list()))

  // A new chat is the agent's draft: an existing one is reused, never duplicated.
  app.post('/api/sessions', async (c) => {
    const body = await jsonBody(c)
    return c.json(current(c).sessions.draft(text(body.agentId, 'agentId')).meta)
  })

  app.get('/api/sessions/:id', (c) => c.json(current(c).sessions.get(c.req.param('id')).detail()))

  app.delete('/api/sessions/:id', async (c) => {
    await current(c).sessions.delete(c.req.param('id'))
    return c.json({})
  })

  app.post('/api/sessions/:id/start', async (c) => {
    try {
      await current(c).sessions.get(c.req.param('id')).start()
    } catch (error) {
      // A sign-in request is shown in the chat; it is not a failure to start.
      if (!(error instanceof HttpError && error.status === 401)) throw error
    }
    return c.json({})
  })

  app.post('/api/sessions/:id/config', async (c) => {
    const body = await jsonBody(c)
    const value: unknown = body.value
    if (typeof value !== 'string' && typeof value !== 'boolean') throw new HttpError(400, 'Missing "value"')
    await current(c).sessions.get(c.req.param('id')).setConfig(text(body.configId, 'configId'), value)
    return c.json({})
  })

  app.post('/api/sessions/:id/prompt', async (c) => {
    const body = await jsonBody(c)
    const activeNote = body.activeNote === undefined ? undefined : text(body.activeNote, 'activeNote')
    await current(c)
      .sessions.get(c.req.param('id'))
      .prompt(text(body.text, 'text'), contextRefs(body.context), activeNote)
    return c.json({})
  })

  app.post('/api/sessions/:id/cancel', async (c) => {
    await current(c).sessions.get(c.req.param('id')).cancel()
    return c.json({})
  })

  app.post('/api/sessions/:id/permission', async (c) => {
    const body = await jsonBody(c)
    const optionId = typeof body.optionId === 'string' ? body.optionId : null
    current(c).sessions.get(c.req.param('id')).answerPermission(text(body.requestId, 'requestId'), optionId)
    return c.json({})
  })

  app.post('/api/sessions/:id/authenticate', async (c) => {
    const body = await jsonBody(c)
    await current(c).sessions.get(c.req.param('id')).authenticate(text(body.methodId, 'methodId'))
    return c.json({})
  })

  app.all('/api/*', () => {
    throw new HttpError(404, 'Not found')
  })

  if (options.clientDir) app.use(serveStatic({ root: options.clientDir }))

  return {
    app,
    async close() {
      await exclusively(closeWorkspace)
    },
  }
}

/** The attachments of a prompt, checked one by one; paths are checked against the vault later. */
function contextRefs(value: unknown): ContextRef[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new HttpError(400, '"context" must be a list')
  return value.map((item: unknown): ContextRef => {
    const { path, selection, lines } = (item ?? {}) as Record<string, unknown>
    const ref: ContextRef = { path: text(path, 'context path') }
    if (selection !== undefined) ref.selection = text(selection, 'context selection')
    if (lines !== undefined) {
      const { from, to } = (lines ?? {}) as Record<string, unknown>
      if (!Number.isInteger(from) || !Number.isInteger(to) || (from as number) < 1 || (to as number) < (from as number)) {
        throw new HttpError(400, 'Bad context lines')
      }
      ref.lines = { from: from as number, to: to as number }
    }
    return ref
  })
}

/** The JSON object a request carries. Anything else is the caller's mistake. */
async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    throw new HttpError(400, 'The request is not valid JSON')
  }
  if (!isRecord(body)) throw new HttpError(400, 'The request must be a JSON object')
  return body
}

/** Validates a string taken from a request. */
function text(value: unknown, name: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value)) {
    throw new HttpError(400, `Missing "${name}"`)
  }
  return value
}

function resolution(body: { content?: unknown; side?: unknown }): GitResolution {
  if (typeof body.content === 'string') return { content: body.content }
  if (body.side === 'local' || body.side === 'incoming' || body.side === 'disk') return { side: body.side }
  throw new HttpError(400, 'Missing "content" or "side"')
}
