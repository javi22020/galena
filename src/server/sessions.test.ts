import {
  agent,
  RequestError,
  type AgentApp,
  type AgentContext,
  type InitializeResponse,
  type PermissionOption,
  type SessionConfigOption,
  type SessionModeState,
  type SessionUpdate,
} from '@agentclientprotocol/sdk'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { MODES_ID } from '../shared/config'
import type { ServerEvent } from '../shared/types'
import { AgentHost } from './agents'
import { Session, Sessions, type ChatOwner } from './sessions'

const NOTE = lines('one', 'two', 'three', 'four')

function lines(...text: string[]): string {
  return text.join('\n')
}

/**
 * A chat in a workspace that only records what it is told, connected to `host`
 * if given and otherwise to no agent, and stored as `from` says.
 */
function chat(host?: AgentHost, from: Partial<ConstructorParameters<typeof Session>[1]> = {}, file = 'chat.json') {
  const remembered: string[] = []
  const started = { agents: 0 }
  const events: ServerEvent[] = []
  const workspace: ChatOwner['workspace'] = {
    broadcast: (event: ServerEvent) => events.push(event),
    vault: {
      relative: (abs: string) => abs,
      read: async () => NOTE,
      resolve: (rel: string) => rel,
      root: 'vault',
      write: async () => {},
    },
  }
  const stored = { meta: { id: 'chat', agentId: 'agent', title: 'New chat', updatedAt: 0 }, items: [], ...from }
  const owner: ChatOwner = {
    workspace,
    agent: async () => {
      started.agents++
      if (!host) throw new Error('This chat has no agent')
      return host
    },
    remember: (_agentId, configId, value) => void remembered.push(`${configId}=${value}`),
    retryAuth: () => {},
  }
  const session = new Session(owner, stored, file)
  return { session, events, remembered, started }
}

const option = (kind: PermissionOption['kind']): PermissionOption => ({ optionId: kind, name: kind, kind })

const ask = (session: Session, ...kinds: PermissionOption['kind'][]) =>
  session.requestPermission({
    sessionId: 'acp',
    toolCall: { toolCallId: 'tool', title: 'Write a.md' },
    options: kinds.map(option),
  })

const SELECTED = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })
const CANCELLED = { outcome: { outcome: 'cancelled' } }

test('a request waits for the user and is answered with their choice', async () => {
  const { session, events } = chat()
  const answer = ask(session, 'allow_once', 'reject_once')
  const [request] = session.detail().permissions
  expect(request).toMatchObject({ title: 'Write a.md', options: [option('allow_once'), option('reject_once')] })
  // The browser is told, or the user would never see it.
  expect(events).toContainEqual(expect.objectContaining({ type: 'chat', event: { type: 'permission', request } }))

  session.answerPermission(request!.id, 'reject_once')
  expect(await answer).toStrictEqual(SELECTED('reject_once'))
  expect(session.detail().permissions).toStrictEqual([])
})

test('each request waiting is answered on its own, and only once', async () => {
  const { session } = chat()
  const first = ask(session, 'allow_once')
  const second = ask(session, 'allow_once')
  const [one, two] = session.detail().permissions

  session.answerPermission(two!.id, null)
  expect(await second).toStrictEqual(CANCELLED)
  expect(session.detail().permissions).toStrictEqual([one])

  session.answerPermission(one!.id, 'allow_once')
  expect(await first).toStrictEqual(SELECTED('allow_once'))
  const gone = expect.objectContaining({ status: 404 })
  expect(() => session.answerPermission(one!.id, 'allow_once')).toThrow(gone)
  expect(() => session.answerPermission('never-asked', 'allow_once')).toThrow(gone)
})

test('closing the chat cancels the requests still waiting, so the agent is not left hanging', async () => {
  const { session } = chat()
  const answers = [ask(session, 'allow_once'), ask(session, 'allow_once'), ask(session, 'allow_once')]
  await session.close()
  expect(await Promise.all(answers)).toStrictEqual([CANCELLED, CANCELLED, CANCELLED])
})

