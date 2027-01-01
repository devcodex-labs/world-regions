'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const { instance, TestSource, raw, stmt, deferred, delay, ROOT } = require('./fixture.cjs')
const { RegionsError } = require('../src/model.cjs')

const option = (withinId, role) => ({ withinId, role })
const list = (regions, id, options = {}) => regions.listChildren(id, { limit: 100, ...options })
const ids = rows => rows.map(row => row.id)
const sample = id => ({ id, dataVersion: undefined })

test('D01 country entries and string identity', async t => {
  const { regions } = instance(t)
  const { items, meta } = await regions.listCountries({ language: 'zh-CN' })
  assert.equal(meta.coverage, 'fetched')
  assert.equal(new Set(items.map(item => item.countryCode)).size, items.length)
  assert.equal(items.find(item => item.countryCode === 'NA').name, 'Namibia')
  assert.equal(items.find(item => item.countryCode === 'CN').name, '中国')
})

test('D02 each allowed role can be a terminal choice', async t => {
  const { regions } = instance(t)
  for (const [id, role] of [['Q148', 'country'], ['Q15175', 'province'], ['Q16572', 'city']]) {
    assert.equal((await regions.validateSelection(id, { countryCode: 'CN', role })).status, 'valid')
  }
})

test('D03 cold country city paging never preloads child scopes', async t => {
  for (const [countryCode, countryId, parentId] of [['CN','Q148','Q15175'],['US','Q30','Q104994']]) {
    const { regions, source } = instance(t)
    for (let index = 100; index < 170; index++) source.map.set('Q96' + index, {
      id: 'Q96' + index, revision: 1, raw: raw('City ' + index, { P31: [countryCode === 'CN' ? 'Q748149' : 'Q1093829'],
        P131: [index < 108 ? 'Q99001' : parentId], P17: [countryId] })
    })
    const input = { countryCode, role: 'city', limit: 20 }
    const first = await regions.listOptions(input)
    const next = await regions.listOptions({ ...input, cursor: first.nextCursor })
    assert.equal(first.items.length, 20)
    assert.equal(next.items.length, 20)
    assert.equal(new Set(ids([...first.items, ...next.items])).size, 40)
    assert.equal(first.meta.coverage, 'partial')
    assert.equal(source.calls.filter(row => row.kind === 'options').length, 2)
    assert.equal(source.calls.filter(row => row.kind === 'children').length, 0)
  }
})

test('D03 verified surplus serves the next page without another acquisition', async t => {
  const { regions, source } = instance(t)
  for (let index = 100; index < 170; index++) source.map.set('Q97' + index, {
    id: 'Q97' + index, revision: 1, raw: raw('City ' + index, {
      P31: ['Q748149'], P131: ['Q15175'], P17: ['Q148']
    })
  })
  const input = { countryCode: 'CN', role: 'city', limit: 20 }
  const first = await regions.listOptions(input)
  const before = source.calls.length
  const second = await regions.listOptions({ ...input, cursor: first.nextCursor })
  assert.equal(source.calls.length, before)
  assert.equal(second.items.length, 20)
  assert.equal(new Set(ids([...first.items, ...second.items])).size, 40)
})

test('D04 resolve a clear subdivision code before loading only its children', async t => {
  const { regions, source } = instance(t)
  const code = await regions.resolveCode({ scheme: 'ISO_3166_2', code: 'cn-gd' })
  assert.equal(code.status, 'matched')
  const gd = await list(regions, code.id)
  assert.ok(gd.items.some(item => item.id === 'Q16572'))
  source.change('Q310', record => { record.statements.P300 = [stmt('CN-GD')]; return record })
  await regions.refresh('Q310')
  assert.equal((await regions.resolveCode({ scheme: 'ISO_3166_2', code: 'CN-GD' })).status, 'ambiguous')
  assert.equal((await regions.resolveCode({ scheme: 'ISO_3166_2', code: 'CN-XX' })).status, 'unverified')
})

test('D05 tree nodes and selectable role choices differ', async t => {
  const { regions } = instance(t)
  const tree = await list(regions, 'Q15174')
  assert.equal(tree.items.length, 11)
  assert.equal(tree.items.find(item => item.id === 'Q276982').selectable, false)
  const county = await regions.listOptions(option('Q15174', 'county'))
  assert.equal(county.items.length, 9)
  assert.ok(county.items.every(item => item.selectable && item.roles.includes('county')))
})

