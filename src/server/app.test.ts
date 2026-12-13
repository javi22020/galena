import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createAdaptorServer } from '@hono/node-server'
import { afterAll, expect, test, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { Galena } from './app'

// Opening a vault adds it to the recent ones, kept in the user's config
// folder; this points that elsewhere before anything reads where it is.
const scratch = await mkdtemp(path.join(tmpdir(), 'galena-app-'))
vi.stubEnv('XDG_CONFIG_HOME', path.join(scratch, 'config'))
const { createGalena } = await import('./app')
const { Workspace } = await import('./workspace')

// No vault is open, so a request that gets past the guard is answered with 409
// before anything is read or written; one the guard stops, with 403.
const PASSED = 409
const REFUSED = 403

const { app } = await createGalena({})

afterAll(() => rm(scratch, { recursive: true, force: true }))

async function status(method: string, headers: Record<string, string>): Promise<number> {
  const body = method === 'GET' ? undefined : '{}'
  const response = await app.request('/api/file', { method, headers, body })
  return response.status
}

test('requests are taken only when addressed to this machine', async () => {
  expect(await status('GET', { host: '127.0.0.1:5173' })).toBe(PASSED)
  expect(await status('GET', { host: 'localhost:5173' })).toBe(PASSED)
  expect(await status('GET', { host: '[::1]:5173' })).toBe(PASSED)
  expect(await status('GET', { host: 'localhost' })).toBe(PASSED)
  // A name that another site points at this machine (DNS rebinding).
  expect(await status('GET', { host: 'evil.example:5173' })).toBe(REFUSED)
  expect(await status('GET', { host: 'localhost.evil.example' })).toBe(REFUSED)
  expect(await status('GET', {})).toBe(REFUSED)
})

test('a request that changes something must come from the app itself', async () => {
  const host = '127.0.0.1:5173'
  for (const method of ['POST', 'PUT', 'DELETE']) {
    expect(await status(method, { host, origin: `http://${host}` }), method).toBe(PASSED)
    expect(await status(method, { host }), `${method} without origin`).toBe(REFUSED)
    expect(await status(method, { host, origin: 'https://evil.example' }), `${method} from elsewhere`).toBe(REFUSED)
  }
})

test('another site on this machine is another origin', async () => {
  const host = '127.0.0.1:5173'
  expect(await status('POST', { host, origin: 'http://127.0.0.1:8080' })).toBe(REFUSED)
  expect(await status('POST', { host, origin: 'http://localhost:5173' })).toBe(REFUSED)
  expect(await status('POST', { host, origin: 'null' })).toBe(REFUSED)
})

test('a read needs no origin, but one that has it must be the app', async () => {
  const host = '127.0.0.1:5173'
  expect(await status('GET', { host, origin: `http://${host}` })).toBe(PASSED)
  expect(await status('GET', { host, origin: 'https://evil.example' })).toBe(REFUSED)
})

test('a WebSocket is opened only by the app, since its messages can be read by whoever opens it', async () => {
  const host = '127.0.0.1:5173'
  const upgrade = { host, upgrade: 'websocket', connection: 'Upgrade' }
  expect(await status('GET', upgrade)).toBe(REFUSED)
  expect(await status('GET', { ...upgrade, origin: 'https://evil.example' })).toBe(REFUSED)
  expect(await status('GET', { ...upgrade, origin: `http://${host}` })).toBe(PASSED)
})

test('the host may be written in any case', async () => {
  expect(await status('GET', { host: 'LocalHost:5173' })).toBe(PASSED)
  expect(await status('POST', { host: 'LOCALHOST:5173', origin: 'http://localhost:5173' })).toBe(PASSED)
})

test('every answer, a refusal included, forbids being embedded in another site', async () => {
  for (const headers of [{ host: 'evil.example' }, { host: '127.0.0.1:5173' }]) {
    const response = await app.request('/api/file', { headers })
    expect(response.headers.get('cross-origin-resource-policy'), headers.host).toBe('same-origin')
    expect(response.headers.get('x-frame-options'), headers.host).toBe('DENY')
    expect(response.headers.get('content-security-policy'), headers.host).toBe("frame-ancestors 'none'")
  }
})

const host = '127.0.0.1:5173'
const sameOrigin = { host, origin: `http://${host}`, 'content-type': 'application/json' }

async function open(galena: Galena, dir: string): Promise<Response> {
  return galena.app.request('/api/vault', { method: 'POST', headers: sameOrigin, body: JSON.stringify({ path: dir }) })
}

/** Runs `run` on a Galena with a new, empty vault open, and closes it. */
async function withVault(
  name: string,
  run: (galena: Galena, headers: Record<string, string>) => Promise<void>,
): Promise<void> {
  const root = path.join(scratch, name)
  await mkdir(root)
  const galena = await createGalena({ vault: root })
  try {
    const state = await (await galena.app.request('/api/state', { headers: { host } })).json()
    await run(galena, { ...sameOrigin, 'x-galena-vault': state.vault.id })
  } finally {
    await galena.close()
  }
}

test('a switch while a save is arriving cannot redirect the save', async () => {
  await withVault('before', async (galena, headers) => {
    const second = path.join(scratch, 'after')
    await mkdir(second)
    await writeFile(path.join(second, 'note.md'), 'another note')
    const body = JSON.stringify({ path: 'note.md', content: 'old window' })
    let send!: () => void
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        send = () => {
          controller.enqueue(new TextEncoder().encode(body))
          controller.close()
        }
      },
    })
    const saving = galena.app.request('/api/file', {
      method: 'PUT',
      headers,
      body: stream,
      duplex: 'half',
    } as RequestInit)
    expect((await open(galena, second)).status).toBe(200)
    send()
    expect((await saving).status).toBe(409)
    expect(await readFile(path.join(second, 'note.md'), 'utf8')).toBe('another note')
  })
})

