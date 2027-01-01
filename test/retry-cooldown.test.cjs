'use strict'

const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const timers = require('node:timers/promises')
const { test } = require('node:test')
const { budget } = require('../src/work.cjs')

const limited = (seconds = '0.08') => new Response(null, { status: 429, headers: { 'Retry-After': seconds } })
const success = () => Response.json({ search: [] })
const pending = () => Promise.withResolvers()
const noCancellation = () => new AbortController().signal

function setup(t, onWait) {
  let time = 0
  const waits = []
  const advance = ms => { time += ms }
  const timer = t.mock.method(timers, 'setTimeout', async (delay, _, { signal }) => {
    waits.push(delay)
    if (onWait) return onWait(delay, signal, advance)
    advance(delay)
  })
  // This file isolates each gate and gives it a scheduler that can wake at a known time.
  const path = require.resolve('../src/wikidata.cjs')
  delete require.cache[path]
  const { Wikidata } = require(path)
  timer.mock.restore()
  t.mock.method(performance, 'now', () => time)
  const api = new Wikidata('world-regions cooldown regression')
  const search = (value, signal = noCancellation()) => api.search(value, 'en', 20, signal)
  return { search, waits, advance, now: () => time }
}

test('an 80ms retry that wakes at 79ms waits the remaining millisecond', async t => {
  let early = true
  const clock = setup(t, (delay, _, advance) => {
    advance(early ? delay - 1 : delay)
    early = false
  })
  const requests = []
  t.mock.method(globalThis, 'fetch', async () => {
    requests.push(clock.now())
    return requests.length === 1 ? limited() : success()
  })
  assert.deepEqual((await clock.search('first')).entities, [])
  assert.deepEqual(clock.waits, [80, 1])
  assert.deepEqual(requests, [0, 80])
})

test('persistent short limiting sends just two requests, preserving the final error', async t => {
  const clock = setup(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => limited())
  await assert.rejects(clock.search('persistent'), { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 80 })
  assert.deepEqual(clock.waits, [80])
  assert.equal(fetch.mock.callCount(), 2)
})

test('long cooldowns are reported to other callers without sending a request', async t => {
  const clock = setup(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => limited('2'))
  await assert.rejects(clock.search('first'), { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 2000 })
  await assert.rejects(clock.search('later'), { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 2000 })
  assert.deepEqual(clock.waits, [])
  assert.equal(fetch.mock.callCount(), 1)
})

test('cooldown longer than remaining budget retains the retryable error without waiting', async t => {
  const clock = setup(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => limited())
  const operation = budget(undefined, 40)
  try {
    await assert.rejects(clock.search('first', operation.signal), { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 80 })
    await assert.rejects(clock.search('later', operation.signal), { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 80 })
    assert.deepEqual(clock.waits, [])
    assert.equal(fetch.mock.callCount(), 1)
  } finally { operation.dispose() }
})

test('cancellation interrupts cooldown waiting without dispatching a retry', async t => {
  const waiting = pending()
  const waiterStopped = pending()
  const clock = setup(t, (_, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      reject(signal.reason)
      waiterStopped.resolve()
    }, { once: true })
    waiting.resolve()
  }))
  const fetch = t.mock.method(globalThis, 'fetch', async () => limited())
  const caller = new AbortController()
  const finished = assert.rejects(clock.search('cancelled', caller.signal), { code: 'ABORTED' })
  await waiting.promise
  caller.abort()
  await finished
  await waiterStopped.promise
  assert.deepEqual(clock.waits, [80])
  assert.equal(fetch.mock.callCount(), 1)
})

test('a cooldown extension from another request delays the pending retry', async t => {
  const receiving = pending()
  const response = pending()
  let extended
  let first = true
  const clock = setup(t, async (delay, _, advance) => {
    advance(first ? delay - 1 : delay)
    if (first) {
      first = false
      response.resolve(limited())
      await extended
    }
  })
  const sent = []
  t.mock.method(globalThis, 'fetch', async url => {
    const query = url.searchParams.get('search')
    sent.push([query, clock.now()])
    if (query === 'extend') {
      receiving.resolve()
      return response.promise
    }
    return sent.length === 2 ? limited() : success()
  })
  const short = budget(undefined, 100)
  try {
    extended = assert.rejects(clock.search('extend', short.signal), { code: 'RATE_LIMITED', retryAfterMs: 80 })
    await receiving.promise
    assert.deepEqual((await clock.search('retry')).entities, [])
    assert.deepEqual(clock.waits, [80, 80])
    assert.deepEqual(sent, [['extend', 0], ['retry', 0], ['retry', 159]])
  } finally { short.dispose() }
})

test('cooldown waiting leaves all four slots free for new work once it expires', async t => {
  const sleeping = pending()
  const wake = pending()
  const release = pending()
  const clock = setup(t, () => {
    sleeping.resolve()
    return wake.promise
  })
  const sent = []
  t.mock.method(globalThis, 'fetch', async url => {
    sent.push(url.searchParams.get('search'))
    if (sent.length === 1) return limited()
    await release.promise
    return success()
  })
  const retry = clock.search('retry')
  await sleeping.promise
  clock.advance(80)
  const fresh = Array.from({ length: 4 }, (_, i) => clock.search('fresh' + i))
  try {
    await timers.setImmediate()
    assert.deepEqual(sent, ['retry', 'fresh0', 'fresh1', 'fresh2', 'fresh3'])
  } finally {
    release.resolve()
    wake.resolve()
    await Promise.all([retry, ...fresh])
  }
  assert.deepEqual(sent, ['retry', 'fresh0', 'fresh1', 'fresh2', 'fresh3', 'retry'])
})

test('a request leaving the concurrency queue checks for a new cooldown before dispatch', async t => {
  const clock = setup(t)
  const holds = Array.from({ length: 4 }, pending)
  const sent = []
  t.mock.method(globalThis, 'fetch', async url => {
    const query = url.searchParams.get('search')
    sent.push(query)
    if (query === 'queued') return success()
    return holds[Number(query)].promise
  })
  const inFlight = holds.map((_, i) => clock.search(String(i)))
  const limitedAttempt = assert.rejects(inFlight[0], { code: 'RATE_LIMITED', retryAfterMs: 2000 })
  try {
    await timers.setImmediate()
    assert.deepEqual(sent, ['0', '1', '2', '3'])
    const queued = assert.rejects(clock.search('queued'), { code: 'RATE_LIMITED', retryAfterMs: 2000 })
    await timers.setImmediate()
    holds[0].resolve(limited('2'))
    await Promise.all([limitedAttempt, queued])
    assert.deepEqual(sent, ['0', '1', '2', '3'])
    assert.deepEqual(clock.waits, [])
  } finally {
    for (const hold of holds) hold.resolve(success())
    await Promise.allSettled([...inFlight, limitedAttempt])
  }
})
