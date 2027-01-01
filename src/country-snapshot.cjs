'use strict'

const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { ISO_BASELINE, QID, RegionsError } = require('./model.cjs')

let bundled

function countrySnapshot() {
  if (bundled) return bundled
  try {
    const source = JSON.parse(gunzipSync(readFileSync(join(__dirname, 'countries.json.gz')), { maxOutputLength: 8 * 1024 * 1024 }))
    const timestamp = Date.parse(source.collectedAt)
    if (source.format !== 1 || source.license !== 'CC0-1.0' || !Number.isFinite(timestamp) ||
        !Array.isArray(source.countries) || source.countries.length !== ISO_BASELINE.size) {
      throw new Error('Invalid country snapshot metadata')
    }
    const codes = new Set()
    const ids = new Set()
    const rows = source.countries.map(([code, id, revision, labels, types]) => {
      if (!ISO_BASELINE.has(code) || codes.has(code) || !QID.test(id) || ids.has(id) ||
          !Number.isSafeInteger(revision) || revision < 1 || !labels || Array.isArray(labels) ||
          !Array.isArray(types) || types.some(type => !QID.test(type))) throw new Error('Invalid country snapshot record')
      codes.add(code)
      ids.add(id)
      const stmt = value => ({ value, rank: 'normal', starts: [], ends: [] })
      const raw = { labels, aliases: {}, statements: { P31: types.map(stmt), P297: [stmt(code)] }, countrySummary: true }
      return { code, id, revision, raw }
    })
    bundled = { rows, byCode: new Map(rows.map(row => [row.code, row])),
      byId: new Map(rows.map(row => [row.id, row])), timestamp, collisions: source.collisions }
    return bundled
  } catch (cause) {
    throw new RegionsError('STORAGE_ERROR', 'Cannot read the packaged country snapshot', { cause })
  }
}

module.exports = { countrySnapshot }