test('reopening the same folder invalidates the previous opening and requires a vault id', async () => {
  await withVault('reopened', async (galena, headers) => {
    const body = JSON.stringify({ path: 'note.md', content: 'from an old tab' })
    const save = (headers: Record<string, string>) => galena.app.request('/api/file', { method: 'PUT', headers, body })
    expect((await save(sameOrigin)).status).toBe(409)
    expect((await save(headers)).status).toBe(200)
    const reopened = await open(galena, path.join(scratch, 'reopened'))
    const { id } = await reopened.json()
    expect(id).toBeTruthy()
    expect(id).not.toBe(headers['x-galena-vault'])
    expect((await save(headers)).status).toBe(409)
    expect((await save({ ...sameOrigin, 'x-galena-vault': id })).status).toBe(200)
  })
})

test('switching vaults closes old WebSockets and refuses their old URLs', async () => {
  await withVault('sockets', async (galena, headers) => {
    const server = createAdaptorServer({
      fetch: galena.app.fetch,
      websocket: { server: new WebSocketServer({ noServer: true }) },
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
      const host = `127.0.0.1:${address.port}`
      const connect = () => new WebSocket(`ws://${host}/api/ws?vault=${headers['x-galena-vault']}`, { origin: `http://${host}` })
      const socket = connect()
      await once(socket, 'open')
      const closed = once(socket, 'close')
      expect((await open(galena, path.join(scratch, 'sockets'))).status).toBe(200)
      await closed
      await expect(once(connect(), 'open')).rejects.toThrow(/409/)
    } finally {
      server.close()
    }
  })
})

test('a window editing one vault cannot change another, even after reconnecting', async () => {
  await withVault('original', async (galena) => {
    const first = path.join(scratch, 'original')
    const second = path.join(scratch, 'another')
    await mkdir(second)
    await writeFile(path.join(second, 'note.md'), 'another note')

    // The first window uses the normal client. A separate request switches vaults.
    vi.stubGlobal('window', { addEventListener: () => {}, setTimeout })
    vi.stubGlobal('matchMedia', () => ({ addEventListener: () => {} }))
    vi.stubGlobal('localStorage', { getItem: () => null })
    vi.stubGlobal('location', { host })
    vi.stubGlobal('WebSocket', class { close() {} })
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      headers.set('host', host)
      headers.set('origin', sameOrigin.origin)
      return galena.app.request(url, { ...init, headers })
    })
    const { api } = await import('../client/api')
    const agents = vi.spyOn(api, 'agents').mockResolvedValue([])
    try {
      const { sync, openNote, activeTab, openVault, useStore } = await import('../client/store')
      await sync()
      await api.write('note.md', 'original note')
      openNote('note.md')
      const text = await api.read('note.md')
      const image = api.imageUrl('image.png')
      await writeFile(path.join(first, 'image.png'), 'original')
      expect((await galena.app.request(image, { headers: { host } })).status).toBe(200)
      expect((await open(galena, second)).status).toBe(200)
      expect((await galena.app.request(image, { headers: { host } })).status).toBe(409)
      await expect(api.write('note.md', text + ' edited')).rejects.toMatchObject({ status: 409 })
      await sync()
      expect(useStore.getState().vault?.path).toBe(first)
      expect(activeTab()?.path).toBe('note.md')
      await expect(api.write('note.md', text + ' edited')).rejects.toMatchObject({ status: 409 })
      await expect(api.move('note.md', 'moved.md')).rejects.toMatchObject({ status: 409 })
      await expect(api.remove('note.md')).rejects.toMatchObject({ status: 409 })
      await expect(api.create('new.md', 'file')).rejects.toMatchObject({ status: 409 })
      await expect(api.read('note.md')).rejects.toMatchObject({ status: 409 })
      expect(await readFile(path.join(first, 'note.md'), 'utf8')).toBe('original note')
      expect(await readFile(path.join(second, 'note.md'), 'utf8')).toBe('another note')

      await openVault(second)
      await api.write('note.md', 'a new edit')
      expect(await readFile(path.join(second, 'note.md'), 'utf8')).toBe('a new edit')
    } finally {
      agents.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})

test('a body that is not a JSON object is refused as a bad request', async () => {
  await withVault('bodies', async (galena, headers) => {
    const put = (body: string) => galena.app.request('/api/file', { method: 'PUT', headers, body })
    expect((await put('{"path": "a.md"')).status).toBe(400)
    expect((await put('')).status).toBe(400)
    expect((await put('null')).status).toBe(400)
    expect((await put('[]')).status).toBe(400)
    expect((await put('"text"')).status).toBe(400)
    expect((await put(JSON.stringify({ path: 'a.md', content: 'hi' }))).status).toBe(200)
  })
})

test('a JSON body has a size limit, and a note below it goes through', async () => {
  await withVault('limit', async (galena, headers) => {
    const put = (content: string) =>
      galena.app.request('/api/file', { method: 'PUT', headers, body: JSON.stringify({ path: 'a.md', content }) })
    expect((await put('x'.repeat(5 * 1024 * 1024))).status).toBe(200)
    expect((await put('x'.repeat(33 * 1024 * 1024))).status).toBe(413)
  })
})

test('the accent colour is kept only as #rrggbb, in lowercase, since it ends up in the CSS', async () => {
  await withVault('accent', async (galena, headers) => {
    const save = async (accent: unknown) => {
      const body = JSON.stringify({ accent })
      const response = await galena.app.request('/api/settings', { method: 'PUT', headers, body })
      return ((await response.json()) as { accent: unknown }).accent
    }
    expect(await save('#AABBCC')).toBe('#aabbcc')
    expect(await save('red;}')).toBeNull()
    expect(await save('#abc')).toBeNull()
    expect(await save(0x2563eb)).toBeNull()
    expect(await save(null)).toBeNull()
  })
})

test('an image of a kind that is not accepted is refused before its bytes are read', async () => {
  await withVault('images', async (galena, headers) => {
    const request = new Request(`http://${host}/api/image?name=notes.txt`, {
      method: 'POST',
      headers,
      body: 'text',
    })
    const arrayBuffer = vi.spyOn(Request.prototype, 'arrayBuffer')
    expect((await galena.app.request(request)).status).toBe(415)
    expect(arrayBuffer).not.toHaveBeenCalled()
    arrayBuffer.mockRestore()
  })
})

test('vaults opened at the same time are opened one after another, each closing the one before', async () => {
  const dirs = await Promise.all(['one', 'two', 'three'].map(async (name) => {
    const dir = path.join(scratch, name)
    await mkdir(dir)
    return dir
  }))
  const galena = await createGalena({})
  const opened = vi.spyOn(Workspace, 'open')
  const closed = vi.spyOn(Workspace.prototype, 'close')
  try {
    const answers = await Promise.all([dirs[0], dirs[1], dirs[2], dirs[0]].map((dir) => open(galena, dir!)))
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200])
    expect(opened).toHaveBeenCalledTimes(4)
    expect(closed).toHaveBeenCalledTimes(3)
    // Never two open at once: each was closed before the next one started opening.
    for (const [index, order] of closed.mock.invocationCallOrder.entries()) {
      expect(order).toBeLessThan(opened.mock.invocationCallOrder[index + 1]!)
    }
    const state = await (await galena.app.request('/api/state', { headers: { host } })).json()
    expect(state.vault.path).toContain('one')
    const recents: string[] = state.recents
    expect(new Set(recents).size).toBe(recents.length)
    expect(recents.slice(0, 3).map((r) => path.basename(r))).toEqual(['one', 'three', 'two'])
  } finally {
    await galena.close()
    expect(closed).toHaveBeenCalledTimes(4)
    opened.mockRestore()
    closed.mockRestore()
  }
})

