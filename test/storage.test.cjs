'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { setImmediate: tick } = require('node:timers/promises')
const { instance, TestSource, dataFile, directories, deferred, delay, raw, stmt } = require('./fixture.cjs')
const { DAY, RegionsError } = require('../src/model.cjs')
const { classify } = require('../src/wikidata.cjs')
const { RULE_VERSION } = require('../src/wikidata.cjs')

const execute = promisify(execFile)
const worker = join(__dirname, 'worker.cjs')
const fullList = (regions, id) => regions.listChildren(id, { limit: 100 })
const ids = result => result.items.map(item => item.id)

async function killAfter(mode, database, expected) {
  const child = spawn(process.execPath, [worker, mode, database], { stdio: ['ignore', 'pipe', 'pipe'] })
  let buffer = ''
  const state = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Worker did not reach the requested transaction checkpoint'))
    }, 4000)
    child.on('error', reject)
    child.stdout.on('data', data => {
      buffer += data
      if (buffer.includes(expected)) child.kill('SIGKILL')
    })
    child.stderr.on('data', data => { buffer += data })
    child.on('exit', (code, signal) => {
      clearTimeout(timeout)
      resolve({ code, signal })
    })
  })
  assert.match(buffer, new RegExp(expected))
  assert.equal(state.signal, 'SIGKILL')
}

function readStatus(database) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    return { version: db.prepare('PRAGMA user_version').get().user_version,
      integrity: db.prepare('PRAGMA integrity_check').get().integrity_check }
  } finally { db.close() }
}

function turnIntoV1(database) {
  const db = new DatabaseSync(database)
  try { db.exec('DROP TABLE refresh_errors; PRAGMA user_version=1') }
  finally { db.close() }
}

async function savedV1(t) {
  const { regions, database } = instance(t)
  await fullList(regions, 'Q15175')
  await regions.close()
  turnIntoV1(database)
  return database
}

test('D50 process interruption within a real refresh transaction preserves the prior data', async t => {
  const { regions, database, source } = instance(t)
  const previous = await fullList(regions, 'Q15175')
  await regions.close()
  await killAfter('kill-refresh', database, 'entities-written-before-scope')
  const reloaded = instance(t, { database, offline: true, requireExisting: true }, source).regions
  assert.equal((await reloaded.getById('Q16572')).name, 'Guangzhou')
  assert.deepEqual(ids(await fullList(reloaded, 'Q15175')), ids(previous))
  assert.deepEqual(readStatus(database), { version: 2, integrity: 'ok' })
})

test('D51 100 concurrent calls merge and aborted siblings keep their own budgets', async t => {
  const { regions, source } = instance(t)
  const started = deferred()
  const release = deferred()
  source.hooks.children = async (_, signal) => {
    started.resolve()
    await delay(release, signal)
  }
  const controller = new AbortController()
  const gone = regions.listChildren('Q15175', { signal: controller.signal })
  const impatient = regions.listChildren('Q15175', { timeoutMs: 20 })
  const goneRefusal = assert.rejects(gone, { code: 'ABORTED' })
  const impatience = assert.rejects(impatient, { code: 'UPSTREAM_TIMEOUT' })
  const callers = Array.from({ length: 100 }, () => regions.listChildren('Q15175'))
  await started.promise
  controller.abort()
  await Promise.all([goneRefusal, impatience])
  release.resolve()
  const results = await Promise.all(callers)
  assert.ok(results.every(result => result.items.length === 6))
  assert.equal(source.calls.filter(call => call.kind === 'children').length, 1)
  assert.equal(source.calls.filter(call => call.kind === 'entities' && call.args[0].includes('Q15175')).length, 1)
})

test('S01 search hit cannot establish a complete Guangdong roster', async t => {
  const { regions, source } = instance(t)
  const search = await regions.search('广州', { searchLanguage: 'zh-CN', language: 'en', countryCode: 'CN' })
  assert.deepEqual(ids(search), ['Q16572'])
  const cn = await regions.listChildren('Q15175', { language: 'zh-CN', limit: 100 })
  assert.equal(cn.items.length, 6)
  const calls = source.calls.length
  const en = await regions.listChildren('Q15175', { language: 'en', limit: 100 })
  assert.deepEqual(new Set(ids(cn)), new Set(ids(en)))
  assert.equal(source.calls.length, calls)
})

