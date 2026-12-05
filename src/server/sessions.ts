import { randomUUID } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RequestError,
  type ContentBlock,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionUpdate,
  type WriteTextFileRequest,
} from '@agentclientprotocol/sdk'
import { accepts, MODES_ID, withModes } from '../shared/config'
import { applyEvent } from '../shared/transcript'
import type {
  ChatEvent,
  ChatItem,
  ChatState,
  ContextRef,
  SessionDetail,
  SessionMeta,
} from '../shared/types'
import { AgentHost } from './agents'
import { launchCommand } from './registry'
import { configDir, errorMessage, HttpError, readJson, writeJson } from './util'
import type { Vault } from './vault'
import type { Workspace } from './workspace'

const AUTH_REQUIRED = -32000
/** What an agent answers when it does not know the session it is asked to reopen. */
const RESOURCE_NOT_FOUND = -32002
/** Why a chat that cannot be reopened is read-only. */
const UNRESUMABLE = 'The agent cannot reopen this chat. Its history is kept, but to continue, start a new chat.'
/** An open chat the user has left alone this long has its ACP session closed. */
const IDLE_MS = 5 * 60_000
/** Model, effort and mode the user last picked for each agent, by agent id and config id. */
const DEFAULTS_FILE = path.join(configDir, 'agent-config.json')
/** The categories of option a new chat takes from what the user last picked for the agent. */
const REMEMBERED = new Set(['model', 'thought_level', 'mode'])
/** Writes to `DEFAULTS_FILE`, one after another. */
let savingDefaults = Promise.resolve()

type Values = Record<string, string | boolean>
type Defaults = Record<string, Record<string, string>>

/** What is kept on disk for a session, under `.galena/sessions`. */
interface Stored {
  meta: Pick<SessionMeta, 'id' | 'agentId' | 'title' | 'updatedAt' | 'unresumable'>
  acpSessionId?: string
  /** Option values the chat asked for; see `Session.chosen`. */
  chosen?: Values
  items: ChatItem[]
}

/** What a chat needs from whoever holds it: its agent, and the workspace it runs in. */
export interface ChatOwner {
  readonly workspace: Pick<Workspace, 'broadcast'> & {
    vault: Pick<Vault, 'read' | 'relative' | 'resolve' | 'root' | 'write'>
  }
  agent(agentId: string): Promise<AgentHost>
  remember(agentId: string, configId: string, value: string): void
  retryAuth(host: AgentHost): void
}

/** All chat sessions of a vault, live or from history, and the agent processes they use. */
export class Sessions implements ChatOwner {
  private sessions = new Map<string, Session>()
  /** One process per agent, started on first use and kept until the vault closes. */
  private hosts = new Map<string, Promise<AgentHost>>()
  private defaults: Defaults = {}
  private closed = false
  private dir: string

  constructor(readonly workspace: Workspace) {
    this.dir = path.join(workspace.vault.configDir, 'sessions')
  }

