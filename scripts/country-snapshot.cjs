'use strict'

const assert = require('node:assert/strict')
const { readFileSync, writeFileSync } = require('node:fs')
const { gunzipSync, gzipSync } = require('node:zlib')
const { join, resolve } = require('node:path')
const { createHash } = require('node:crypto')
const { ISO_BASELINE, compare } = require('../src/model.cjs')
const { Wikidata } = require('../src/wikidata.cjs')
const { name, version, bugs } = require('../package.json')

const bundledSnapshot = join(__dirname, '../src/countries.json.gz')
const SOURCE = 'https://www.wikidata.org/wiki/Wikidata:Data_access'

function encode(snapshot) {
  return gzipSync(Buffer.from(JSON.stringify(snapshot) + '\n'), { level: 9 })
}

async function main() {
  const args = process.argv.slice(2)
  assert.ok(args.length === 0 || args.length === 2 && args[0] === '--fetch',
    'Usage: node scripts/country-snapshot.cjs [--fetch NEW_FILE]')
  const target = args.length ? resolve(args[1]) : bundledSnapshot
  if (args.length) {
    const driver = new Wikidata('devcodex-world-regions/' + version + ' (' + name + ' country snapshot; ' + bugs.url + ')')
    const result = await driver.countries(AbortSignal.timeout(35000))
    assert.equal(result.complete, true)
    assert.equal(result.entities.length, 249)
    const snapshot = {
      format: 1,
      source: SOURCE,
      license: 'CC0-1.0',
      collectedAt: new Date().toISOString(),
      collisions: result.issues.collisions,
      countries: result.entities.map(({ id, revision, countryCode: code, labels, classes }) => [
        code, id, revision, Object.fromEntries(Object.entries(labels).sort(([a], [b]) => compare(a, b))), classes
      ]).sort(([a], [b]) => compare(a, b))
    }
    assert.deepEqual(snapshot.countries.map(([code]) => code), [...ISO_BASELINE].sort(compare))
    writeFileSync(target, encode(snapshot), { flag: 'wx' })
  }
  const bytes = readFileSync(target)
  const snapshot = JSON.parse(gunzipSync(bytes))
  assert.deepEqual(bytes, encode(snapshot))
  assert.equal(snapshot.source, SOURCE)
  assert.equal(snapshot.license, 'CC0-1.0')
  assert.deepEqual(snapshot.countries.map(([code]) => code), [...ISO_BASELINE].sort(compare))
  assert.equal(new Set(snapshot.countries.map(([, id]) => id)).size, ISO_BASELINE.size)
  const labels = snapshot.countries.reduce((sum, [, , , labels]) => sum + Object.keys(labels).length, 0)
  console.log(JSON.stringify({ collectedAt: snapshot.collectedAt, countries: snapshot.countries.length,
    labels, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, null, 2))
}

main().catch(error => { console.error(error); process.exitCode = 1 })
