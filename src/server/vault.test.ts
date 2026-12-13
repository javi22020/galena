import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { Vault } from './vault'

// Any folder that exists will do: these tests only work out paths, and read or write nothing.
const vault = await Vault.open(tmpdir())
const { root } = vault

const refused = (status: number, message: string) =>
  expect.objectContaining({ status, message: expect.stringContaining(message) })

test('a path inside the vault resolves to a file under its folder', () => {
  expect(vault.resolve('notes/a.md')).toBe(path.join(root, 'notes', 'a.md'))
  expect(vault.resolve('notes/../a.md')).toBe(path.join(root, 'a.md'))
})

test('a path that leaves the vault is refused', () => {
  const outside = refused(403, 'Outside the vault')
  expect(() => vault.resolve('../a.md')).toThrow(outside)
  expect(() => vault.resolve('notes/../../a.md')).toThrow(outside)
  expect(() => vault.resolve(path.resolve(root, '..', 'elsewhere', 'a.md'))).toThrow(outside)
})

test('a folder next to the vault whose name starts like it is outside too', () => {
  expect(() => vault.relative(`${root}-backup${path.sep}a.md`)).toThrow(refused(403, 'Outside the vault'))
})

test('hidden files and folders are refused at any depth', () => {
  const hidden = refused(403, 'Hidden path')
  expect(() => vault.resolve('.git/config')).toThrow(hidden)
  expect(() => vault.resolve('.galena/sessions/1.json')).toThrow(hidden)
  expect(() => vault.resolve('notes/.obsidian/app.json')).toThrow(hidden)
  expect(() => vault.resolve('notes/.secret.md')).toThrow(hidden)
  // Not hidden: the dot is not what the name starts with.
  expect(vault.resolve('notes/v1.2.md')).toBe(path.join(root, 'notes', 'v1.2.md'))
})

test('the path of a file is given from the vault, with forward slashes', () => {
  expect(vault.relative(path.join(root, 'notes', 'deep', 'a.md'))).toBe('notes/deep/a.md')
})

test('only a folder that exists can be opened as a vault', async () => {
  const missing = path.join(root, 'galena-test-no-such-folder')
  await expect(Vault.open(missing)).rejects.toThrow(refused(400, 'Not a folder'))
})

