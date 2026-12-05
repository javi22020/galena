import { expect, test } from 'vitest'
import { httpUrl, linkKind } from './link-url'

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

test('a link taken from outside is kept only if it is an absolute http(s) address', () => {
  expect(httpUrl('https://example.com/docs')).toBe('https://example.com/docs')
  expect(httpUrl('http://example.com')).toBe('http://example.com')
  for (const value of ['javascript:alert(1)', 'mailto:me@example.com', 'file:///etc/passwd', '//example.com', 'not a url', '', undefined]) {
    expect(httpUrl(value)).toBeUndefined()
  }
})
