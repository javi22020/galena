// The keyboard shortcuts the user changed. They are the user's, not a vault's,
// so they are kept in the user's config folder. The server only checks their
// shape; which ids exist and which keys clash is the app's business.

import path from 'node:path'
import type { ShortcutKeys, ShortcutOverrides } from '../shared/types'
import { configDir, HttpError, readJson, writeJson } from './util'

const ID = /^[A-Za-z][A-Za-z0-9]{0,39}$/
/** A lowercase letter, or a `KeyboardEvent.code` such as `Space`, `Digit1` or `F5`. */
const KEY = /^(?:[a-z]|[A-Z][A-Za-z0-9]{1,29})$/
const MAX_SHORTCUTS = 100

export class Shortcuts {
  constructor(private readonly file = path.join(configDir, 'shortcuts.json')) {}

  /** What is stored, leaving out anything that is not a shortcut. */
  async get(): Promise<ShortcutOverrides> {
    // Preferences that cannot be read must not keep the app from loading.
    const stored = await readJson<unknown>(this.file, {}).catch((error) => {
      console.error(`Could not read ${this.file}:`, error)
      return {}
    })
    if (!isRecord(stored)) return {}
    const overrides: ShortcutOverrides = {}
    for (const [id, keys] of Object.entries(stored).slice(0, MAX_SHORTCUTS)) {
      try {
        Object.assign(overrides, parseOverrides({ [id]: keys }))
      } catch {
        // one entry that is not a shortcut must not take the others with it
      }
    }
    return overrides
  }

  /** Replaces every change with these. */
  async set(body: unknown): Promise<ShortcutOverrides> {
    const overrides = parseOverrides(body)
    await writeJson(this.file, overrides)
    return overrides
  }
}

export function parseOverrides(body: unknown): ShortcutOverrides {
  if (!isRecord(body)) throw new HttpError(400, 'Shortcuts must be an object')
  const entries = Object.entries(body)
  if (entries.length > MAX_SHORTCUTS) throw new HttpError(400, 'Too many shortcuts')
  const overrides: ShortcutOverrides = {}
  for (const [id, keys] of entries) {
    if (!ID.test(id)) throw new HttpError(400, `Not a shortcut: ${id}`)
    overrides[id] = keys === null ? null : parseKeys(id, keys)
  }
  return overrides
}

function parseKeys(id: string, value: unknown): ShortcutKeys {
  if (!isRecord(value) || typeof value.key !== 'string' || !KEY.test(value.key)) {
    throw new HttpError(400, `The keys of ${id} are not valid`)
  }
  const keys: ShortcutKeys = { key: value.key }
  for (const modifier of ['mod', 'ctrl', 'shift', 'alt'] as const) {
    const on = value[modifier]
    if (on !== undefined && typeof on !== 'boolean') throw new HttpError(400, `The keys of ${id} are not valid`)
    if (on) keys[modifier] = true
  }
  return keys
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
