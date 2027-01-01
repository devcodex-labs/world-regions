'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const name = '@devcodex/world-regions'
const repository = 'devcodex-labs/world-regions'
const registry = 'https://registry.npmjs.org/'
const bootstrap = '1.0.0'

function versionParts(version) {
  assert.match(version, /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/, 'Expected a stable X.Y.Z version')
  const parts = version.split('.').map(Number)
  assert.ok(parts.every(Number.isSafeInteger), 'Version component is too large')
  return parts
}

function releaseVersion(env, manifest, lock) {
  assert.equal(env.GITHUB_EVENT_NAME, 'push')
  assert.equal(env.GITHUB_REPOSITORY, repository)
  assert.equal(manifest.name, name)
  assert.equal(manifest.repository.url, `git+https://github.com/${repository}.git`)
  assert.deepEqual(manifest.publishConfig, { access: 'public' })
  versionParts(manifest.version)
  assert.equal(env.GITHUB_REF, `refs/tags/v${manifest.version}`, 'Tag must match package.json')
  for (const entry of [lock, lock.packages['']]) {
    assert.equal(entry.name, name)
    assert.equal(entry.version, manifest.version)
  }
  return manifest.version
}

function checkRemoteRef(env) {
  const remote = `https://github.com/${repository}`
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  assert.ok([remote, `${remote}.git`].includes(git('remote', 'get-url', 'origin')))
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/)
  const head = git('rev-parse', 'HEAD')
  assert.equal(head, git('rev-parse', '--verify', `${env.GITHUB_SHA}^{commit}`))
  git('fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main')
  git('merge-base', '--is-ancestor', head, 'refs/remotes/origin/main')

  const peeled = `${env.GITHUB_REF}^{}`
  const refs = new Map(git('ls-remote', '--exit-code', 'origin', env.GITHUB_REF, peeled)
    .split('\n').map(line => line.split('\t').reverse()))
  const object = refs.get(env.GITHUB_REF)
  assert.match(object, /^[a-f0-9]{40}$/, 'Expected the pushed tag on origin')
  assert.equal(refs.get(peeled) ?? object, head, 'Remote tag points away from the checked commit')
  return object
}

function distUrl(version) {
  return `${registry}${name}/-/world-regions-${version}.tgz`
}

function releaseState(packument, version, integrity) {
  const candidate = versionParts(version)
  if (packument === null) {
    assert.equal(version, bootstrap, 'Only v1.0.0 can bootstrap a missing package')
    return 'bootstrap'
  }

  assert.equal(packument.name, name, 'Unexpected registry package')
  const versions = packument.versions
  assert.ok(versions && typeof versions === 'object' && !Array.isArray(versions), 'Invalid registry versions')
  if (Object.hasOwn(versions, version)) {
    const published = versions[version]
    assert.equal(published.name, name)
    assert.equal(published.version, version)
    assert.equal(published.dist.tarball, distUrl(version))
    assert.equal(published.dist.integrity, integrity, 'Published version has a different archive')
    return 'present'
  }

  assert.notEqual(version, bootstrap, 'The package exists without its expected bootstrap version')
  const latest = packument['dist-tags']?.latest
  const current = versionParts(latest)
  assert.ok(Object.hasOwn(versions, latest), 'Registry latest must name a published version')
  const different = candidate.findIndex((part, i) => part !== current[i])
  assert.ok(different >= 0 && candidate[different] > current[different], 'Release would overwrite a higher latest')
  return 'publish'
}

async function readRegistry(request = fetch) {
  const response = await request(`${registry}${name.replace('/', '%2f')}`, {
    headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (response.status !== 200 && response.status !== 404) {
    throw new Error(`Registry metadata returned HTTP ${response.status}`)
  }
  assert.match(response.headers.get('content-type'), /^application\/json\b/i)
  const body = await response.json()
  if (response.status === 404) {
    assert.equal(body.error, 'Not found', 'Unexpected registry 404 response')
    return null
  }
  assert.ok(body && typeof body === 'object', 'Invalid registry metadata')
  return body
}

function archiveIntegrity(archive) {
  return 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
}

function checkArchive(archive, manifest) {
  const allowed = /^(?:LICENSE|README(?:\.en)?\.md|package\.json|src\/[a-z-]+\.(?:cjs|mjs|d\.cts|d\.mts)|src\/countries\.json\.gz|examples\/[a-z-]+\.(?:cjs|mjs|mts)|examples\/form\.html|docs\/(?:quick-start\.en|deployment|api|data)\.md)$/
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0')
  const expected = tracked.filter(path => allowed.test(path)).map(path => `package/${path}`).sort()
  const tar = (...args) => execFileSync('tar', [...args], { maxBuffer: 4 * 1024 * 1024 })
  const files = tar('-tzf', archive).toString().trim().split('\n')
  assert.deepEqual(files.sort(), expected, 'Archive paths differ from the public file list')
  assert.ok(tar('-tvzf', archive).toString().trim().split('\n').every(line => line.startsWith('-')),
    'Archive must contain regular files only')
  for (const file of files) {
    const path = file.slice('package/'.length)
    assert.deepEqual(tar('-xOzf', archive, '--', file), readFileSync(path), `Archive differs at ${path}`)
  }
  const exports = manifest.exports['.']
  for (const path of [manifest.main, manifest.types, exports.import.types, exports.import.default,
    exports.require.types, exports.require.default, './src/countries.json.gz', './LICENSE']) {
    assert.ok(files.includes(`package/${path.slice(2)}`), `Archive is missing ${path}`)
  }
  return archiveIntegrity(archive)
}

function checkInstalled(directory, version, integrity) {
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'))
  const entry = lock.packages[`node_modules/${name}`]
  assert.equal(entry.version, version)
  assert.equal(entry.resolved, distUrl(version))
  assert.equal(entry.integrity, integrity)
  const installed = JSON.parse(readFileSync(join(directory, 'node_modules', name, 'package.json'), 'utf8'))
  assert.equal(installed.name, name)
  assert.equal(installed.version, version)
}

async function main([command, path, expected]) {
  const manifest = require('../package.json')
  const version = manifest.version
  switch (command) {
    case 'ref':
      releaseVersion(process.env, manifest, require('../package-lock.json'))
      console.log(checkRemoteRef(process.env))
      break
    case 'archive':
      console.log(checkArchive(path, manifest))
      break
    case 'registry':
      console.log(releaseState(await readRegistry(), version, archiveIntegrity(path)))
      break
    case 'wait': {
      const integrity = archiveIntegrity(path)
      for (let attempt = 0; attempt < 8; attempt++) {
        if (releaseState(await readRegistry(), version, integrity) === 'present') return
        await delay(5000)
      }
      throw new Error('Published archive did not become visible in the public registry')
    }
    case 'installed':
      checkInstalled(path, version, expected)
      break
    default:
      throw new Error('Unknown release check')
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { distUrl, readRegistry, releaseState, releaseVersion }
