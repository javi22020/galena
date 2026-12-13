import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { serial } from '../shared/serial'
import type { Entry, NewEntryType } from '../shared/types'
import { imageType } from './images'
import { hasCode, HttpError, isPortableName } from './util'

/**
 * File access to a vault folder. Every method takes vault-relative paths and
 * refuses anything outside the vault or inside a hidden folder (`.obsidian`,
 * `.git`, Galena's own `.galena`, ...), including by way of a symbolic link.
 */
export class Vault {
  readonly root: string
  readonly name: string
  /** Galena's own folder inside the vault: settings, sessions, trash. */
  readonly configDir: string
  // Keep the destination check and the operation that claims the name together.
  private readonly claimName = serial()

  /** The vault's folder with every link on its way resolved, to tell where links lead. */
  private readonly realRoot: string
  // HTTP and agent saves share a queue, including paths that alias the same file.
  private readonly writes = serial()

  private constructor(root: string, realRoot: string) {
    this.root = root
    this.realRoot = realRoot
    this.name = path.basename(root)
    this.configDir = path.join(root, '.galena')
  }

  static async open(dir: string): Promise<Vault> {
    const root = path.resolve(dir)
    const info = await stat(root).catch(() => null)
    if (!info?.isDirectory()) throw new HttpError(400, `Not a folder: ${root}`)
    return new Vault(root, await realpath(root))
  }

  /** Absolute path of a vault-relative one. Only the name is checked: see `checked` for links. */
  resolve(rel: string): string {
    const abs = path.resolve(this.root, rel)
    this.relative(abs)
    return abs
  }

  /**
   * Like `resolve`, and also refuses a path that a symbolic link takes out of
   * the vault or into a hidden folder. What does not exist yet is judged by
   * the closest folder that does. With `follow` off the last name is not
   * looked through, for what only moves or creates that very name.
   */
  async checked(rel: string, follow = true): Promise<string> {
    const abs = this.resolve(rel)
    const inside = this.within(await this.realPath(abs, follow), rel)
    if (inside.split(path.sep).some((s) => s.startsWith('.'))) throw new HttpError(403, `Hidden path: ${rel}`)
    return abs
  }

  /**
   * Refuses an absolute path inside the vault that a symbolic link takes out
   * of it. Hidden names pass, unlike in `checked`: the Git tab lists them.
   */
  async confined(abs: string): Promise<string> {
    this.within(await this.realPath(abs, true), abs)
    return abs
  }

  /** Where a real path is inside the vault, or an error. */
  private within(real: string, shown: string): string {
    const inside = path.relative(this.realRoot, real)
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
      throw new HttpError(403, `Outside the vault: ${shown}`)
    }
    return inside
  }

  private async realPath(abs: string, follow: boolean): Promise<string> {
    let probe = follow ? abs : path.dirname(abs)
    const rest = follow ? [] : [path.basename(abs)]
    for (;;) {
      try {
        return path.join(await realpath(probe), ...rest)
      } catch (error) {
        if (hasCode(error, 'ELOOP')) throw new HttpError(403, `Too many links: ${abs}`)
        if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTDIR')) throw error
        // Writing through a link whose target is missing would create the target.
        if ((await lstat(probe).catch(() => null))?.isSymbolicLink()) {
          throw new HttpError(403, `Broken link: ${abs}`)
        }
        const parent = path.dirname(probe)
        if (parent === probe) throw error
        rest.unshift(path.basename(probe))
        probe = parent
      }
    }
  }

  /** Vault-relative path of an absolute one. */
  relative(abs: string): string {
    const rel = path.relative(this.root, abs)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new HttpError(403, `Outside the vault: ${abs}`)
    }
    if (!rel) throw new HttpError(400, 'Not a file or folder inside the vault')
    const segments = rel.split(path.sep)
    if (segments.some((s) => s.startsWith('.'))) throw new HttpError(403, `Hidden path: ${rel}`)
    if (!segments.every((name) => isPortableName(name))) throw new HttpError(400, `Not a name that works on Windows: ${rel}`)
    return segments.join('/')
  }

  /** All folders, notes and images, parents before children. */
  async list(): Promise<Entry[]> {
    const entries: Entry[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const item of await readdir(path.join(this.root, dir), { withFileTypes: true })) {
        if (item.name.startsWith('.') || !isPortableName(item.name)) continue
        const rel = dir ? `${dir}/${item.name}` : item.name
        if (item.isDirectory()) {
          entries.push({ path: rel, type: 'dir' })
          await walk(rel)
        } else if (item.isFile() && /\.md$/i.test(rel)) {
          entries.push({ path: rel, type: 'file' })
        } else if (item.isFile() && imageType(rel)) {
          entries.push({ path: rel, type: 'asset' })
        }
      }
    }
    await walk('')
    return entries
  }

  async read(rel: string): Promise<string> {
    return readFile(await this.checked(rel), 'utf8')
  }

  /** Like `read`, but a missing file is `null` rather than an error. */
  async readIfExists(rel: string): Promise<string | null> {
    return this.read(rel).catch((error) => {
      if (hasCode(error, 'ENOENT')) return null
      throw error
    })
  }

  async readBytes(rel: string): Promise<Buffer<ArrayBuffer>> {
    return readFile(await this.checked(rel))
  }

  write(rel: string, content: string): Promise<void> {
    return this.writes(async () => {
      const abs = await this.checked(rel)
      await mkdir(path.dirname(abs), { recursive: true })
      await writeFile(abs, content)
    })
  }

  create(rel: string, type: NewEntryType): Promise<void> {
    return this.claimName(async () => {
      const abs = await this.checked(rel, false)
      await mkdir(path.dirname(abs), { recursive: true })
      try {
        if (type === 'dir') await mkdir(abs)
        else await writeFile(abs, '', { flag: 'wx' })
      } catch (error) {
        if (hasCode(error, 'EEXIST')) throw new HttpError(409, `Already exists: ${rel}`)
        throw error
      }
    })
  }

  move(from: string, to: string): Promise<void> {
    return this.claimName(async () => {
      const source = await this.checked(from, false)
      const target = await this.checked(to, false)
      await mkdir(path.dirname(target), { recursive: true })
      // A dangling symbolic link also occupies its name.
      const taken = await lstat(target).catch((error) => {
        if (!hasCode(error, 'ENOENT')) throw error
      })
      if (taken && !(await isSameFile(source, target))) throw new HttpError(409, `Already exists: ${to}`)
      await rename(source, target)
    })
  }

  /** Deleting moves the entry to `.galena/trash`, so it can be recovered by hand. */
  async remove(rel: string): Promise<void> {
    const abs = await this.checked(rel, false)
    await rename(abs, await this.trashPath(path.basename(abs)))
  }

  /** A new place in `.galena/trash` for something called `name`. */
  async trashPath(name: string): Promise<string> {
    const trash = path.join(this.configDir, 'trash')
    await mkdir(trash, { recursive: true })
    return path.join(trash, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`)
  }
}

/** Whether two paths are one file, as a rename that only changes case is on a case-insensitive disk. */
async function isSameFile(a: string, b: string): Promise<boolean> {
  if (a === b || a.toLowerCase() !== b.toLowerCase()) return false
  const [x, y] = await Promise.all([lstat(a, { bigint: true }), lstat(b, { bigint: true })])
  return x.dev === y.dev && x.ino === y.ino
}
