// The app's keyboard shortcuts, all in one place: their keys, what they are
// called, and how they are written in the interface, so that what a tooltip
// says is always what works. The user may change their keys or turn them off
// in Settings; what they change is kept by the server, for every vault.
//
// One listener on the window catches them before the editor or any field
// does. Keys that only mean something to what has the focus (Enter in a
// list, Escape in a dialog, Tab in a note, the editor's search keys) stay
// with that component.

import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { ShortcutKeys, ShortcutOverrides } from '../shared/types'
import { api } from './api'
import { mac } from './lib/platform'

export type Keys = ShortcutKeys

export const shortcuts = {
  palette: { keys: { mod: true, key: 'k' }, name: 'Search the vault' },
  save: { keys: { mod: true, key: 's' }, name: 'Save the note' },
  dictate: { keys: { ctrl: true, shift: true, key: 'Space' }, name: 'Start or end a dictation' },
  /** Caught in the editor (selection.ts), as it acts on the selection. */
  addToChat: { keys: { mod: true, key: 'l' }, name: 'Add the selection to the chat' },
} as const satisfies Record<string, { keys: Keys; name: string }>

export type ShortcutId = keyof typeof shortcuts

export const shortcutIds = Object.keys(shortcuts) as ShortcutId[]

/** What the user changed; a shortcut that is not here has its default keys. */
export const useShortcutOverrides = create<ShortcutOverrides>(() => ({}))

/** The keys a shortcut has now, or null when the user turned it off. */
export function keysOf(id: ShortcutId, overrides = useShortcutOverrides.getState()): Keys | null {
  return Object.hasOwn(overrides, id) ? (overrides[id] ?? null) : shortcuts[id].keys
}

/** Reads what the user changed; until then, and if it fails, the defaults hold. */
export async function loadShortcuts(): Promise<void> {
  try {
    useShortcutOverrides.setState(await api.shortcuts(), true)
  } catch {
    // The defaults stay.
  }
}

/**
 * Gives a shortcut new keys, null to turn it off, or undefined to go back to
 * its default. Keys the same as the default are stored as no change at all.
 */
export async function setShortcut(id: ShortcutId, keys: Keys | null | undefined): Promise<void> {
  const previous = useShortcutOverrides.getState()
  const { [id]: _old, ...next }: ShortcutOverrides = previous
  if (keys !== undefined && !(keys && sameKeys(keys, shortcuts[id].keys))) next[id] = keys
  useShortcutOverrides.setState(next, true)
  try {
    useShortcutOverrides.setState(await api.setShortcuts(next), true)
  } catch (error) {
    useShortcutOverrides.setState(previous, true)
    throw error
  }
}

/** The Ctrl and ⌘ a shortcut takes on this platform. */
function modifiers(keys: Keys, onMac: boolean) {
  return {
    ctrl: !!keys.ctrl || (!!keys.mod && !onMac),
    meta: !!keys.mod && onMac,
    shift: !!keys.shift,
    alt: !!keys.alt,
  }
}

/** Whether two shortcuts are pressed the same way on this platform. */
export function sameKeys(a: Keys, b: Keys, onMac = mac): boolean {
  const x = modifiers(a, onMac)
  const y = modifiers(b, onMac)
  return a.key === b.key && x.ctrl === y.ctrl && x.meta === y.meta && x.shift === y.shift && x.alt === y.alt
}

/**
 * Whether a key press is the given keys. A letter is matched by what it types,
 * as the browser's own shortcuts are, whatever the case (Caps Lock); on a
 * layout whose letters are not Latin, by where it is on the keyboard.
 */
export function matches(event: KeyboardEvent, keys: Keys, onMac = mac): boolean {
  const want = modifiers(keys, onMac)
  if (event.ctrlKey !== want.ctrl || event.metaKey !== want.meta) return false
  if (event.shiftKey !== want.shift || event.altKey !== want.alt) return false
  if (keys.key.length > 1) return event.code === keys.key
  const typed = event.key.toLowerCase()
  if (typed === keys.key) return true
  return !/^[a-z]$/.test(typed) && event.code === `Key${keys.key.toUpperCase()}`
}

