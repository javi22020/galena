import { expect, test } from 'vitest'
import {
  chatStep,
  latest,
  lastWins,
  missedEvents,
  moveTabs,
  parseServerEvent,
  pathAfterMove,
  socketUrl,
  unsentText,
  untitledPath,
} from './store-logic'

test('chat events are applied in order, dropped when old, and flag a gap', () => {
  expect(chatStep(4, 5)).toBe('apply')
  expect(chatStep(4, 4)).toBe('stale')
  expect(chatStep(4, 2)).toBe('stale')
  expect(chatStep(4, 6)).toBe('gap')
  expect(chatStep(0, 1)).toBe('apply')
})

test('untitledPath picks the first free name', () => {
  expect(untitledPath(new Set())).toBe('Untitled.md')
  expect(untitledPath(new Set(['Untitled.md']))).toBe('Untitled 1.md')
  expect(untitledPath(new Set(['Untitled.md', 'Untitled 1.md', 'Untitled 3.md']))).toBe('Untitled 2.md')
})

test('the WebSocket follows the page protocol', () => {
  expect(socketUrl('http:', 'localhost:3000')).toBe('ws://localhost:3000/api/ws')
  expect(socketUrl('https:', 'galena.example')).toBe('wss://galena.example/api/ws')
})

test('parseServerEvent ignores what is not an event', () => {
  expect(parseServerEvent('{"type":"session-deleted","id":"a"}')).toEqual({ type: 'session-deleted', id: 'a' })
  expect(parseServerEvent('not json')).toBeNull()
  expect(parseServerEvent('null')).toBeNull()
  expect(parseServerEvent('{"id":1}')).toBeNull()
  expect(parseServerEvent(new Blob())).toBeNull()
})

test('only the last request of a kind is current', () => {
  const requests = latest()
  const first = requests.begin()
  const second = requests.begin()
  expect(requests.isCurrent(first)).toBe(false)
  expect(requests.isCurrent(second)).toBe(true)
})

test('paths follow a moved note or folder', () => {
  expect(pathAfterMove('a.md', 'a.md', 'b.md')).toBe('b.md')
  expect(pathAfterMove('dir/a.md', 'dir', 'other')).toBe('other/a.md')
  expect(pathAfterMove('directory/a.md', 'dir', 'x')).toBe('directory/a.md')
})

test('a failed move reverts only the tabs it moved', () => {
  const tabs = [
    { id: 1, path: 'dir/a.md' },
    { id: 2, path: 'keep.md' },
    { id: 4, path: 'new/there.md' }, // already where the move leads
  ]
  const moved = moveTabs(tabs, 'dir', 'new')
  expect(moved.map((t) => t.path)).toEqual(['new/a.md', 'keep.md', 'new/there.md'])
  expect(moved[1]).toBe(tabs[1])
  // A tab was opened and another closed while the request ran.
  const meanwhile = [moved[0]!, moved[2]!, { id: 3, path: 'opened.md' }]
  expect(moveTabs(meanwhile, 'new', 'dir', new Set([1]))).toEqual([
    { id: 1, path: 'dir/a.md' },
    { id: 4, path: 'new/there.md' },
    { id: 3, path: 'opened.md' },
  ])
})

test('open notes are rechecked after a reconnect', () => {
  const tabs = [
    { id: 1, path: 'a.md' },
    { id: 2, path: 'gone.md' },
    { id: 3, path: 'new.md' },
  ]
  // Tab 3 was opened while the notes were loading, so its note may just be missing from them.
  const events = missedEvents(tabs, new Set(['a.md']), new Set([1, 2]))
  expect(events).toEqual([
    { type: 'fs', event: 'change', path: 'a.md' },
    { type: 'fs', event: 'unlink', path: 'gone.md' },
  ])
})

test('after a send, what was typed meanwhile stays and the sent text goes', () => {
  expect(unsentText('hello', 'hello')).toBe('')
  expect(unsentText('hello\nand more', 'hello')).toBe('and more')
  expect(unsentText('hello there', 'hello')).toBe('there')
  expect(unsentText('hi', 'hello')).toBe('hi')
  expect(unsentText('say hello', 'hello')).toBe('say hello')
})

test('lastWins sends one at a time and ends on the latest value', async () => {
  const sent: string[] = []
  const latestFlags: boolean[] = []
  const gates: (() => void)[] = []
  const send = lastWins<string>(async (value, isLatest) => {
    sent.push(value)
    await new Promise<void>((resolve) => gates.push(resolve))
    latestFlags.push(isLatest())
  })
  const first = send('a')
  const second = send('b')
  const third = send('c')
  expect(sent).toEqual(['a'])
  gates.shift()!()
  await Promise.resolve()
  await Promise.resolve()
  expect(sent).toEqual(['a', 'c'])
  gates.shift()!()
  await Promise.all([first, second, third])
  expect(latestFlags).toEqual([false, true])
  // Idle again, so the next value goes straight away.
  const fourth = send('d')
  expect(sent).toEqual(['a', 'c', 'd'])
  gates.shift()!()
  await fourth
})
