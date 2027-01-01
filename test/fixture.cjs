'use strict'

const { mkdirSync, mkdtempSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { Regions } = require('../src/regions.cjs')
const { classify, isChild } = require('../src/wikidata.cjs')
const { waitFor, aborted } = require('../src/work.cjs')
const { sorted } = require('../src/model.cjs')

const ROOT = resolve(__dirname, '..')
const FIXTURES = join(ROOT, '.local', 'tests')
mkdirSync(FIXTURES, { recursive: true })

const directories = () => mkdtempSync(join(FIXTURES, 'case-'))
const dataFile = () => join(directories(), 'regions.sqlite')
const clock = () => ({ value: Date.UTC(2026, 11, 15) })

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const stmt = (value, extra = {}) => ({ value, rank: 'normal', starts: [], ends: [], ...extra })

function raw(name, properties = {}, labels = {}, aliases = {}) {
  return { labels: { en: name, ...labels }, aliases, statements: Object.fromEntries(
    Object.entries(properties).map(([key, values]) => [key, values.map(value => typeof value === 'object' ? value : stmt(value))])
  ) }
}

function seed() {
  const map = new Map()
  const add = (id, ...entry) => map.set(id, { id, revision: 1, raw: raw(...entry) })
  add('Q148', 'China', { P31: ['Q6256'], P297: ['CN'], P150: ['Q15175', 'Q956', 'Q310'] }, { 'zh-hans': '中国' })
  add('Q30', 'United States', { P31: ['Q6256'], P297: ['US'], P150: ['Q99'] }, { 'zh-hans': '美国' })
  add('Q1030', 'Namibia', { P31: ['Q6256'], P297: ['NA'], P150: ['Q8050'] })
  add('Q17', 'Japan', { P31: ['Q6256'], P297: ['JP'], P150: ['Q1490'] }, { ja: '日本' })
  add('Q881', 'Vietnam', { P31: ['Q6256'], P297: ['VN'], P150: ['Q8010'] })
  add('Q15175', 'Guangdong', { P31: ['Q1615742'], P17: ['Q148'], P131: ['Q148'],
    P150: ['Q16572', 'Q15174', 'Q59218', 'Q59219', 'Q7001', 'Q7002'],
    P300: ['CN-GD', stmt('CN-44', { ends: [Date.UTC(2010, 0, 1)] })] },
  { 'zh-hans': '广东', 'zh-hant': '廣東', yue: '廣東', ja: '広東省' })
  add('Q310', 'Second Province', { P31: ['Q1615742'], P17: ['Q148'], P131: ['Q148'], P150: ['Q8000'] })
  add('Q956', 'Beijing', { P31: ['Q1208802'], P17: ['Q148'], P131: ['Q148'], P150: ['Q9601'], P300: ['CN-BJ'] },
    { 'zh-hans': '北京', ja: '北京' })
  add('Q9601', 'City District', { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q956'] })
  add('Q16572', 'Guangzhou', { P31: ['Q748149'], P17: ['Q148'], P131: ['Q15175'],
    P150: ['Q590891', 'Q1022928', ...Array.from({ length: 9 }, (_, i) => 'Q94' + (101 + i))] },
  { 'zh-hans': '广州', 'zh-hant': '廣州', yue: '廣州', ja: '広州', fr: 'Canton' },
  { en: ['GZ', 'Guang-zhou'], 'zh-hans': ['广州市'] })
  add('Q590891', 'Liwan District', { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q16572'] })
  add('Q1022928', 'Yuexiu District', { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q16572'] })
  for (let i = 0; i < 9; i++) add('Q94' + (101 + i), 'Guangzhou District ' + i,
    { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q16572'] })
  const strict = ['Q533836', 'Q572153', 'Q1001376', 'Q1001381', 'Q807049', 'Q1001406', 'Q287547', 'Q277067', 'Q276983']
  add('Q15174', 'Shenzhen', { P31: ['Q748149'], P17: ['Q148'], P131: ['Q15175'], P150: [...strict, 'Q276982', 'Q30941613'] },
    { 'zh-hans': '深圳' })
  add(strict[0], 'Nanshan', { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q15174'], P3403: ['Q8011'] }, { 'zh-hans': '南山' })
  for (const [i, id] of strict.slice(1).entries()) {
    add(id, 'Shenzhen District ' + i, { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q15174'] })
  }
  add('Q276982', 'Dapeng New District', { P31: ['Q50231'], P17: ['Q148'], P131: ['Q15174'] })
  add('Q30941613', 'Shenshan Zone', { P31: ['Q496341'], P17: ['Q148'], P131: ['Q15174'] })
  add('Q59218', 'Dongguan', { P31: ['Q9383952', 'Q748149'], P17: ['Q148'], P131: ['Q15175'] })
  add('Q59219', 'Zhongshan', { P31: ['Q9383952', 'Q748149'], P17: ['Q148'], P131: ['Q15175'] })
  for (const suffix of [1, 2]) add('Q700' + suffix, 'São-Town', { P31: ['Q748149'], P17: ['Q148'], P131: ['Q15175'] })
  add('Q8000', 'Other City', { P31: ['Q748149'], P17: ['Q148'], P131: ['Q310'], P150: ['Q8002'] })
  add('Q8002', 'Nanshan', { P31: ['Q1065118'], P17: ['Q148'], P131: ['Q8000'] })
  add('Q8010', 'New Province', { P31: ['Q2824648'], P17: ['Q881'], P131: ['Q881'], P150: ['Q8011'] })
  add('Q8011', 'Vietnamese Ward', { P31: ['Q687188'], P17: ['Q881'], P131: ['Q8010',
    stmt('Q8012', { ends: [Date.UTC(2025, 6)] })] })
  add('Q8012', 'Former district', { P31: ['Q1065118'], P17: ['Q881'], P131: ['Q8010'],
    P576: [Date.UTC(2025, 6)], P1366: ['Q8011', 'Q8099'] })
  add('Q1490', 'Tokyo', { P31: ['Q50337'], P17: ['Q17'], P131: ['Q17'], P150: ['Q1500'] }, { ja: '東京都' })
  add('Q1500', 'Japan Town', { P31: ['Q1059478'], P17: ['Q17'], P131: ['Q1490'] }, { ja: '町' })
  add('Q99', 'California', { P31: ['Q35657'], P17: ['Q30'], P131: ['Q30'], P150: ['Q104994', 'Q8014'], P300: ['US-CA'] })
  add('Q104994', 'Los Angeles County', { P31: ['Q131427665'], P17: ['Q30'], P131: ['Q99'], P150: ['Q65'] })
  add('Q8014', 'Second California County', { P31: ['Q47168'], P17: ['Q30'], P131: ['Q99'], P150: ['Q8015'] })
  add('Q65', 'Los Angeles', { P31: ['Q1093829', 'Q515'], P17: ['Q30'], P131: ['Q104994'], P3403: ['Q8014'] })
  add('Q8015', 'Border City', { P31: ['Q1093829'], P17: ['Q30'], P131: ['Q104994', 'Q8014'] })
  add('Q8050', 'Sample Region', { P31: ['Q10864048'], P17: ['Q1030'], P131: ['Q1030'], P300: ['NA-01'] })
  add('Q8051', 'Incomplete City', { P31: ['Q1093829'], P17: ['Q30'], P131: ['Q8099'] })
  return map
}

class TestSource {
  constructor(now = clock(), map = seed()) {
    this.clock = now
    this.map = map
    this.calls = []
    this.redirects = new Map([['Q8999', 'Q16572']])
    this.hooks = {}
  }

  record(id) {
    const row = this.map.get(id)
    return row && classify(row.raw, id, row.revision, this.clock.value)
  }

  change(id, update) {
    const entry = this.map.get(id)
    this.map.set(id, { id, raw: update(structuredClone(entry.raw)), revision: entry.revision + 1 })
  }

  async called(kind, args, signal) {
    aborted(signal)
    this.calls.push({ kind, args })
    return this.hooks[kind]?.(args, signal)
  }

  records(ids) {
    const entities = []
    const redirects = []
    const missing = []
    for (const id of ids) {
      const to = this.redirects.get(id)
      if (to) redirects.push({ from: id, to })
      const node = this.record(to ?? id)
      if (node) entities.push(node)
      else missing.push(to ?? id)
    }
    return { entities: [...new Map(entities.map(node => [node.id, node])).values()], redirects, missing }
  }

  async countries(signal, code) {
    const supplied = await this.called('countries', [code], signal)
    if (supplied) return supplied
    const ids = [...this.map.keys()].filter(id => {
      const entry = this.record(id)
      return entry.roles.includes('country') && (!code || code === entry.countryCode)
    })
    return { ...this.records(ids), ids, complete: true }
  }

  async children(parent, signal) {
    const supplied = await this.called('children', [parent.id], signal)
    if (supplied) return supplied
    if (parent.noChildren) return { ...this.records([]), ids: [], complete: true, notApplicable: true }
    const candidates = sorted([...parent.children, ...[...this.map.keys()].filter(id => this.record(id).parents.includes(parent.id))])
    const records = this.records(candidates)
    const ids = records.entities.filter(item => isChild(item, parent, new Set(parent.children))).map(item => item.id)
    return { ...records, ids, complete: !!ids.length, reason: ids.length ? undefined : 'INSUFFICIENT_DATA' }
  }

  async entities(ids, signal) {
    const supplied = await this.called('entities', [ids], signal)
    return supplied ?? this.records(ids)
  }

  async options(scope, prefix, limit, signal, context) {
    const supplied = await this.called('options', [scope, prefix, limit], signal)
    if (supplied) return supplied
    const root = scope.withinId ?? (context?.territorial ? scope.countryId : undefined)
    const under = (region, seen = new Set()) => {
      if (region.parents.includes(root)) return true
      if (seen.has(region.id)) return false
      seen.add(region.id)
      return region.parents.some(id => {
        const parent = this.record(id)
        return parent && under(parent, seen)
      })
    }
    const matches = sorted([...this.map.keys()].filter(id => {
      const item = this.record(id)
      return item.roles.includes(scope.role) && item.status === 'current' &&
        (root ? under(item) : item.countryIds.includes(scope.countryId))
    }))
    const ids = matches.slice(prefix.length, prefix.length + limit)
    const proof = matches.slice(0, prefix.length + limit).map(id => [id, this.record(id).revision])
    if (prefix.some(([id, rev], index) => proof[index]?.[0] !== id || proof[index]?.[1] !== rev)) {
      const { RegionsError } = require('../src/model.cjs')
      throw new RegionsError('CURSOR_INVALID', 'Remote prefix changed')
    }
    const after = matches.length > prefix.length + limit ? ids.at(-1) : null
    return { ...this.records(ids), ids, proof, after, complete: !after }
  }

  async search(query, language, limit, signal) {
    const supplied = await this.called('search', [query, language, limit], signal)
    if (supplied) return supplied
    const { normalize } = require('../src/model.cjs')
    const ids = [...this.map].filter(([, item]) => {
      const strings = [...Object.values(item.raw.labels), ...Object.values(item.raw.aliases).flat()]
      return strings.some(item => normalize(item).includes(normalize(query)))
    }).map(([id]) => id)
    return this.records(ids.slice(0, limit))
  }

  async code(code, signal) {
    const supplied = await this.called('code', [code], signal)
    return supplied ?? { ...this.records([...this.map.keys()].filter(id =>
      this.record(id).codes.some(item => item.code === code))), complete: true }
  }
}

function instance(t, options = {}, source = new TestSource(), dependencies = {}) {
  const database = options.database ?? dataFile()
  const regions = new Regions({ refreshInterval: false, ...options, database }, {
    source, now: () => source.clock.value, ...dependencies
  })
  t?.after(() => regions.close())
  return { regions, source, database, clock: source.clock }
}

const delay = (deferred, signal) => waitFor(deferred.promise, signal)
module.exports = { TestSource, instance, clock, deferred, delay, dataFile, directories, seed, raw, stmt, ROOT }
