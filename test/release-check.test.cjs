'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { distUrl, readRegistry, releaseState, releaseVersion } = require('./release-check.cjs')

const manifest = require('../package.json')
const lock = require('../package-lock.json')
const env = {
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: 'devcodex-labs/world-regions',
  GITHUB_REF: `refs/tags/v${manifest.version}`,
}
const name = '@devcodex/world-regions'
const integrity = 'sha512-matching'
const published = version => ({ name, version, dist: { tarball: distUrl(version), integrity } })
const metadata = latest => ({ name, 'dist-tags': { latest }, versions: { [latest]: published(latest) } })

test('release identity requires the exact package, repository, stable tag and lock version', () => {
  assert.equal(releaseVersion(env, manifest, lock), manifest.version)
  for (const change of [
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REPOSITORY: 'fork/world-regions' },
    { GITHUB_REF: 'refs/heads/main' },
    { GITHUB_REF: 'refs/tags/v1.0.0-rc.1' },
    { GITHUB_REF: 'refs/tags/v0.0.0' },
  ]) {
    assert.throws(() => releaseVersion({ ...env, ...change }, manifest, lock))
  }
  assert.throws(() => releaseVersion(env, { ...manifest, name: '@another/world-regions' }, lock))
  assert.throws(() => releaseVersion(env, { ...manifest, version: '01.0.0' }, lock), /stable/)
  assert.throws(() => releaseVersion(env, manifest, { ...lock, version: '0.0.0' }))
})

test('the missing public package only allows the initial CI check', () => {
  assert.equal(releaseState(null, '1.0.0', integrity), 'bootstrap')
  assert.throws(() => releaseState(null, '1.0.1', integrity), /Only v1\.0\.0/)
  assert.throws(() => releaseState(metadata('1.0.1'), '1.0.0', integrity), /exists without/)
})

test('an already published version must match the archive even if latest has moved', () => {
  const packument = metadata('1.1.0')
  packument.versions['1.0.0'] = published('1.0.0')
  assert.equal(releaseState(packument, '1.0.0', integrity), 'present')
  assert.throws(() => releaseState(packument, '1.0.0', 'sha512-different'), /different archive/)
})

test('a new version must exceed a valid latest', () => {
  assert.equal(releaseState(metadata('1.9.9'), '1.10.0', integrity), 'publish')
  assert.throws(() => releaseState(metadata('2.0.0'), '1.99.99', integrity), /higher latest/)
  assert.throws(() => releaseState(metadata('1.0.0-rc.1'), '1.0.1', integrity), /stable/)
  assert.throws(() => releaseState({ ...metadata('1.0.0'), versions: {} }, '1.0.1', integrity), /published version/)
})

test('only the official registry JSON not-found response counts as absence', async () => {
  const response = (status, body) => async () => Response.json(body, { status })
  assert.equal(await readRegistry(response(404, { error: 'Not found' })), null)
  await assert.rejects(readRegistry(response(404, { error: 'Other' })), /Unexpected registry 404/)
  for (const status of [403, 429, 503]) {
    await assert.rejects(readRegistry(response(status, {})), new RegExp(`HTTP ${status}`))
  }
  await assert.rejects(readRegistry(async () => { throw new Error('connection failed') }), /connection failed/)
})