test('an unreadable list of recent vaults starts over instead of keeping vaults from opening', async () => {
  const dir = path.join(scratch, 'after-corrupt')
  await mkdir(dir)
  await mkdir(path.join(scratch, 'config', 'galena'), { recursive: true })
  await writeFile(path.join(scratch, 'config', 'galena', 'recents.json'), '{ not json')
  const galena = await createGalena({})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect((await open(galena, dir)).status).toBe(200)
    const state = await (await galena.app.request('/api/state', { headers: { host } })).json()
    expect(state.recents).toEqual([dir])
  } finally {
    await galena.close()
    error.mockRestore()
  }
})

test('a vault opens even when the list of recent vaults cannot be saved', async () => {
  const dir = path.join(scratch, 'recents-unwritable')
  const recents = path.join(scratch, 'config', 'galena', 'recents.json')
  await mkdir(dir)
  await rm(recents, { force: true })
  await mkdir(path.join(recents, 'in-the-way'), { recursive: true }) // a folder cannot be written over
  const galena = await createGalena({})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect((await open(galena, dir)).status).toBe(200)
    const state = await (await galena.app.request('/api/state', { headers: { host } })).json()
    expect(state.vault.path).toBe(dir)
  } finally {
    await galena.close()
    error.mockRestore()
    await rm(recents, { recursive: true })
  }
})

test('when a vault cannot be opened, none is left open and the error is the one reported', async () => {
  const good = path.join(scratch, 'was-open')
  const bad = path.join(scratch, 'broken')
  await mkdir(good)
  await mkdir(path.join(bad, '.galena'), { recursive: true })
  await writeFile(path.join(bad, '.galena', 'config.json'), '{ not json')
  const galena = await createGalena({ vault: good })
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const answer = await open(galena, bad)
    expect(answer.status).toBe(500)
    expect((await answer.json()).error).toContain('config.json')
    const state = await (await galena.app.request('/api/state', { headers: { host } })).json()
    expect(state.vault).toBeNull()
    // The one that was open can be opened again.
    expect((await open(galena, good)).status).toBe(200)
  } finally {
    await galena.close()
    error.mockRestore()
  }
})

test('a body over the limit sent without a length is refused too, not failed', async () => {
  await withVault('chunked', async (galena, headers) => {
    const chunk = new Uint8Array(1024 * 1024).fill(120)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 40) controller.enqueue(chunk)
        else controller.close()
      },
    })
    const response = await galena.app.request('/api/file', {
      method: 'PUT',
      headers,
      body,
      duplex: 'half',
    } as RequestInit)
    expect(response.status).toBe(413)
  })
})
