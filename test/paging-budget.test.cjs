'use strict'

const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const { setTimeout: wait } = require('node:timers/promises')
const { test } = require('node:test')
const { createRegions } = require('../src/index.cjs')
const { hash, normalize } = require('../src/model.cjs')
const { Wikidata } = require('../src/wikidata.cjs')
const { budget } = require('../src/work.cjs')
const { dataFile, deferred, delay, instance, raw, TestSource } = require('./fixture.cjs')

const country = { countryCode: 'CN', role: 'city' }
const agent = 'world-regions-transport-regression (https://github.com/devcodex-labs/world-regions)'
const ids = items => items.map(item => item.id)

function populatedSource() {
  const source = new TestSource()
  for (let n = 0; n < 70; n++) {
    const id = 'Q9000' + (100 + n)
    source.map.set(id, { id, revision: 1, raw: raw('Cursor Fixture ' + (200 - n), {
      P31: ['Q748149'], P17: ['Q148'], P131: ['Q15175'],
    }) })
  }
  return source
}

async function collect(load, input, expectedReason) {
  const items = []
  let cursor
  let pages = 0
  do {
    const page = await load({ ...input, cursor })
    if (expectedReason) assert.equal(page.meta.reason, expectedReason)
    cursor = page.nextCursor ?? undefined
    items.push(...page.items)
    assert.ok(++pages < 30, 'Pagination did not terminate')
  } while (cursor)
  assert.equal(new Set(ids(items)).size, items.length)
  return items
}

test('upgraded stale ranges page offline until revalidation changes their generation', async t => {
  const source = populatedSource()
  const { regions: old, database } = instance(t, {}, source, { ruleVersion: 4 })
  const saved = await collect(old.listOptions.bind(old), { ...country, sort: 'id', limit: 20 })
  assert.ok(saved.length >= 70)
  await old.close()

  let offline = instance(t, { database, offline: true }, source).regions
  const calls = source.calls.length
  const small = { ...country, sort: 'id', limit: 5 }
  const first = await offline.listOptions(small)
  assert.equal(first.meta.reason, 'NEEDS_REVALIDATION')
  assert.ok(first.nextCursor)
  assert.equal((await offline.listOptions(small)).nextCursor, first.nextCursor)
  assert.deepEqual(ids(await collect(offline.listOptions.bind(offline), small, 'NEEDS_REVALIDATION')), ids(saved))
  assert.deepEqual(ids(await collect(offline.listOptions.bind(offline), { ...country, sort: 'id' },
    'NEEDS_REVALIDATION')), ids(saved))
  await assert.rejects(offline.listOptions({ ...small, limit: 20, cursor: first.nextCursor }), { code: 'CURSOR_INVALID' })
  await offline.close()

  offline = instance(t, { database, offline: true }, source).regions
  assert.equal((await offline.listOptions({ ...small, cursor: first.nextCursor })).items.length, 5)
  assert.equal(source.calls.length, calls)
  await offline.close()

  const online = instance(t, { database }, source).regions
  const checked = await online.listOptions(small)
  assert.ok(checked.nextCursor)
  await assert.rejects(online.listOptions({ ...small, cursor: first.nextCursor }), { code: 'CURSOR_INVALID' })
  assert.equal((await online.listOptions({ ...small, cursor: checked.nextCursor })).items.length, 5)
  await online.close()
  const reopened = instance(t, { database, offline: true }, source).regions
  assert.equal((await reopened.listOptions({ ...small, cursor: checked.nextCursor })).items.length, 5)
  await assert.rejects(reopened.listOptions({ ...small, cursor: first.nextCursor }), { code: 'CURSOR_INVALID' })
})