test('D06 hasChildren reports known children, known leaf and unknown', async t => {
  const { regions } = instance(t)
  let result = await list(regions, 'Q15175')
  assert.equal(result.items.find(item => item.id === 'Q15174').hasChildren, null)
  assert.equal(result.items.find(item => item.id === 'Q59218').hasChildren, false)
  await list(regions, 'Q15174')
  result = await list(regions, 'Q15175')
  assert.equal(result.items.find(item => item.id === 'Q15174').hasChildren, true)
})

test('D07 Guangdong, Shenzhen, Nanshan and same name in another province', async t => {
  const { regions } = instance(t)
  assert.ok(ids((await list(regions, 'Q15175')).items).includes('Q15174'))
  const city = await list(regions, 'Q15174')
  const selected = city.items.find(item => item.id === 'Q533836')
  assert.equal(selected.name, 'Nanshan')
  assert.equal((await regions.validateSelection(selected, { withinId: 'Q15174', role: 'county' })).status, 'valid')
  assert.equal((await regions.validateSelection('Q8002', { withinId: 'Q15174', role: 'county' })).status, 'invalid')
})

test('D08 direct municipality has multiple roles and only one path occurrence', async t => {
  const { regions } = instance(t)
  const withSelf = await regions.listOptions({ ...option('Q956', 'city'), includeSelf: true })
  assert.ok(ids(withSelf.items).includes('Q956'))
  const without = await regions.listOptions(option('Q956', 'city'))
  assert.ok(!ids(without.items).includes('Q956'))
  const path = await regions.getPath('Q956')
  assert.deepEqual(ids(path.path), ['Q148', 'Q956'])
  assert.deepEqual((await regions.getById('Q956')).roles, ['city', 'province'])
})

test('D09 coverage differentiates no applicable level, unresolved, empty filter and failure', async t => {
  const { regions, source, database } = instance(t)
  const leaf = await list(regions, 'Q59218')
  assert.equal(leaf.meta.coverage, 'not_applicable')
  const unclear = await list(regions, 'Q8051')
  assert.equal(unclear.meta.coverage, 'unknown')
  assert.equal(unclear.meta.reason, 'INSUFFICIENT_DATA')
  await regions.listOptions(option('Q15174', 'county'))
  const empty = await regions.listOptions({ ...option('Q15174', 'county'), query: 'No Match' })
  assert.equal(empty.meta.coverage, 'fetched')
  assert.equal(empty.meta.reason, 'NO_MATCH')
  const offline = instance(t, { database, offline: true }, source).regions
  await assert.rejects(offline.listChildren('Q1490'), { code: 'OFFLINE_MISS' })
  source.hooks.children = (_, signal) => delay(deferred(), signal)
  await assert.rejects(regions.listChildren('Q8010', { timeoutMs: 25 }), { code: 'UPSTREAM_TIMEOUT' })
})

test('D10 parent change, remove, reset and cancel restore form state', async () => {
  const { createFormState } = await import('../examples/forms.mjs')
  const form = createFormState([sample('Q1')])
  form.setParent('Q2')
  assert.deepEqual(form.values(), [])
  form.add(sample('Q3'))
  form.remove('Q3')
  form.reset()
  assert.deepEqual(form.values(), [])
  form.restore()
  assert.deepEqual(ids(form.values()), ['Q1'])
})

test('D11 latest response wins, retry leaves current selections intact', async () => {
  const { createFormState } = await import('../examples/forms.mjs')
  const form = createFormState([sample('Q1')])
  const response = deferred()
  const late = form.load(() => response.promise)
  const latest = await form.load(() => Promise.resolve('latest'))
  assert.equal(latest.value, 'latest')
  response.resolve('late')
  assert.equal((await late).status, 'obsolete')
  assert.equal((await form.load(() => Promise.reject(new Error('transient')))).status, 'failed')
  assert.equal((await form.load(() => Promise.resolve(42))).value, 42)
  assert.deepEqual(ids(form.values()), ['Q1'])
})

