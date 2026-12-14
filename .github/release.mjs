// Run by the tag workflow after staging and by the scheduled release check.
const tagPattern = /^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/

async function github(path, method = 'GET', body) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`GitHub ${method} ${path} returned ${response.status}`)
  return response.json()
}

async function listReleases() {
  const releases = []
  for (let page = 1; ; page++) {
    const batch = await github(`releases?per_page=100&page=${page}`)
    releases.push(...batch)
    if (batch.length < 100) return releases
  }
}

export async function draftRelease(tag, commit) {
  if (!tagPattern.test(tag) || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid staged tag or commit')
  const releases = await listReleases()
  if (releases.some(release => release.tag_name === tag)) return

  // Bind this draft to the checkout sent to npm. GitHub prepends the marker to its generated notes.
  await github('releases', 'POST', {
    tag_name: tag,
    name: tag,
    body: `<!-- galena-npm ${tag} ${commit} -->\n\n`,
    draft: true,
    prerelease: tag.includes('-'),
    generate_release_notes: true,
  })
  console.log(`Drafted ${tag}`)
}

export async function publishApproved() {
  const releases = await listReleases()
  for (const release of releases) {
    if (!release.draft || release.author?.login !== 'github-actions[bot]') continue
    const tag = release.tag_name
    const marker = release.body?.match(/^<!-- galena-npm (\S+) ([a-f0-9]{40}) -->/)
    if (!marker || marker[1] !== tag || !tagPattern.test(tag)) continue

    const version = tag.slice(1)
    const response = await fetch(`https://registry.npmjs.org/galena/${version}`)
    if (response.status === 404) {
      console.log(`${tag} is not public on npm yet`)
      continue
    }
    if (!response.ok) throw new Error(`npm returned ${response.status} for ${tag}`)
    const pkg = await response.json()
    // Resolve annotated tags to their commit, not the SHA of the tag object.
    const { sha } = await github(`commits/refs/tags/${tag}`)
    if (pkg.name !== 'galena' || pkg.version !== version || pkg.gitHead !== sha || sha !== marker[2]) {
      console.warn(`Skipping ${tag}: the staged commit, Git tag and npm package do not match`)
      continue
    }

    await github(`releases/${release.id}`, 'PATCH', {
      draft: false,
      body: release.body.slice(marker[0].length).trimStart(),
      make_latest: release.prerelease ? 'false' : 'legacy',
    })
    console.log(`Published ${tag}`)
  }
}

if (import.meta.main) {
  const command = process.argv[2]
  if (command === 'draft') await draftRelease(process.env.GITHUB_REF_NAME, process.env.STAGED_COMMIT)
  else if (command === 'publish') await publishApproved()
  else throw new Error('Expected draft or publish')
}
