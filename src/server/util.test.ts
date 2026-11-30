import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { configDirFor, isPortableName, readJson, writeJson } from './util'

const scratch = await mkdtemp(path.join(tmpdir(), 'galena-util-'))
afterAll(() => rm(scratch, { recursive: true, force: true }))

test('the config folder follows each system', () => {
  expect(configDirFor('linux', {}, '/home/ana')).toBe('/home/ana/.config/galena')
  expect(configDirFor('linux', { XDG_CONFIG_HOME: '/x' }, '/home/ana')).toBe('/x/galena')
  expect(configDirFor('darwin', {}, '/Users/ana')).toBe('/Users/ana/Library/Application Support/galena')
  expect(configDirFor('darwin', { XDG_CONFIG_HOME: '/x' }, '/Users/ana')).toBe('/x/galena')
  expect(configDirFor('win32', { APPDATA: 'C:\\Users\\ana\\AppData\\Roaming' }, 'C:\\Users\\ana')).toBe(
    'C:\\Users\\ana\\AppData\\Roaming\\galena',
  )
  expect(configDirFor('win32', {}, 'C:\\Users\\ana')).toBe('C:\\Users\\ana\\AppData\\Roaming\\galena')
  expect(configDirFor('win32', { XDG_CONFIG_HOME: 'D:\\cfg', APPDATA: 'C:\\a' }, 'C:\\Users\\ana')).toBe('D:\\cfg\\galena')
})

test('only a missing file reads as the fallback', async () => {
  expect(await readJson(path.join(scratch, 'missing.json'), { n: 1 })).toEqual({ n: 1 })
  const broken = path.join(scratch, 'broken.json')
  await writeFile(broken, '{ nope')
  await expect(readJson(broken, {})).rejects.toThrow(/JSON/)
  // A folder where the file should be fails to read with something other than ENOENT.
  const folder = path.join(scratch, 'folder.json')
  await mkdir(folder)
  await expect(readJson(folder, {})).rejects.toMatchObject({ code: 'EISDIR' })
})

test('a failed write leaves no temporary file behind', async () => {
  const target = path.join(scratch, 'target.json')
  await mkdir(target) // renaming a file over a folder fails
  await expect(writeJson(target, { a: 1 })).rejects.toThrow(/EISDIR|ENOTEMPTY|EEXIST|EPERM/)
  expect((await readdir(scratch)).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

test('Windows refuses reserved device names and colons', () => {
  expect(['con', 'Aux.txt', 'nul.tar.gz', 'COM3', 'lpt1.md', 'a:b'].map((n) => isPortableName(n, 'win32'))).toEqual(
    Array(6).fill(false),
  )
  expect(['console', 'com0', 'com10', 'auxiliary.md', 'a.md'].map((n) => isPortableName(n, 'win32'))).toEqual(
    Array(5).fill(true),
  )
})

test('other systems accept those names', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    expect(['con', 'Aux.txt', 'Meeting 10:30.md', 'a:b'].map((n) => isPortableName(n, platform))).toEqual(
      Array(4).fill(true),
    )
  }
})