test('explicit and default name order issue cursors only after the remote range is materialized', async t => {
  for (const scope of [{ ...country, sort: 'name' }, { withinId: 'Q15175', role: 'city' }]) {
    const source = populatedSource()
    const { regions, database } = instance(t, {}, source)
    const first = await regions.listOptions({ ...scope, limit: 5 })
    assert.equal(first.items.length, 5)
    assert.equal(first.meta.reason, 'SCOPE_TOO_BROAD')
    assert.equal(first.nextCursor, null)
    const requests = source.calls.length
    const repeated = await regions.listOptions(scope)
    assert.equal(repeated.items.length, 20)
    assert.equal(repeated.meta.reason, 'SCOPE_TOO_BROAD')
    assert.equal(repeated.nextCursor, null)
    assert.equal(source.calls.length, requests)

    const offline = instance(t, { database, offline: true }, source).regions
    assert.equal((await offline.listOptions({ ...scope, limit: 5 })).nextCursor, null)
    assert.equal(source.calls.length, requests)
    await offline.close()

    const byId = await collect(regions.listOptions.bind(regions), { ...scope, sort: 'id', limit: 20 })
    assert.ok(byId.length >= 70)
    for (const limit of [5, undefined]) {
      const byName = await collect(regions.listOptions.bind(regions), { ...scope, limit })
      assert.deepEqual(ids(byName).sort(), ids(byId).sort())
      const names = byName.map(row => normalize(row.name))
      assert.deepEqual(names, [...names].sort())
    }
  }
})

test('children, search and manually refreshed query pages preserve their own cursor binding', async t => {
  const source = populatedSource()
  const { regions } = instance(t, {}, source)
  const children = await collect(input => regions.listChildren('Q15175', input), { limit: 5 })
  assert.ok(children.length >= 70)

  const query = { ...country, query: 'Cursor Fixture', limit: 5 }
  const refreshed = await regions.listOptions({ ...query, refresh: true })
  assert.ok(refreshed.nextCursor)
  const next = await regions.listOptions({ ...query, cursor: refreshed.nextCursor })
  assert.equal(next.items.length, 5)
  assert.equal(new Set(ids([...refreshed.items, ...next.items])).size, 10)
  await assert.rejects(regions.listOptions({ ...query, refresh: true, cursor: refreshed.nextCursor }), { code: 'CURSOR_INVALID' })
  await assert.rejects(regions.listOptions({ ...query, language: 'ja', cursor: refreshed.nextCursor }), { code: 'CURSOR_INVALID' })

  const options = { ...country, limit: 5 }
  const searched = await regions.search(query.query, options)
  const searchNext = { ...options, cursor: searched.nextCursor }
  assert.equal((await regions.search(query.query, searchNext)).items.length, 5)
  assert.equal((await regions.search(query.query, searchNext)).items[0].id,
    (await regions.search(query.query, searchNext)).items[0].id)
  await assert.rejects(regions.search('different words', searchNext), { code: 'CURSOR_INVALID' })
  source.clock.value += 5 * 60 * 1000 + 1
  await assert.rejects(regions.search(query.query, searchNext), { code: 'CURSOR_INVALID' })

  await collect(regions.listOptions.bind(regions), { ...country, sort: 'id', limit: 20 })
  const complete = await regions.listOptions({ ...query, refresh: true })
  assert.ok(complete.nextCursor)
  assert.equal((await regions.listOptions({ ...query, cursor: complete.nextCursor })).items.length, 5)
})

test('oversized local views page through a bounded result instead of issuing a rejected cursor', async () => {
  const source = populatedSource()
  const { regions } = instance(undefined, { offline: true }, source)
  const originalStore = regions.store
  const city = source.record('Q16572')
  const rows = Array.from({ length: 5001 }, (_, index) => ({
    ...city, id: 'Q998' + (index + 1000), labels: { en: 'City ' + (index + 1000) },
  }))
  const entities = new Map([...rows, source.record('Q148'), source.record('Q15175')].map(x => [x.id, x]))
  regions.store = { get: async () => ({ scope: () => undefined, entity: id => entities.get(id) }) }
  const result = { range: { complete: true, ids: ids(rows), generation: hash('fixture') }, source: 'sqlite' }
  const query = { language: 'en', sort: 'name', limit: 5 }
  const signal = new AbortController().signal
  try {
    const first = await regions.renderList(result, query, 'local fixture', signal)
    assert.equal(first.meta.reason, 'SCOPE_TOO_BROAD')
    assert.ok(first.nextCursor)
    const next = await regions.renderList(result, { ...query, cursor: first.nextCursor }, 'local fixture', signal)
    assert.equal(next.items.length, 5)
    assert.equal(new Set(ids([...first.items, ...next.items])).size, 10)
  } finally {
    regions.store = originalStore
    await regions.close()
  }
})

