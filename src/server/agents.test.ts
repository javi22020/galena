import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { cmdLine, exitMessage, spawnAgent } from './agents'

test('plain words are left as they are for cmd.exe', () => {
  expect(cmdLine('npx', ['-y', '@scope/pkg@1.2.3', '--flag=a'])).toBe('npx -y @scope/pkg@1.2.3 --flag=a')
  expect(cmdLine('C:\\tools\\agent.exe', ['C:\\vault'])).toBe('C:\\tools\\agent.exe C:\\vault')
})

test('spaces are kept inside one argument, and in the program path', () => {
  expect(cmdLine('C:\\Program Files\\x\\agent.exe', ['a b'])).toBe('C:\\Program^ Files\\x\\agent.exe ^"a^ b^"')
  expect(cmdLine('agent', [''])).toBe('agent ^"^"')
})

test('what cmd.exe would act on is escaped with a caret', () => {
  expect(cmdLine('agent', ['a&b|c<d>e^f%g(h)i!j'])).toBe('agent ^"a^&b^|c^<d^>e^^f^%g^(h^)i^!j^"')
  expect(cmdLine('agent', ['a;b,c*d?e`f'])).toBe('agent ^"a^;b^,c^*d^?e^`f^"')
})

test('quotes in an argument reach the program as quotes, with the backslashes before them doubled', () => {
  expect(cmdLine('agent', ['say "hi"'])).toBe('agent ^"say^ \\^"hi\\^"^"')
  expect(cmdLine('agent', ['a\\"b'])).toBe('agent ^"a\\\\\\^"b^"')
  // A backslash at the end must not escape the closing quote.
  expect(cmdLine('agent', ['two words\\'])).toBe('agent ^"two^ words\\\\^"')
})

test('the end of the agent says how it ended, with what it wrote to stderr', () => {
  expect(exitMessage(1, null, 'boom\n')).toBe('The agent exited (code 1). boom')
  expect(exitMessage(0, null, '')).toBe('The agent exited (code 0).')
  expect(exitMessage(null, 'SIGKILL', 'out of memory')).toBe('The agent was stopped by SIGKILL. out of memory')
})

const node = (script: string) => ({ command: process.execPath, args: ['-e', script] })

test('an agent that exits says why, after its stderr was read to the end', async () => {
  const transport = spawnAgent(node("process.stderr.write('bad config'); process.exit(3)"), process.cwd())
  await expect(transport.exited).rejects.toThrow('The agent exited (code 3). bad config')
})

test.skipIf(process.platform === 'win32')('an agent that ignores the request to stop is killed', async () => {
  const ready = path.join(await mkdtemp(path.join(tmpdir(), 'galena-agent-')), 'ready')
  try {
    // The signal handler is in place before the file appears, so stopping it cannot come too early.
    const transport = spawnAgent(
      node(
        `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000)`,
      ),
      process.cwd(),
      100,
    )
    const ended = transport.exited.catch((error: Error) => error.message)
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
    transport.stop()
    expect(await ended).toBe('The agent was stopped by SIGKILL.')
  } finally {
    await rm(path.dirname(ready), { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32')('an agent that is gone is reported even if a process it started holds its pipes', async () => {
  // The grandchild keeps stdout and stderr open for a while after the agent exits, so `close` is late.
  const grandchild = "setTimeout(() => {}, 3000)"
  const transport = spawnAgent(
    node(
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { detached: true, stdio: 'inherit' }).unref(); process.stderr.write('bye')`,
    ),
    process.cwd(),
    100,
    100,
  )
  const started = Date.now()
  await expect(transport.exited).rejects.toThrow('The agent exited (code 0). bye')
  expect(Date.now() - started).toBeLessThan(2500)
})
