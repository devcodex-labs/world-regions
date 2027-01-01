import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createRegions, RegionsError } from '@devcodex/world-regions'

const commonjs = createRequire(import.meta.url)('@devcodex/world-regions')
assert.equal(createRegions, commonjs.createRegions)
assert.equal(RegionsError, commonjs.RegionsError)

let requests = 0
globalThis.fetch = () => {
  requests++
  throw new Error('Country snapshot attempted a network request')
}

for (const offline of [false, true]) {
  const regions = createRegions({ database: `countries-${offline}.sqlite`, offline, refreshInterval: false })
  try {
    const countries = await regions.listCountries()
    assert.equal(countries.meta.source, 'sqlite')
    assert.equal(countries.items.length, 249)
    assert.equal(new Set(countries.items.map(item => item.countryCode)).size, 249)
    assert.equal(countries.items.find(item => item.countryCode === 'CN')?.id, 'Q148')
  } finally {
    await regions.close()
  }
}

assert.equal(requests, 0)
console.log('CommonJS and ESM loaded the installed package and read 249 countries and territories with zero requests')