  async load(): Promise<void> {
    const files = await readdir(this.dir).catch(() => [])
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      // One chat that cannot be read must not keep the others from loading.
      const stored = await readJson<Stored | null>(path.join(this.dir, file), null).catch((error) => {
        console.error(`Could not read ${file}:`, errorMessage(error))
        return null
      })
      if (stored?.meta?.id) this.add(stored)
    }
    this.defaults = await readJson<Defaults>(DEFAULTS_FILE, {}).catch((error) => {
      console.error('Could not read agent options:', errorMessage(error))
      return {}
    })
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()]
      .map((session) => session.meta)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): Session {
    const session = this.sessions.get(id)
    if (!session) throw new HttpError(404, 'Session not found')
    return session
  }

  /** The empty chat of an agent, created if it has none, with the agent's remembered options. */
  draft(agentId: string): Session {
    if (this.closed) throw new HttpError(409, 'The vault is closing')
    let session = [...this.sessions.values()].find((s) => s.meta.draft && s.meta.agentId === agentId)
    session ??= this.add({
      meta: { id: randomUUID(), agentId, title: 'New chat', updatedAt: Date.now() },
      items: [],
    })
    session.adopt(this.defaults[agentId] ?? {})
    return session
  }

  async delete(id: string): Promise<void> {
    const session = this.get(id)
    this.sessions.delete(id)
    void session.delete().catch((error) => console.error('Could not end the agent session:', error))
    // A save in flight must land before the file goes, or it would bring it back.
    await session.settled()
    await rm(session.file, { force: true })
    this.workspace.broadcast({ type: 'session-deleted', id })
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.all([...this.sessions.values()].map((session) => session.close()))
    for (const host of this.hosts.values()) void host.then((running) => running.kill(), ignoreFailedStart)
    this.hosts.clear()
  }

  /** The process of an agent, started if it is not running. */
  agent(agentId: string): Promise<AgentHost> {
    if (this.closed) return Promise.reject(new HttpError(409, 'The vault is closing'))
    const running = this.hosts.get(agentId)
    if (running) return running

    const { settings, vault } = this.workspace
    const host = launchCommand(agentId, settings.agents[agentId]?.command).then((launch) => {
      // The vault may have closed while the command was being looked up.
      if (this.closed) throw new HttpError(409, 'The vault is closing')
      return AgentHost.start(launch, vault.root, (exited, reason) => {
        this.forget(agentId, host)
        this.detach(exited, reason)
      })
    })
    this.hosts.set(agentId, host)
    void host.catch(() => this.forget(agentId, host))
    return host
  }

  /** Stops an agent whose launch command changed; its chats reopen in a new process. */
  restart(agentId: string): void {
    const host = this.hosts.get(agentId)
    if (!host) return
    this.hosts.delete(agentId)
    void host.then((running) => {
      this.detach(running)
      running.kill()
    }, ignoreFailedStart)
  }

  /** Retries the chats that were waiting for the sign-in that just succeeded. */
  retryAuth(host: AgentHost): void {
    for (const session of this.sessions.values()) {
      if (session.host !== host || session.meta.status !== 'auth') continue
      // The chat's status shows how it went.
      void session.start().catch(() => {})
    }
  }

  /** Remembers a model, effort or mode choice for the agent's next chats. */
  remember(agentId: string, configId: string, value: string): void {
    // For this vault's next chats at once: what the file holds was read when the vault opened.
    this.defaults[agentId] = { ...this.defaults[agentId], [configId]: value }
    // Every Galena running shares the file, so only this value is written over what it holds.
    savingDefaults = savingDefaults
      .then(async () => {
        const defaults = await readJson<Defaults>(DEFAULTS_FILE, {})
        defaults[agentId] = { ...defaults[agentId], [configId]: value }
        await writeJson(DEFAULTS_FILE, defaults)
      })
      .catch((error) => console.error('Could not save agent options:', error))
  }

  private add(stored: Stored): Session {
    const file = path.join(this.dir, `${stored.meta.id}.json`)
    const session = new Session(this, stored, file)
    this.sessions.set(session.meta.id, session)
    return session
  }

  private forget(agentId: string, host: Promise<AgentHost>): void {
    if (this.hosts.get(agentId) === host) this.hosts.delete(agentId)
  }

  private detach(host: AgentHost, reason?: string): void {
    for (const session of this.sessions.values()) if (session.host === host) session.detach(reason)
  }
}

/** The agent cannot reopen the ACP session of a chat: it has no way to, or it forgot the session. */
class Unresumable extends Error {}

/** A failed start was already reported to whoever was waiting for it. */
function ignoreFailedStart(): void {}

/**
 * One conversation with an agent: an ACP session in the agent's process. The
 * session is opened when the chat is used, closed after a while without use,
 * and resumed when the chat is used again.
 *
 * Opening, closing and changing options run one at a time, in order (see
 * `run`); a turn runs alongside them, as ACP allows changing options and
 * cancelling while the agent works.
 */
export class Session {
  readonly meta: SessionMeta
  /** The agent process this chat last opened its ACP session in. */
  host?: AgentHost
  private chat: ChatState
  private seq = 0
  private acpSessionId?: string
  /** The options the agent last gave, as it gave them. */
  private options?: SessionConfigOption[] | null
  /** The agent's session modes, only used if it has no option for the mode. */
  private modes?: SessionModeState
  /**
   * Option values this chat asked for, by config id: the user's choices and the
   * agent's remembered defaults, as the agent last changed them on its own.
   * They are applied again whenever the ACP session opens, as a resumed session
   * may have lost some (effort, say).
   */
  private chosen: Values
  /** True while `restore` sets the chosen values, one by one. */
  private restoring = false
  /** True while `session/load` replays history we already have. */
  private replaying = false
  private waiting = new Map<string, (optionId: string | null) => void>()
  private queue: Promise<unknown> = Promise.resolve()
  /** Deleted, or its vault closed: nothing of it is published or saved any more. */
  private ended = false
  /** Deleted: a save still waiting for its turn must not bring the file back. */
  private deleted = false
  /** The saves so far, one after another, so an older chat is never written over a newer one. */
  private writing: Promise<void> = Promise.resolve()
  private idle?: NodeJS.Timeout