test('D12 multipage deduped selection, order and limit', async () => {
  const { createFormState } = await import('../examples/forms.mjs')
  const form = createFormState([], 2)
  assert.equal(form.add(sample('Q2')), true)
  assert.equal(form.add(sample('Q2')), true)
  assert.equal(form.add(sample('Q1')), true)
  assert.equal(form.add(sample('Q3')), false)
  assert.deepEqual(ids(form.values()), ['Q2', 'Q1'])
  form.remove('Q2')
  assert.ok(form.add(sample('Q3')))
})

test('D13 global, country, ancestor and offline searches are distinct', async t => {
  const { regions, source, database } = instance(t)
  const global = await regions.search('Nanshan', { role: 'county' })
  assert.deepEqual(new Set(ids(global.items)), new Set(['Q533836', 'Q8002']))
  const cn = await regions.search('Nanshan', { countryCode: 'CN', role: 'county' })
  assert.equal(cn.items.length, 2)
  const sz = await regions.search('Nanshan', option('Q15174', 'county'))
  assert.deepEqual(ids(sz.items), ['Q533836'])
  source.hooks.search = () => { throw new RegionsError('UPSTREAM_UNAVAILABLE', 'network unavailable', { retryable: true }) }
  const fallback = await regions.search('Nanshan', { role: 'county' })
  assert.equal(fallback.meta.coverage, 'partial')
  assert.equal(fallback.meta.reason, 'UPSTREAM_UNAVAILABLE')
  const offline = instance(t, { database, offline: true }, source).regions
  const before = source.calls.length
  const cold = await offline.search('Nanshan', { role: 'county' })
  assert.equal(cold.meta.reason, 'LOCAL_ONLY')
  assert.equal(cold.items.length, 2)
  assert.equal(source.calls.length, before)
})

test('D14 enforce role filters and reject contradictory country and parent', async t => {
  const { regions } = instance(t)
  const result = await regions.search('Nanshan', { countryCode: 'CN', role: 'city' })
  assert.equal(result.items.length, 0)
  await assert.rejects(regions.listOptions({ ...option('Q15174','county'), countryCode: 'US' }), { code: 'INVALID_ARGUMENT' })
})

test('D15 case, punctuation, accents, aliases and original labels', async t => {
  const { regions } = instance(t)
  const a = await regions.search('  sao, TOWN  ', { role: 'city' })
  assert.equal(a.items.length, 2)
  assert.ok(a.items.every(item => item.name === 'São-Town'))
  const b = await regions.search('guang-zhou', { role: 'city' })
  assert.deepEqual(ids(b.items), ['Q16572'])
})

test('D16 search and display languages are independent and use evidence', async t => {
  const { regions, source } = instance(t)
  const cn = await regions.search('广州', { searchLanguage: 'zh-CN', language: 'en', role: 'city' })
  assert.equal(cn.items[0].name, 'Guangzhou')
  const gb = await regions.search('Guangzhou', { searchLanguage: 'en', language: 'zh-TW', role: 'city' })
  assert.equal(gb.items[0].name, '廣州')
  assert.equal(cn.items[0].id, gb.items[0].id)
  assert.match(source.calls.find(row => row.kind === 'search').args[1], /^zh-CN$/)
  assert.deepEqual(ids((await regions.search('GZ', { searchLanguage: 'en', role: 'city' })).items), ['Q16572'])
  assert.deepEqual(ids((await regions.search('guangzhou shi', { role: 'city' })).items), [])
  assert.equal((await regions.getById('Q16572', { language: 'yue' })).resolvedLanguage, 'yue')
})

test('D17 distinguish same name and same parent across page boundary', async t => {
  const { regions } = instance(t)
  await regions.listOptions(option('Q15175', 'city'))
  const options = { ...option('Q15175', 'city'), limit: 1 }
  const first = await regions.search('São-Town', options)
  const next = await regions.search('São-Town', { ...options, cursor: first.nextCursor })
  assert.equal(first.items[0].name, next.items[0].name)
  assert.notEqual(first.items[0].label, next.items[0].label)
  assert.deepEqual(ids([...first.items, ...next.items]), ['Q7001', 'Q7002'])
})

test('D18 punctuation-only search does not touch the network', async t => {
  const { regions, source } = instance(t)
  for (const value of [' ', '\t', '?!。—']) await assert.rejects(regions.search(value), { code: 'INVALID_ARGUMENT' })
  assert.equal(source.calls.length, 0)
})

