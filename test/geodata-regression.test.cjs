'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { DatabaseSync } = require('node:sqlite')
const { createRegions } = require('../src/index.cjs')
const { classify, Wikidata, RULE_VERSION } = require('../src/wikidata.cjs')
const { dataFile, instance, raw, seed, TestSource } = require('./fixture.cjs')

const ids = page => page.items.map(item => item.id)
const yiwu = 'Q1011138'
const shatin = 'Q15019'
const zhejiangScope = { countryCode: 'CN', withinId: 'Q16967', role: 'city' }
const hongKongScope = { countryCode: 'HK', role: 'county' }

function samples() {
  const map = seed()
  const add = (id, label, properties, labels) => map.set(id, { id, revision: 1, raw: raw(label, properties, labels) })
  add('Q16967', 'Zhejiang', { P31: ['Q1615742'], P131: ['Q148'], P17: ['Q148'], P150: ['Q58210'] })
  add('Q58210', 'Jinhua', { P31: ['Q748149'], P131: ['Q16967'], P17: ['Q148'], P150: [yiwu] })
  add(yiwu, 'Yiwu', { P31: ['Q1070990'], P131: ['Q58210'], P17: ['Q148'] }, { 'zh-hans': '义乌' })
  add('Q8646', 'Hong Kong', { P31: ['Q779415'], P297: ['HK'], P17: ['Q148'], P150: [shatin] })
  add(shatin, 'Sha Tin District', { P31: ['Q50256'], P131: ['Q8646'], P17: ['Q148'] }, { 'zh-hans': '沙田区' })
  add('Q43194', 'Yunnan', { P31: ['Q1615742'], P131: ['Q148'], P17: ['Q148'], P150: ['Q868046'] })
  add('Q868046', 'Xishuangbanna', { P31: ['Q788104'], P131: ['Q43194'], P17: ['Q148'], P150: ['Q1012620'] })
  add('Q1012620', 'Jinghong', { P31: ['Q1070990'], P131: ['Q868046'], P17: ['Q148'] })
  add('Q164256', 'Kansai', { P31: ['Q400000'], P131: ['Q17'], P17: ['Q17'] })
  add('Q1037393', 'Hokkaido', { P31: ['Q50337'], P17: ['Q17'], P300: ['JP-01'] })
  add('Q131287', 'Nara', { P31: ['Q50337'], P131: ['Q164256'], P17: ['Q17'], P300: ['JP-29'] })
  add('Q179645', 'Shinjuku', { P31: ['Q5327704'], P131: ['Q1490'], P17: ['Q17'] }, { ja: '新宿区' })
  return new TestSource(undefined, map)
}

test('a province keeps its direct roster after cross-layer paging and alias hydration', async t => {
  const source = samples()
  source.map.get(yiwu).raw.aliasesComplete = false
  source.completeAliases = async entities => ({
    entities: entities.map(entity => classify({
      ...entity.raw, aliasesComplete: true, aliases: { en: ['Yiwu City'] },
    }, entity.id, entity.revision, source.clock.value)),
  })
  const { regions, database } = instance(t, {}, source)
  assert.equal((await regions.getPath(yiwu)).pathStatus, 'complete')
  assert.deepEqual(ids(await regions.listChildren('Q16967')), ['Q58210'])
  assert.deepEqual(ids(await regions.search('义乌', zhejiangScope)), [yiwu])

  const first = await regions.listOptions({ ...zhejiangScope, sort: 'id', limit: 1 })
  const second = await regions.listOptions({ ...zhejiangScope, sort: 'id', limit: 1, cursor: first.nextCursor })
  assert.deepEqual([...ids(first), ...ids(second)], [yiwu, 'Q58210'])
  assert.equal(second.nextCursor, null)
  assert.deepEqual(ids(await regions.search('Yiwu City', zhejiangScope)), [yiwu])
  assert.deepEqual(ids(await regions.listOptions({ ...zhejiangScope, query: '义乌', refresh: true })), [yiwu])
  assert.equal((await regions.validateSelection(yiwu, zhejiangScope)).status, 'valid')
  assert.equal((await regions.validateSelection(yiwu, { ...zhejiangScope, withinId: 'Q15175' })).status, 'invalid')
  await regions.close()
  const offline = instance(t, { database, offline: true }, source).regions
  assert.deepEqual(ids(await offline.listOptions({ ...zhejiangScope, query: 'Yiwu City' })), [yiwu])
  assert.deepEqual(ids(await offline.listChildren('Q16967')), ['Q58210'])
})