  constructor(
    private owner: ChatOwner,
    stored: Stored,
    readonly file: string,
  ) {
    this.meta = {
      ...stored.meta,
      status: 'stopped',
      draft: !stored.items.length,
      ...(stored.meta.unresumable && { error: UNRESUMABLE }),
    }
    this.chat = { items: stored.items, permissions: [] }
    this.acpSessionId = stored.acpSessionId
    this.chosen = stored.chosen ?? {}
  }

  private get workspace(): ChatOwner['workspace'] {
    return this.owner.workspace
  }

  /** The agent process, if this chat's ACP session is open in it. */
  private get live(): AgentHost | undefined {
    const { host, acpSessionId } = this
    return host && acpSessionId && host.serves(acpSessionId, this) ? host : undefined
  }

  detail(): SessionDetail {
    return { meta: this.meta, seq: this.seq, ...this.chat }
  }

  /** Makes sure this chat's ACP session is open. */
  start(): Promise<AgentHost> {
    return this.run(async () => this.live ?? (await this.open()))
  }

  /** Starts a turn. Resolves once the agent has the prompt, not when it finishes. */
  async prompt(text: string, context: ContextRef[], activeNote?: string): Promise<void> {
    const host = await this.start()
    if (this.meta.status !== 'ready') throw new HttpError(409, 'The agent is busy')
    const prompt = this.promptBlocks(host, text, context, activeNote)
    // The agent may speak first, so only `draft` tells whether the user has written yet.
    const title = text.trim().slice(0, 80)
    if (this.meta.draft && title) this.meta.title = title
    this.meta.draft = false
    this.meta.updatedAt = Date.now()
    this.emit({ type: 'user', text, context, activeNote })
    this.setStatus('running')
    void this.runTurn(host, prompt)
  }

  async cancel(): Promise<void> {
    const host = this.live
    if (this.meta.status !== 'running' || !host) return
    // ACP requires pending permission requests to be answered as cancelled.
    this.cancelPermissions()
    await host.peer.notify('session/cancel', { sessionId: this.acpSessionId! })
  }

  /** Answers a permission request; `null` cancels it. */
  answerPermission(requestId: string, optionId: string | null): void {
    const resolve = this.waiting.get(requestId)
    if (!resolve) throw new HttpError(404, 'Permission request not found')
    this.waiting.delete(requestId)
    this.emit({ type: 'permission-done', requestId })
    resolve(optionId)
  }

  async authenticate(methodId: string): Promise<void> {
    const host = await this.run(async () => {
      const waiting = this.host
      if (this.meta.status !== 'auth' || !waiting) {
        throw new HttpError(409, 'The agent is not waiting for authentication')
      }
      if (!waiting.authMethods.some((method) => method.id === methodId)) {
        throw new HttpError(400, 'The agent has no such sign-in method that Galena supports')
      }
      await waiting.alive(waiting.peer.request('authenticate', { methodId }))
      return this.open()
    })
    // The sign-in belongs to the process, so it unblocks its other chats too.
    this.owner.retryAuth(host)
  }

  /** Changes an option on the user's behalf. */
  setConfig(configId: string, value: string | boolean): Promise<void> {
    return this.run(async () => {
      // Options stay on screen while the chat is idle; picking one uses the chat again.
      if (!this.live) await this.open()
      const option = this.meta.configOptions?.find((o) => o.id === configId)
      if (!option) throw new HttpError(400, `The agent has no option "${configId}"`)
      if (!accepts(option, value)) throw new HttpError(400, `Invalid value for ${option.name}`)
      await this.apply(configId, value)
      this.chosen[configId] = value
      // Only what the user picks is kept for the agent's next chats, not what the agent changes.
      if (typeof value === 'string' && option.category && REMEMBERED.has(option.category)) {
        this.owner.remember(this.meta.agentId, configId, value)
      }
      this.saveSoon()
      this.armIdle()
    })
  }

  /** Takes on remembered option values, applying them now if the session is open. */
  adopt(values: Record<string, string>): void {
    void this.run(async () => {
      Object.assign(this.chosen, values)
      if (this.live) await this.restore()
    })
  }

