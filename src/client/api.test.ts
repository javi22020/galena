import { expect, test } from 'vitest'
import { errorMessage } from './api'

test('the server message wins', () => {
  expect(errorMessage({ error: 'Already exists' }, { status: 409, statusText: 'Conflict' })).toBe('Already exists')
})

test('without one, the status text is used', () => {
  expect(errorMessage({}, { status: 502, statusText: 'Bad Gateway' })).toBe('Bad Gateway')
})

test('with an empty status text and no usable body, the code is named', () => {
  expect(errorMessage({}, { status: 500, statusText: '' })).toBe('HTTP 500')
  expect(errorMessage(null, { status: 500, statusText: '' })).toBe('HTTP 500')
  expect(errorMessage({ error: '' }, { status: 500, statusText: '' })).toBe('HTTP 500')
})