test('S02 179 and 180 days, one access-triggered refresh, disabling only automatic update', async t => {
  const { regions, source, clock, database } = instance(t, { refreshInterval: 180 })
  const first = await fullList(regions, 'Q15175')
  clock.value += 179 * DAY
  const before = source.calls.length
  const hot = await fullList(regions, 'Q15175')
  assert.equal(hot.meta.stale, false)
  assert.equal(source.calls.length, before)
  clock.value += DAY
  await tick()
  assert.equal(source.calls.length, before)
  const release = deferred()
  const entered = deferred()
  source.hooks.children = async (_, signal) => { entered.resolve(); await delay(release, signal) }
  const ten = await Promise.all(Array.from({ length: 10 }, () => fullList(regions, 'Q15175')))
  await entered.promise
  assert.ok(ten.every(page => page.meta.stale && page.meta.fetchedAt === first.meta.fetchedAt))
  assert.equal(source.calls.filter(call => call.kind === 'children').length, 2)
  release.resolve()
  await regions.work.drain()
  const disabled = instance(t, { database }, source).regions
  clock.value += 181 * DAY
  const count = source.calls.length
  assert.equal((await fullList(disabled, 'Q15175')).meta.stale, true)
  assert.equal(source.calls.length, count)
  await disabled.refreshChildren('Q15175')
  assert.equal(source.calls.length, count + 1)
  await disabled.getById('Q65')
  assert.equal(source.calls.length, count + 2)
})

test('S03 explicit preload then zero-network offline process and refresh refusal', async t => {
  const { regions, source, database } = instance(t)
  const output = await regions.preload({ countries: ['CN'], depth: 1 })
  assert.deepEqual(output.succeeded.map(item => item.scope), ['countries','CN'])
  assert.deepEqual(output.failures, [])
  await regions.close()
  const before = source.calls.length
  const offline = instance(t, { database, offline: true }, source).regions
  assert.ok((await offline.listCountries()).items.length)
  assert.ok((await offline.listChildren('Q148')).items.length)
  await assert.rejects(offline.listChildren('Q65'), { code: 'OFFLINE_MISS' })
  await assert.rejects(offline.refresh('Q148'), { code: 'OFFLINE_MISS' })
  await assert.rejects(offline.refreshChildren(), { code: 'OFFLINE_MISS' })
  assert.equal(source.calls.length, before)
})

test('S04 moving a current entity propagates to lists, options, codes, path and validation', async t => {
  const { regions, source } = instance(t)
  const old = await fullList(regions, 'Q15175')
  await fullList(regions, 'Q310')
  const global = { countryCode: 'CN', role: 'city' }
  await regions.listOptions(global)
  const pick = old.items.find(item => item.id === 'Q16572')
  source.change('Q16572', raw => { raw.statements.P131 = [stmt('Q310')]; raw.statements.P300 = [stmt('CN-X1')]; return raw })
  await regions.refresh('Q16572')
  assert.equal((await fullList(regions, 'Q15175')).meta.coverage, 'partial')
  assert.ok(!ids(await fullList(regions, 'Q15175')).includes('Q16572'))
  assert.equal((await regions.listOptions(global)).meta.reason, 'NEEDS_REVALIDATION')
  await regions.refreshChildren('Q310')
  await regions.refreshChildren('Q15175')
  assert.ok(ids(await fullList(regions, 'Q310')).includes('Q16572'))
  assert.ok(!ids(await fullList(regions, 'Q15175')).includes('Q16572'))
  assert.deepEqual((await regions.getPath('Q16572')).path.map(row => row.id), ['Q148', 'Q310', 'Q16572'])
  assert.equal((await regions.resolveCode({ scheme: 'ISO_3166_2', code: 'CN-X1', withinId: 'Q310' })).id, 'Q16572')
  assert.equal((await regions.validateSelection(pick, { withinId: 'Q15175', role: 'city' })).reason, 'VERSION_CHANGED')
  assert.equal((await regions.listOptions({ ...global, refresh: true })).meta.coverage, 'fetched')
})

