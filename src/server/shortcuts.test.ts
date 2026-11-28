import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { parseOverrides, Shortcuts } from './shortcuts'

const scratch = await mkdtemp(path.join(tmpdir(), 'galena-shortcuts-'))
afterAll(() => rm(scratch, { recursive: true, force: true }))

test('changed shortcuts are kept, and one turned off is null', async () => {
  const shortcuts = new Shortcuts(path.join(scratch, 'kept.json'))
  expect(await shortcuts.get()).toEqual({})
  const changes = { dictate: { mod: true, alt: true, key: 'd' }, save: null }
  expect(await shortcuts.set(changes)).toEqual(changes)
  expect(await shortcuts.get()).toEqual(changes)
})

test('only modifiers that are on are kept', () => {
  expect(parseOverrides({ palette: { mod: true, shift: false, key: 'Space' } })).toEqual({
    palette: { mod: true, key: 'Space' },
  })
})

test('anything that is not a shortcut is turned down', () => {
  for (const body of [
    null,
    [],
    'x',
    { 'not an id': null },
    { palette: { mod: true } },
    { palette: { mod: true, key: 'K' } },
    { palette: { mod: true, key: 'kk' } },
    { palette: { mod: 'yes', key: 'k' } },
    { palette: 3 },
  ]) {
    expect(() => parseOverrides(body), JSON.stringify(body)).toThrow(/an object|Not a shortcut|not valid/)
  }
})

test('a broken file counts as no changes', async () => {
  const file = path.join(scratch, 'broken.json')
  await writeFile(file, JSON.stringify({ palette: { key: 42 } }))
  expect(await new Shortcuts(file).get()).toEqual({})
})
