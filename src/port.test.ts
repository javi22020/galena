import { expect, test } from 'vitest'
import { parsePort } from './port'

test('a port is a whole number of up to 65535', () => {
  expect(parsePort('3535')).toBe(3535)
  expect(parsePort('0')).toBe(0)
  expect(parsePort('65535')).toBe(65535)
  expect(parsePort('65536')).toBeNull()
})

test('anything else Number() would take for a number is not a port', () => {
  for (const value of ['', ' ', ' 80', '1e3', '0x10', '-1', '8.5', '80a', 'abc', '123456']) {
    expect(parsePort(value), JSON.stringify(value)).toBeNull()
  }
})
