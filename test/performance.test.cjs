'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createRegions } = require('../src/index.cjs')
const { countrySnapshot } = require('../src/country-snapshot.cjs')
const { classify } = require('../src/wikidata.cjs')
const { instance, TestSource, dataFile } = require('./fixture.cjs')

test('D01 P01 packaged snapshot serves all codes and labels offline and online with original time', async t => {
  const original = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++; throw new Error('Unexpected fetch') }
  t.after(() => { globalThis.fetch = original })
  const snapshot = countrySnapshot()
  for (const offline of [true, false]) {
    const database = dataFile()
    const first = createRegions({ database, offline, refreshInterval: false })
    try {
      const list = await first.listCountries({ language: 'zh-CN' })
      assert.equal(list.items.length, 249)
      assert.equal(new Set(list.items.map(item => item.countryCode)).size, 249)
      assert.equal(list.items.find(item => item.countryCode === 'NA').id, 'Q1030')
      assert.equal(list.meta.source, 'sqlite')
      assert.equal(Date.parse(list.meta.fetchedAt), snapshot.timestamp)
      assert.equal((await first.resolveCode({ scheme: 'ISO_3166_1_ALPHA2', code: 'CN' })).id, 'Q148')
    } finally { await first.close() }
    const reopened = createRegions({ database, offline: true, requireExisting: true })
    try {
      assert.equal(Date.parse((await reopened.listCountries({ language: 'en' })).meta.fetchedAt), snapshot.timestamp)
    } finally { await reopened.close() }
  }
  assert.equal(requests, 0)
})

test('S02 S05 P01 snapshot refresh, expiry, failed refresh and partial existing database preserve times', async t => {
  const snapshot = countrySnapshot()
  const source = new TestSource()
  source.clock.value = snapshot.timestamp + 181 * 86400000
  const data = snapshot.rows.map(item => classify(item.raw, item.id, item.revision, source.clock.value))
  const { regions, database } = instance(t, { refreshInterval: false }, source, { countrySnapshot })
  source.hooks.countries = async () => ({ entities: data, ids: data.map(item => item.id), complete: true })
  await regions.refresh('Q148')
  const online = await regions.listCountries()
  assert.equal(online.items.length, 249)
  assert.equal(source.calls.length, 1)
  assert.equal(online.meta.stale, true)
  const seeded = await regions.store.get()
  assert.equal(seeded.entity('Q148').fetchedAt, source.clock.value)
  assert.equal(seeded.scope('countries').fetchedAt, snapshot.timestamp)
  await regions.refreshChildren()
  const refreshed = await regions.listCountries()
  assert.equal(Date.parse(refreshed.meta.fetchedAt), source.clock.value)
  source.hooks.countries = async () => ({ entities: [], ids: [], complete: false })
  await assert.rejects(regions.refreshChildren(), { code: 'UPSTREAM_INVALID' })
  assert.equal((await regions.listCountries()).items.length, 249)
  assert.equal(Date.parse((await regions.listCountries()).meta.fetchedAt), source.clock.value)
  const fresh = instance(t, { database, offline: true }, source, { countrySnapshot }).regions
  assert.equal(Date.parse((await fresh.listCountries()).meta.fetchedAt), source.clock.value)
})

test('P02 P03 projected terms preserve evidence and distinguish omitted aliases and truncation', () => {
  const { projectedRows, projectionQuery } = require('../src/wikidata-projection.cjs')
  const item = 'Q5000'
  const fields = [
    'entity',
    'L:en:Name%3A%20with%20%7C',
    'L:fr:Montr%C3%A9al',
    'P31:S1:NormalRank:Q748149:::::',
    'P17:S2:NormalRank:Q148:::::',
    'P131:S3:PreferredRank:Q15175:::::',
    'P131:S4:NormalRank:Q16803:::11:2025-02-08T00%3A00%3A00Z:11',
    'P131:S4:NormalRank:Q16803:::11:2025-03-08T00%3A00%3A00Z:11',
    'P576:S5:NormalRank:2028-01-01T00%3A00%3A00Z:11::::'
  ]
  const parseTime = (value, end) => Date.parse(value.time.slice(1)) + (end ? 86400000 : 0)
  const row = { item: { value: 'http://www.wikidata.org/entity/' + item }, revision: { value: '123' },
    fields: { value: fields.join('|') }, fieldCount: { value: String(fields.length) } }
  const [{ raw, revision }] = projectedRows([row], parseTime)
  const entity = classify(raw, item, revision, Date.UTC(2027, 0, 1))
  assert.deepEqual(entity.parents, ['Q15175'])
  assert.equal(entity.status, 'current')
  assert.equal(entity.transitionAt, Date.UTC(2028, 0, 1))
  assert.equal(raw.statements.P131[1].ends.length, 2)
  assert.equal(raw.labels.en, 'Name: with |')
  assert.equal(raw.labels.fr, 'Montréal')
  assert.equal(raw.aliasesComplete, false)
  assert.throws(() => projectedRows([{ ...row, fieldCount: { value: '100' } }], parseTime), /truncated/)
  assert.match(projectionQuery([item], { root: 'Q148', known: ['Q15175'] }), /NOT IN \(wd:Q148, wd:Q15175\)/)
})

