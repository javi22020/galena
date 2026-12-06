import { expect, test } from 'vitest'
import { linkKind } from './link-url'

test('only web and mail addresses are opened', () => {
  expect(linkKind('https://example.com/a')).toBe('web')
  expect(linkKind('HTTP://example.com')).toBe('web')
  expect(linkKind('mailto:me@example.com')).toBe('web')
})

test('other schemes are blocked', () => {
  for (const href of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'vbscript:x', 'blob:abc']) {
    expect(linkKind(href)).toBe('blocked')
  }
})

test('a link without a scheme leads to another note', () => {
  expect(linkKind('other%20note.md')).toBe('note')
  expect(linkKind('../notes/a.md#heading')).toBe('note')
})
