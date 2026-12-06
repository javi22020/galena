import { afterEach, expect, test } from 'vitest'
import {
  ariaShortcut,
  handlerFor,
  keysFromEvent,
  keysLabel,
  keysOf,
  matches,
  registerShortcut,
  sameKeys,
  shortcutLabel,
  shortcutProblem,
  shortcuts,
  useShortcutOverrides,
} from './shortcuts'

/** A key press as the browser describes it; modifiers default to up. */
function press(key: string, code: string, mods: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { key, code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods } as KeyboardEvent
}

const palette = shortcuts.palette.keys
const dictate = shortcuts.dictate.keys

afterEach(() => useShortcutOverrides.setState({}, true))

test('Mod is Ctrl off a Mac and ⌘ on one, and not the other', () => {
  expect(matches(press('k', 'KeyK', { ctrlKey: true }), palette, false)).toBe(true)
  expect(matches(press('k', 'KeyK', { metaKey: true }), palette, false)).toBe(false)
  expect(matches(press('k', 'KeyK', { metaKey: true }), palette, true)).toBe(true)
  expect(matches(press('k', 'KeyK', { ctrlKey: true }), palette, true)).toBe(false)
})

test('a letter works with Caps Lock, and on a layout without Latin letters by its place', () => {
  expect(matches(press('K', 'KeyK', { ctrlKey: true }), palette, false)).toBe(true)
  // Russian: the K key types "л".
  expect(matches(press('л', 'KeyK', { ctrlKey: true }), palette, false)).toBe(true)
  // Dvorak: the key in QWERTY's K place types "t", so it is not Ctrl+K.
  expect(matches(press('t', 'KeyK', { ctrlKey: true }), palette, false)).toBe(false)
})

test('extra modifiers make it another shortcut', () => {
  expect(matches(press('K', 'KeyK', { ctrlKey: true, shiftKey: true }), palette, false)).toBe(false)
  expect(matches(press('k', 'KeyK', { ctrlKey: true, altKey: true }), palette, false)).toBe(false)
})

test('dictation is Ctrl+Shift+Space on every platform, by the key itself', () => {
  for (const mac of [false, true]) {
    expect(matches(press(' ', 'Space', { ctrlKey: true, shiftKey: true }), dictate, mac)).toBe(true)
    expect(matches(press(' ', 'Space', { metaKey: true, shiftKey: true }), dictate, mac)).toBe(false)
    expect(matches(press(' ', 'Space', { ctrlKey: true }), dictate, mac)).toBe(false)
  }
})

test('shortcuts are written the way each platform writes them', () => {
  expect(shortcutLabel('palette', false)).toBe('Ctrl K')
  expect(shortcutLabel('palette', true)).toBe('⌘K')
  expect(shortcutLabel('dictate', false)).toBe('Ctrl Shift Space')
  expect(shortcutLabel('dictate', true)).toBe('⌃⇧Space')
  expect(ariaShortcut('palette', false)).toBe('Control+K')
  expect(ariaShortcut('palette', true)).toBe('Meta+K')
  expect(ariaShortcut('dictate', true)).toBe('Control+Shift+Space')
  expect(keysLabel({ mod: true, alt: true, key: 'Digit1' }, false)).toBe('Ctrl Alt 1')
  expect(keysLabel({ mod: true, key: 'Slash' }, true)).toBe('⌘/')
})

test('a shortcut the user changed has their keys, and one turned off has none', () => {
  useShortcutOverrides.setState({ palette: { mod: true, key: 'p' }, save: null }, true)
  expect(keysOf('palette')).toEqual({ mod: true, key: 'p' })
  expect(keysOf('save')).toBeNull()
  expect(keysOf('dictate')).toBe(shortcuts.dictate.keys)
  expect(shortcutLabel('palette', false)).toBe('Ctrl P')
  expect(shortcutLabel('save', false)).toBeNull()
  expect(ariaShortcut('save', false)).toBeUndefined()
})