  /** The agent process ended: it exited (`reason` says why) or was stopped on purpose. */
  detach(reason?: string): void {
    this.host = undefined
    // A new process may offer other options.
    delete this.meta.configOptions
    // A start under way reports the failure itself. A turn usually does too,
    // but it may have ended first, when the connection closed before the exit.
    if (this.meta.status === 'ready' || this.meta.status === 'auth') this.setStatus('stopped', reason)
    else this.publish()
  }

  /** Ends the chat for good, and its ACP session with it. */
  async delete(): Promise<void> {
    this.ended = true
    this.deleted = true
    clearTimeout(this.idle)
    this.cancelPermissions()
    await this.run(async () => {
      const host = this.live
      if (!host) return
      // Closing a session cancels its turn; agents that cannot close must be told.
      if (this.meta.status === 'running' && !host.capabilities.sessionCapabilities?.close) {
        await host.peer.notify('session/cancel', { sessionId: this.acpSessionId! })
      }
      await host.closeSession(this.acpSessionId!)
    })
  }

  /** Saves the chat as the vault closes; its agent process is killed next. */
  async close(): Promise<void> {
    clearTimeout(this.idle)
    // The agent is told to stop the turn under way, as its process is killed next.
    if (this.meta.status === 'running') await this.cancel().catch(() => {})
    // A turn that ended meanwhile started the timer again.
    clearTimeout(this.idle)
    this.idle = undefined
    this.cancelPermissions()
    // Taken before anything else can change the chat: what happens after is not kept.
    const saved = this.save()
    this.ended = true
    // Not kept, but the vault still closes and its agents are still stopped.
    await saved.catch((error) => console.error('Could not save session:', error))
  }

  onUpdate(update: SessionUpdate): void {
    if (update.sessionUpdate === 'config_option_update') return this.setOptions(update.configOptions)
    if (update.sessionUpdate === 'current_mode_update') {
      if (this.modes) this.setMode(update.currentModeId)
      return
    }
    if (this.replaying) return
    if (update.sessionUpdate === 'session_info_update' && update.title) {
      this.meta.title = update.title
      this.saveSoon()
      this.publish()
    }
    this.emit({ type: 'update', update })
  }