test('HTTP 200 search busy retries once and unknown API failures are permanent', async t => {
  const busy = { error: { code: 'cirrussearch-too-busy-error' } }
  const api = new Wikidata(agent)
  let attempts = 0
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    attempts++
    return Response.json(attempts === 1 ? busy : { search: [] })
  })
  assert.deepEqual((await api.search('义乌', 'zh-CN', 20, new AbortController().signal)).entities, [])
  assert.equal(mock.mock.callCount(), 2)

  mock.mock.resetCalls()
  mock.mock.mockImplementation(async () => Response.json(busy))
  await assert.rejects(api.search('义乌', 'zh-CN', 20, new AbortController().signal),
    { code: 'UPSTREAM_UNAVAILABLE', retryable: true })
  assert.equal(mock.mock.callCount(), 2)

  mock.mock.resetCalls()
  mock.mock.mockImplementation(async () => Response.json({ error: { code: 'badvalue' } }))
  await assert.rejects(api.search('义乌', 'zh-CN', 20, new AbortController().signal),
    { code: 'UPSTREAM_INVALID', retryable: false })
  assert.equal(mock.mock.callCount(), 1)
})

test('a short advertised Retry-After waits before the single transport retry', async t => {
  const api = new Wikidata(agent)
  const calls = []
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push(performance.now())
    if (calls.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '0.08' } })
    return Response.json({ search: [] })
  })
  const operation = budget(undefined, 800)
  try {
    assert.deepEqual((await api.search('义乌', 'zh-CN', 20, operation.signal)).entities, [])
    assert.equal(calls.length, 2)
    assert.ok(calls[1] - calls[0] >= 79)
  } finally { operation.dispose() }
})

test('an explicit 45-second operation accepts a WDQS response after the old attempt ceiling', async t => {
  const regions = createRegions({ database: dataFile(), refreshInterval: false, userAgent: agent })
  t.after(() => regions.close())
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.hostname, 'query.wikidata.org')
    await wait(5100, undefined, { signal: options.signal })
    return Response.json({ results: { bindings: [] } })
  })
  const started = performance.now()
  const result = await regions.listOptions({ ...country, timeoutMs: 45000 })
  assert.equal(result.meta.reason, 'NO_MATCH')
  assert.equal(mock.mock.callCount(), 1)
  assert.ok(performance.now() - started >= 5100)
})

test('projection fallback, response body reads and retry delays all share the remaining time', async t => {
  const api = new Wikidata(agent)
  const endpoints = []
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    endpoints.push(url.hostname)
    if (url.hostname === 'query.wikidata.org') {
      await wait(45, undefined, { signal: options.signal })
      return Response.json({ results: { bindings: [] } })
    }
    return new Response(new ReadableStream({ start() {} }))
  })
  const operation = budget(undefined, 250)
  const started = performance.now()
  try {
    await assert.rejects(api.listingRecords(['Q15175'], operation.signal), { code: 'UPSTREAM_TIMEOUT' })
    assert.deepEqual(endpoints, ['query.wikidata.org', 'www.wikidata.org'])
    assert.ok(performance.now() - started < 1000)
  } finally { operation.dispose() }

  mock.mock.resetCalls()
  mock.mock.mockImplementation(async () => Response.json({ error: { code: 'cirrussearch-too-busy-error' } }))
  const short = budget(undefined, 60)
  try {
    await assert.rejects(api.search('义乌', 'zh-CN', 20, short.signal), { code: 'UPSTREAM_UNAVAILABLE', retryable: true })
    assert.equal(mock.mock.callCount(), 1)
  } finally { short.dispose() }
})

test('a later long-budget waiter survives an earlier timeout on the same request', async t => {
  const entered = deferred()
  const finish = deferred()
  const mock = t.mock.method(globalThis, 'fetch', async (_, options) => {
    entered.resolve()
    await delay(finish, options.signal)
    return Response.json({ results: { bindings: [] } })
  })
  const api = new Wikidata(agent)
  const query = 'SELECT * WHERE {}'
  const short = budget(undefined, 100)
  const long = budget(undefined, 1500)
  try {
    const expired = assert.rejects(api.sparql(query, short.signal), { code: 'UPSTREAM_TIMEOUT' })
    await entered.promise
    const kept = api.sparql(query, long.signal)
    await expired
    finish.resolve()
    assert.deepEqual(await kept, [])
    assert.equal(mock.mock.callCount(), 1)
  } finally {
    short.dispose()
    long.dispose()
    finish.resolve()
  }
})
