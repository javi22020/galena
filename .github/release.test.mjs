import { afterEach, expect, test, vi } from 'vitest'
import { draftRelease, publishApproved } from './release.mjs'

const sha = 'a'.repeat(40)
const tag = 'v0.3.2'
const pkg = { name: 'galena', version: '0.3.2', gitHead: sha }
const notes = "## What's Changed\n\n**Full Changelog**"
const draft = {
  id: 7, draft: true, tag_name: tag, author: { login: 'github-actions[bot]' },
  body: `<!-- galena-npm ${tag} ${sha} -->\r\n\r\n${notes}`,
}

function mockRegistry(...responses) {
  vi.stubEnv('GITHUB_REPOSITORY', 'javi22020/galena')
  vi.stubEnv('GITHUB_TOKEN', 'test-token')
  const request = vi.fn()
  for (const data of responses) {
    request.mockResolvedValueOnce(data instanceof Response ? data : Response.json(data))
  }
  vi.stubGlobal('fetch', request)
  return request
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

test('staging only creates a marked draft with GitHub notes', async () => {
  const request = mockRegistry([], draft)
  await draftRelease(tag, sha)
  const [url, options] = request.mock.calls[1]
  expect(url).toBe('https://api.github.com/repos/javi22020/galena/releases')
  expect(options.method).toBe('POST')
  expect(JSON.parse(options.body)).toMatchObject({
    tag_name: tag, draft: true, generate_release_notes: true, body: `<!-- galena-npm ${tag} ${sha} -->\n\n`,
  })
})

test('a retry finds existing releases even on the next page', async () => {
  const request = mockRegistry(Array(100).fill({ tag_name: 'v0.1.0' }), [draft])
  await draftRelease(tag, sha)
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][0]).toContain('page=2')
})

test('only automation drafts with the original tag are checked', async () => {
  const request = mockRegistry([
    { ...draft, draft: false }, { ...draft, author: { login: 'maintainer' } },
    { ...draft, body: notes }, { ...draft, tag_name: 'v0.3.3' },
  ])
  await publishApproved()
  expect(request).toHaveBeenCalledTimes(1)
})

test('pending approval ends the run without waiting or sending credentials to npm', async () => {
  const request = mockRegistry([draft], new Response(null, { status: 404 }))
  await publishApproved()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('https://registry.npmjs.org/galena/0.3.2')
})

test('a registry outage is reported and leaves the draft alone', async () => {
  const request = mockRegistry([draft], new Response(null, { status: 503 }))
  await expect(publishApproved()).rejects.toThrow('503')
  expect(request).toHaveBeenCalledTimes(2)
})

test.each([
  [{ ...pkg, version: '0.3.1' }, sha],
  [{ ...pkg, gitHead: undefined }, sha],
  [pkg, 'b'.repeat(40)],
  [{ ...pkg, gitHead: 'b'.repeat(40) }, 'b'.repeat(40)],
])('a mismatched package, tag or staged commit keeps the release private (%#)', async (metadata, commit) => {
  const request = mockRegistry([draft], metadata, { sha: commit })
  await publishApproved()
  expect(request).toHaveBeenCalledTimes(3)
})

test('matching npm, staged and tag commits publish the draft with just its generated notes', async () => {
  const request = mockRegistry([draft], pkg, { sha }, { draft: false })
  await publishApproved()
  expect(request.mock.calls[2][0]).toBe('https://api.github.com/repos/javi22020/galena/commits/refs/tags/v0.3.2')
  const [url, options] = request.mock.calls[3]
  expect(url).toBe('https://api.github.com/repos/javi22020/galena/releases/7')
  expect(options.method).toBe('PATCH')
  expect(JSON.parse(options.body)).toMatchObject({ draft: false, body: notes })
})