test('D19 all local pages are ordered and complete without duplicates', async t => {
  const { regions, source } = instance(t)
  const expected = ids((await list(regions, 'Q15174')).items)
  const seen = []
  let cursor
  do {
    const page = await regions.listChildren('Q15174', { limit: 3, cursor })
    seen.push(...ids(page.items))
    cursor = page.nextCursor ?? undefined
    if (!cursor) assert.equal(page.meta.coverage, 'fetched')
  } while (cursor)
  assert.deepEqual(seen, expected)
  source.hooks.options = () => ({ ...source.records([]), ids: [], complete: false, reason: 'SCOPE_TOO_BROAD' })
  const partial = await regions.listOptions({ countryCode: 'US', role: 'city' })
  assert.equal(partial.meta.reason, 'SCOPE_TOO_BROAD')
  assert.equal(partial.nextCursor, null)
})

test('D20 new filter, language, ordering or revision invalidates the cursor', async t => {
  const { regions, source } = instance(t)
  const first = await regions.listChildren('Q15174', { limit: 2 })
  for (const change of [{ language: 'zh-CN' }, { sort: 'id' }, { limit: 3 }]) {
    await assert.rejects(regions.listChildren('Q15174', { limit: 2, cursor: first.nextCursor, ...change }), { code: 'CURSOR_INVALID' })
  }
  source.change('Q533836', raw => { raw.labels.en = 'Renamed'; return raw })
  await regions.refresh('Q533836')
  await assert.rejects(regions.listChildren('Q15174', { limit: 2, cursor: first.nextCursor }), { code: 'CURSOR_INVALID' })
  const search = await regions.search('Nanshan', { limit: 1 })
  await assert.rejects(regions.search('Shenzhen', { limit: 1, cursor: search.nextCursor }), { code: 'CURSOR_INVALID' })
})

test('D21 business sorting, page jumps and unknown count', async () => {
  const { tablePage } = await import('../examples/forms.mjs')
  const rows = [{ id: 3, name: 'a' }, { id: 1, name: 'a' }, { id: 2, name: 'b' }]
  assert.equal(tablePage(rows, { page: 2, size: 1, sortBy: 'name' }).items[0].id, 3)
  assert.equal(tablePage(rows, { totalKnown: false }).total, null)
})

test('D22 filter orders through saved ancestors', async () => {
  const { filterOrders } = await import('../examples/forms.mjs')
  const rows = [{ id: 1, region: { id: 'Q1', ancestorIds: ['Q2'] } }, { id: 2, region: { id: 'Q3', ancestorIds: ['Q4'] } }]
  assert.deepEqual(ids(filterOrders(rows, ['Q2'])), [1])
  assert.deepEqual(ids(filterOrders(rows, ['Q2', 'Q4'])), [1, 2])
})

test('D23 single details with path without loading any list', async t => {
  const { regions, source } = instance(t)
  const row = await regions.getById('Q533836', { includePath: true })
  assert.equal(row.pathStatus, 'complete')
  assert.deepEqual(ids(row.path), ['Q148', 'Q15175', 'Q15174', 'Q533836'])
  assert.ok(source.calls.every(call => call.kind === 'entities'))
})

test('D24 refill an option outside the loaded page', async t => {
  const { regions } = instance(t)
  const page = await regions.listChildren('Q15174', { limit: 1 })
  assert.ok(!ids(page.items).includes('Q533836'))
  const option = await regions.getById('Q533836', { format: 'option' })
  assert.equal(option.value, 'Q533836')
  assert.ok(option.label.includes('Q533836'))
})

test('D25 same name selection, persistence and detail use the same identity', async t => {
  const { regions } = instance(t)
  const list = await regions.search('Nanshan', { countryCode: 'CN', role: 'county' })
  const picked = list.items.find(item => item.id === 'Q533836')
  const saved = await regions.validateSelection(picked, { withinId: 'Q15174', role: 'county' })
  await regions.refresh(saved.id)
  const back = await regions.getById(saved.id, { format: 'option' })
  assert.equal(back.label, picked.label)
  assert.equal(back.dataVersion, picked.dataVersion)
})