test('D51 P05 a country batch refills a free slot without waiting for the slow sibling', async () => {
  const { deferred } = require('./fixture.cjs')
  const { Wikidata } = require('../src/wikidata.cjs')
  const source = new Wikidata('rolling batch fixture')
  const first = deferred()
  const next = deferred()
  const completed = []
  const controller = new AbortController()
  let active = 0
  let greatest = 0
  source.entities = async ids => {
    active++
    greatest = Math.max(active, greatest)
    if (ids[0] === 'Q1') await first.promise
    if (ids[0] === 'Q151') next.resolve()
    completed.push(ids[0])
    active--
    return { entities: ids, redirects: [], missing: [] }
  }
  const ids = Array.from({ length: 249 }, (_, i) => 'Q' + (i + 1))
  const hydration = source.hydrate(ids, controller.signal, new Map())
  const guard = setTimeout(() => {
    first.resolve()
    controller.abort()
  }, 1000)
  try {
    await Promise.race([next.promise, hydration])
    assert.equal(completed.includes('Q1'), false)
    first.resolve()
    assert.deepEqual((await hydration).entities, ids)
    assert.ok(greatest <= 3)
  } finally { clearTimeout(guard); first.resolve() }
})

test('D09 empty direct candidate set reports unknown with no entity hydration', async () => {
  const { Wikidata } = require('../src/wikidata.cjs')
  const source = new Wikidata('empty direct fixture')
  source.sparql = async () => []
  const resulted = await source.children({ id: 'Q9' }, new AbortController().signal)
  assert.deepEqual(resulted.ids, [])
  assert.equal(resulted.complete, false)
  assert.equal(resulted.reason, 'INSUFFICIENT_DATA')
})

test('D13 P02 alias coverage stays partial offline and makes a scoped search complete after fetching aliases', async t => {
  const source = new TestSource()
  const { regions, database } = instance(t, {}, source)
  source.change('Q16572', raw => { raw.aliases = {}; raw.aliasesComplete = false; return raw })
  source.completeAliases = async ([item]) => {
    const raw = { ...item.raw, aliasesComplete: true, aliases: { en: ['Canton example'] } }
    return { entities: [classify(raw, item.id, item.revision, source.clock.value)], redirects: [] }
  }
  await regions.listOptions({ withinId: 'Q15175', role: 'city' })
  const offline = instance(t, { offline: true, database }, source).regions
  const missing = await offline.search('Canton example', { withinId: 'Q15175', role: 'city' })
  assert.notEqual(missing.meta.coverage, 'fetched')
  assert.equal(missing.items.length, 0)
  const online = await regions.search('Canton example', { withinId: 'Q15175', role: 'city' })
  assert.equal(online.meta.coverage, 'fetched')
  assert.deepEqual(online.items.map(item => item.id), ['Q16572'])
  assert.equal(online.meta.source, 'wikidata')
  const repopulated = await offline.search('Canton example', { withinId: 'Q15175', role: 'city' })
  assert.equal(repopulated.meta.source, 'sqlite')
  assert.deepEqual(repopulated.items.map(item => item.id), ['Q16572'])
})

