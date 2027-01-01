'use strict'

const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const { test } = require('node:test')
const { DAY } = require('../src/model.cjs')
const { Wikidata } = require('../src/wikidata.cjs')
const { budget, remainingMs } = require('../src/work.cjs')
const { instance, raw, TestSource } = require('./fixture.cjs')

test('search reloads only absent, stale, redirected or incomplete candidate data', async t => {
  const source = new TestSource()
  source.redirects.set('Q8998', 'Q59218')
  source.change('Q15174', record => ({ ...record, aliasesComplete: false }))
  const { regions } = instance(t, { refreshInterval: false }, source)
  await regions.getById('Q7001')
  source.clock.value += 181 * DAY
  await regions.getByIds(['Q16572', 'Q15174', 'Q8998'])
  const store = await regions.store.get()
  const before = store.entity('Q16572').ticket
  const api = new Wikidata('world-regions fixture', () => source.clock.value)
  const calls = []
  api.request = async (_, request) => {
    calls.push([request.action, request.props, request.ids])
    if (request.action === 'wbsearchentities') {
      return { search: ['Q16572', 'Q15174', 'Q7001', 'Q8998', 'Q59219'].map(id => ({ id })) }
    }
    assert.equal(request.props, 'info|aliases')
    assert.equal(request.ids, 'Q15174')
    return { entities: { Q15174: { lastrevid: store.entity('Q15174').revision,
      aliases: { en: [{ value: 'New alias' }] } } } }
  }
  api.hydrate = async ids => {
    if (ids.length) calls.push(['hydrate', ...ids])
    return source.records(ids)
  }
  source.search = api.search.bind(api)
  const query = { countryCode: 'CN', role: 'city', searchLanguage: 'en' }
  const pages = await Promise.all([regions.search('New alias', query), regions.search('New alias', query)])
  for (const page of pages) assert.deepEqual(page.items.map(item => item.id), ['Q15174'])
  assert.deepEqual(calls, [
    ['wbsearchentities', undefined, undefined], ['hydrate', 'Q7001', 'Q8998', 'Q59219'],
    ['wbgetentities', 'info|aliases', 'Q15174']
  ])
  assert.equal(store.entity('Q16572').ticket, before)
  calls.length = 0
  const found = await regions.search('New alias', query)
  assert.deepEqual(found.items.map(item => item.id), ['Q15174'])
  assert.deepEqual(calls, [
    ['wbsearchentities', undefined, undefined], ['hydrate', 'Q8998']
  ])
})

test('a freshly hydrated redirect target also supplies its cached candidate aliases', async () => {
  const source = new TestSource()
  const api = new Wikidata('world-regions fixture')
  api.request = async () => ({ search: [{ id: 'Q16572' }, { id: 'Q8999' }] })
  api.hydrate = async ids => {
    assert.deepEqual(ids, ['Q8999'])
    return source.records(ids)
  }
  api.completeAliases = async pending => {
    assert.deepEqual(pending, [])
    return { entities: [], redirects: [], missing: [] }
  }
  const cached = source.record('Q16572')
  cached.raw.aliasesComplete = false
  const result = await api.search('Guangzhou', 'en', 50, new AbortController().signal, id =>
    id === cached.id ? cached : undefined)
  assert.deepEqual(result.ids, ['Q16572'])
  assert.deepEqual(result.redirects, [{ from: 'Q8999', to: 'Q16572' }])
  assert.deepEqual(result.entities[0].aliases.en, ['GZ', 'Guang-zhou'])
})

test('search emits one canonical item when a cached name redirects during the query', async t => {
  const source = new TestSource()
  const previous = 'Q500120'
  source.map.set(previous, { id: previous, revision: 1,
    raw: raw('Previous name', { P31: ['Q748149'], P131: ['Q15175'], P17: ['Q148'] }) })
  const { regions } = instance(t, {}, source)
  await regions.getById(previous)
  source.redirects.set(previous, 'Q16572')
  source.hooks.search = async () => source.records([previous])
  const page = await regions.search('Previous name', { countryCode: 'CN', role: 'city' })
  assert.deepEqual(page.items.map(item => item.id), ['Q16572'])
  assert.equal(page.nextCursor, null)
})

test('search skips path loads for rejected roles and retains territorial and unverified results correctly', async t => {
  const source = new TestSource()
  source.map.set('Q8646', { id: 'Q8646', revision: 1,
    raw: raw('Hong Kong', { P31: ['Q779415'], P297: ['HK'], P17: ['Q148'] }) })
  for (const [id, kind, parent] of [
    ['Q15019', 'Q50256', 'Q8646'],
    ['Q500100', 'Q748149', 'Q500200'],
    ['Q500101', 'Q5', 'Q500201']
  ]) source.map.set(id, { id, revision: 1, raw: raw('Sha Tin example', {
    P31: [kind], P17: ['Q148'], P131: [parent]
  }) })

  const { regions } = instance(t, {}, source)
  const hk = await regions.search('Sha Tin example', { countryCode: 'HK', role: 'county' })
  assert.deepEqual(hk.items.map(({ id, countryCode, selectable }) => [id, countryCode, selectable]), [['Q15019', 'HK', true]])
  assert.equal(hk.meta.reason, 'INSUFFICIENT_DATA')
  const cn = await regions.search('Sha Tin example', { countryCode: 'CN', role: 'county' })
  assert.deepEqual(cn.items, [])
  assert.equal(cn.meta.reason, 'INSUFFICIENT_DATA')
  const hydrated = source.calls.filter(call => call.kind === 'entities').flatMap(call => call.args[0])
  assert.equal(hydrated.some(id => id === 'Q500200' || id === 'Q500201'), false)
})