test('territory membership comes from the ISO path across options, search, detail and validation', async t => {
  const { regions } = instance(t, {}, samples())
  assert.deepEqual(ids(await regions.listOptions(hongKongScope)), [shatin])
  assert.deepEqual(ids(await regions.search('沙田区', hongKongScope)), [shatin])
  assert.deepEqual(ids(await regions.search('沙田区', { ...hongKongScope, countryCode: 'CN' })), [])
  assert.equal((await regions.getById(shatin, { includePath: true })).countryCode, 'HK')
  assert.equal((await regions.validateSelection(shatin, hongKongScope)).status, 'valid')
  assert.equal((await regions.validateSelection(shatin, { ...hongKongScope, countryCode: 'CN' })).reason, 'COUNTRY_MISMATCH')
  assert.deepEqual(ids(await regions.search('沙田区', { ...hongKongScope, withinId: shatin })), [])
  await assert.rejects(regions.search('沙田区', { ...hongKongScope, withinId: 'Q15175' }), { code: 'INVALID_ARGUMENT' })
})

test('recorded administrative classes support navigation and identify genuine coverage gaps', async t => {
  const { regions } = instance(t, {}, samples())
  const [prefecture] = (await regions.listChildren('Q43194')).items
  assert.equal(prefecture.id, 'Q868046')
  assert.deepEqual(prefecture.roles, [])
  assert.equal(prefecture.selectable, false)
  assert.deepEqual(ids(await regions.listChildren(prefecture.id)), ['Q1012620'])
  assert.equal((await regions.getPath('Q1012620')).pathStatus, 'complete')
  assert.deepEqual(ids(await regions.listOptions({ withinId: 'Q1490', role: 'county' })).sort(),
    ['Q1500', 'Q179645'])
  assert.equal((await regions.validateSelection('Q179645', { withinId: 'Q1490', role: 'county' })).status, 'valid')
  const japan = { countryCode: 'JP', role: 'province' }
  const options = await regions.listOptions(japan)
  assert.deepEqual(ids(options), ['Q1490'])
  assert.equal(options.meta.coverage, 'partial')
  assert.equal(options.meta.reason, 'INSUFFICIENT_DATA')
  assert.equal((await regions.listOptions({ ...japan, query: 'Nara' })).meta.reason, 'INSUFFICIENT_DATA')
  assert.equal((await regions.listOptions({ ...japan, query: 'ordinary nonmatch' })).meta.reason, 'NO_MATCH')
  assert.equal((await regions.getPath('Q1037393')).pathStatus, 'partial')
})

test('a snapshot country with sovereign city-state evidence supports the same ID offline', async t => {
  const regions = createRegions({ database: dataFile(), offline: true })
  t.after(() => regions.close())
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('offline network request'))
  const singapore = { countryCode: 'SG', role: 'city', includeSelf: true }
  const detail = await regions.getById('Q334', { includePath: true })
  assert.deepEqual(detail.roles, ['city', 'country'])
  assert.deepEqual(detail.path.map(item => item.id), ['Q334'])
  assert.equal(detail.parentId, null)
  assert.deepEqual(ids(await regions.listOptions(singapore)), ['Q334'])
  assert.deepEqual(ids(await regions.listOptions({ ...singapore, withinId: 'Q334' })), ['Q334'])
  assert.deepEqual(ids(await regions.search('Singapore', singapore)), ['Q334'])
  assert.equal((await regions.validateSelection('Q334', singapore)).status, 'valid')
  assert.equal((await regions.validateSelection('Q334', { ...singapore, withinId: 'Q334', includeSelf: false })).reason,
    'OUTSIDE_SCOPE')
  assert.ok(!(await regions.getById('Q8646')).roles.includes('city'))
  assert.deepEqual(ids(await regions.search('日本', { role: 'country' })), ['Q17'])
  assert.equal((await regions.listCountries()).items.length, 249)
  assert.equal(fetch.mock.callCount(), 0)
})

