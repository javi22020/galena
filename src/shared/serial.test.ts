import { describe, expect, it } from 'vitest'
import { serial } from './serial'

describe('serial', () => {
  it('runs one task at a time, in order', async () => {
    const run = serial()
    const log: string[] = []
    let release!: () => void
    const first = run(async () => {
      log.push('first starts')
      await new Promise<void>((resolve) => (release = resolve))
      log.push('first ends')
      return 1
    })
    const second = run(async () => {
      log.push('second')
      return 2
    })
    await Promise.resolve()
    expect(log).toEqual(['first starts'])
    release()
    expect(await Promise.all([first, second])).toEqual([1, 2])
    expect(log).toEqual(['first starts', 'first ends', 'second'])
  })

  it('goes on after a task that fails, which its caller still sees', async () => {
    const run = serial()
    const failed = run(() => Promise.reject(new Error('boom')))
    const next = run(async () => 'ok')
    await expect(failed).rejects.toThrow('boom')
    expect(await next).toBe('ok')
  })
})