/** Keys pressed that are only modifiers, or locks: not yet a shortcut. */
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'OS', 'Super', 'Hyper', 'Fn', 'CapsLock'])

/**
 * The shortcut a key press is, for the user to set it: a letter by what it
 * types (as `matches` reads it), any other key by its code. Ctrl is taken as
 * the platform's modifier off a Mac, so that it reads as ⌘ there. Null while
 * only modifiers are down.
 */
export function keysFromEvent(event: KeyboardEvent, onMac = mac): Keys | null {
  if (MODIFIER_KEYS.has(event.key) || !event.code) return null
  const typed = event.key.toLowerCase()
  const key = /^[a-z]$/.test(typed)
    ? typed
    : /^Key[A-Z]$/.test(event.code)
      ? event.code.slice(3).toLowerCase()
      : event.code
  const keys: Keys = { key }
  if (onMac ? event.metaKey : event.ctrlKey) keys.mod = true
  if (onMac && event.ctrlKey) keys.ctrl = true
  if (event.altKey) keys.alt = true
  if (event.shiftKey) keys.shift = true
  return keys
}

/** Shortcuts the browser keeps for itself, or that the editor and fields need. */
const RESERVED: { keys: Keys; by: string }[] = [
  ...['w', 't', 'n'].flatMap((key) => [
    { keys: { mod: true, key }, by: 'the browser' },
    { keys: { mod: true, shift: true, key }, by: 'the browser' },
  ]),
  { keys: { ctrl: true, key: 'Tab' }, by: 'the browser' },
  { keys: { ctrl: true, shift: true, key: 'Tab' }, by: 'the browser' },
  ...['a', 'c', 'v', 'x', 'z', 'y', 'f'].map((key) => ({ keys: { mod: true, key }, by: 'text editing' })),
  { keys: { mod: true, shift: true, key: 'z' }, by: 'text editing' },
]

/**
 * Why these keys cannot be given to this shortcut, or null if they can. The
 * Windows or Super key cannot be part of one off a Mac: `keysFromEvent` has
 * no place for it, so the press is checked as it came.
 */
export function shortcutProblem(id: ShortcutId, keys: Keys, event?: KeyboardEvent, onMac = mac): string | null {
  if (!onMac && event?.metaKey) return 'The Windows or Super key belongs to the system'
  if (!keys.mod && !keys.ctrl && !keys.alt) {
    return onMac
      ? 'A shortcut needs ⌘, ⌃ or ⌥, so that it does not get in the way of typing'
      : 'A shortcut needs Ctrl or Alt, so that it does not get in the way of typing'
  }
  for (const other of shortcutIds) {
    const taken = other !== id && keysOf(other)
    if (taken && sameKeys(taken, keys, onMac)) {
      const name = shortcuts[other].name
      return `${keysLabel(keys, onMac)} is already used to ${name[0]!.toLowerCase()}${name.slice(1)}`
    }
  }
  const reserved = RESERVED.find((r) => sameKeys(r.keys, keys, onMac))
  if (reserved) return `${keysLabel(keys, onMac)} is kept by ${reserved.by}`
  return null
}

/** How keys other than letters are written. */
const KEY_NAMES: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/',
  IntlBackslash: '<',
}

function keyName(key: string): string {
  if (key.length === 1) return key.toUpperCase()
  if (KEY_NAMES[key]) return KEY_NAMES[key]
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(key)
  return digit ? digit[1]! : key
}

/** How keys are written for people: "⌘K" or "Ctrl K", "⌃⇧Space" or "Ctrl Shift Space". */
export function keysLabel(keys: Keys, onMac = mac): string {
  const key = keyName(keys.key)
  if (onMac) {
    return [keys.ctrl && '⌃', keys.alt && '⌥', keys.shift && '⇧', keys.mod && '⌘', key].filter(Boolean).join('')
  }
  return [(keys.ctrl || keys.mod) && 'Ctrl', keys.alt && 'Alt', keys.shift && 'Shift', key].filter(Boolean).join(' ')
}