describe('on disk', () => {
  let scratch: string
  let real: string
  let outside: string
  let disk: Vault

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'galena-vault-'))
    real = path.join(scratch, 'real')
    outside = path.join(scratch, 'outside')
    await mkdir(path.join(real, 'notes'), { recursive: true })
    await mkdir(path.join(real, '.git'), { recursive: true })
    await mkdir(outside)
    await writeFile(path.join(outside, 'secret.md'), 'secret')
    await writeFile(path.join(real, '.git', 'config'), 'config')
    await writeFile(path.join(real, 'notes', 'a.md'), 'a')
    await symlink(path.join(outside, 'secret.md'), path.join(real, 'leak.md'))
    await symlink(outside, path.join(real, 'out'))
    await symlink(path.join(real, '.git'), path.join(real, 'git'))
    await symlink(path.join(real, '.git', 'config'), path.join(real, 'config.md'))
    await symlink(path.join(outside, 'missing.md'), path.join(real, 'dangling.md'))
    await symlink(path.join(real, 'notes'), path.join(real, 'inside'))
    disk = await Vault.open(real)
  })
  afterAll(() => rm(scratch, { recursive: true, force: true }))

  test('a link to a file outside the vault is neither read nor written', async () => {
    const outsideVault = refused(403, 'Outside the vault')
    await expect(disk.read('leak.md')).rejects.toThrow(outsideVault)
    await expect(disk.readBytes('leak.md')).rejects.toThrow(outsideVault)
    await expect(disk.write('leak.md', 'changed')).rejects.toThrow(outsideVault)
    expect(await readFile(path.join(outside, 'secret.md'), 'utf8')).toBe('secret')
  })

  test('a link to a folder outside the vault is not a way out, even for what does not exist yet', async () => {
    const outsideVault = refused(403, 'Outside the vault')
    await expect(disk.read('out/secret.md')).rejects.toThrow(outsideVault)
    await expect(disk.write('out/new.md', 'x')).rejects.toThrow(outsideVault)
    await expect(disk.write('out/deep/new.md', 'x')).rejects.toThrow(outsideVault)
    await expect(disk.create('out/new.md', 'file')).rejects.toThrow(outsideVault)
    await expect(disk.create('out/folder', 'dir')).rejects.toThrow(outsideVault)
    await expect(disk.move('notes/a.md', 'out/a.md')).rejects.toThrow(outsideVault)
    await expect(disk.move('out/secret.md', 'b.md')).rejects.toThrow(outsideVault)
    await expect(disk.remove('out/secret.md')).rejects.toThrow(outsideVault)
    expect(await readdir(outside)).toEqual(['secret.md'])
  })

  test('a link into a hidden folder is refused', async () => {
    const hidden = refused(403, 'Hidden path')
    await expect(disk.read('config.md')).rejects.toThrow(hidden)
    await expect(disk.read('git/config')).rejects.toThrow(hidden)
    await expect(disk.write('git/new', 'x')).rejects.toThrow(hidden)
  })

  test('a link whose target is missing is refused rather than written through', async () => {
    await expect(disk.write('dangling.md', 'x')).rejects.toThrow(refused(403, 'Broken link'))
    await expect(disk.move('notes/a.md', 'dangling.md')).rejects.toThrow(refused(409, 'Already exists'))
    expect((await lstat(path.join(real, 'dangling.md'))).isSymbolicLink()).toBe(true)
    expect(await readdir(outside)).toEqual(['secret.md'])
  })

  test('a link that stays inside the vault works', async () => {
    expect(await disk.read('inside/a.md')).toBe('a')
    await disk.write('inside/b.md', 'b')
    expect(await readFile(path.join(real, 'notes', 'b.md'), 'utf8')).toBe('b')
  })

  test('removing or moving a link moves the link, not what it points at', async () => {
    await symlink(path.join(outside, 'secret.md'), path.join(real, 'movable.md'))
    await disk.move('movable.md', 'moved.md')
    expect((await lstat(path.join(real, 'moved.md'))).isSymbolicLink()).toBe(true)
    await disk.remove('moved.md')
    expect(await readFile(path.join(outside, 'secret.md'), 'utf8')).toBe('secret')
  })

  test('a vault reached through a link, or that is one, keeps working', async () => {
    const through = path.join(scratch, 'through')
    await symlink(scratch, through)
    const viaParent = await Vault.open(path.join(through, 'real'))
    expect(await viaParent.read('notes/a.md')).toBe('a')
    await expect(viaParent.read('out/secret.md')).rejects.toThrow(refused(403, 'Outside the vault'))
    const self = path.join(scratch, 'self')
    await symlink(real, self)
    const asLink = await Vault.open(self)
    expect(asLink.name).toBe('self')
    expect(await asLink.read('notes/a.md')).toBe('a')
    await asLink.write('notes/c.md', 'c')
    await expect(asLink.read('out/secret.md')).rejects.toThrow(refused(403, 'Outside the vault'))
  })

  test('the vault folder itself is not an entry', async () => {
    const not = refused(400, 'inside the vault')
    await expect(disk.remove('.')).rejects.toThrow(not)
    await expect(disk.move('.', 'x')).rejects.toThrow(not)
    await expect(disk.move('notes/a.md', '')).rejects.toThrow(not)
  })

  test.each(['file', 'dir'] as const)('two requests to create the same %s conflict', async (type) => {
    const name = type === 'file' ? 'race.md' : 'race'
    const results = await Promise.allSettled([disk.create(name, type), disk.create(name, type)])
    const failed = results.filter((r) => r.status === 'rejected')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ reason: { status: 409 } })
  })

  test('two moves to the same destination keep both notes', async () => {
    await disk.write('first.md', 'one')
    await disk.write('second.md', 'two')
    const results = await Promise.allSettled([
      disk.move('first.md', 'notes/target.md'),
      disk.move('second.md', 'notes/target.md'),
    ])
    expect(results).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { status: 409 } }])
    expect(await disk.read('notes/target.md')).toBe('one')
    expect(await disk.read('second.md')).toBe('two')
  })

  test('a rename that only changes case is allowed, and onto another file is not', async () => {
    await disk.write('notes/case.md', 'x')
    await disk.write('notes/other.md', 'y')
    await expect(disk.move('notes/case.md', 'notes/other.md')).rejects.toThrow(refused(409, 'Already exists'))
    await disk.move('notes/case.md', 'notes/Case.md')
    expect(await readdir(path.join(real, 'notes'))).toContain('Case.md')
  })

  test('two things deleted in the same millisecond keep both', async () => {
    await disk.write('same/x.md', '1')
    await disk.write('other/x.md', '2')
    vi.spyOn(Date, 'now').mockReturnValue(1)
    try {
      await disk.remove('same/x.md')
      await disk.remove('other/x.md')
    } finally {
      vi.restoreAllMocks()
    }
    const kept = await readdir(path.join(real, '.galena', 'trash'))
    expect(kept.filter((name) => name.endsWith('-x.md'))).toHaveLength(2)
  })

  test('overlapping saves through different paths leave the complete last note', async () => {
    await disk.write('notes/concurrent.md', 'original')
    const first = 'a'.repeat(3 * 1024 * 1024)
    await Promise.all([disk.write('notes/concurrent.md', first), disk.write('inside/concurrent.md', 'last')])
    const saved = await disk.read('notes/concurrent.md')
    expect(saved.length).toBe(4)
    expect(saved).toBe('last')
  })

  test('a failed save does not prevent the next one', async () => {
    const failed = disk.write('dangling.md', 'cannot write through a broken link')
    const next = disk.write('notes/after.md', 'saved')
    await expect(failed).rejects.toThrow(refused(403, 'Broken link'))
    await next
    expect(await disk.read('notes/after.md')).toBe('saved')
  })

  test('notes are listed whatever the case of their extension', async () => {
    await disk.write('Upper.MD', 'x')
    expect((await disk.list()).map((e) => e.path)).toContain('Upper.MD')
  })
})

test.skipIf(process.platform === 'win32')('names Windows reserves, or that hold a colon, still work elsewhere', async () => {
  const disk = await Vault.open(await mkdtemp(path.join(tmpdir(), 'galena-vault-names-')))
  for (const rel of ['aux.md', 'Meeting 10:30.md', 'notes/nul.md']) {
    await disk.write(rel, 'x')
    expect(await disk.read(rel), rel).toBe('x')
  }
  expect((await disk.list()).map((e) => e.path)).toEqual(
    expect.arrayContaining(['aux.md', 'Meeting 10:30.md', 'notes/nul.md']),
  )
})