test('S05 failures never advance last success or replace a usable scope', async t => {
  const { regions, source, clock, database } = instance(t)
  const previous = await fullList(regions, 'Q15175')
  const stable = async () => {
    const after = await fullList(regions, 'Q15175')
    assert.equal(after.meta.fetchedAt, previous.meta.fetchedAt)
    assert.deepEqual(ids(after), ids(previous))
  }
  source.hooks.children = () => { throw new RegionsError('RATE_LIMITED', 'limited', { retryable: true, retryAfterMs: 30000 }) }
  await assert.rejects(regions.refreshChildren('Q15175'), { code: 'RATE_LIMITED', retryAfterMs: 30000 })
  await stable()
  const before = source.calls.length
  await assert.rejects(regions.refreshChildren('Q15175'), { code: 'RATE_LIMITED' })
  assert.equal(source.calls.length, before)
  clock.value += 35000
  source.hooks.children = (_, signal) => delay(deferred(), signal)
  await assert.rejects(regions.refreshChildren('Q15175', { timeoutMs: 30 }), { code: 'UPSTREAM_TIMEOUT' })
  await stable()
  source.hooks.children = () => ({ ...source.records([]), ids: [], complete: true })
  await assert.rejects(regions.refreshChildren('Q15175'), { code: 'UPSTREAM_INVALID' })
  await stable()
  clock.value += 35000
  source.hooks.children = () => ({ ...source.records(['Q16572']), ids: ['Q16572'], complete: false, after: 'Q16572' })
  await assert.rejects(regions.refreshChildren('Q15175'), { code: 'UPSTREAM_INVALID' })
  await stable()

  clock.value += 35000
  const older = new TestSource(clock)
  const oldResponse = deferred()
  const began = deferred()
  older.hooks.children = (_, signal) => { began.resolve(); return delay(oldResponse, signal) }
  const left = instance(t, { database }, older).regions
  const pending = left.refreshChildren('Q15175')
  await began.promise
  source.hooks.children = undefined
  source.change('Q16572', raw => { raw.labels.en = 'Newest'; return raw })
  await regions.refreshChildren('Q15175')
  const oldIds = ids(previous)
  oldResponse.resolve({ ...older.records(oldIds), ids: oldIds, complete: true })
  await pending
  assert.equal((await left.getById('Q16572')).name, 'Newest')
  assert.equal(readStatus(database).integrity, 'ok')
})

test('S06 correction and additional language keep selection versions', async t => {
  const { regions, source } = instance(t)
  const before = await regions.getById('Q15174', { language: 'fr', includePath: true })
  assert.equal(before.fallback, true)
  source.change('Q15174', raw => { raw.labels.fr = 'Nouveau nom'; return raw })
  const update = await regions.refresh('Q15174')
  assert.deepEqual(update.changes.changed, ['Q15174'])
  const after = await regions.getById('Q15174', { language: 'fr', includePath: true })
  assert.equal(after.name, 'Nouveau nom')
  assert.equal(after.fallback, false)
  assert.equal(after.dataVersion, before.dataVersion)
})

test('S07 fixed absolute path survives new working directory, relative path resolves anew', async t => {
  const { regions, database } = instance(t)
  const first = await regions.listCountries()
  await regions.close()
  const other = directories()
  const restarted = await execute(process.execPath, [worker, 'restart', database], { cwd: other, timeout: 7000 })
  const result = JSON.parse(restarted.stdout)
  assert.equal(result.calls, 0)
  assert.equal(result.count, first.items.length)
  assert.equal(result.databasePath, database)
  const relative = await execute(process.execPath, [worker, 'restart', basename(database)], { cwd: other, timeout: 7000 })
  assert.notEqual(JSON.parse(relative.stdout).databasePath, database)
  assert.equal(JSON.parse(relative.stdout).calls, 1)
})

