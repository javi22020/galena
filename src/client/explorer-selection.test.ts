import { expect, test } from 'vitest'
import { range, topmost } from './explorer-selection'

const visible = ['a', 'a/b.md', 'c.md', 'd.md']

test('range spans from the anchor to the target either way', () => {
  expect(range(visible, 'a/b.md', 'd.md')).toEqual(['a/b.md', 'c.md', 'd.md'])
  expect(range(visible, 'd.md', 'a')).toEqual(visible)
  expect(range(visible, 'c.md', 'c.md')).toEqual(['c.md'])
})

test('range is just the target without a visible anchor', () => {
  expect(range(visible, null, 'c.md')).toEqual(['c.md'])
  expect(range(visible, 'a/hidden.md', 'c.md')).toEqual(['c.md'])
})

test('topmost leaves out what is inside another path', () => {
  expect(topmost(['a', 'a/b.md', 'a/x/y.md', 'c.md'])).toEqual(['a', 'c.md'])
  expect(topmost(['dir', 'directory/a.md'])).toEqual(['dir', 'directory/a.md'])
  expect(topmost(['a/x/y.md', 'a/x'])).toEqual(['a/x'])
})
