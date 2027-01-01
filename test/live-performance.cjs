'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')

const CN = { countryCode: 'CN', role: 'city', sort: 'id', limit: 5 }
const PARIS = { countryCode: 'US', withinId: 'Q1439', role: 'city', limit: 10 }
const TIMEOUT = 10000

function load(root) {
  const requirePackage = createRequire(resolve(root, 'package.json'))
  const metadata = requirePackage('./package.json')
  const entry = requirePackage.resolve('./' + metadata.main)
  return { version: metadata.version, create: requirePackage(entry).createRegions,
    remaining: requirePackage(join(dirname(entry), 'work.cjs')).remainingMs }
}

function batch(path) {
  const input = path ? readFileSync(path, 'utf8') : process.env.WORLD_REGIONS_PUBLIC_QIDS
  if (!input) return undefined
  const values = JSON.parse(input)
  if (!path) assert.ok(Array.isArray(values), 'Provide only public QIDs to the workflow')
  const spec = Array.isArray(values) ? { ids: values } : values
  assert.ok(Array.isArray(spec.ids) && spec.ids.length === 50 && new Set(spec.ids).size === 50 &&
    spec.ids.every(id => typeof id === 'string' && /^Q[1-9][0-9]{0,18}$/.test(id)), 'Expected 50 distinct public QIDs in original order')
  if (spec.paths) assert.equal(spec.paths.length, spec.ids.length)
  return spec
}

function batchRows(items) {
  return items.map(item => ({ id: item.requestedId ?? item.id, status: item.status,
    selectable: item.selectable ?? null, pathStatus: item.pathStatus ?? null, path: item.path?.map(node => node.id) ?? null }))
}

function requestKind(url) {
  const query = url.searchParams.get('query') ?? ''
  return url.searchParams.get('action') ??
    (query.startsWith('# regions: projection') ? 'projection' : query.includes('schema:version') ? 'options' : 'sparql')
}

function trackBody(response, sample) {
  const stream = response.body
  if (!stream) return
  const reader = stream.getReader.bind(stream)
  stream.getReader = () => {
    const locked = reader()
    const read = locked.read.bind(locked)
    locked.read = async () => {
      const part = await read()
      if (part.done) sample.bodyComplete = true
      else sample.bytes += part.value.byteLength
      sample.ms = Math.round(performance.now() - sample.started)
      return part
    }
    return locked
  }
}

function page(result) {
  const ids = result.items.map(item => item.id)
  assert.equal(new Set(ids).size, ids.length)
  return { ids, coverage: result.meta.coverage, reason: result.meta.reason, next: !!result.nextCursor }
}