test('S02 P01 an aged snapshot refreshes only after access and shares the acquisition', async t => {
  const snapshot = countrySnapshot()
  const source = new TestSource()
  const { deferred } = require('./fixture.cjs')
  const start = deferred()
  const release = deferred()
  source.clock.value = snapshot.timestamp + 180 * 86400000
  source.hooks.countries = async () => {
    start.resolve()
    await release.promise
    return { entities: snapshot.rows.map(item => classify(item.raw, item.id, item.revision, source.clock.value)),
      ids: snapshot.rows.map(item => item.id), complete: true }
  }
  const { regions } = instance(t, { refreshInterval: 180 }, source, { countrySnapshot })
  assert.equal(source.calls.length, 0)
  try {
    const first = await regions.listCountries()
    const second = await regions.listCountries()
    assert.equal(first.meta.stale, true)
    assert.equal(second.meta.fetchedAt, first.meta.fetchedAt)
    assert.equal(Date.parse(first.meta.fetchedAt), snapshot.timestamp)
    await start.promise
    assert.equal(source.calls.filter(call => call.kind === 'countries').length, 1)
    release.resolve()
    await regions.work.drain()
    assert.equal((await regions.listCountries()).meta.stale, false)
  } finally { release.resolve() }
})

test('R01 list views do not leak caller mutations and observe committed changes from another connection', async t => {
  const owner = instance(t)
  const reader = instance(t, { database: owner.database }, owner.source)
  const initial = await reader.regions.listCountries({language:'en'})
  const country = initial.items.find(item=>item.id==='Q148')
  country.name = 'altered result only'
  country.roles.push('county')
  country.codes[0].code = 'XX'
  const unchanged = (await reader.regions.listCountries({language:'en'})).items.find(item=>item.id==='Q148')
  assert.notEqual(unchanged.name,country.name)
  assert.deepEqual(unchanged.roles,['country'])
  assert.equal(unchanged.codes[0].code,'CN')
  owner.source.change('Q148', row => {
    row.labels.en = 'Observed country rename'
    return row
  })
  await owner.regions.refresh('Q148')
  const next = await reader.regions.listCountries({language:'en'})
  assert.equal(next.items.find(item=>item.id==='Q148').name,'Observed country rename')
  assert.equal(next.meta.stale,false)
  assert.equal(next.meta.fetchedAt,initial.meta.fetchedAt)
})

test('R01 rendering countries in ID order does not replace the default name order', async t => {
  const { regions } = instance(t)
  const defaultOrder = (await regions.listCountries({ language: 'en' })).items.map(item => item.id)
  const idOrder = (await regions.listCountries({ language: 'en', sort: 'id' })).items.map(item => item.id)
  assert.notDeepEqual(idOrder, defaultOrder)
  assert.deepEqual(idOrder, [...idOrder].sort())
  assert.deepEqual((await regions.listCountries({ language: 'en' })).items.map(item => item.id), defaultOrder)
})

test('R02 a country catalog is not invalidated by changes only to a country descendants roster', async t => {
  const { regions, source } = instance(t)
  const initial = await regions.listCountries()
  source.change('Q148', row => {
    const original = row.statements.P150 ?? []
    row.statements.P150 = [...original,{value:'Q9000991',starts:[],ends:[],rank:'normal'}]
    return row
  })
  await regions.refresh('Q148')
  const next = await regions.listCountries()
  assert.equal(next.meta.stale,false)
  assert.equal(next.meta.fetchedAt,initial.meta.fetchedAt)
  assert.equal(next.meta.coverage,initial.meta.coverage)
})

test('R03 official ISO territory path uses proven sovereign membership without replacing administrative parent', async t => {
  const source = new TestSource()
  const parent = { id:'Q8646', revision:countrySnapshot().byCode.get('HK').revision + 1, raw:{labels:{en:'Hong Kong'},aliases:{},statements:{
    P31:[{value:'Q779415',rank:'normal',starts:[],ends:[]}],
    P17:[{value:'Q148',rank:'normal',starts:[],ends:[]}],
    P297:[{value:'HK',rank:'normal',starts:[],ends:[]}]
  }}}
  const child = { id:'Q312485', revision:20, raw:{labels:{en:'Central and Western District'},aliases:{},statements:{
    P31:[{value:'Q50256',rank:'normal',starts:[],ends:[]}],
    P17:[{value:'Q148',rank:'normal',starts:[],ends:[]}],
    P131:[{value:'Q8646',rank:'normal',starts:[],ends:[]}]
  }}}
  source.hooks.entities = async ([ids]) => ({entities:ids
    .map(id=>id===parent.id?parent:id===child.id?child:undefined).filter(Boolean)
    .map(entity=>classify(entity.raw,entity.id,entity.revision,source.clock.value)),redirects:[],missing:[]})
  const { regions, database } = instance(t, {refreshInterval:false}, source, {countrySnapshot})
  await regions.listCountries()
  const result=await regions.getById(child.id,{includePath:true})
  assert.equal(result.pathStatus,'complete')
  assert.deepEqual(result.path.map(item=>item.id),[parent.id,child.id])
  assert.equal(result.countryCode,'HK')
  assert.deepEqual(result.roles,['county'])
  assert.equal((await regions.validateSelection(result,{countryCode:'HK',role:'county'})).status,'valid')
  const offline=instance(t,{database,offline:true},source,{countrySnapshot}).regions
  const copied=await offline.getPath(child.id)
  assert.deepEqual(copied.path.map(item=>item.id),[parent.id,child.id])
})