  /** Asks the user what the agent asks, whenever it does: that is up to the mode it is in. */
  async requestPermission(
    params: RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const { toolCall, options } = params
    if (signal?.aborted) return { outcome: { outcome: 'cancelled' } }
    // The request describes the tool call it is about; show it in the transcript.
    this.emit({ type: 'update', update: { ...toolCall, sessionUpdate: 'tool_call_update' } })

    const optionId = await new Promise<string | null>((resolve) => {
      const request = { id: randomUUID(), title: toolCall.title ?? 'Permission required', options }
      this.waiting.set(request.id, resolve)
      this.emit({ type: 'permission', request })
      // The agent withdrew the request ($/cancel_request): there is nothing left to answer.
      signal?.addEventListener('abort', () => this.waiting.has(request.id) && this.answerPermission(request.id, null), {
        once: true,
      })
    })
    return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }
  }

  async readFile(request: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    const { path: abs, line, limit } = request
    const content = await this.workspace.vault.read(this.workspace.vault.relative(abs))
    if (line == null && limit == null) return { content }
    // Lines count from 1; an agent that starts at 0 means the first.
    const start = Math.max(line ?? 1, 1) - 1
    const end = limit == null ? undefined : start + Math.max(limit, 0)
    return { content: content.split('\n').slice(start, end).join('\n') }
  }

  /** Writes a file for the agent, inside the vault only; whether it asks first is up to its mode. */
  async writeFile({ path: abs, content }: WriteTextFileRequest): Promise<void> {
    await this.workspace.vault.write(this.workspace.vault.relative(abs), content)
  }

  /**
   * Runs `operation` once the previous one has settled, so that the operations
   * on a chat never overlap. Each caller gets its own result; a failure does
   * not stop the operations queued after it.
   */
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => {})
    return result
  }

  /** Opens the ACP session in the agent's process, starting the process if needed. */
  private async open(): Promise<AgentHost> {
    // Nothing is started for a chat the agent cannot reopen.
    if (this.meta.unresumable) throw new HttpError(409, UNRESUMABLE)
    this.setStatus('starting')
    let host: AgentHost | undefined
    try {
      host = this.host = await this.owner.agent(this.meta.agentId)
      await this.openSession(host)
      await this.restore()
      // restore() carries on past rejected values, so it does not notice an exit.
      if (!this.live) throw new Error('The agent exited')
      this.setStatus('ready')
      return host
    } catch (error) {
      // The agent was restarted with a new launch command: open in the new process.
      if (host?.killed && !this.ended) return this.open()
      delete this.meta.configOptions
      if (error instanceof Unresumable) {
        this.meta.unresumable = true
        this.setStatus('stopped', UNRESUMABLE)
        await this.save().catch((cause) => console.error('Could not save session:', cause))
        throw new HttpError(409, UNRESUMABLE)
      }
      if (host && error instanceof RequestError && error.code === AUTH_REQUIRED) {
        this.meta.authMethods = host.authMethods
        this.setStatus('auth')
        throw new HttpError(401, 'The agent requires authentication')
      }
      this.setStatus('stopped', errorMessage(error))
      throw new HttpError(502, errorMessage(error))
    }
  }

  /** Creates the ACP session, or reopens the one from an earlier use. */
  private async openSession(host: AgentHost): Promise<void> {
    const base = { cwd: this.workspace.vault.root, mcpServers: [] }
    // An ACP session with no messages cannot be reopened; a new one is created
    // instead, without what the agent said in the old one.
    const sessionId = this.meta.draft ? undefined : this.acpSessionId
    if (!sessionId) {
      if (this.chat.items.length) this.emit({ type: 'clear' })
      await host.createSession(base, this, (response) => {
        this.acpSessionId = response.sessionId
        this.opened(response)
      })
      return
    }

    if (!host.reopenMethod) throw new Unresumable()
    this.replaying = host.reopenMethod === 'session/load'
    try {
      this.opened(await host.reopenSession({ ...base, sessionId }, this))
    } catch (error) {
      if (error instanceof RequestError && error.code === RESOURCE_NOT_FOUND) throw new Unresumable()
      throw error
    } finally {
      this.replaying = false
    }
  }

  /** Takes the modes and options the agent has for the session it just opened. */
  private opened(response: { modes?: SessionModeState | null; configOptions?: SessionConfigOption[] | null }): void {
    this.modes = response.modes ?? undefined
    this.setOptions(response.configOptions)
  }

  /** Sets the chosen values the agent does not have, in the agent's order. */
  private async restore(): Promise<void> {
    // Each option is tried once. The list is read anew every time, since a
    // change may add options (an effort selector for a new model, say).
    const tried = new Set<string>()
    this.restoring = true
    try {
      for (;;) {
        const option = this.meta.configOptions?.find((o) => {
          const value = this.chosen[o.id]
          return !tried.has(o.id) && value !== undefined && value !== o.currentValue && accepts(o, value)
        })
        if (!option) return
        tried.add(option.id)
        await this.apply(option.id, this.chosen[option.id]!).catch((error) => {
          console.error(`Could not restore ${option.name}:`, errorMessage(error))
        })
      }
    } finally {
      this.restoring = false
    }
  }

  /** Sends one option value to the agent and takes the options it answers with. */
  private async apply(configId: string, value: string | boolean): Promise<void> {
    const host = this.live
    if (!host) throw new Error('The agent is not running')
    const sessionId = this.acpSessionId!
    // The option Galena made of the agent's modes is set as a mode.
    if (configId === MODES_ID && typeof value === 'string') {
      await host.request('session/set_mode', { sessionId, modeId: value })
      return this.setMode(value)
    }
    const { configOptions } = await host.request(
      'session/set_config_option',
      typeof value === 'boolean' ? { sessionId, configId, type: 'boolean', value } : { sessionId, configId, value },
    )
    this.setOptions(configOptions)
  }

  /** Takes the agent's session mode, if it has no option for the mode. */
  private setMode(currentModeId: string): void {
    this.modes = { ...this.modes!, currentModeId }
    this.setOptions(this.options)
  }

  /** Takes the agent's full list of options and their current values, with its modes (see `withModes`). */
  private setOptions(options: SessionConfigOption[] | null | undefined): void {
    if (!this.live) return
    this.options = options
    const published = (this.meta.configOptions = withModes(options ?? [], this.modes))
    // Follow changes the agent makes on its own (leaving plan mode, say), so
    // that reopening the chat does not undo them, but not while opening or
    // restoring: the agent then reports values restore() has yet to put back,
    // such as the default a resumed session has for a value it lost.
    if (!this.restoring && (this.meta.status === 'ready' || this.meta.status === 'running')) {
      for (const option of published) {
        if (option.id in this.chosen) this.chosen[option.id] = option.currentValue
      }
    }
    this.publish()
  }

  /**
   * Restarts the idle timer, if the agent can close the session and open it
   * again later. Every status change and option change calls this.
   */
  private armIdle(): void {
    clearTimeout(this.idle)
    this.idle = undefined
    if (this.ended || this.meta.status !== 'ready' || !this.live?.canSuspend) return
    const timer = setTimeout(() => void this.run(() => this.suspend(timer)), IDLE_MS).unref()
    this.idle = timer
  }

  /** Closes the ACP session to free the agent's memory; the next start reopens it. */
  private async suspend(timer: NodeJS.Timeout): Promise<void> {
    // An operation queued before this one may have used the chat and restarted the timer.
    if (timer !== this.idle) return
    const host = this.live
    if (!host || this.meta.status !== 'ready') return
    this.setStatus('stopped')
    await host.closeSession(this.acpSessionId!)
  }

  private async runTurn(host: AgentHost, prompt: ContentBlock[]): Promise<void> {
    let error: string | undefined
    try {
      const request = host.peer.request('session/prompt', { sessionId: this.acpSessionId!, prompt })
      const { stopReason } = await host.alive(request)
      if (stopReason !== 'end_turn' && stopReason !== 'cancelled') {
        error = `The agent stopped: ${stopReason.replaceAll('_', ' ')}`
      }
    } catch (cause) {
      error = errorMessage(cause)
    }
    this.cancelPermissions()
    this.meta.updatedAt = Date.now()
    this.setStatus(this.live ? 'ready' : 'stopped', error)
    await this.save().catch((cause) => console.error('Could not save session:', cause))
  }

  private promptBlocks(host: AgentHost, text: string, context: ContextRef[], activeNote?: string): ContentBlock[] {
    const blocks: ContentBlock[] = [{ type: 'text', text }]
    for (const { path: rel, selection, lines } of context) {
      const uri = pathToFileURL(this.workspace.vault.resolve(rel)).href
      if (selection === undefined) {
        blocks.push({ type: 'resource_link', uri, name: rel })
      } else if (host.capabilities.promptCapabilities?.embeddedContext) {
        // The fragment says where the text is, the way code hosts link to lines.
        const at = lines ? `#L${lines.from}-L${lines.to}` : ''
        blocks.push({ type: 'resource', resource: { uri: uri + at, mimeType: 'text/markdown', text: selection } })
      } else {
        const where = lines ? ` (lines ${lines.from}-${lines.to})` : ''
        blocks.push({ type: 'text', text: `Selected text from ${rel}${where}:\n\n${selection}` })
      }
    }
    // Where the user is, not what the note says: the agent reads it if it needs to.
    if (activeNote !== undefined) {
      this.workspace.vault.resolve(activeNote)
      blocks.push({ type: 'text', text: `(The user has ${activeNote} open in the editor.)` })
    }
    return blocks
  }

  private cancelPermissions(): void {
    for (const id of this.waiting.keys()) this.answerPermission(id, null)
  }

  private emit(event: ChatEvent): void {
    if (this.ended) return
    this.chat = applyEvent(this.chat, event)
    this.seq++
    this.workspace.broadcast({ type: 'chat', sessionId: this.meta.id, seq: this.seq, event })
  }

  private setStatus(status: SessionMeta['status'], error?: string): void {
    this.meta.status = status
    this.meta.error = error
    if (status !== 'auth') delete this.meta.authMethods
    this.armIdle()
    this.publish()
  }

  private publish(): void {
    if (this.ended) return
    this.workspace.broadcast({ type: 'session', meta: this.meta })
  }

  private saveSoon(): void {
    void this.save().catch((cause) => console.error('Could not save session:', cause))
  }

  /** Resolves once everything saved so far is on disk, or has failed. */
  settled(): Promise<void> {
    return this.writing
  }

  private save(): Promise<void> {
    if (this.ended || this.meta.draft) return Promise.resolve()
    const { id, agentId, title, updatedAt, unresumable } = this.meta
    const stored: Stored = {
      meta: { id, agentId, title, updatedAt, ...(unresumable && { unresumable }) },
      acpSessionId: this.acpSessionId,
      chosen: this.chosen,
      items: this.chat.items,
    }
    const write = this.writing.then(() => (this.deleted ? undefined : writeJson(this.file, stored)))
    this.writing = write.catch(() => {})
    return write
  }
}