test('the agent reads a whole note, or the lines it asks for, counted from 1', async () => {
  const { session } = chat()
  const read = async (range: { line?: number | null; limit?: number | null }) =>
    (await session.readFile({ sessionId: 'acp', path: 'a.md', ...range })).content
  // What is left out may come as null, which is how some agents send it.
  expect(await read({ line: null, limit: null })).toBe(NOTE)
  expect(await read({ line: 2, limit: 2 })).toBe(lines('two', 'three'))
  expect(await read({ line: 3 })).toBe(lines('three', 'four'))
  expect(await read({ line: 3, limit: null })).toBe(lines('three', 'four'))
  expect(await read({ limit: 1 })).toBe('one')
  expect(await read({ line: 4, limit: 10 })).toBe('four')
  expect(await read({ line: 9 })).toBe('')
})

/** Galena's own agent host, connected to `fake`, an agent in this process, instead of a process. */
const hostOf = (fake: AgentApp) =>
  AgentHost.open({ connect: (app) => app.connect(fake), exited: new Promise(() => {}), stop() {} }, () => {})

const MODES: SessionModeState = {
  currentModeId: 'ask',
  availableModes: [
    { id: 'ask', name: 'Ask' },
    { id: 'code', name: 'Code' },
  ],
}

/** An agent's own option for the mode, as Claude's adapter offers it next to its session modes. */
const modeOption = (currentValue: string): SessionConfigOption => ({
  type: 'select',
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  currentValue,
  options: MODES.availableModes.map((m) => ({ value: m.id, name: m.name })),
})

interface FakeAgent {
  /** The agent's own options, once `configId` is set to `value`; without them it only offers session modes. */
  options?: (value: string, configId?: string) => SessionConfigOption[]
  /** The agent refuses every mode it is asked to set. */
  refuse?: boolean
  /** The chat was used before, in a session the agent resumes, and in the mode it chose then. */
  resumedIn?: string
}

/**
 * A chat open in an agent that offers `MODES`, with the requests it sent the
 * agent, the options it remembered for the agent's next chats, and a way for
 * the agent to tell it about the session.
 */
async function inAgent({ options, refuse = false, resumedIn }: FakeAgent = {}) {
  const sent: [string, unknown][] = []
  let client: AgentContext | undefined
  const opened = { modes: MODES, configOptions: options?.('ask') }
  const fake = agent()
    .onConnect((connection) => void (client = connection.client))
    .onRequest('initialize', ({ params }) => ({
      protocolVersion: params.protocolVersion,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    }))
    .onRequest('session/new', () => ({ sessionId: 'acp', ...opened }))
    .onRequest('session/resume', () => opened)
    .onRequest('session/set_mode', ({ params }) => {
      sent.push(['session/set_mode', params])
      if (refuse) throw RequestError.invalidParams(undefined, 'No such mode')
      return {}
    })
    .onRequest('session/set_config_option', ({ params }) => {
      sent.push(['session/set_config_option', params])
      return { configOptions: options?.(String(params.value), params.configId) ?? [] }
    })
  const stored = resumedIn
    ? { acpSessionId: 'acp', items: [{ type: 'agent' as const, text: 'Hi' }], chosen: { [MODES_ID]: resumedIn } }
    : {}
  const { session, events, remembered } = chat(await hostOf(fake), stored)
  await session.start()
  const update = (update: SessionUpdate) => client!.notify('session/update', { sessionId: 'acp', update })
  return { session, events, sent, remembered, update }
}

const mode = (session: Session) => session.meta.configOptions?.find((o) => o.category === 'mode')?.currentValue

test('the mode shown follows the mode the agent says it changed to', async () => {
  const { session, events, update } = await inAgent()
  expect(mode(session)).toBe('ask')
  await update({ sessionUpdate: 'current_mode_update', currentModeId: 'code' })
  await vi.waitFor(() => expect(mode(session)).toBe('code'))
  // Shown as an option, not in the transcript.
  expect(events.filter((event) => event.type === 'chat')).toStrictEqual([])
})

