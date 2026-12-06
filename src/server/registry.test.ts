import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { parseCommand, parseRegistry } from './registry'

test('a command is split on spaces, and quotes keep spaces in one argument', () => {
  expect(parseCommand('  agent --flag   value ')).toStrictEqual(['agent', '--flag', 'value'])
  expect(parseCommand('"C:\\Program Files\\x\\agent.exe" --flag "a b"')).toStrictEqual([
    'C:\\Program Files\\x\\agent.exe',
    '--flag',
    'a b',
  ])
  expect(parseCommand("node 'my script.js' --name=\"two words\"")).toStrictEqual([
    'node',
    'my script.js',
    '--name=two words',
  ])
  expect(parseCommand('agent "" x')).toStrictEqual(['agent', '', 'x'])
  expect(parseCommand('agent "unclosed arg')).toStrictEqual(['agent', 'unclosed arg'])
  expect(parseCommand('   ')).toStrictEqual([])
})

test("a quote inside a word, such as an apostrophe in a path, is just a letter", () => {
  expect(parseCommand("C:\\Users\\O'Brien\\bin\\agent.exe --x")).toStrictEqual([
    "C:\\Users\\O'Brien\\bin\\agent.exe",
    '--x',
  ])
  expect(parseCommand("agent --name='two words' it's")).toStrictEqual(['agent', '--name=two words', "it's"])
})

const agent = (extra: object = {}) => ({
  id: 'a',
  name: 'A',
  version: '1',
  description: 'd',
  distribution: { npx: { package: 'a-acp', args: ['--x'], env: { K: 'v' } } },
  ...extra,
})

test('the registry keeps only agents Galena can show, and links that are http(s)', () => {
  const { agents } = parseRegistry({
    agents: [
      agent({ website: 'javascript:alert(1)', repository: 'https://example.com/repo' }),
      { id: 'no-name' },
      null,
      agent({ id: 'b', distribution: { npx: { package: 42 }, binary: {} }, website: 'http://example.com' }),
    ],
  })
  expect(agents).toHaveLength(2)
  expect(agents[0]).toMatchObject({ website: undefined, repository: 'https://example.com/repo' })
  expect(agents[0]!.distribution.npx).toStrictEqual({ package: 'a-acp', args: ['--x'], env: { K: 'v' } })
  expect(agents[1]).toMatchObject({ id: 'b', website: 'http://example.com', distribution: { npx: undefined } })
})

test.each([null, [], 'text', {}, { agents: {} }])('a registry that is not a list of agents is refused: %j', (data) => {
  expect(() => parseRegistry(data)).toThrow('Unexpected registry format')
})

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'galena-registry-'))
  vi.stubEnv('XDG_CONFIG_HOME', dir)
  vi.resetModules()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

const serve = (body: unknown) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }))

test('the agents fetched are served even if they cannot be cached', async () => {
  // A folder where the cache file should be makes writing it fail.
  await mkdir(path.join(dir, 'galena', 'registry.json'), { recursive: true })
  serve({ agents: [agent()] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { listAgents } = await import('./registry')
  expect(await listAgents()).toMatchObject([{ id: 'a', launch: 'npx' }])
})

test('a registry of the wrong shape is a 502, not a crash, and is not cached', async () => {
  serve({ agents: 'none' })
  const { listAgents } = await import('./registry')
  await expect(listAgents()).rejects.toMatchObject({ status: 502 })
  await expect(readFile(path.join(dir, 'galena', 'registry.json'))).rejects.toThrow('ENOENT')
})

test('when offline the cached copy is used', async () => {
  serve({ agents: [agent()] })
  const first = await import('./registry')
  await first.listAgents()
  vi.resetModules()
  vi.stubGlobal('fetch', async () => {
    throw new Error('offline')
  })
  const { listAgents } = await import('./registry')
  expect(await listAgents()).toMatchObject([{ id: 'a' }])
})