test('a key press is read as the shortcut it would be', () => {
  expect(keysFromEvent(press('Control', 'ControlLeft', { ctrlKey: true }), false)).toBeNull()
  expect(keysFromEvent(press('D', 'KeyD', { ctrlKey: true, shiftKey: true }), false)).toEqual({
    mod: true,
    shift: true,
    key: 'd',
  })
  // On a Mac, ⌘ is Mod and Ctrl stays Ctrl; ⌥ types a symbol, so the letter comes from its place.
  expect(keysFromEvent(press('∂', 'KeyD', { metaKey: true, altKey: true }), true)).toEqual({
    mod: true,
    alt: true,
    key: 'd',
  })
  expect(keysFromEvent(press(' ', 'Space', { ctrlKey: true }), true)).toEqual({ ctrl: true, key: 'Space' })
  // Read back, it is the same press.
  const event = press('!', 'Digit1', { ctrlKey: true, shiftKey: true })
  expect(matches(event, keysFromEvent(event, false)!, false)).toBe(true)
})

test('Ctrl as Mod and Ctrl on its own are the same keys off a Mac, not on one', () => {
  const recorded = { mod: true, shift: true, key: 'Space' }
  expect(sameKeys(recorded, dictate, false)).toBe(true)
  expect(sameKeys(recorded, dictate, true)).toBe(false)
})

test('keys that would get in the way are turned down, with why', () => {
  expect(shortcutProblem('dictate', { shift: true, key: 'd' }, undefined, false)).toMatch(/Ctrl or Alt/)
  expect(shortcutProblem('dictate', { mod: true, key: 'k' }, undefined, false)).toMatch(/search the vault/)
  expect(shortcutProblem('dictate', { mod: true, key: 'w' }, undefined, false)).toMatch(/browser/)
  expect(shortcutProblem('dictate', { mod: true, key: 'c' }, undefined, true)).toMatch(/text editing/)
  const superKey = press('d', 'KeyD', { metaKey: true })
  expect(shortcutProblem('dictate', { key: 'd' }, superKey, false)).toMatch(/Super/)
  // Its own keys, and those of a shortcut turned off, are free.
  expect(shortcutProblem('palette', palette, undefined, false)).toBeNull()
  useShortcutOverrides.setState({ palette: null }, true)
  expect(shortcutProblem('dictate', { mod: true, key: 'k' }, undefined, false)).toBeNull()
})

test('arrows are named for aria-keyshortcuts by their key, not their symbol', () => {
  useShortcutOverrides.setState({ palette: { mod: true, key: 'ArrowUp' } }, true)
  expect(ariaShortcut('palette', false)).toBe('Control+ArrowUp')
  expect(ariaShortcut('palette', true)).toBe('Meta+ArrowUp')
  expect(shortcutLabel('palette', true)).toBe('⌘↑')
})

test('when one of two handlers of a shortcut is removed, the other one stays', () => {
  const event = press(' ', 'Space', { ctrlKey: true, shiftKey: true })
  const calls: string[] = []
  const removeOlder = registerShortcut('dictate', () => void calls.push('older'))
  const removeNewer = registerShortcut('dictate', () => void calls.push('newer'))
  handlerFor(event)?.()
  removeNewer()
  handlerFor(event)?.()
  removeNewer()
  handlerFor(event)?.()
  removeOlder()
  expect(handlerFor(event)).toBeUndefined()
  expect(calls).toEqual(['newer', 'older', 'older'])
})

test('undoing a registration removes only that one when the same function is registered twice', () => {
  const event = press(' ', 'Space', { ctrlKey: true, shiftKey: true })
  const calls: string[] = []
  const handler = () => void calls.push('run')
  const removeFirst = registerShortcut('dictate', handler)
  const removeSecond = registerShortcut('dictate', handler)
  removeFirst()
  handlerFor(event)?.()
  expect(calls).toEqual(['run'])
  removeSecond()
  expect(handlerFor(event)).toBeUndefined()
})