test('picking the mode of an agent that only has modes sets it as a mode, for its next chats too', async () => {
  const { session, sent, remembered } = await inAgent()
  await session.setConfig(MODES_ID, 'code')
  expect(sent).toStrictEqual([['session/set_mode', { sessionId: 'acp', modeId: 'code' }]])
  expect(mode(session)).toBe('code')
  expect(remembered).toStrictEqual([`${MODES_ID}=code`])
})

test('a mode the agent refuses fails to be picked and is not shown or kept', async () => {
  const { session, remembered } = await inAgent({ refuse: true })
  await expect(session.setConfig(MODES_ID, 'code')).rejects.toThrow('No such mode')
  expect(mode(session)).toBe('ask')
  expect(remembered).toStrictEqual([])
})

test('a mode the agent moves to on its own is shown, but its next chats start in the one that was picked', async () => {
  const { session, remembered, update } = await inAgent()
  await session.setConfig(MODES_ID, 'code')
  await update({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' })
  await vi.waitFor(() => expect(mode(session)).toBe('ask'))
  expect(remembered).toStrictEqual([`${MODES_ID}=code`])
})

test('an agent with its own option for the mode has it set as an option, not as a mode', async () => {
  const { session, sent } = await inAgent({ options: (value) => [modeOption(value)] })
  await session.setConfig('mode', 'code')
  expect(sent).toStrictEqual([['session/set_config_option', { sessionId: 'acp', configId: 'mode', value: 'code' }]])
  expect(session.meta.configOptions).toStrictEqual([modeOption('code')])
})

test('a resumed chat shows the agent modes again and is put back in the mode it was in', async () => {
  const { session, sent } = await inAgent({ resumedIn: 'code' })
  expect(sent).toStrictEqual([['session/set_mode', { sessionId: 'acp', modeId: 'code' }]])
  expect(mode(session)).toBe('code')
})

test('a mode the agent moves to on its own after the chat is put back is not undone when it reopens', async () => {
  const { session, sent, update } = await inAgent({ resumedIn: 'code' })
  await update({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' })
  await vi.waitFor(() => expect(mode(session)).toBe('ask'))
  session.detach()
  await session.start()
  // Only the set_mode of the first opening: the agent resumes in 'ask', the mode it moved to.
  expect(sent).toStrictEqual([['session/set_mode', { sessionId: 'acp', modeId: 'code' }]])
})

/** The options of an agent with a model and an effort of its own, which change only as it is asked. */
function modelAndEffort(): NonNullable<FakeAgent['options']> {
  const current: Record<string, string> = { model: 'sonnet', effort: 'low' }
  const pick = (id: string, category: string, ...values: string[]): SessionConfigOption => ({
    type: 'select',
    id,
    name: id,
    category,
    currentValue: current[id]!,
    options: values.map((value) => ({ value, name: value })),
  })
  return (value, configId) => {
    if (configId) current[configId] = value
    return [pick('model', 'model', 'sonnet', 'opus'), pick('effort', 'thought_level', 'low', 'high')]
  }
}

const setOption = (configId: string, value: string) => ['session/set_config_option', { sessionId: 'acp', configId, value }]

test('a chat that is open takes on every option remembered for the agent', async () => {
  const { session, sent } = await inAgent({ options: modelAndEffort() })
  session.adopt({ model: 'opus', effort: 'high' })
  await session.start() // runs once the options are taken on
  // The answer to the first still has the old value of the second: that is not the agent changing it.
  expect(sent).toStrictEqual([setOption('model', 'opus'), setOption('effort', 'high')])
})

test('options remembered while another is being picked are still taken on', async () => {
  const { session, sent } = await inAgent({ options: modelAndEffort() })
  const picked = session.setConfig('model', 'opus')
  session.adopt({ effort: 'high' })
  await picked
  await session.start()
  expect(sent).toStrictEqual([setOption('model', 'opus'), setOption('effort', 'high')])
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'galena-sessions-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

/** What was kept on disk for a chat. */
const stored = async () => JSON.parse(await readFile(path.join(dir, 'chat.json'), 'utf8'))

/** An agent that answers `initialize` with `init`, to which a test adds the requests it handles. */
const speaking = (init: Partial<InitializeResponse> = {}) =>
  agent().onRequest('initialize', ({ params }) => ({ protocolVersion: params.protocolVersion, ...init }))

/** A chat used before, whose agent answers as `fake` does, stored in the test's folder. */
const used = async (fake: AgentApp, from: Partial<ConstructorParameters<typeof Session>[1]> = {}) =>
  chat(
    await hostOf(fake),
    { acpSessionId: 'acp', items: [{ type: 'agent', text: 'Hi' }], ...from },
    path.join(dir, 'chat.json'),
  )

test('an agent that speaks another version of the protocol is refused', async () => {
  const fake = agent().onRequest('initialize', () => ({ protocolVersion: 2 }))
  await expect(hostOf(fake)).rejects.toThrow('The agent speaks ACP version 2, but Galena only supports version 1')
})

test('a chat the agent cannot reopen becomes read-only, and nothing new is created for it', async () => {
  const created = vi.fn<() => { sessionId: string }>(() => ({ sessionId: 'other' }))
  const { session, started } = await used(speaking({ agentCapabilities: {} }).onRequest('session/new', created))
  await expect(session.start()).rejects.toMatchObject({ status: 409 })
  expect(session.meta).toMatchObject({
    status: 'stopped',
    unresumable: true,
    error: expect.stringContaining('start a new chat'),
  })
  expect(await stored()).toMatchObject({ meta: { unresumable: true }, acpSessionId: 'acp' })

  // It stays that way: no process is started to try again.
  const agents = started.agents
  await expect(session.prompt('Hello?', [])).rejects.toMatchObject({ status: 409 })
  await expect(session.setConfig('model', 'x')).rejects.toMatchObject({ status: 409 })
  expect(started.agents).toBe(agents)
  expect(created).not.toHaveBeenCalled()
  expect(session.detail().items).toStrictEqual([{ type: 'agent', text: 'Hi' }])
})

test('a chat the agent no longer knows (resource not found) becomes read-only too', async () => {
  const fake = speaking({ agentCapabilities: { sessionCapabilities: { resume: {} } } }).onRequest(
    'session/resume',
    () => {
      throw RequestError.sessionNotFound('acp')
    },
  )
  const { session } = await used(fake)
  await expect(session.start()).rejects.toMatchObject({ status: 409 })
  expect(session.meta).toMatchObject({ status: 'stopped', unresumable: true })
})

test('a chat kept as read-only is still read-only after the vault reopens', async () => {
  const { session, started } = chat(undefined, {
    meta: { id: 'chat', agentId: 'agent', title: 'Old', updatedAt: 0, unresumable: true },
    items: [{ type: 'agent', text: 'Hi' }],
  })
  expect(session.meta).toMatchObject({ unresumable: true, status: 'stopped', error: expect.any(String) })
  await expect(session.start()).rejects.toMatchObject({ status: 409 })
  expect(started.agents).toBe(0)
})

test('any other failure to reopen a chat stays a 502 that can be retried', async () => {
  const fake = speaking({ agentCapabilities: { sessionCapabilities: { resume: {} } } }).onRequest(
    'session/resume',
    () => {
      throw RequestError.internalError(undefined, 'Disk error')
    },
  )
  const { session } = await used(fake)
  await expect(session.start()).rejects.toMatchObject({ status: 502 })
  expect(session.meta.unresumable).toBeUndefined()
  expect(session.meta).toMatchObject({ status: 'stopped', error: expect.stringContaining('Disk error') })
})

test('a request the agent cancels is no longer asked of the user', async () => {
  const { session, events } = chat()
  const abort = new AbortController()
  const answer = session.requestPermission(
    { sessionId: 'acp', toolCall: { toolCallId: 'tool', title: 'Write a.md' }, options: [option('allow_once')] },
    abort.signal,
  )
  const [request] = session.detail().permissions
  abort.abort()
  expect(await answer).toStrictEqual(CANCELLED)
  expect(session.detail().permissions).toStrictEqual([])
  // The browser is told, or the request would stay on screen.
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'chat', event: { type: 'permission-done', requestId: request!.id } }),
  )
  expect(() => session.answerPermission(request!.id, 'allow_once')).toThrow(expect.objectContaining({ status: 404 }))

  const before = events.length
  const late = { sessionId: 'acp', toolCall: { toolCallId: 'x' }, options: [] }
  expect(await session.requestPermission(late, abort.signal)).toStrictEqual(CANCELLED)
  expect(events).toHaveLength(before)
})

test('a line before the first, or a negative limit, does not read backwards', async () => {
  const { session } = chat()
  const read = async (range: { line?: number | null; limit?: number | null }) =>
    (await session.readFile({ sessionId: 'acp', path: 'a.md', ...range })).content
  expect(await read({ line: 0 })).toBe(NOTE)
  expect(await read({ line: -2, limit: 1 })).toBe('one')
  expect(await read({ line: 2, limit: -1 })).toBe('')
})

const SIGN_IN = {
  authMethods: [
    { id: 'term', name: 'Terminal', type: 'terminal' as const },
    { id: 'key', name: 'API key' },
  ],
}

test('sign-in methods that need a terminal are not offered, and are refused if asked for', async () => {
  let signedIn = false
  const fake = speaking(SIGN_IN)
    .onRequest('session/new', () => {
      if (!signedIn) throw RequestError.authRequired()
      return { sessionId: 'acp' }
    })
    .onRequest('authenticate', () => {
      signedIn = true
      return {}
    })
  const { session } = chat(await hostOf(fake))
  await expect(session.start()).rejects.toMatchObject({ status: 401 })
  expect(session.meta).toMatchObject({ status: 'auth', authMethods: [{ id: 'key' }] })

  await expect(session.authenticate('term')).rejects.toMatchObject({ status: 400 })
  expect(signedIn).toBe(false)
  await session.authenticate('key')
  expect(session.meta.status).toBe('ready')
})

/** An agent whose turns last until it is told to cancel them. */
function working() {
  const cancelled = vi.fn<() => void>()
  let finish = () => {}
  const fake = speaking({ agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } })
    .onRequest('session/new', () => ({ sessionId: 'acp' }))
    .onRequest(
      'session/prompt',
      () => new Promise<{ stopReason: 'cancelled' }>((resolve) => (finish = () => resolve({ stopReason: 'cancelled' }))),
    )
    .onNotification('session/cancel', () => {
      cancelled()
      finish()
    })
  return { fake, cancelled }
}

test('closing the vault cancels the turn under way and leaves no idle timer behind', async () => {
  const { fake, cancelled } = working()
  const { session } = chat(await hostOf(fake), {}, path.join(dir, 'chat.json'))
  await session.prompt('Write a note', [])
  const timers = vi.spyOn(globalThis, 'setTimeout')

  await session.close()
  await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce())
  // The turn ends after the chat was closed; that must not start the idle timer again.
  await vi.waitFor(() => expect(session.meta.status).toBe('ready'))
  expect(timers.mock.calls.filter(([, ms]) => ms === 5 * 60_000)).toStrictEqual([])
  expect(await stored()).toMatchObject({ meta: { title: 'Write a note' } })
})

test('a chat that cannot be saved as the vault closes does not keep it from closing', async () => {
  const items = [{ type: 'user' as const, text: 'Hi', context: [] }]
  const { session } = chat(undefined, { items }, dir) // a folder, which a file cannot replace
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  await session.close()
  expect(error).toHaveBeenCalledWith('Could not save session:', expect.any(Error))
})

test('a turn that ends while the vault closes does not leave the idle timer armed', async () => {
  const { fake } = working()
  const { session } = chat(await hostOf(fake), {}, path.join(dir, 'chat.json'))
  await session.prompt('Write a note', [])
  // The turn ends while close() is still waiting for the cancel to be done.
  const cancel = session.cancel.bind(session)
  vi.spyOn(session, 'cancel').mockImplementation(async () => {
    await cancel()
    await vi.waitFor(() => expect(session.meta.status).toBe('ready'))
  })
  await session.close()
  expect((session as unknown as { idle?: unknown }).idle).toBeUndefined()
})

const titled = (title: string) => ({ sessionUpdate: 'session_info_update' as const, title })

test('saves are written in order, so the last change is the one kept', async () => {
  const { session } = chat(undefined, { items: [{ type: 'agent', text: 'Hi' }] }, path.join(dir, 'chat.json'))
  for (let i = 1; i <= 20; i++) session.onUpdate(titled(`Title ${i}`))
  await session.settled()
  expect(await stored()).toMatchObject({ meta: { title: 'Title 20' } })
})

test('a save still waiting when the chat is deleted does not bring its file back', async () => {
  const file = path.join(dir, 'sessions', 'chat.json')
  await mkdir(path.dirname(file))
  const meta = { id: 'chat', agentId: 'agent', title: 'New chat', updatedAt: 0 }
  await writeFile(file, JSON.stringify({ meta, items: [{ type: 'agent', text: 'Hi' }] }))
  const workspace = { vault: { configDir: dir, root: dir }, settings: { agents: {} }, broadcast: () => {} }
  const sessions = new Sessions(workspace as unknown as ConstructorParameters<typeof Sessions>[0])
  await sessions.load()
  const session = sessions.get('chat')
  session.onUpdate(titled('Late'))
  await sessions.delete('chat')
  await session.settled()
  await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

test('a prompt of only whitespace does not leave the chat with an empty title', async () => {
  const fake = speaking()
    .onRequest('session/new', () => ({ sessionId: 'acp' }))
    .onRequest('session/prompt', () => ({ stopReason: 'end_turn' as const }))
  const { session } = chat(await hostOf(fake), {}, path.join(dir, 'chat.json'))
  await session.prompt('  \n ', [{ path: 'a.md' }])
  expect(session.meta).toMatchObject({ title: 'New chat', draft: false })
  // The turn ends by saving the chat.
  await vi.waitFor(async () => expect(await stored()).toMatchObject({ meta: { title: 'New chat' } }))
})

test('an option the user picks is kept with the chat, and so is the title the agent gives it', async () => {
  const options = modelAndEffort()
  let client: AgentContext | undefined
  const fake = speaking({ agentCapabilities: { sessionCapabilities: { resume: {} } } })
    .onConnect((connection) => void (client = connection.client))
    .onRequest('session/resume', () => ({ configOptions: options('sonnet', 'model') }))
    .onRequest('session/set_config_option', ({ params }) => ({
      configOptions: options(String(params.value), params.configId),
    }))
  const { session } = await used(fake)
  await session.start()

  await session.setConfig('model', 'opus')
  await vi.waitFor(async () => expect(await stored()).toMatchObject({ chosen: { model: 'opus' } }))

  await client!.notify('session/update', {
    sessionId: 'acp',
    update: { sessionUpdate: 'session_info_update', title: 'Notes plan' },
  })
  await vi.waitFor(async () => expect(await stored()).toMatchObject({ meta: { title: 'Notes plan' } }))
})

test('an agent is not started for a vault that closed while its command was being looked up', async () => {
  const workspace = {
    vault: { configDir: dir, root: dir },
    settings: { agents: { a: { command: 'galena-no-such-agent' } } },
    broadcast: () => {},
  }
  const sessions = new Sessions(workspace as unknown as ConstructorParameters<typeof Sessions>[0])
  const host = sessions.agent('a')
  const closed = sessions.close()
  // Starting it would fail with "Could not run", not with this.
  await expect(host).rejects.toMatchObject({ status: 409 })
  await closed
})