test('a narrow ID first page hydrates a smaller prefix and enumerates the same range as wider pages', async t => {
  const source = new TestSource()
  for (let i = 0; i < 45; i++) {
    const id = 'Q9100' + (100 + i)
    source.map.set(id, { id, revision: 1, raw: raw('City ' + i, {
      P31: ['Q748149'], P131: ['Q15175'], P17: ['Q148']
    }) })
  }
  const { regions } = instance(t, {}, source)
  const query = { countryCode: 'CN', role: 'city', sort: 'id' }
  async function collect(limit) {
    let cursor
    const ids = []
    do {
      const result = await regions.listOptions({ ...query, limit, cursor })
      ids.push(...result.items.map(item => item.id))
      cursor = result.nextCursor ?? undefined
      assert.ok(ids.length <= 55)
    } while (cursor)
    return ids
  }
  const narrow = await collect(5)
  const loads = source.calls.filter(call => call.kind === 'options')
  assert.equal(loads[0].args[2], 16)
  assert.equal(loads[1].args[1].length, 16)
  assert.ok(narrow.length > 45)
  assert.deepEqual(narrow, [...new Set(narrow)].sort())
  assert.deepEqual(await collect(20), narrow)
})

test('projection reserves fallback time and downloads only the candidate whose fields were truncated', async () => {
  const api = new Wikidata('world-regions fixture')
  const source = new TestSource()
  const options = budget(undefined, 600)
  const row = (id, fields, count) => ({ item: { value: 'http://www.wikidata.org/entity/' + id },
    revision: { value: '1' }, fields: { value: fields }, fieldCount: { value: String(count) } })
  let projectedBudget
  api.sparql = async (_, signal) => {
    projectedBudget = remainingMs(signal)
    assert.ok(projectedBudget <= 300)
    return [row('Q16572', 'entity|L:en:Guangzhou', 2), row('Q15174', 'entity', 4)]
  }
  api.hydrate = async (ids, signal) => {
    assert.deepEqual(ids, ['Q15174'])
    assert.ok(remainingMs(signal) > projectedBudget)
    return source.records(ids)
  }
  try {
    const records = await api.listingRecords(['Q16572', 'Q15174'], options.signal)
    assert.deepEqual(records.members.map(item => [item.id, item.raw.aliasesComplete]),
      [['Q16572', false], ['Q15174', undefined]])
  } finally { options.dispose() }
})

test('batch detail preserves 50 input positions, path gaps and duplicate entries after reuse', async t => {
  const source = new TestSource()
  const ids = Array.from({ length: 50 }, (_, index) => 'Q9800' + (100 + index))
  for (const id of ids.slice(0, 45)) {
    source.map.set(id, { id, revision: 1, raw: raw('Fixture city ' + id, {
      P31: ['Q748149'], P131: ['Q15175'], P17: ['Q148']
    }) })
  }
  source.map.set(ids[45], { id: ids[45], revision: 1, raw: raw('Fixture non-region', { P31: ['Q5'] }) })
  const input = ids.slice().reverse()
  const { regions } = instance(t, { refreshInterval: false }, source)
  const rows = await regions.getByIds(input, { includePath: true })
  assert.deepEqual(rows.map(item => item.id), input)
  assert.equal(rows.filter(item => item.pathStatus === 'complete' && item.selectable).length, 45)
  assert.equal(rows.filter(item => item.status === 'not_found').length, 4)
  assert.equal(rows.find(item => item.id === ids[45]).selectable, false)
  const calls = source.calls.length
  assert.deepEqual(await regions.getByIds([ids[0], ids[45], ids[0]], { includePath: true }),
    [rows.at(-1), rows[4], rows.at(-1)])
  assert.equal(source.calls.length, calls)
})

test('scoped discovery handles a slow first response and keeps time for hydration', async t => {
  const api = new Wikidata('world-regions scoped discovery fixture')
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  const scopes = [
    [{ countryCode: 'CN', countryId: 'Q148', withinId: 'Q16967', role: 'city' }, {}, 'Q1011138', /SELECT DISTINCT \?item WHERE/],
    [{ countryCode: 'SG', countryId: 'Q334', role: 'city' }, { cityState: true }, 'Q334', /optimizer "None" \. \?item wdt:P17 wd:Q334/]
  ]
  let candidate
  let queryPattern
  const transport = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    assert.match(url.searchParams.get('query'), queryPattern)
    assert.equal(remainingMs(signal), 7000)
    elapsed += 6900
    return Response.json({ results: { bindings: [
      { item: { value: 'http://www.wikidata.org/entity/' + candidate }, revision: { value: '123' } }
    ] } })
  })
  api.listingRecords = async (ids, signal) => {
    assert.deepEqual(ids, [candidate])
    assert.equal(remainingMs(signal), 3100)
    return { entities: [], members: [], missing: [], redirects: [] }
  }
  for (const [scope, context, id, pattern] of scopes) {
    candidate = id
    queryPattern = pattern
    const operation = budget(undefined, 10000)
    try {
      const result = await api.options(scope, [], 40, operation.signal, context)
      assert.deepEqual(result.ids, [id])
      assert.equal(result.complete, true)
    } finally { operation.dispose() }
  }
  assert.equal(transport.mock.callCount(), 2)
})