test('S08 wrong filename, empty database, business database and read-only destination', async t => {
  const missing = dataFile()
  for (const path of [missing, dataFile()]) {
    if (path !== missing) writeFileSync(path, '')
    const { regions } = instance(t, { database: path, requireExisting: true })
    await assert.rejects(regions.listCountries(), { code: 'STORAGE_ERROR' })
  }
  assert.equal(existsSync(missing), false)
  const businessFile = dataFile()
  const other = new DatabaseSync(businessFile)
  other.exec('CREATE TABLE orders(item TEXT); INSERT INTO orders VALUES (\'preserved\')')
  other.close()
  const fingerprint = readFileSync(businessFile)
  const { regions } = instance(t, { database: businessFile })
  await assert.rejects(regions.listCountries(), { code: 'STORAGE_ERROR' })
  assert.deepEqual(readFileSync(businessFile), fingerprint)

  if (process.platform === 'linux' && process.getuid?.() === 0 && existsSync('/usr/bin/setpriv')) {
    const readOnly = dataFile()
    chmodSync(dirname(readOnly), 0o500)
    try {
      await assert.rejects(execute('/usr/bin/setpriv', ['--bounding-set=-dac_override,-dac_read_search',
        process.execPath, worker, 'check-readonly', readOnly], { timeout: 7000 }), /STORAGE_ERROR/)
      assert.equal(existsSync(readOnly), false)
    } finally { chmodSync(dirname(readOnly), 0o700) }
  }
})

test('S09 migration backup failure, SQLite full, interruption, legacy and real restoration', async t => {
  const database = await savedV1(t)
  const broken = instance(t, { database, requireExisting: true }, new TestSource(), {
    backup: async () => { throw new Error('Simulated backup I/O error') }
  }).regions
  await assert.rejects(fullList(broken, 'Q15175'), { code: 'STORAGE_ERROR' })
  assert.deepEqual(readStatus(database), { version: 1, integrity: 'ok' })
  await assert.rejects(execute(process.execPath, [worker, 'migration-full', database], { timeout: 7000 }),
    error => error.stderr?.includes('"cause":13'))
  assert.deepEqual(readStatus(database), { version: 1, integrity: 'ok' })
  await killAfter('kill-migration', database, 'migration-backup-ready')
  assert.deepEqual(readStatus(database), { version: 1, integrity: 'ok' })
  const migrated = instance(t, { database, requireExisting: true, offline: true }).regions
  assert.ok((await fullList(migrated, 'Q15175')).items.length)
  assert.deepEqual(readStatus(database), { version: 2, integrity: 'ok' })
  await assert.rejects(execute(process.execPath, [worker, 'legacy', database], { timeout: 7000 }), /STORAGE_INCOMPATIBLE/)
  const copies = readdirSync(dirname(database)).filter(name => name.endsWith('.backup'))
  assert.ok(copies.length >= 2)
  const restore = dataFile()
  copyFileSync(join(dirname(database), copies[0]), restore)
  const oldReader = await execute(process.execPath, [worker, 'legacy', restore], { timeout: 7000 })
  assert.ok(Number(oldReader.stdout) > 0)
  const restored = instance(t, { database: restore, offline: true, requireExisting: true }).regions
  assert.equal((await restored.getById('Q16572')).name, 'Guangzhou')
  assert.equal(readStatus(restore).integrity, 'ok')
  const future = dataFile()
  copyFileSync(join(dirname(database), copies[0]), future)
  const next = new DatabaseSync(future)
  next.exec('PRAGMA user_version = 99')
  next.close()
  const rejected = instance(t, { database: future, requireExisting: true }).regions
  await assert.rejects(rejected.refresh('Q16572'), { code: 'STORAGE_INCOMPATIBLE' })
  assert.equal(readStatus(future).version, 99)
})