test('R03 an unclassified Wikidata-declared child keeps a nonempty directory partial', async () => {
  const { Wikidata } = require('../src/wikidata.cjs')
  const source = new Wikidata('direct coverage test')
  const parent = {id:'Q5487',type:'unclassified',countryCode:null,children:['Q5488','Q5489']}
  const recognized = {id:'Q5488',status:'current',roles:['city'],parents:[parent.id]}
  const unresolved = {id:'Q5489',status:'unverified',roles:[],parents:[parent.id]}
  source.sparql=async()=>[recognized,unresolved].map(item=>({
    item:{value:'http://www.wikidata.org/entity/'+item.id},relation:{value:'declared'}
  }))
  source.listingRecords=async()=>({entities:[recognized,unresolved],members:[recognized,unresolved],redirects:[],missing:[]})
  const coverage=await source.children(parent,new AbortController().signal)
  assert.deepEqual(coverage.ids,[recognized.id])
  assert.equal(coverage.complete,false)
  assert.equal(coverage.reason,'INSUFFICIENT_DATA')
})

test('R09 reviewed hierarchy classes distinguish local governments, navigation and historical classifications', () => {
  const { raw, stmt } = require('./fixture.cjs')
  const now = Date.UTC(2027, 0, 1)
  const entity = (id, label, classes, parents, extras = {}) => classify(raw(label, {
    P31: classes.map(value => stmt(value)), P131: parents.map(value => stmt(value)), ...extras
  }), id, 10, now)
  const korea = entity('Q41071', 'Province', ['Q11279677'], ['Q884'])
  assert.deepEqual(korea.roles, ['province'])
  const merged = entity('Q138870299', 'Integrated special city', ['Q138649734'], ['Q884'])
  assert.deepEqual(merged.roles, ['city', 'province'])
  const previous = entity('Q41283', 'Former city', ['Q482821'], ['Q884'], { P576: [stmt(now - 1)] })
  assert.equal(previous.status, 'historical')
  const mainland = entity('Q212429', 'Metropolitan France', ['Q192498'], ['Q142'])
  assert.equal(mainland.navigation, true)
  assert.deepEqual(mainland.roles, [])
  const indian = entity('Q1162', 'State', ['Q12443800'], ['Q668'], {
    P31: [stmt('Q467745', { ends: [now - 1] }), stmt('Q12443800', { rank: 'preferred' })]
  })
  assert.equal(indian.status, 'current')
  assert.deepEqual(indian.roles, ['province'])
  const dispute = entity('Q15966495', 'Disputed federal subject', ['Q43263', 'Q15239622'], ['Q159'])
  assert.equal(dispute.status, 'unverified')
  assert.deepEqual(dispute.roles, [])
})

test('R09 conflicting reverse declarations do not appear as corroborated country children', async () => {
  const { Wikidata } = require('../src/wikidata.cjs')
  const source = new Wikidata('directory claim reconciliation fixture')
  const parent = { id: 'Q159', countryCode: 'RU', children: ['Q7525', 'Q910001', 'Q910002'] }
  const make = (id, countryIds, parents) => ({ id, countryIds, parents, raw: {}, status:'current', roles:['province'] })
  const outside = make('Q7525', ['Q212'], [])
  const nested = make('Q910001', ['Q159'], ['Q910003'])
  const verified = make('Q910002', ['Q159'], ['Q159'])
  const records = [outside, nested, verified]
  source.sparql = async () => records.map(({id}) => ({
    item: { value: 'http://www.wikidata.org/entity/' + id }, relation: { value: 'declared' }
  }))
  source.listingRecords = async () => ({ entities: records, members: records, redirects: [], missing: [] })
  const result = await source.children(parent, new AbortController().signal)
  assert.deepEqual(result.ids, [verified.id])
  assert.equal(result.complete, false)
  assert.equal(result.reason, 'INSUFFICIENT_DATA')
  assert.deepEqual(outside.parents, [])
})