test('upgrading a scope with no members rechecks online once and preserves its old raw entities', async t => {
  const source = samples()
  source.hooks.options = () => ({ ...source.records([]), ids: [], complete: true })
  const { regions: old, database } = instance(t, {}, source, { ruleVersion: 4 })
  await old.getPath(shatin)
  assert.equal((await old.listOptions(hongKongScope)).meta.reason, 'NO_MATCH')
  await old.close()
  const offline = instance(t, { database, offline: true }, source).regions
  const calls = source.calls.length
  assert.equal((await offline.listOptions(hongKongScope)).meta.reason, 'NEEDS_REVALIDATION')
  assert.deepEqual(ids(await offline.search('沙田区', hongKongScope)), [shatin])
  assert.equal(source.calls.length, calls)
  await offline.close()
  const db = new DatabaseSync(database, { readOnly: true })
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key='rules'").get().value, RULE_VERSION)
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM regions WHERE id=?').get(shatin).data).raw.statements.P17[0].value, 'Q148')
  db.close()
  delete source.hooks.options
  const online = instance(t, { database }, source).regions
  assert.deepEqual(ids(await online.listOptions(hongKongScope)), [shatin])
  const refreshed = source.calls.length
  assert.deepEqual(ids(await online.listOptions(hongKongScope)), [shatin])
  await online.close()
  assert.deepEqual(ids(await instance(t, { database, offline: true }, source).regions.listOptions(hongKongScope)), [shatin])
  assert.equal(source.calls.length, refreshed)
})

test('invalid cursor structure is rejected before opening a store or requesting candidates', async t => {
  const { regions, source } = instance(t)
  const first = await regions.listChildren('Q15175', { limit: 1 })
  const base = JSON.parse(Buffer.from(first.nextCursor, 'base64url'))
  const calls = source.calls.length
  for (const changed of [{ complete: 'false' }, { known: 5001 }, { generation: 'wrong' }]) {
    const cursor = Buffer.from(JSON.stringify({ ...base, ...changed })).toString('base64url')
    await assert.rejects(regions.listChildren('Q15175', { limit: 1, cursor }), { code: 'CURSOR_INVALID' })
  }
  assert.equal(source.calls.length, calls)
})

test('Wikidata uses anchored administrative paths and marks a detected deeper branch', async () => {
  const wikidata = new Wikidata('world-regions bounded-scope fixture')
  let query
  const entity = samples().record(yiwu)
  wikidata.sparql = async text => {
    query = text
    return [{ boundary: { value: 'true' } }, {
      item: { value: 'http://www.wikidata.org/entity/' + yiwu }, revision: { value: String(entity.revision) },
    }]
  }
  wikidata.listingRecords = async () => ({ members: [entity], redirects: [], missing: [] })
  const page = await wikidata.options({ ...zhejiangScope, countryId: 'Q148' }, [], 40, new AbortController().signal)
  assert.match(query, /SELECT DISTINCT \?item WHERE \{/)
  assert.match(query, /FILTER\(\?kind IN \(/)
  assert.match(query, /\?level1 wdt:P131 wd:Q16967/)
  assert.match(query, /\?leaf wdt:P131 \?level5/)
  assert.doesNotMatch(query, /wdt:P131\+|wdt:P17/)
  assert.deepEqual(page.ids, [yiwu])
  assert.equal(page.complete, false)
  assert.equal(page.reason, 'SCOPE_TOO_BROAD')

  wikidata.sparql = async () => []
  wikidata.listingRecords = async () => ({ members: [], redirects: [], missing: [] })
  const empty = await wikidata.options({ countryCode: 'MO', countryId: 'Q14773', role: 'county' },
    [], 40, new AbortController().signal, { territorial: true })
  assert.equal(empty.complete, false)
  assert.equal(empty.reason, 'INSUFFICIENT_DATA')
})