test('D26 50 results preserve duplicates and merge ancestor batches', async t => {
  const { regions, source } = instance(t)
  const inputs = Array.from({ length: 50 }, (_, index) => ['Q533836', 'Q8002', 'Q8999', 'Q8012'][index % 4])
  const result = await regions.getByIds(inputs, { includePath: true })
  assert.deepEqual(ids(result), inputs.map(item => item === 'Q8999' ? 'Q16572' : item))
  assert.equal(result[0].pathStatus, 'complete')
  assert.equal(result[1].name, result[0].name)
  assert.notDeepEqual(ids(result[0].path), ids(result[1].path))
  assert.equal(result[2].requestedId, 'Q8999')
  assert.equal(result[3].status, 'historical')
  const fetched = source.calls.flatMap(call => call.args[0])
  assert.ok(source.calls.length < 8)
  assert.equal(fetched.filter(item => item === 'Q148').length, 1)
})

test('D27 empty, 200 unique cold IDs and over-limit requests', async t => {
  const { regions, source } = instance(t)
  assert.deepEqual(await regions.getByIds([]), [])
  assert.equal(source.calls.length, 0)
  const ids = Array.from({ length: 200 }, (_, index) => 'Q12' + (1000 + index))
  assert.equal((await regions.getByIds(ids)).length, 200)
  assert.deepEqual(source.calls.map(call => call.args[0].length), [50, 50, 50, 50])
  await assert.rejects(regions.getByIds([...ids, 'Q99']), { code: 'BATCH_LIMIT' })
  assert.equal(source.calls.length, 4)
})

test('D28 complete, unknown, path gap and failed batch maintain sequence', async t => {
  const { regions, source } = instance(t)
  const keys = ['Q65', 'Q8051', 'Q9000', ...Array.from({ length: 55 }, (_, i) => 'Q91' + (100 + i))]
  source.hooks.entities = ([ids]) => {
    if (ids.includes(keys.at(-1))) throw new RegionsError('UPSTREAM_UNAVAILABLE', 'fault', { retryable: true })
  }
  const result = await regions.getByIds(keys, { includePath: true })
  assert.deepEqual(ids(result), keys)
  assert.equal(result[0].pathStatus, 'complete')
  assert.equal(result[1].pathStatus, 'partial')
  assert.equal(result[1].status, 'current')
  assert.equal(result[2].status, 'not_found')
  assert.equal(result.at(-1).status, 'unavailable')
  assert.equal(result.at(-1).retryable, true)
})

test('D29 administrative and overlapping links are separate, with multiple paths explicit', async t => {
  const { regions } = instance(t)
  const city = await regions.getById('Q65', { includePath: true })
  assert.deepEqual(ids(city.path), ['Q30', 'Q99', 'Q104994', 'Q65'])
  assert.deepEqual(city.relatedIds, ['Q8014'])
  const boundary = await regions.getPath('Q8015')
  assert.equal(boundary.pathStatus, 'ambiguous')
  assert.equal(boundary.path, null)
  assert.equal(boundary.paths.length, 2)
})

test('D30 archived location survives notes-only edit and leaves new options', async t => {
  const { regions, source } = instance(t)
  const { createOrders } = await import('../examples/orders.mjs')
  const orders = createOrders(regions, () => true)
  const actor = { id: 'owner' }
  const before = await orders.edit('o', { region: sample('Q16572') }, actor, { constraints: { role: 'city' } })
  assert.equal(before.status, 'saved')
  source.change('Q16572', raw => { raw.statements.P576 = [stmt(source.clock.value - 1000)]; return raw })
  await regions.refresh('Q16572')
  const notes = await orders.edit('o', { notes: 'new note' }, actor)
  assert.deepEqual(notes.order.region, before.order.region)
  assert.equal((await orders.edit('o', { region: sample('Q16572') }, actor)).status, 'invalid')
  assert.ok(!ids((await regions.listOptions(option('Q15175','city'))).items).includes('Q16572'))
})