test('R09 independent ISO entrances excluded from a directory do not imply missing children', async () => {
  const { Wikidata } = require('../src/wikidata.cjs')
  const source = new Wikidata('independent directory fixture')
  const parent = { id: 'Q148', countryCode: 'CN', children: ['Q15175', 'Q8646'] }
  const province = { id: 'Q15175', status: 'current', countryIds: ['Q148'], roles: ['province'], parents: ['Q148'] }
  const separate = { id: 'Q8646', status: 'current', countryCode: 'HK', countryIds: ['Q8646'], roles: ['country'], parents: [] }
  const records = [province, separate]
  source.sparql = async () => records.map(({ id }) => ({
    item: { value: 'http://www.wikidata.org/entity/' + id }, relation: { value: 'declared' }
  }))
  source.listingRecords = async () => ({ entities: records, members: records, redirects: [], missing: [] })
  const result = await source.children(parent, new AbortController().signal)
  assert.deepEqual(result.ids, [province.id])
  assert.equal(result.complete, true)
})

test('R09 a constituent country can explain P17 without changing the ISO root or losing a competing parent', async t => {
  const { raw, stmt } = require('./fixture.cjs')
  const records = new Map([
    ['Q29999', raw('Kingdom', { P297: [stmt('NL')], P31: [stmt('Q3624078')] })],
    ['Q55', raw('Constituent country', { P31: [stmt('Q15304003')], P131: [stmt('Q29999')], P17: [stmt('Q29999')] })],
    ['Q701', raw('Province', { P31: [stmt('Q134390')], P131: [stmt('Q55')], P17: [stmt('Q55')] })],
    ['Q910003', raw('Other proven parent', { P31: [stmt('Q134390')], P131: [stmt('Q55')] })],
    ['Q910004', raw('Two possible parents', { P31: [stmt('Q515')], P131: [stmt('Q701'), stmt('Q910003')], P17: [stmt('Q55')] })]
  ])
  const source = new TestSource()
  source.hooks.entities = async ([ids]) => ({
    entities: ids.filter(id => records.has(id)).map(id => classify(records.get(id), id, 20, source.clock.value)),
    redirects: [], missing: ids.filter(id => !records.has(id))
  })
  const { regions } = instance(t, {}, source)
  const province = await regions.getById('Q701', { includePath: true })
  assert.equal(province.countryCode, 'NL')
  assert.deepEqual(province.path.map(node => node.id), ['Q29999', 'Q55', 'Q701'])
  assert.equal(province.path[1].selectable, false)
  const ambiguous = await regions.getPath('Q910004')
  assert.equal(ambiguous.pathStatus, 'ambiguous')
  assert.equal(ambiguous.paths.length, 2)
})

test('R09 a disputed subject does not gain a confirmed path from a single claimed parent', async t => {
  const { raw, stmt } = require('./fixture.cjs')
  const records = new Map([
    ['Q159', raw('Country', { P297: [stmt('RU')], P31: [stmt('Q3624078')] })],
    ['Q15966495', raw('Disputed subject', {
      P131: [stmt('Q159')], P17: [stmt('Q159')], P31: [stmt('Q43263'), stmt('Q15239622')]
    })]
  ])
  const source = new TestSource()
  source.hooks.entities = async ([ids]) => ({
    entities: ids.filter(id => records.has(id)).map(id => classify(records.get(id), id, 20, source.clock.value)),
    redirects: [], missing: ids.filter(id => !records.has(id))
  })
  const { regions } = instance(t, {}, source)
  const disputed = await regions.getById('Q15966495', { includePath: true })
  assert.equal(disputed.pathStatus, 'partial')
  assert.equal(disputed.parentId, null)
  assert.deepEqual(disputed.parentIds, ['Q159'])
  assert.equal(disputed.selectable, false)
})
