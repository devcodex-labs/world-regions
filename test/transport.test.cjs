'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Wikidata } = require('../src/wikidata.cjs')
const { budget } = require('../src/work.cjs')
const { deferred, delay } = require('./fixture.cjs')

const agent = 'test-world-regions/1.0 (https://example.com/)'
const signal = () => new AbortController().signal
const json = object => Response.json(object)

test('S05 transport honors Retry-After and reports suspended requests', async t => {
  let requests = 0
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (url, options) => {
    assert.equal(url.hostname, 'www.wikidata.org')
    assert.equal(options.headers['User-Agent'], agent)
    assert.equal(options.redirect, 'error')
    requests++
    return new Response('limited', { status: 429, headers: { 'Retry-After': '2' } })
  }
  const api = new Wikidata(agent)
  await assert.rejects(api.entities(['Q1'], signal()), {
    code: 'RATE_LIMITED', retryable: true, retryAfterMs: 2000
  })
  await assert.rejects(api.entities(['Q2'], signal()), { code: 'RATE_LIMITED', retryable: true })
  assert.equal(requests, 1)
})

test('D28 malformed response and missing items receive different structured outcomes', async t => {
  await new Promise(resolve => setTimeout(resolve, 2020))
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async () => json({ entities: { Q1: { id: 'Q1', missing: '' } } })
  const api = new Wikidata(agent)
  assert.deepEqual((await api.entities(['Q1'], signal())).missing, ['Q1'])
  await assert.rejects(api.entities(['Q1', 'Q2'], signal()), { code: 'UPSTREAM_INVALID' })
  globalThis.fetch = async () => json({ entities: { Q1: { id: 'Q1', lastrevid: 10, labels: {},
    claims: { P31: 'bad statement list' } } } })
  await assert.rejects(api.entities(['Q1'], signal()), { code: 'UPSTREAM_INVALID' })
})

test('D51 time budget includes the concurrency queue', async t => {
  const original = globalThis.fetch
  const hold = deferred()
  const entered = deferred()
  let requests = 0
  t.after(() => { globalThis.fetch = original; hold.resolve() })
  globalThis.fetch = async (url, options) => {
    requests++
    if (requests === 4) entered.resolve()
    await delay(hold, options.signal)
    const id = url.searchParams.get('ids')
    return json({ entities: { [id]: { id, missing: '' } } })
  }
  const api = new Wikidata(agent)
  const four = [1, 2, 3, 4].map(i => api.entities(['Q' + i], signal()))
  await entered.promise
  const short = budget(undefined, 25)
  try {
    await assert.rejects(api.entities(['Q5'], short.signal), { code: 'UPSTREAM_TIMEOUT', retryable: true })
  } finally {
    short.dispose()
    hold.resolve()
  }
  await Promise.all(four)
  assert.equal(requests, 4)
})

test('D51 concurrent instances share a transport request while one caller cancels', async t => {
  const original = globalThis.fetch
  const start = deferred()
  const release = deferred()
  const left = new AbortController()
  let count = 0
  t.after(() => { release.resolve(); globalThis.fetch = original })
  globalThis.fetch = async (_, options) => {
    count++
    start.resolve()
    await delay(release, options.signal)
    return json({ entities: { Q17: { id: 'Q17', missing: '' } } })
  }
  const a = new Wikidata(agent)
  const b = new Wikidata(agent)
  const cancelled = assert.rejects(a.entities(['Q17'], left.signal), { code: 'ABORTED' })
  const kept = b.entities(['Q17'], signal())
  await start.promise
  left.abort()
  await cancelled
  release.resolve()
  assert.deepEqual((await kept).missing, ['Q17'])
  assert.equal(count, 1)
})

test('S05 a stalled WDQS attempt retries within the shared operation budget', async t => {
  const original = globalThis.fetch
  let count = 0
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (_, options) => {
    count++
    if (count === 1) await delay(deferred(), options.signal)
    return json({ results: { bindings: [] } })
  }
  const api = new Wikidata(agent)
  const operation = budget(undefined, 9000)
  try {
    assert.deepEqual(await api.sparql('SELECT * WHERE {} LIMIT 1', operation.signal), [])
    assert.equal(count, 2)
  } finally {
    operation.dispose()
  }
})