test('D31 rename, redirect, retired and split preserve explicit evidence', async t => {
  const { regions, source } = instance(t)
  const back = await regions.getById('Q8999')
  assert.equal(back.id, 'Q16572')
  source.change('Q16572', raw => { raw.labels.en = 'Guangzhou Updated'; return raw })
  await regions.refresh('Q16572')
  assert.equal((await regions.getById('Q8999')).name, 'Guangzhou Updated')
  const history = await regions.getById('Q8012')
  assert.equal(history.status, 'historical')
  assert.deepEqual(history.successors, ['Q8011', 'Q8099'])
  assert.equal(history.id, 'Q8012')
  assert.equal((await regions.resolveCode({ scheme: 'ISO_3166_2', code: 'CN-44' })).status, 'historical')
})

test('D32 historical snapshots are the source for historic labels', async () => {
  const { historyLabel } = await import('../examples/forms.mjs')
  assert.deepEqual(historyLabel({ snapshot: { name: 'Before', path: ['Country', 'Before'] } }),
    { status: 'snapshot', name: 'Before', path: ['Country', 'Before'] })
  assert.deepEqual(historyLabel({ region: sample('Q1') }), { status: 'snapshot_missing', id: 'Q1' })
})

test('D33 submission returns canonical ID, ancestors, version and staleness', async t => {
  const { regions } = instance(t)
  const result = await regions.validateSelection('Q8999', { countryCode: 'CN', withinId: 'Q15175', role: 'city' })
  assert.equal(result.status, 'valid')
  assert.equal(result.id, 'Q16572')
  assert.deepEqual(result.ancestorIds, ['Q148', 'Q15175'])
  assert.equal(typeof result.dataVersion, 'string')
  assert.equal(result.stale, false)
})

test('D34 rejects contradictory ancestors even when both QIDs exist', async t => {
  const { regions } = instance(t)
  await regions.getById('Q310')
  const result = await regions.validateSelection('Q533836', { ancestorIds: ['Q310', 'Q15174'] })
  assert.equal(result.status, 'invalid')
  assert.equal(result.reason, 'PATH_MISMATCH')
})

test('D35 Shenzhen strict choices and validation agree for every returned option', async t => {
  const { regions } = instance(t)
  const constraints = { ...option('Q15174', 'county'), countryCode: 'CN' }
  const { items } = await regions.listOptions(constraints)
  assert.equal(items.length, 9)
  assert.ok((await regions.validateSelection(items, constraints)).every(row => row.status === 'valid'))
  const excluded = await regions.validateSelection(['Q276982', 'Q30941613'], constraints)
  assert.ok(excluded.every(row => row.status === 'invalid'))
})

test('D36 validation 200 entries coalesces common lookups and preserves statuses', async t => {
  const { regions, source } = instance(t)
  const keys = ['Q533836','Q8002','Q8051','Q999999']
  const result = await regions.validateSelection(Array.from({ length: 200 }, (_, i) => keys[i % keys.length]),
    { withinId: 'Q15174', role: 'county' })
  assert.equal(result.length, 200)
  assert.deepEqual(result.slice(0, 4).map(row => row.status), ['valid', 'invalid', 'invalid', 'invalid'])
  assert.equal((await regions.validateSelection(['Q8051'], { role: 'city' }))[0].status, 'unverified')
  assert.ok(source.calls.length < 10)
  await assert.rejects(regions.validateSelection(Array(201).fill('Q1'), {}), { code: 'BATCH_LIMIT' })
})

test('D37 omitted, clear and malformed values have different effects', async t => {
  const { regions } = instance(t)
  const { createOrders } = await import('../examples/orders.mjs')
  const orders = createOrders(regions, () => true)
  const actor = { id: 'owner' }
  assert.equal((await orders.edit('o', {}, actor, { required: true })).reason, 'REQUIRED')
  assert.equal((await orders.edit('o', { region: sample('Q16572') }, actor)).status, 'saved')
  assert.equal((await orders.edit('o', {}, actor)).order.region.id, 'Q16572')
  assert.equal((await orders.edit('o', { region: { id: '' } }, actor)).reason, 'INVALID_ID')
  assert.equal((await orders.edit('o', { region: null }, actor)).order.region, null)
})

