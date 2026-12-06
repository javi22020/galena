import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { ENV, Git } from './git'
import { Vault } from './vault'
import type { Workspace } from './workspace'

let scratch: string
let trash: string
const opened: Git[] = []

beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'galena-git-'))
  trash = path.join(scratch, 'trash')
})
afterEach(async () => {
  await Promise.all(opened.splice(0).map((git) => git.close()))
  await rm(scratch, { recursive: true, force: true })
})

function sh(cwd: string, ...args: string[]): string {
  // As Galena runs it: a GIT_DIR set by a hook must not send these commands to another repository.
  return execFileSync('git', args, {
    cwd,
    env: ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** A Git over the folder, with just the parts of a workspace it uses. */
function gitOf(root: string, parentRepo = false): Git {
  let count = 0
  const vault = Vault.open(root)
  const workspace = {
    vault: {
      root,
      confined: async (abs: string) => (await vault).confined(abs),
      trashPath: async (name: string) => {
        await mkdir(trash, { recursive: true })
        return path.join(trash, `${count++}-${name}`)
      },
    },
    settings: { git: { parentRepo, excludeGalena: false } },
    broadcast: () => {},
  } as unknown as Workspace
  const git = new Git(workspace)
  opened.push(git)
  return git
}

async function repo(name = 'repo'): Promise<string> {
  const dir = path.join(scratch, name)
  await mkdir(dir, { recursive: true })
  sh(dir, 'init', '-q', '-b', 'main')
  // In the repository, not in each command: Galena commits in it too, and CI has no identity of its own.
  sh(dir, 'config', 'user.name', 't')
  sh(dir, 'config', 'user.email', 't@t')
  sh(dir, 'config', 'commit.gpgsign', 'false')
  return dir
}

test('finishing a merge does not commit what is staged outside the vault', async () => {
  const top = await repo()
  const vault = path.join(top, 'notes')
  await mkdir(vault)
  await writeFile(path.join(vault, 'a.md'), 'base\n')
  await writeFile(path.join(top, 'outside.txt'), 'one\n')
  sh(top, 'add', '.')
  sh(top, 'commit', '-q', '-m', 'first')
  sh(top, 'checkout', '-q', '-b', 'other')
  await writeFile(path.join(vault, 'a.md'), 'theirs\n')
  await writeFile(path.join(top, 'incoming.txt'), 'from the other branch\n')
  sh(top, 'add', '.')
  sh(top, 'commit', '-q', '-m', 'theirs')
  sh(top, 'checkout', '-q', 'main')
  await writeFile(path.join(vault, 'a.md'), 'ours\n')
  sh(top, 'commit', '-q', '-am', 'ours')
  expect(() => sh(top, 'merge', '-q', 'other')).toThrow(/merge/)

  // Staged by the user, in the middle of the merge, outside the vault.
  await writeFile(path.join(top, 'outside.txt'), 'two\n')
  sh(top, 'add', 'outside.txt')
  await writeFile(path.join(vault, 'a.md'), 'settled\n')

  const git = gitOf(vault, true)
  await git.refresh()
  await git.resolveConflict('a.md', { side: 'disk' })
  await git.finishMerge()

  // What the other branch brought is part of the merge, wherever it is.
  expect(sh(top, 'show', 'HEAD:incoming.txt')).toBe('from the other branch\n')
  expect(sh(top, 'show', 'HEAD:outside.txt')).toBe('one\n')
  expect(sh(top, 'show', 'HEAD:notes/a.md')).toBe('settled\n')
  expect(sh(top, 'rev-parse', '--verify', 'HEAD^2').trim()).not.toBe('')
  expect(sh(top, 'diff', '--cached', '--name-only').trim()).toBe('outside.txt')
})

test('a merge of histories with nothing in common is finished the same way', async () => {
  const top = await repo()
  const vault = path.join(top, 'notes')
  await mkdir(vault)
  await writeFile(path.join(vault, 'a.md'), 'ours\n')
  sh(top, 'add', '.')
  sh(top, 'commit', '-q', '-m', 'first')
  sh(top, 'checkout', '-q', '--orphan', 'other')
  await writeFile(path.join(vault, 'a.md'), 'theirs\n')
  await writeFile(path.join(top, 'incoming.txt'), 'from the other history\n')
  sh(top, 'add', '.')
  sh(top, 'commit', '-q', '-m', 'theirs')
  sh(top, 'checkout', '-q', 'main')
  expect(() => sh(top, 'merge', '-q', '--allow-unrelated-histories', 'other')).toThrow(/merge/)

  await writeFile(path.join(top, 'staged.txt'), 'mine\n')
  sh(top, 'add', 'staged.txt')
  await writeFile(path.join(vault, 'a.md'), 'settled\n')

  const git = gitOf(vault, true)
  await git.refresh()
  await git.resolveConflict('a.md', { side: 'disk' })
  await git.finishMerge()

  expect(sh(top, 'show', 'HEAD:incoming.txt')).toBe('from the other history\n')
  expect(sh(top, 'diff', '--cached', '--name-only').trim()).toBe('staged.txt')
})

test('many files are discarded at once, however long their names', async () => {
  const dir = await repo()
  const names = Array.from({ length: 400 }, (_, i) => `${'n'.repeat(100)}-${i}.md`)
  await Promise.all(names.map((name) => writeFile(path.join(dir, name), 'one\n')))
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  await Promise.all(names.map((name) => writeFile(path.join(dir, name), 'two\n')))

  const git = gitOf(dir)
  await git.refresh()
  await git.discard(names)
  expect(sh(dir, 'status', '--porcelain')).toBe('')
  expect((await readdir(trash)).length).toBe(names.length)
})

test('a file added and then deleted, before the first commit, can be discarded', async () => {
  const dir = await repo()
  await writeFile(path.join(dir, 'f.md'), 'x\n')
  sh(dir, 'add', 'f.md')
  await rm(path.join(dir, 'f.md'))
  expect(sh(dir, 'status', '--porcelain')).toBe('AD f.md\n')

  const git = gitOf(dir)
  expect((await git.refresh()).files).toEqual([{ path: 'f.md', status: 'deleted' }])
  expect((await git.discard(['f.md'])).files).toEqual([])
  expect(sh(dir, 'status', '--porcelain')).toBe('')
})

test('the same goes for one that the last commit does not have', async () => {
  const dir = await repo()
  await writeFile(path.join(dir, 'a.md'), 'x\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  await writeFile(path.join(dir, 'f.md'), 'x\n')
  sh(dir, 'add', 'f.md')
  await rm(path.join(dir, 'f.md'))

  const git = gitOf(dir)
  await git.refresh()
  expect((await git.discard(['f.md'])).files).toEqual([])
})

test('a file larger than can be shown says so', async () => {
  const dir = await repo()
  await writeFile(path.join(dir, 'a.md'), 'x\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  const big = Buffer.alloc(65 * 1024 * 1024, 'a')
  await writeFile(path.join(dir, 'a.md'), big)
  await writeFile(path.join(dir, 'new.md'), big)

  const git = gitOf(dir)
  await git.refresh()
  await expect(git.diff('new.md')).rejects.toMatchObject({ status: 413, message: expect.stringMatching(/too large/) })
  await expect(git.diff('a.md')).rejects.toMatchObject({ status: 413 })
  await expect(git.raw('new.md', 'after')).rejects.toMatchObject({ status: 413 })

  // Now it is the last commit that has the large version.
  sh(dir, 'commit', '-q', '-am', 'big')
  await writeFile(path.join(dir, 'a.md'), 'x\n')
  await git.refresh()
  await expect(git.diff('a.md')).rejects.toMatchObject({ status: 413 })
})

test('a modified, an added and a deleted file show their sides', async () => {
  const dir = await repo()
  await writeFile(path.join(dir, 'a.md'), 'one\n')
  await writeFile(path.join(dir, 'gone.md'), 'bye\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  await writeFile(path.join(dir, 'a.md'), 'two\n')
  await writeFile(path.join(dir, 'new.md'), 'new\n')
  await rm(path.join(dir, 'gone.md'))

  const git = gitOf(dir)
  await git.refresh()
  expect(await git.diff('a.md')).toMatchObject({ before: 'one\n', after: 'two\n' })
  expect(await git.diff('new.md')).toMatchObject({ before: null, after: 'new\n' })
  expect(await git.diff('gone.md')).toMatchObject({ before: 'bye\n', after: null })
})

test('a folder where a file is listed, such as a submodule, has no content to show', async () => {
  const dir = await repo()
  await writeFile(path.join(dir, 'a.md'), 'one\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  await writeFile(path.join(dir, 'a.md'), 'two\n')
  const git = gitOf(dir)
  await git.refresh()
  await rm(path.join(dir, 'a.md'))
  await mkdir(path.join(dir, 'a.md'))
  expect(await git.diff('a.md')).toMatchObject({ before: 'one\n', after: null })
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a file that cannot be read is an error, not a missing side',
  async () => {
    const dir = await repo()
    await writeFile(path.join(dir, 'a.md'), 'one\n')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-q', '-m', 'first')
    await writeFile(path.join(dir, 'a.md'), 'two\n')
    const git = gitOf(dir)
    await git.refresh()
    await chmod(path.join(dir, 'a.md'), 0o000)
    await expect(git.diff('a.md')).rejects.toThrow(/EACCES|permission/i)
  },
)

test.skipIf(process.platform === 'win32')('a link that leads out of the vault is not read through the Git views', async () => {
  const dir = await repo()
  const secret = path.join(scratch, 'secret.txt')
  await writeFile(secret, 'outside content\n')
  await writeFile(path.join(dir, 'a.md'), 'one\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  await rm(path.join(dir, 'a.md'))
  await symlink(secret, path.join(dir, 'a.md'))
  const git = gitOf(dir)
  await git.refresh()
  const leaked = (value: unknown) => JSON.stringify(value) ?? ''
  const diff = await git.diff('a.md').catch((error: unknown) => error)
  expect(leaked(diff)).not.toContain('outside content')
  expect(diff).toMatchObject({ status: 403 })
  const raw = await git.raw('a.md', 'after').catch((error: unknown) => error)
  expect(raw).toMatchObject({ status: 403 })
  // Discarding must not copy the target into the vault's trash either.
  await expect(git.discard(['a.md'])).rejects.toMatchObject({ status: 403 })
  expect(await readdir(trash).catch(() => [])).toEqual([])
})
