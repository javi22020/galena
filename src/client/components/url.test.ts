import { describe, expect, it } from 'vitest'
import { httpUrl } from './url'

describe('httpUrl', () => {
  it('keeps http and https addresses', () => {
    expect(httpUrl('https://example.com/docs')).toBe('https://example.com/docs')
    expect(httpUrl('http://example.com')).toBe('http://example.com')
  })

  it('drops every other scheme and anything that is not an address', () => {
    expect(httpUrl('javascript:alert(1)')).toBeUndefined()
    expect(httpUrl('data:text/html,<p>x</p>')).toBeUndefined()
    expect(httpUrl('file:///etc/passwd')).toBeUndefined()
    expect(httpUrl('//example.com')).toBeUndefined()
    expect(httpUrl('not a url')).toBeUndefined()
    expect(httpUrl('')).toBeUndefined()
    expect(httpUrl(undefined)).toBeUndefined()
  })
})