/** How a shortcut is written for people; null when it is turned off. */
export function shortcutLabel(id: ShortcutId, onMac = mac): string | null {
  const keys = keysOf(id)
  return keys && keysLabel(keys, onMac)
}

/** The shortcut as `aria-keyshortcuts` wants it, "Control+Shift+Space"; undefined when it is off. */
export function ariaShortcut(id: ShortcutId, onMac = mac): string | undefined {
  const keys = keysOf(id)
  if (!keys) return undefined
  const { ctrl, meta, alt, shift } = modifiers(keys, onMac)
  // Arrows keep their key names; the arrow symbols are for people.
  const key = keys.key.startsWith('Arrow') ? keys.key : keyName(keys.key)
  return [ctrl && 'Control', meta && 'Meta', alt && 'Alt', shift && 'Shift', key].filter(Boolean).join('+')
}

/** `shortcutLabel`, kept up to date as the user changes the shortcut. */
export function useShortcutLabel(id: ShortcutId): string | null {
  useShortcutOverrides((s) => s[id])
  return shortcutLabel(id)
}

/** `ariaShortcut`, kept up to date as the user changes the shortcut. */
export function useAriaShortcut(id: ShortcutId): string | undefined {
  useShortcutOverrides((s) => s[id])
  return ariaShortcut(id)
}

/**
 * What each shortcut does right now; the handler set last runs, and when it is
 * removed the one before it takes over again. A handler that returns false did
 * nothing, and lets the keys through, to the browser or the system, as if the
 * shortcut were not set.
 */
type Handler = () => boolean | void

const handlers = new Map<ShortcutId, Handler[]>()

/** Sets the handler of a shortcut; returns the function that removes it. */
export function registerShortcut(id: ShortcutId, handler: Handler): () => void {
  handlers.set(id, [...(handlers.get(id) ?? []), handler])
  return () => {
    // Only the last registration of this function goes, as each call to
    // register is undone once; the same function may be registered twice.
    const stack = [...(handlers.get(id) ?? [])]
    const index = stack.lastIndexOf(handler)
    if (index >= 0) stack.splice(index, 1)
    if (stack.length) handlers.set(id, stack)
    else handlers.delete(id)
  }
}

/**
 * Has the shortcut run `run` while the component is mounted and `enabled`.
 * The handler may change from render to render without being set again.
 */
export function useShortcut(id: ShortcutId, run: Handler, { enabled = true }: { enabled?: boolean } = {}): void {
  const latest = useRef(run)
  useEffect(() => {
    latest.current = run
  })
  useEffect(() => {
    if (!enabled) return
    const handler: Handler = () => latest.current()
    return registerShortcut(id, handler)
  }, [id, enabled])
}

/** Takes every key press while the user sets a shortcut; true if it used the press. */
let capture: ((event: KeyboardEvent) => boolean) | null = null

/**
 * Hands every key press to `onKey` instead of running shortcuts, for the
 * user to set one, until the returned function is called. A press `onKey`
 * uses goes no further: not to a dialog, which would close on Escape, nor
 * to the browser.
 */
export function captureKeys(onKey: (event: KeyboardEvent) => boolean): () => void {
  capture = onKey
  return () => {
    if (capture === onKey) capture = null
  }
}

/** The handler of the shortcut a press is, if it has one now. */
export function handlerFor(event: KeyboardEvent): Handler | undefined {
  for (const [id, stack] of handlers) {
    const keys = keysOf(id)
    if (keys && matches(event, keys)) return stack.at(-1)
  }
}

/**
 * Listens for the shortcuts; called once at startup. In the capture phase,
 * so that a field or the editor cannot take them first. A shortcut with no
 * handler at the moment is left alone, for the browser or the editor.
 */
export function listenForShortcuts(): void {
  window.addEventListener(
    'keydown',
    (event) => {
      if (capture) {
        if (capture(event)) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (event.isComposing) return
      const run = handlerFor(event)
      if (!run) return
      // A press, not a hold: a key kept down does not run it again, but is
      // still kept from the browser.
      if (!event.repeat && run() === false) return
      event.preventDefault()
      event.stopPropagation()
    },
    true,
  )
}