test('D38 independently populated replica accepts a matching version and flags changed ancestry', async t => {
  const a = instance(t)
  const b = instance(t)
  b.clock.value += 2500
  const { items } = await a.regions.listOptions(option('Q15175', 'city'))
  const selected = items.find(item => item.id === 'Q16572')
  assert.equal((await b.regions.validateSelection(selected, { countryCode: 'CN', role: 'city' })).status, 'valid')
  b.source.change('Q16572', raw => { raw.statements.P131 = [stmt('Q310')]; return raw })
  await b.regions.refresh('Q16572')
  assert.equal((await b.regions.validateSelection(selected, { countryCode: 'CN', role: 'city' })).reason, 'VERSION_CHANGED')
})

test('D39 missing replica evidence is unverified and unrelated changes do not change version', async t => {
  const { regions, source } = instance(t)
  const a = await regions.getById('Q16572', { includePath: true })
  source.change('Q30', raw => { raw.labels.en = 'US Updated'; return raw })
  await regions.refresh('Q30')
  const b = await regions.getById('Q16572', { includePath: true, language: 'ja' })
  assert.equal(a.dataVersion, b.dataVersion)
  const isolated = instance(t, { offline: true }).regions
  assert.equal((await isolated.validateSelection(a, { countryCode: 'CN' })).status, 'unverified')
})

test('D40 order visibility is checked with each read and write', async t => {
  const { regions } = instance(t)
  const { createOrders } = await import('../examples/orders.mjs')
  let open = true
  const orders = createOrders(regions, actor => open && actor.id === 'owner')
  const creator = { id: 'owner' }
  assert.equal((await orders.edit('o', { region: sample('Q16572') }, creator)).status, 'saved')
  assert.equal(orders.get('o', { id: 'stranger' }).status, 'forbidden')
  open = false
  assert.equal(orders.get('o', creator).status, 'forbidden')
  assert.equal((await orders.edit('o', {}, creator)).status, 'forbidden')
})

test('D41 concurrent idempotent saves and transaction rollback belong to the host', async t => {
  const { regions } = instance(t)
  const { createOrders } = await import('../examples/orders.mjs')
  let fail = false
  const orders = createOrders(regions, () => true, { beforeCommit() { if (fail) throw new Error('disk fault') } })
  const actor = { id: 'owner' }
  const patch = { region: sample('Q16572'), notes: 'original' }
  const repeated = await Promise.all([orders.edit('o', patch, actor, { key: 'save' }), orders.edit('o', patch, actor, { key: 'save' })])
  assert.deepEqual(repeated[0], repeated[1])
  assert.equal(repeated[0].status, 'saved')
  fail = true
  const crashed = orders.edit('o', { notes: 'new' }, actor)
  await assert.rejects(crashed, /disk fault/)
  assert.equal(orders.get('o', actor).notes, 'original')
})

test('D42 separate business status, row failure and structured exception', async t => {
  const { regions, source } = instance(t)
  assert.equal((await regions.getById('Q999')).status, 'not_found')
  await assert.rejects(regions.getById('no'), { code: 'INVALID_ARGUMENT', retryable: false })
  source.hooks.entities = () => { throw new RegionsError('RATE_LIMITED', 'try later', { retryable: true, retryAfterMs: 5500 }) }
  const rows = await regions.getByIds(['Q533836'])
  assert.deepEqual(rows, [{ id: 'Q533836', status: 'unavailable', reason: 'RATE_LIMITED', retryable: true, retryAfterMs: 5500 }])
  await assert.rejects(regions.getById('Q533836'), { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 5500 })
})

test('D43 current, former, unsupported and unverified exact codes', async t => {
  const { regions } = instance(t)
  for (const [scheme, code, status, id] of [
    ['ISO_3166_1_ALPHA2', 'NA', 'matched', 'Q1030'],
    ['ISO_3166_2', 'NA-01', 'matched', 'Q8050'],
    ['ISO_3166_2', 'CN-44', 'historical'],
    ['CN_STATS_CODE', '001234', 'unsupported_scheme'],
    ['ISO_3166_2', 'NA-99', 'unverified']
  ]) {
    const result = await regions.resolveCode({ scheme, code })
    assert.equal(result.status, status)
    if (id) assert.equal(result.id, id)
  }
  await assert.rejects(regions.resolveCode({ scheme: 'ISO_3166_1_ALPHA2', code: 'NA', asOf: '2018-01-01' }),
    { code: 'INVALID_ARGUMENT' })
})

