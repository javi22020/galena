import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** An error whose message is safe to show to the user, with its HTTP status. */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 502,
    message: string,
  ) {
    super(message)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

export function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  )
}

/**
 * Where each system keeps per-user application data. XDG_CONFIG_HOME, when
 * set, wins everywhere: whoever sets it on macOS or Windows means it.
 */
export function configDirFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const pathFor = platform === 'win32' ? path.win32 : path.posix
  if (env.XDG_CONFIG_HOME) return pathFor.join(env.XDG_CONFIG_HOME, 'galena')
  if (platform === 'win32') {
    return path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'galena')
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'galena')
  return path.posix.join(home, '.config', 'galena')
}

/** Per-user directory for state that does not belong to a vault. */
export const configDir = configDirFor(process.platform, process.env, homedir())

const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/**
 * Whether a file or folder name works on the given system. Only Windows
 * refuses any: it reserves device names (with or without an extension) and
 * reads `:` as an alternate data stream. Elsewhere such names are fine, and
 * existing notes that use them must stay reachable.
 */
export function isPortableName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32' || (!name.includes(':') && !DEVICE_NAME.test(name))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Turns a leading `~` into the home folder, as a shell would. */
export function expandHome(dir: string): string {
  return dir.replace(/^~(?=$|[\\/])/, homedir())
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch (error) {
    // Only a file that is not there yet is "no data": a damaged or unreadable
    // one must not be taken for empty and then overwritten.
    if (hasCode(error, 'ENOENT')) return fallback
    throw new Error(`Could not read ${file}: ${errorMessage(error)}`, { cause: error })
  }
}

/** `readJson` for data that must not keep the app from loading: a damaged file is logged and read as `fallback`. */
export function readJsonOr<T>(file: string, fallback: T): Promise<T> {
  return readJson(file, fallback).catch((error: unknown) => {
    console.error(errorMessage(error))
    return fallback
  })
}

/**
 * Writes through a temporary file so a crash never leaves a truncated one.
 * `mode` sets the file's permissions from the start, for files with secrets
 * (Windows only honours its read-only bit).
 */
export async function writeJson(file: string, data: unknown, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(data, null, 2), { mode })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}