async function main() {
  const [baselinePath, candidatePath, rounds = '2', batchPath] = process.argv.slice(2)
  const versions = [load(baselinePath), ...(candidatePath === '-' ? [] : [load(candidatePath)])]
  assert.ok(['1', '2', '3'].includes(rounds))
  const spec = batch(batchPath)
  const qids = spec?.ids
  const root = mkdtempSync(join(tmpdir(), 'world-regions-live-'))
  const nativeFetch = globalThis.fetch
  let active
  let pause = false
  const samples = new Map()
  globalThis.fetch = async (input, options) => {
    const url = new URL(input)
    const kind = requestKind(url)
    const remaining = Math.max(0, Math.floor(TIMEOUT - (performance.now() - active.started)))
    const sample = { kind, host: url.hostname, remaining, transportRemaining: active.module.remaining(options.signal),
      count: url.searchParams.get('ids')?.split('|').length, bytes: 0,
      bodyComplete: false, started: performance.now() }
    active.requests.push(sample)
    try {
      const response = await nativeFetch(input, options)
      sample.status = response.status
      pause ||= response.status === 429 || response.status === 503
      trackBody(response, sample)
      return response
    } catch (error) {
      sample.error = error.code ?? error.name
      throw error
    } finally {
      sample.ms = Math.round(performance.now() - sample.started)
    }
  }

  async function check(module, phase, name, use) {
    if (pause) return
    const started = performance.now()
    active = { module, started, requests: [] }
    let evidence
    try { evidence = { ok: true, result: await use() } }
    catch (error) {
      pause ||= error.code === 'RATE_LIMITED'
      evidence = { ok: false, error: error.code ?? error.name, observed: active.observed }
    }
    const requests = active.requests.map(({ started, ...sample }) => sample)
    const fallbacks = requests.filter((sample, index) => sample.kind === 'wbgetentities' &&
      requests[index - 1]?.kind === 'projection').length
    const sample = { version: module.version, phase, name, ms: Math.round(performance.now() - started),
      ...evidence, calls: requests.length, decodedBytes: requests.reduce((total, sample) => total + sample.bytes, 0),
      incompleteBodies: requests.filter(sample => sample.status === 200 && !sample.bodyComplete).length,
      fallbacks, requests }
    samples.set(JSON.stringify([module.version, phase, name]), sample)
    console.log(JSON.stringify(sample))
    await wait(650)
  }

  function observed(value) { return (active.observed = value) }

  function open(module, directory, name, language, offline = false) {
    return module.create({ database: join(root, directory + '-' + name + '.sqlite'), language, offline,
      refreshInterval: false, userAgent: 'world-regions-performance (https://github.com/devcodex-labs/world-regions)' })
  }

  async function run(module, round) {
    const directory = round + '-' + module.version
    let first
    for (const name of ['cn-a', 'cn-b']) {
      const regions = open(module, directory, name, 'zh-CN')
      try {
        await check(module, round, name, async () => {
          const result = await regions.listOptions(CN)
          if (name === 'cn-a') first = result
          const view = observed(page(result))
          assert.equal(result.items.length, CN.limit)
          assert.ok(result.nextCursor)
          return view
        })
      } finally { await regions.close() }
    }
    for (const name of ['paris-a', 'paris-b']) {
      const regions = open(module, directory, name, 'en-US')
      try {
        const search = async () => {
          const result = await regions.search('Paris', PARIS)
          const view = observed(page(result))
          assert.ok(result.items.some(item => item.id === 'Q830149' && item.selectable && item.countryCode === 'US'))
          assert.ok(result.items.every(item => item.id !== 'Q90' && item.countryCode === 'US'))
          assert.equal(view.coverage, 'partial')
          assert.ok(['INSUFFICIENT_DATA', 'UPSTREAM_CANDIDATES'].includes(view.reason))
          return view
        }
        await check(module, round, name, search)
        if (name === 'paris-a') await check(module, round, 'paris-a-hot', search)
      } finally { await regions.close() }
    }
    if (qids) {
      const regions = open(module, directory, 'batch', 'zh-CN')
      let cold
      try {
        await check(module, round, 'batch-50', async () => {
          const items = await regions.getByIds(qids, { includePath: true })
          const rows = batchRows(items)
          const paths = items.filter(item => item.pathStatus === 'complete' && item.selectable && item.status === 'current').length
          const missing = items.filter(item => item.status === 'not_found').length
          const unavailable = items.filter(item => item.status === 'unavailable').length
          const ineligible = items.length - paths - missing - unavailable
          observed({ paths, missing, ineligible, unavailable, rows })
          assert.deepEqual(rows.map(row => row.id), qids)
          assert.deepEqual({ paths, missing, ineligible, unavailable }, { paths: 45, missing: 4, ineligible: 1, unavailable: 0 })
          assert.equal(rows.filter(row => row.status === 'unverified' && row.pathStatus === 'partial' && row.selectable === false).length, 1)
          if (spec.paths) assert.deepEqual(rows.map(row => row.path), spec.paths)
          if (spec.unsupported) assert.deepEqual(rows.filter(row => row.status === 'unverified').map(row => row.id), spec.unsupported)
          if (spec.missing) assert.deepEqual(rows.filter(row => row.status === 'not_found').map(row => row.id), spec.missing)
          cold = rows
          return active.observed
        })
        if (cold && round === 1) await check(module, round, 'batch-duplicate', async () => {
          const input = [qids[0], qids[0], qids[1]]
          const duplicate = await regions.getByIds(input, { includePath: true })
          assert.deepEqual(batchRows(duplicate), [cold[0], cold[0], cold[1]])
          assert.equal(active.requests.length, 0)
          return { duplicate: true }
        })
      } finally { await regions.close() }
    }
    if (round > 1) return
    const city = open(module, directory, 'cn-a', 'zh-CN')
    const stress = open(module, directory, 'cn-stress', 'zh-CN')
    try {
      const collected = first?.items.map(item => item.id) ?? []
      if (first?.nextCursor) {
        let cursor = first.nextCursor
        for (let number = 2; number <= 4 && cursor; number++) {
          await check(module, round, 'cn-reopen-page-' + number, async () => {
            const result = await city.listOptions({ ...CN, cursor })
            const view = observed(page(result))
            assert.equal(result.items.length, CN.limit)
            collected.push(...view.ids)
            assert.deepEqual(collected, [...new Set(collected)].sort())
            cursor = result.nextCursor
            return view
          })
        }
        await check(module, round, 'cn-hot', async () => {
          const result = await city.listOptions(CN)
          assert.deepEqual(page(result).ids, page(first).ids)
          assert.equal(active.requests.length, 0)
          return page(result)
        })
      }
      await check(module, round, 'cn-limit-20', async () => {
        const result = await stress.listOptions({ ...CN, limit: 20 })
        assert.equal(result.items.length, 20)
        assert.ok(result.nextCursor)
        if (first) assert.deepEqual(collected, page(result).ids)
        return page(result)
      })
    } finally { await city.close(); await stress.close() }
    const paris = open(module, directory, 'paris-a', 'en-US')
    const offline = open(module, directory, 'cn-a', 'zh-CN', true)
    try {
      await check(module, round, 'paris-reopen', async () => {
        const result = await paris.search('Paris', PARIS)
        assert.ok(result.items.some(item => item.id === 'Q830149' && item.selectable))
        return page(result)
      })
      if (first?.nextCursor) {
        await check(module, round, 'cn-offline-reopen', async () => {
          const result = await offline.listOptions(CN)
          assert.deepEqual(page(result).ids, page(first).ids)
          assert.equal(active.requests.length, 0)
          return page(result)
        })
      }
    } finally { await paris.close(); await offline.close() }
  }

  async function geography(module) {
    const directory = 'controls-' + module.version
    const regions = open(module, directory, 'zhejiang-options', 'zh-CN')
    const yiwu = open(module, directory, 'yiwu-search', 'zh-CN')
    const hongKong = open(module, directory, 'hong-kong', 'zh-CN')
    const singapore = open(module, directory, 'singapore', 'zh-CN')
    try {
      const zhejiang = { countryCode: 'CN', withinId: 'Q16967', role: 'city' }
      let cursor
      const ids = []
      for (let number = 1; number <= 2; number++) {
        await check(module, 1, 'zhejiang-cross-layer-page-' + number, async () => {
          const list = await regions.listOptions({ ...zhejiang, sort: 'id', cursor })
          const seen = observed(page(list))
          cursor = list.nextCursor ?? undefined
          ids.push(...seen.ids)
          assert.deepEqual(ids, [...new Set(ids)].sort())
          if (!cursor) assert.ok(ids.includes('Q1011138'))
          return seen
        })
        if (!cursor) break
      }
      assert.ok(pause || !cursor || ids.includes('Q1011138'), 'Yiwu must be reachable by normal pagination')
      await check(module, 1, 'zhejiang-yiwu', async () => {
        const result = await yiwu.search('义乌', zhejiang)
        assert.ok(result.items.some(item => item.id === 'Q1011138' && item.selectable))
        return page(result)
      })
      await check(module, 1, 'hong-kong-sha-tin', async () => {
        const result = await hongKong.search('沙田区', { countryCode: 'HK', role: 'county' })
        assert.ok(result.items.some(item => item.id === 'Q15019' && item.selectable && item.countryCode === 'HK'))
        return page(result)
      })
      await check(module, 1, 'hong-kong-iso-selection', async () => {
        const result = await hongKong.validateSelection('Q15019', { countryCode: 'CN', role: 'county' })
        assert.equal(result.status, 'invalid')
        assert.equal(result.reason, 'COUNTRY_MISMATCH')
        return { status: result.status, reason: result.reason }
      })
      await check(module, 1, 'singapore-city-state', async () => {
        const result = await singapore.listOptions({ countryCode: 'SG', role: 'city', includeSelf: true })
        assert.ok(result.items.some(item => item.id === 'Q334' && item.selectable &&
          item.roles.includes('city') && item.roles.includes('country')))
        return page(result)
      })
    } finally { await Promise.all([regions.close(), yiwu.close(), hongKong.close(), singapore.close()]) }
  }

  try {
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, timeoutMs: TIMEOUT,
      versions: versions.map(module => module.version), rounds: Number(rounds),
      batch: qids ? createHash('sha256').update(JSON.stringify(qids)).digest('hex') : 'missing' }))
    for (let round = 1; round <= Number(rounds) && !pause; round++) {
      for (const module of round % 2 ? versions : [...versions].reverse()) await run(module, round)
    }
    const target = versions.at(-1)
    for (const module of versions) await geography(module)
    const measured = [...samples.values()]
    const failures = Object.fromEntries(versions.map(module =>
      [module.version, measured.filter(sample => sample.version === module.version && !sample.ok).length]))
    const changed = measured.filter(sample => versions.length > 1 && sample.version === target.version && sample.ok &&
      samples.get(JSON.stringify([versions[0].version, sample.phase, sample.name]))?.ok &&
      JSON.stringify(samples.get(JSON.stringify([versions[0].version, sample.phase, sample.name])).result) !== JSON.stringify(sample.result))
      .map(({ phase, name }) => ({ phase, name }))
    const batchChecks = measured.filter(sample => sample.version === target.version && sample.name === 'batch-50')
    const batchValidated = batchChecks.length === Number(rounds) && batchChecks.every(sample => sample.ok)
    console.log(JSON.stringify({ failures, changed, pausedForUpstream: pause, batchValidated }))
    if (failures[target.version] || changed.length || pause || (qids && !batchValidated)) process.exitCode = 1
  } finally {
    globalThis.fetch = nativeFetch
    rmSync(root, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