test('D44 country and regional code strings retain leading zero and NA', async t => {
  const { regions } = instance(t)
  const found = await regions.resolveCode({ scheme: 'ISO_3166_2', code: 'NA-01' })
  const json = JSON.parse(JSON.stringify(found.items[0].codes))
  assert.equal(json[0].code, 'NA-01')
  assert.equal((await regions.resolveCode({ scheme: 'ISO_3166_1_ALPHA2', code: 'NA' })).items[0].countryCode, 'NA')
})

test('D45 imports scope names stepwise and records ambiguous, missing and conflict rows', async t => {
  const { regions } = instance(t)
  const { importByNames } = await import('../examples/import-export.mjs')
  await regions.listOptions(option('Q15175','city'))
  const rows = await importByNames(regions, [
    { country: 'China', province: 'Guangdong', city: 'Guangzhou' },
    { country: 'China', province: 'Guangdong', city: 'São-Town' },
    { country: 'Neverland', province: 'Guangdong', city: 'Guangzhou' },
    { country: 'China', province: 'Guangdong', city: 'Other City' }
  ])
  assert.deepEqual(rows.map(row => row.status), ['matched', 'ambiguous', 'missing', 'missing'])
  assert.deepEqual(rows[1].candidates, ['Q7001', 'Q7002'])
})

test('D46 deduplicates mapping and restores export order', async t => {
  const { regions, source } = instance(t)
  const { exportByCode } = await import('../examples/import-export.mjs')
  const rows = [
    { scheme: 'ISO_3166_2', code: 'NA-01', key: 1 },
    { scheme: 'ISO_3166_1_ALPHA2', code: 'CN', key: 2 },
    { scheme: 'ISO_3166_2', code: 'NA-01', key: 3 }
  ]
  const output = await exportByCode(regions, rows)
  assert.deepEqual(output.map(row => row.key), [1, 2, 3])
  assert.deepEqual(ids(output), ['Q8050', 'Q148', 'Q8050'])
  assert.equal(output[0].code, 'NA-01')
  assert.equal(output[0].name, 'Sample Region')
  assert.equal(output[0].dataVersion, output[2].dataVersion)
  assert.equal(source.calls.filter(call => call.kind === 'code').length, 1)
})

test('D48 Node HTTP flow serves the form, search, edit, restore and save', async t => {
  const { regions } = instance(t)
  const { createDemo } = await import('../examples/server.mjs')
  const server = createDemo(regions)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port
  const get = async path => (await fetch(base + path)).json()
  const form = await (await fetch(base)).text()
  assert.match(form, /Order delivery region/)
  assert.equal((await get('/api/countries')).items[0].countryCode, 'CN')
  assert.ok(ids((await get('/api/children?parent=Q148')).items).includes('Q15175'))
  const [pick] = (await get('/api/search?q=Guangzhou&within=Q15175')).items
  assert.equal(pick.id, 'Q16572')
  const write = await fetch(base + '/api/order', { method: 'POST', body: JSON.stringify({ region: pick }),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'test' } })
  assert.equal(write.status, 200)
  const restore = await get('/api/order')
  assert.equal(restore.region.id, pick.id)
  assert.equal((await get('/api/region?id=Q16572')).pathStatus, 'complete')
  assert.equal((await get('/api/region?id=Q65')).status, 'not_found')
  assert.equal((await fetch(base + '/api/refresh', { method: 'POST' })).status, 404)
})

test('D52 coverage stays bounded and pack allowlist excludes development data', async t => {
  const { regions } = instance(t)
  const result = await regions.search('Nanshan')
  assert.equal(result.meta.coverage, 'partial')
  const output = execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--offline', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000
  })
  const [pack] = JSON.parse(output)
  const paths = pack.files.map(file => file.path)
  assert.ok(paths.includes('LICENSE'))
  assert.ok(paths.includes('docs/data.md'))
  assert.ok(paths.includes('README.en.md'))
  assert.ok(paths.every(path => /^(src\/|examples\/|docs\/(api|deployment|data|quick-start\.en)\.md$|LICENSE$|README(\.en)?\.md$|package\.json$)/.test(path)))
  assert.ok(paths.every(path => !/sqlite|\.log|requirements|evidence|\.local|\.env/i.test(path)))
})
