import path from 'node:path'
import type { AgentInfo } from '../shared/types'
import { configDir, errorMessage, HttpError, readJson, writeJson } from './util'

const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
const CACHE_FILE = path.join(configDir, 'registry.json')

interface Package {
  package: string
  args?: string[]
  env?: Record<string, string>
}

/** An agent as published in the ACP registry (only the fields Galena uses). */
interface RegistryAgent {
  id: string
  name: string
  version: string
  description: string
  website?: string
  repository?: string
  distribution: { npx?: Package; uvx?: Package; binary?: unknown }
}

interface Registry {
  agents: RegistryAgent[]
}

export interface Launch {
  command: string
  args: string[]
  env?: Record<string, string>
}

let registry: Promise<Registry> | undefined

/** The registry is fetched once per run; when offline, the last copy is used. */
function load(): Promise<Registry> {
  registry ??= fetchRegistry().catch((error) => {
    registry = undefined
    throw error
  })
  return registry
}

async function fetchRegistry(): Promise<Registry> {
  try {
    const response = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = parseRegistry(await response.json())
    // The copy only matters when offline, so failing to keep it does not fail this request.
    await writeJson(CACHE_FILE, data).catch((cause) => console.error('Could not cache the ACP registry:', cause))
    return data
  } catch (error) {
    try {
      return parseRegistry(await readJson<unknown>(CACHE_FILE, null))
    } catch {
      throw new HttpError(502, `Could not load the ACP agent registry: ${errorMessage(error)}`)
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parsePackage(value: unknown): Package | undefined {
  if (!isRecord(value) || typeof value.package !== 'string' || !value.package) return
  const { args, env } = value
  return {
    package: value.package,
    args: Array.isArray(args) ? args.filter((arg) => typeof arg === 'string') : undefined,
    env: isRecord(env)
      ? Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : undefined,
  }
}

/** Keeps the agents of a registry document that Galena can show and start, whatever else the document holds. */
export function parseRegistry(data: unknown): Registry {
  if (!isRecord(data) || !Array.isArray(data.agents)) throw new Error('Unexpected registry format')
  const agents: RegistryAgent[] = []
  for (const agent of data.agents as unknown[]) {
    if (!isRecord(agent) || typeof agent.id !== 'string' || typeof agent.name !== 'string') continue
    const distribution = isRecord(agent.distribution) ? agent.distribution : {}
    agents.push({
      id: agent.id,
      name: agent.name,
      version: typeof agent.version === 'string' ? agent.version : '',
      description: typeof agent.description === 'string' ? agent.description : '',
      website: webUrl(agent.website),
      repository: webUrl(agent.repository),
      distribution: { npx: parsePackage(distribution.npx), uvx: parsePackage(distribution.uvx) },
    })
  }
  return { agents }
}

/** The address if it is an http(s) one: the registry is remote, and its links are opened by the user. */
function webUrl(value: unknown): string | undefined {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && URL.canParse(value) ? value : undefined
}

/**
 * Splits a command line into the program and its arguments. Double or single
 * quotes keep spaces in one argument; nothing else is special, so the
 * backslashes of a Windows path stay as they are. A quote opens a quoted
 * section only at the start of a word or right after `=` (`--name="a b"`):
 * anywhere else it is a letter, as in `C:\Users\O'Brien\agent.exe`.
 */
export function parseCommand(line: string): string[] {
  const words: string[] = []
  let word: string | undefined
  let quote: string | undefined
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = undefined
      else word += char
    } else if ((char === '"' || char === "'") && (word === undefined || word.endsWith('='))) {
      quote = char
      word ??= ''
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word)
      word = undefined
    } else {
      word = (word ?? '') + char
    }
  }
  if (word !== undefined) words.push(word)
  return words
}

export async function listAgents(): Promise<AgentInfo[]> {
  const { agents } = await load()
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    version: agent.version,
    description: agent.description,
    website: agent.website ?? agent.repository,
    launch: agent.distribution.npx ? 'npx' : agent.distribution.uvx ? 'uvx' : 'manual',
  }))
}

/**
 * How to start an agent. A custom command from the settings wins; otherwise
 * the registry's npx or uvx package is run, which needs no prior install.
 */
export async function launchCommand(id: string, custom?: string): Promise<Launch> {
  const [command, ...args] = parseCommand(custom ?? '')
  if (command) return { command, args }

  const agent = (await load()).agents.find((a) => a.id === id)
  if (!agent) throw new HttpError(404, `Unknown agent: ${id}`)
  const { npx, uvx } = agent.distribution
  if (npx) return { command: 'npx', args: ['-y', npx.package, ...(npx.args ?? [])], env: npx.env }
  if (uvx) return { command: 'uvx', args: [uvx.package, ...(uvx.args ?? [])], env: uvx.env }
  throw new HttpError(
    400,
    `${agent.name} must be installed by hand: set its launch command in Settings.`,
  )
}