test('S10 concurrent startup, bounded SQLite lock and single migration', async t => {
  const database = dataFile()
  const start = () => execute(process.execPath, [worker, 'initialize', database], { timeout: 7000 })
  const initializing = new DatabaseSync(database)
  try {
    initializing.exec('BEGIN IMMEDIATE')
    await assert.rejects(start(), error => /STORAGE_BUSY/.test(error.stderr))
  } finally {
    initializing.exec('ROLLBACK')
    initializing.close()
  }
  const results = await Promise.allSettled([start(), start(), start(), start()])
  assert.ok(results.some(result => result.status === 'fulfilled'),
    results.map(result => result.reason?.stderr).filter(Boolean).join('\n'))
  for (const result of results) {
    if (result.status === 'fulfilled') assert.equal(JSON.parse(result.value.stdout).count, 5)
    else assert.match(result.reason.stderr, /STORAGE_BUSY/)
  }
  assert.deepEqual(readStatus(database), { version: 2, integrity: 'ok' })
  const locked = new DatabaseSync(database)
  const { regions } = instance(t, { database })
  await regions.listCountries()
  locked.exec('BEGIN IMMEDIATE')
  const startTime = performance.now()
  try {
    await assert.rejects(regions.refresh('Q148'), { code: 'STORAGE_BUSY', retryable: true })
    assert.ok(performance.now() - startTime < 2000)
  } finally {
    locked.exec('ROLLBACK')
    locked.close()
  }
  const legacy = await savedV1(t)
  const upgrade = () => execute(process.execPath, [worker, 'initialize', legacy], { timeout: 7000 })
  const upgraded = await Promise.allSettled([upgrade(), upgrade(), upgrade()])
  assert.ok(upgraded.some(result => result.status === 'fulfilled'))
  for (const result of upgraded) if (result.status === 'rejected') assert.match(result.reason.stderr, /STORAGE_BUSY/)
  assert.equal(readdirSync(dirname(legacy)).filter(name => name.endsWith('.backup')).length, 1)
})

test('S11 changing classifier re-evaluates local evidence and keeps missing evidence pending', async t => {
  const { regions, source, database } = instance(t)
  await fullList(regions, 'Q15175')
  await regions.close()
  const before = source.calls.length
  const classifier = (raw, id, revision, now) => {
    if (id === 'Q7001') return undefined
    const entity = classify(raw, id, revision, now)
    if (id === 'Q7002') return { ...entity, roles: ['county'], type: 'corrected_county' }
    return entity
  }
  const offline = instance(t, { database, offline: true }, source, { ruleVersion: RULE_VERSION + 1, classify: classifier }).regions
  const updated = await offline.getById('Q7002')
  assert.deepEqual(updated.roles, ['county'])
  assert.equal((await offline.getById('Q7001')).status, 'unverified')
  assert.equal((await fullList(offline, 'Q15175')).meta.reason, 'NEEDS_REVALIDATION')
  assert.equal(source.calls.length, before)
  const online = instance(t, { database }, source, { ruleVersion: RULE_VERSION + 1, classify: classifier }).regions
  assert.equal((await fullList(online, 'Q15175')).meta.reason, 'NEEDS_REVALIDATION')
  await tick()
  assert.equal(source.calls.length, before)
})

test('S12 sibling cancellation, close in-flight, repeated close and restart', async t => {
  const { regions, source, database } = instance(t)
  const release = deferred()
  const began = deferred()
  source.hooks.children = async (_, signal) => { began.resolve(); await delay(release, signal) }
  const caller = new AbortController()
  const first = regions.listChildren('Q15175', { signal: caller.signal })
  const second = regions.listChildren('Q15175')
  await began.promise
  caller.abort()
  await assert.rejects(first, { code: 'ABORTED' })
  release.resolve()
  assert.equal((await second).items.length, 6)
  const active = deferred()
  source.hooks.children = (_, signal) => { active.resolve(); return delay(deferred(), signal) }
  const open = regions.refreshChildren('Q15175')
  const rejected = assert.rejects(open, { code: 'CLOSED' })
  await active.promise
  await regions.close()
  await rejected
  await regions.close()
  await assert.rejects(regions.listCountries(), { code: 'CLOSED' })
  const offline = instance(t, { database, offline: true }, source).regions
  assert.equal((await fullList(offline, 'Q15175')).items.length, 6)
  assert.equal(readStatus(database).integrity, 'ok')
})

test('S11 a known effective-date boundary updates from stored evidence without a fetch', async t => {
  const { regions, source, clock, database } = instance(t)
  source.change('Q16572', value => {
    value.statements.P576 = [stmt(clock.value + DAY)]
    return value
  })
  const old = await fullList(regions, 'Q15175')
  assert.ok(ids(old).includes('Q16572'))
  clock.value += DAY
  const count = source.calls.length
  const offline = instance(t, { database, offline: true }, source).regions
  assert.equal((await offline.getById('Q16572')).status, 'historical')
  assert.ok(!ids(await fullList(offline, 'Q15175')).includes('Q16572'))
  assert.equal(source.calls.length, count)
})
