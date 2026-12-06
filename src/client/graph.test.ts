import { expect, test } from 'vitest'
import { backingSize } from './graph'

test('the backing store has whole pixels at a fractional pixel ratio', () => {
  expect(backingSize(801, 601, 1.25)).toEqual({ width: 1001, height: 751 })
  expect(backingSize(333, 333, 1.5)).toEqual({ width: 500, height: 500 })
  expect(backingSize(100, 50, 2)).toEqual({ width: 200, height: 100 })
})
