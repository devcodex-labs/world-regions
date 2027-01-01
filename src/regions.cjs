'use strict'

const {
  DAY, QID, ISO_BASELINE, SCHEMES, RegionsError, invalid, unavailable, json, hash, compare, unique, sorted, id, code,
  integer, boolean, language, languageKeys, localized, normalize, lookupText, batch, operationOptions,
  scopeOptions, pageOptions, detailOptions, config, chunks, object
} = require('./model.cjs')
const { Wikidata, RULE_VERSION, classify, upstreamInvalid, isChild, countryConflict } = require('./wikidata.cjs')
const { Store } = require('./store.cjs')
const { countrySnapshot } = require('./country-snapshot.cjs')
const { Work, aborted, budget, remainingMs } = require('./work.cjs')

const METHODS = [
  'listCountries', 'listChildren', 'listOptions', 'search', 'getById', 'getByIds', 'getPath', 'resolveCode',
  'validateSelection', 'refresh', 'refreshChildren', 'preload', 'close'
]
const LOCAL_LANGUAGES = { CN: ['zh', 'zh-hans', 'zh-cn'], JP: ['ja'], VN: ['vi'], TW: ['zh-hant', 'zh-tw'] }
const SCOPE_MAX = 5000
const OPTION_BATCH_SIZE = 40
const INITIAL_ID_BATCH_SIZE = 16
const PATH_DEPTH = 16
const SEARCH_CACHE_SIZE = 64
const SEARCH_TTL = 5 * 60 * 1000

function offlineMiss() { return new RegionsError('OFFLINE_MISS', 'Scope has not been loaded in this database') }
function cursorInvalid() { return new RegionsError('CURSOR_INVALID', 'The cursor no longer applies. Restart from the first page') }
function closed() { return new RegionsError('CLOSED', 'Region instance is closing or closed') }

function selection(input) {
  if (typeof input === 'string') return { id: id(input) }
  const value = object(input, 'selection')
  id(value.id)
  if (value.dataVersion !== undefined && (typeof value.dataVersion !== 'string' || !value.dataVersion.length ||
      value.dataVersion.length > 128)) invalid('Invalid selection dataVersion')
  return value
}

function snapshot(entity) {
  return [entity.id, entity.status, entity.roles, entity.parents, entity.countryIds, entity.classificationPending ?? false]
}

function version(entity, path) {
  const proof = path.status === 'complete' ? '' : 'partial.'
  const identity = proof ? snapshot(entity) : [entity.id, entity.status, entity.roles]
  return proof + hash([identity, sorted(path.paths.map(nodes => json(nodes.map(item => item.id))))])
}

function age(now, timestamp, interval) {
  return timestamp === undefined || now - timestamp >= ((interval === false ? 180 : interval) * DAY)
}

function displayDate(timestamp) {
  return timestamp === undefined ? null : new Date(timestamp).toISOString()
}

function cursorValue(binding, cursor) {
  if (cursor === undefined) return null
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw cursorInvalid()
    const decoded = Buffer.from(cursor, 'base64url')
    if (decoded.toString('base64url') !== cursor) throw cursorInvalid()
    const value = JSON.parse(decoded.toString('utf8'))
    if (!value || value.binding !== binding || !Number.isSafeInteger(value.index) ||
        value.index < 1 || value.index > SCOPE_MAX || typeof value.complete !== 'boolean' ||
        typeof value.version !== 'string' || !/^[A-Za-z0-9_-]{28}$/.test(value.version) ||
        typeof value.generation !== 'string' || !/^[A-Za-z0-9_-]{28}(?::invalid)?$/.test(value.generation) ||
        !Number.isSafeInteger(value.known) || value.known < value.index || value.known > SCOPE_MAX) throw cursorInvalid()
    return value
  } catch {
    throw cursorInvalid()
  }
}

function makeCursor(binding, index, version, generation, known, complete) {
  return Buffer.from(json({ binding, index, version, generation, known, complete })).toString('base64url')
}

function cursorGeneration(range) {
  return range.generation + (range.invalidated ? ':invalid' : '')
}

function checkCursorGeneration(cursor, range) {
  if (cursor && (!range || cursor.generation !== cursorGeneration(range))) throw cursorInvalid()
}

function cursorFingerprint(items) {
  return hash(items.map(item => [item.id, item.name, item.label, item.dataVersion]))
}

function contextGraph(store, initial = []) {
  const entities = new Map(initial.map(item => [item.id, item]))
  const paths = new Map()
  const find = id => {
    if (!entities.has(id)) entities.set(id, store?.entity(id))
    return entities.get(id)
  }
  const trace = (entity, ancestors = new Set()) => {
    if (!entity || entity.disputedSubject || ancestors.has(entity.id) || ancestors.size >= PATH_DEPTH) {
      return { paths: [], incomplete: true }
    }
    if (entity.roles.includes('country') && entity.countryCode) return { paths: [[entity]], incomplete: false }
    const next = new Set([...ancestors, entity.id])
    let incomplete = !entity.parents.length
    const result = new Map()
    for (const parentId of entity.parents) {
      const parent = find(parentId)
      if (!parent || parent.status === 'unverified' || (entity.status === 'current' && parent.status !== 'current')) {
        incomplete = true
        continue
      }
      const parentPath = trace(parent, next)
      if (parentPath.incomplete) incomplete = true
      for (const path of parentPath.paths) {
        const country = path[0]
        if (entity.countryIds.length && !entity.countryIds.includes(country.id) &&
            !country.sovereignCountryIds?.some(id => entity.countryIds.includes(id)) &&
            !path.some(node => node.type === 'constituent_country' && entity.countryIds.includes(node.id))) {
          incomplete = true
          continue
        }
        const full = [...path, entity]
        result.set(full.map(node => node.id).join('/'), full)
        if (result.size >= 8) return { paths: [...result.values()], incomplete: true }
      }
    }
    const alternatives = [...result.values()]
    const paths = alternatives.filter(path => !alternatives.some(other =>
      other.length > path.length && path.every(node => other.some(ancestor => ancestor.id === node.id))))
    return { paths, incomplete }
  }
  const path = entity => {
    if (!paths.has(entity.id)) {
      const record = trace(entity)
      const status = record.paths.length > 1 ? 'ambiguous' : record.incomplete ? 'partial' : 'complete'
      paths.set(entity.id, { status, paths: record.paths })
    }
    return paths.get(entity.id)
  }
  return { find, path, views: new Map() }
}

function localEligibility(entity, scope) {
  if (entity.status !== 'current' || !entity.roles.length || entity.navigation) {
    return entity.status === 'unverified' ? 'unverified' : 'inactive'
  }
  if (scope.role && !entity.roles.includes(scope.role)) return 'role'
  if (scope.withinId === entity.id && !scope.includeSelf) return 'scope'
  return 'match'
}

function membership(entity, scope, graph) {
  const eligibility = localEligibility(entity, scope)
  if (eligibility !== 'match') return eligibility
  if (!scope.countryId && !scope.withinId) return 'match'
  const path = graph.path(entity)
  if (path.status !== 'complete') return 'unverified'
  if (scope.countryId && path.paths[0][0].id !== scope.countryId) return 'country'
  if (scope.withinId && !path.paths[0].some(item => item.id === scope.withinId)) return 'scope'
  return 'match'
}

function optionMembership(entity, scope, graph) {
  if (!scope.includeSelf && entity.id === (scope.withinId ?? scope.countryId)) return false
  const match = membership(entity, scope, graph)
  if (match === 'unverified') return match
  if (match !== 'match') return false
  return graph.path(entity).status === 'complete' || 'unverified'
}

function needsScopedPath(entity, scope, graph, excludeRoot = false) {
  if (excludeRoot && !scope.includeSelf && entity.id === (scope.withinId ?? scope.countryId)) return false
  // Fetching parents cannot supply missing classification for the candidate itself.
  if (entity.status === 'unverified') return false
  const eligibility = membership(entity, scope, graph)
  return eligibility === 'match' || eligibility === 'unverified'
}

function scopeSelf(scope, store) {
  if (!scope.includeSelf) return []
  const candidate = scope.parent ?? (scope.countryId && store?.entity(scope.countryId))
  return candidate && (!scope.role || candidate.roles.includes(scope.role)) ? [candidate.id] : []
}

function render(entity, options, graph, store) {
  const cached = graph.views.get(entity.id)
  if (cached) return cached
  const path = graph.path(entity)
  const country = entity.countryCode ?? (path.paths.length === 1 ? path.paths[0][0].countryCode : undefined) ??
    (entity.countryIds.length === 1 ? graph.find(entity.countryIds[0])?.countryCode : undefined) ?? null
  const locale = localized(entity.labels, options.language, LOCAL_LANGUAGES[country])
  const codes = entity.codes.filter(value => !value.historical)
  const confirmedParent = path.status === 'complete' ? path.paths[0].at(-2)?.id : undefined
  const candidates = entity.parents.filter(id => id !== entity.raw.evidenceParent || !countryConflict(entity, graph.find(id)))
  const parents = confirmedParent ? [confirmedParent] : sorted(candidates.map(id => store?.getCanonical(id) ?? id))
  const parent = parents.length === 1 ? graph.find(parents[0]) : undefined
  const parentLabel = parent && localized(parent.labels, options.language, LOCAL_LANGUAGES[country]).name
  const name = locale.name ?? entity.id
  const label = entity.roles.includes('country') ? name : [name, parentLabel, codes[0]?.code ?? entity.id].filter(Boolean).join(' · ')
  const childRange = store?.scope('children:' + entity.id)
  const hasChildren = entity.noChildren || childRange?.notApplicable ? false :
    childRange && !childRange.invalidated && childRange.ids.length ? true :
      childRange && !childRange.invalidated && childRange.complete ? false : null
  const view = {
    ...locale, id: entity.id, value: entity.id, name, label, status: entity.status,
    countryCode: country, parentId: parents.length === 1 && !entity.disputedSubject ? parents[0] : null,
    parentIds: parents, type: entity.type,
    roles: [...entity.roles], codes: entity.codes.map(code => ({ ...code })), selectable: membership(entity, {}, graph) === 'match' && path.status === 'complete',
    hasChildren, dataVersion: version(entity, path), successors: [...entity.successors], relatedIds: [...entity.relatedIds],
    fetchedAt: displayDate(entity.fetchedAt)
  }
  graph.views.set(entity.id, view)
  return view
}

function pathFields(entity, options, graph, store) {
  const relation = graph.path(entity)
  const paths = relation.paths.map(path => path.map(node => render(node, options, graph, store)))
  return { pathStatus: relation.status, path: relation.status === 'complete' ? paths[0] : null, paths }
}

function hasUnloadedAliases(entity) {
  return entity && (entity.raw.aliasesComplete === false ||
    (entity.raw.countrySummary && entity.raw.aliasesComplete !== true))
}

class Regions {
  constructor(options, dependencies = {}) {
    this.settings = config(options)
    this.now = dependencies.now ?? Date.now
    this.source = dependencies.source ?? new Wikidata(this.settings.userAgent, this.now)
    this.loadCountrySnapshot = dependencies.countrySnapshot ?? (dependencies.source ? undefined : countrySnapshot)
    this.store = new Store(this.settings, dependencies.classify ?? classify, dependencies.ruleVersion ?? RULE_VERSION, dependencies.backup, this.now)
    this.work = new Work()
    this.closing = new AbortController()
    this.operations = new Set()
    this.searchPages = new Map()
    this.listViews = new Map()
  }

  async operation(input, run, fallbackTimeoutMs) {
    if (this.closing.signal.aborted) throw closed()
    const options = operationOptions(input, this.settings.language)
    if (fallbackTimeoutMs && input.timeoutMs === undefined) options.timeoutMs = fallbackTimeoutMs
    const caller = options.signal
    const parent = caller ? AbortSignal.any([caller, this.closing.signal]) : this.closing.signal
    const context = budget(parent, options.timeoutMs)
    const action = Promise.resolve().then(() => {
      aborted(context.signal)
      return run(options, context.signal)
    })
    this.operations.add(action)
    try {
      const result = await action
      const timedOut = fallbackTimeoutMs && (context.signal.aborted ?
        context.signal.reason?.code === 'UPSTREAM_TIMEOUT' : remainingMs(context.signal) === 0)
      if (!timedOut) aborted(context.signal)
      return result
    } finally {
      this.operations.delete(action)
      context.dispose()
    }
  }

  isStale(time) {
    return age(this.now(), time, this.settings.refreshInterval)
  }

  canBackground(key, store) {
    if (this.settings.offline || this.settings.refreshInterval === false || this.closing.signal.aborted) return false
    return (store.failure(key)?.retry_at ?? 0) <= this.now() && !this.work.active.has(key)
  }

  background(key, store, run, needsUpdate) {
    if (!needsUpdate || !this.canBackground(key, store)) return
    const context = budget(this.closing.signal, 10000)
    this.work.join(key, context.signal, run).catch(() => {}).finally(() => context.dispose())
  }

  async commitCall(key, signal, fetch, previous) {
    if (this.settings.offline) throw offlineMiss()
    aborted(signal)
    const store = await this.store.get(true)
    aborted(signal)
    const keepFailure = !key.startsWith('search:')
    const failure = keepFailure && store.failure(key)
    if (failure && failure.retry_at > this.now()) {
      throw new RegionsError(failure.code, 'Retry backoff is active for this scope',
        { retryable: true, retryAfterMs: failure.retry_at - this.now() })
    }
    const ticket = store.nextTicket()
    try {
      const { records, range, result } = await fetch(store, signal)
      aborted(signal)
      const now = this.now()
      const current = range && store.scope(range.key)
      if (previous && current && current.ticket > previous.ticket) return { range: current, source: 'sqlite' }
      const saved = store.commit({ ticket, now, entities: records.entities, redirects: records.redirects, range, key })
      return { range: saved, source: saved && saved.ticket > ticket ? 'sqlite' : 'wikidata', ...result }
    } catch (error) {
      if (keepFailure && !signal.aborted && !['CURSOR_INVALID', 'STORAGE_ERROR', 'STORAGE_BUSY', 'STORAGE_INCOMPATIBLE'].includes(error.code)) {
        store.markFailure(key, ticket, this.now(), error)
      }
      throw error
    }
  }

  async range(descriptor, options, signal, fetch) {
    const { key, kind, scope } = descriptor
    const store = await this.store.get()
    const previous = store?.scope(key)
    const force = options.refresh
    const continueFrom = options.continueFrom
    if (this.settings.offline && (force || !previous)) throw offlineMiss()
    const acquire = shared => this.commitCall(key, shared, async (db, transportSignal) => {
      const current = db.scope(key)
      if (!force && !continueFrom && current && current.ticket !== previous?.ticket && !current.invalidated) {
        return { records: { entities: [] }, result: { range: current } }
      }
      if (continueFrom) {
        if (!previous || !current || current.invalidated || cursorGeneration(current) !== cursorGeneration(previous)) {
          throw cursorInvalid()
        }
        if (current.after !== continueFrom) return { records: { entities: [] }, result: { range: current } }
      }
      const records = await fetch(db, transportSignal, current, continueFrom)
      const newIds = sorted(records.ids)
      const ids = continueFrom ? unique([...current.ids, ...newIds]) : newIds
      if (continueFrom && newIds.some(id => current.ids.includes(id))) throw upstreamInvalid('Duplicate entity across upstream pages')
      const same = current && json(ids) === json(current.ids) && (records.after ?? null) === current.after
      const generation = current && !current.requiresRevalidation && (continueFrom || same) ?
        current.generation : hash([key, db.nextTicket()])
      const previousGap = continueFrom && current.reason === 'INSUFFICIENT_DATA'
      const next = { key, kind, scope, ids, generation, after: records.after ?? null, complete: records.complete && !previousGap,
        notApplicable: records.notApplicable ?? false, reason: records.reason ?? (previousGap ? current.reason : undefined), issues: records.issues,
        proof: records.proof }
      if (ids.length > SCOPE_MAX) throw upstreamInvalid('Region scope exceeds the local page limit')
      if (current?.ids.length && !current.requiresRevalidation && !continueFrom) {
        const removals = current.ids.filter(id => !ids.includes(id))
        const abrupt = !ids.length || (current.complete && !next.complete)
        const supported = records.entities.filter(item => removals.includes(item.id) &&
          (item.status === 'historical' || (kind === 'children' && item.parents.length && !item.parents.includes(scope.parent)))).length
        if (abrupt || (current.complete && removals.length > Math.max(3, current.ids.length / 4) && supported !== removals.length)) {
          throw upstreamInvalid('Replacement scope is incomplete or has unexplained removals')
        }
      }
      return { records, range: { ...next, firstFetchedAt: continueFrom ? current.fetchedAt : undefined } }
    }, previous)
    if (!force && !continueFrom && previous && (!previous.requiresRevalidation || this.settings.offline)) {
      this.background(key, store, acquire, previous.invalidated || this.isStale(previous.fetchedAt))
      return { range: previous, source: 'sqlite' }
    }
    return this.work.join(key, signal, acquire)
  }

  countriesDescriptor(onlyCode) {
    return { key: onlyCode ? 'country:' + onlyCode : 'countries', kind: 'countries', scope: { countryCode: onlyCode } }
  }

  async seedCountries(signal) {
    if (!this.loadCountrySnapshot || (await this.store.get())?.scope('countries')) return
    const store = await this.store.get(true)
    aborted(signal)
    if (!store.scope('countries')) store.seedCountries(this.loadCountrySnapshot())
  }

  async seedCountryIds(ids, signal) {
    if (!this.loadCountrySnapshot) return
    const store = await this.store.get()
    if (store?.scope('countries')) return
    const missing = ids.filter(id => !store?.entity(id))
    if (!missing.length) return
    const snapshot = this.loadCountrySnapshot()
    const known = missing.map(id => snapshot.byId.get(id)).filter(Boolean)
    if (!known.length) return
    const opened = await this.store.get(true)
    for (const country of known) {
      aborted(signal)
      opened.seedCountry(country, snapshot.timestamp)
    }
  }

  async getCountry(countryCode, signal) {
    if (!ISO_BASELINE.has(countryCode)) return undefined
    let store = await this.store.get()
    if (!store?.code('ISO_3166_1_ALPHA2', countryCode).length && !store?.scope('countries') && this.loadCountrySnapshot) {
      const snapshot = this.loadCountrySnapshot()
      const country = snapshot.byCode.get(countryCode)
      if (country) {
        store = await this.store.get(true)
        aborted(signal)
        store.seedCountry(country, snapshot.timestamp)
      }
    }
    const known = store?.code('ISO_3166_1_ALPHA2', countryCode).filter(item => !item.historical)
    if (known?.length === 1) return store.entity(known[0].id)
    if (this.settings.offline) {
      if (store?.scope('countries')?.complete) return undefined
      throw offlineMiss()
    }
    const descriptor = this.countriesDescriptor(countryCode)
    const result = await this.range(descriptor, {}, signal, (db, transport) => this.source.countries(transport, countryCode, { existing: id => db.entity(id) }))
    const opened = await this.store.get()
    return result.range.ids.length === 1 ? opened.entity(result.range.ids[0]) : undefined
  }

  async entities(ids, signal, { force = false, strict = false, background = true, seedRoots = false } = {}) {
    if (!force && (seedRoots || this.settings.offline)) await this.seedCountryIds(ids, signal)
    const store = await this.store.get()
    const result = new Map()
    const unresolved = []
    for (const item of sorted(ids)) {
      const entity = store?.entity(item)
      if (entity && !force) {
        result.set(item, { entity })
        const canonical = entity.id
        const key = 'entity:' + canonical
        if (background) this.background(key, store, shared => this.fetchEntities([canonical], shared, key), this.isStale(entity.fetchedAt))
      } else if (this.settings.offline) {
        result.set(item, { error: offlineMiss() })
      } else {
        unresolved.push(item)
      }
    }
    const request = async group => {
      const key = group.length === 1 ? 'entity:' + group[0] : 'entities:' + hash(group)
      try {
        const loaded = await this.work.join(key, signal, shared => this.fetchEntities(group, shared, key, !force))
        return loaded
      } catch (error) {
        aborted(signal)
        if (strict || ['STORAGE_ERROR', 'STORAGE_BUSY', 'STORAGE_INCOMPATIBLE'].includes(error.code)) throw error
        return new Map(group.map(id => [id, { error }]))
      }
    }

    for (const group of chunks(unresolved, 50)) {
      const values = await request(group)
      for (const [id, value] of values) result.set(id, value)
    }
    return result
  }

  async fetchEntities(ids, signal, key, project = false) {
    const result = await this.commitCall(key, signal, async (store, shared) => {
      const records = project && this.source.listingRecords ?
        await this.source.listingRecords(ids, shared, { existing: id => store.entity(id) }) :
        await this.source.entities(ids, shared)
      if (records.missing.some(id => store.entity(id)?.status === 'current')) {
        throw upstreamInvalid('Upstream did not return a previously available entity')
      }
      return { records, result: { missing: records.missing } }
    })
    const store = await this.store.get()
    return new Map(ids.map(id => {
      const canonical = store.getCanonical(id)
      const entity = result.missing.includes(canonical) ? undefined : store.entity(canonical)
      return [id, { entity }]
    }))
  }

  async ancestors(entities, signal) {
    const visited = new Set(entities.map(item => item.id))
    let covered = true
    let frontier = entities
    for (let depth = 0; depth < PATH_DEPTH && frontier.length; depth++) {
      const ids = sorted(frontier.flatMap(entity => entity.parents).filter(id => !visited.has(id)))
      if (!ids.length) break
      if (visited.size + ids.length > SCOPE_MAX) return false
      for (const id of ids) visited.add(id)
      const entries = await this.entities(ids, signal, { background: false, seedRoots: true })
      if (!this.settings.offline) {
        const territories = sorted(frontier.flatMap(child => child.parents.filter(id => {
          const parent = entries.get(id)?.entity
          return parent?.territorial && parent.raw.countrySummary &&
            child.countryIds.length && !child.countryIds.includes(parent.id)
        })))
        if (territories.length) {
          const proved = await this.entities(territories, signal, { force: true, background: false })
          for (const [id, item] of proved) if (item.entity) entries.set(id, item)
          if ([...proved.values()].some(item => !item.entity)) covered = false
        }
      }
      if ([...entries.values()].some(result => !result.entity)) covered = false
      frontier = [...entries.values()].flatMap(({ entity }) => entity ? [entity] : [])
    }
    return covered
  }

  async getParent(input, signal) {
    const { entity, error } = (await this.entities([input], signal, { background: false })).get(input)
    if (error) throw error
    return entity
  }

  async inferScope(options, signal) {
    const country = options.countryCode ? await this.getCountry(options.countryCode, signal) : undefined
    const parent = options.withinId ? await this.getParent(options.withinId, signal) : undefined
    const store = await this.store.get()
    let path = parent && contextGraph(store).path(parent)
    if (parent && path.status === 'partial') {
      await this.ancestors([parent], signal)
      path = contextGraph(store).path(parent)
    }
    const root = path?.status === 'complete' ? path.paths[0][0] : undefined
    if (country && root && country.id !== root.id) {
      invalid('The country and ancestor constraints conflict')
    }
    // A sole declaration can guide candidate retrieval. Membership still requires a verified path.
    const countryId = country?.id ?? root?.id ?? (parent?.countryIds.length === 1 ? parent.countryIds[0] : null)
    return {
      parent, countryId, countryCode: options.countryCode ?? parent?.countryCode ?? (countryId && store?.entity(countryId)?.countryCode),
      withinId: parent?.id ?? options.withinId, role: options.role,
      includeSelf: options.includeSelf ?? false,
      unknown: (options.withinId && !parent) || (options.countryCode && !country)
    }
  }

  scopeMeta(result, remainder, more = false, missingEvidence = false) {
    const { range, source } = result
    const stale = range.invalidated || this.isStale(range.fetchedAt)
    const coverage = range.notApplicable ? 'not_applicable' :
      range.invalidated || more || !range.complete || missingEvidence ? (range.ids.length ? 'partial' : 'unknown') : 'fetched'
    const reason = (range.invalidated && 'NEEDS_REVALIDATION') ||
      (missingEvidence && 'INSUFFICIENT_DATA') || range.reason || (coverage === 'not_applicable' && 'NO_APPLICABLE_LEVEL') ||
      (more && 'MORE_PAGES') || (coverage === 'fetched' && !remainder && 'NO_MATCH') ||
      (!range.complete && 'INSUFFICIENT_DATA') || undefined
    return { source, fetchedAt: displayDate(range.fetchedAt), stale, coverage, reason,
      ...(range.issues ? { issues: range.issues } : {}) }
  }

  empty(reason, coverage = 'unknown') {
    return { items: [], nextCursor: null, meta: { source: 'sqlite', fetchedAt: null, stale: false, coverage, reason } }
  }

  async renderList(result, options, binding, signal,
    { accept, needsPath, warmGraph = true, incremental = false, pageable = true } = {}) {
    const cursor = cursorValue(binding, options.cursor)
    if (cursor && !pageable) throw cursorInvalid()
    checkCursorGeneration(cursor, result.range)
    const store = await this.store.get()
    const allIds = result.range.ids
    const cacheable = store && result.range.key && allIds.length <= 300
    const key = cacheable ? json([binding, options.language, options.sort === 'id' || incremental,
      result.range.key, result.range.ticket]) : null
    const stamp = cacheable ? store.viewStamp() : null
    if (cacheable && stamp !== this.listViewStamp) {
      this.listViews.clear()
      this.listViewStamp = stamp
    }
    let view = key && this.listViews.get(key)
    if (!view) {
      const initial = contextGraph(store)
      const records = allIds.map(initial.find)
      const candidates = [...new Map(records.filter(entity => entity && (entity.status === 'current' || accept))
        .map(entity => [entity.id, entity])).values()]
      const hydrate = needsPath ? candidates.filter(entity => needsPath(entity, initial)) : candidates
      const covered = !warmGraph || await this.ancestors(hydrate, signal)
      const graph = contextGraph(store, candidates)
      let missingEvidence = records.some(entity => !entity)
      const items = []
      for (const entity of candidates) {
        const result = accept ? accept(entity, graph) : true
        if (result === 'unverified') missingEvidence = true
        if (result === true && entity.status === 'current') items.push(render(entity, options, graph, store))
      }
      if (options.sort === 'id' || incremental) items.sort((a, b) => compare(a.id, b.id))
      else {
        const order = new Map(items.map(item => [item.id, normalize(item.name)]))
        items.sort((a, b) => compare(order.get(a.id), order.get(b.id)) || compare(a.id, b.id))
      }
      view = { items, missingEvidence }
      if (key && covered && stamp === this.listViewStamp && stamp === store.viewStamp()) {
        if (this.listViews.size >= 8) this.listViews.delete(this.listViews.keys().next().value)
        this.listViews.set(key, view)
      }
    }
    const { items: allItems, missingEvidence } = view
    const items = allItems.length > SCOPE_MAX ? allItems.slice(0, SCOPE_MAX) : allItems
    const truncated = allItems.length > SCOPE_MAX || (items.length === SCOPE_MAX && !!result.range.after)
    const start = cursor?.index ?? 0
    const end = start + options.limit
    const remoteMore = !!result.range.after && !truncated && !result.range.invalidated && !this.settings.offline
    const fingerprint = (length, complete) => cursorFingerprint(complete ? items : items.slice(0, length))
    if (cursor && (cursor.known > items.length ||
        cursor.version !== fingerprint(cursor.known, cursor.complete))) throw cursorInvalid()
    const more = end < items.length || remoteMore
    const index = Math.min(end, items.length)
    const selected = items.slice(start, end)
    const page = cacheable ? selected.map(item => ({
      ...item, roles: [...item.roles], parentIds: [...item.parentIds], codes: item.codes.map(code => ({ ...code })),
      successors: [...item.successors], relatedIds: [...item.relatedIds]
    })) : selected
    const complete = !incremental || !!result.range.complete
    const nextCursor = pageable && more && index > start ?
      makeCursor(binding, index, fingerprint(items.length, complete), cursorGeneration(result.range), items.length, complete) : null
    const meta = this.scopeMeta(result, items.length, more || truncated, missingEvidence)
    if ((!pageable || truncated || (more && !nextCursor)) && !result.range.invalidated) meta.reason = 'SCOPE_TOO_BROAD'
    return { items: page, nextCursor, meta }
  }

  listCountries(input = {}) {
    return this.operation(input, async (options, signal) => {
      await this.seedCountries(signal)
      const result = await this.range(this.countriesDescriptor(), {}, signal, (db, shared) => this.source.countries(shared, undefined, { existing: id => db.entity(id) }))
      return this.renderList(result, { ...options, cursor: undefined, limit: SCOPE_MAX }, 'countries', signal, { warmGraph: false })
    })
  }

  async childRange(parent, options, signal) {
    return this.range({ key: 'children:' + parent.id, kind: 'children', scope: { parent: parent.id } }, options, signal,
      async (db, shared, current) => {
        const records = await this.source.children(parent, shared, { existing: id => db.entity(id) })
        if (!records.ids.length && !records.notApplicable && current?.ids.length) throw upstreamInvalid('Unexpected empty child list')
        if (options.refresh && current?.ids.length) {
          const missing = current.ids.filter(id => !records.ids.includes(id) && !records.entities.some(item => item.id === id))
          for (const group of chunks(missing, 50)) {
            const changes = await this.source.entities(group, shared)
            records.entities.push(...changes.entities)
            records.redirects.push(...changes.redirects)
          }
        }
        return records
      })
  }

  listChildren(parentId, input = {}) {
    return this.operation(input, async (options, signal) => {
      id(parentId, 'parentId')
      pageOptions(options)
      const binding = hash(['children', parentId, options.language, options.sort, options.limit])
      cursorValue(binding, options.cursor)
      const parent = await this.getParent(parentId, signal)
      if (!parent || parent.status !== 'current') return this.empty('INSUFFICIENT_DATA')
      const result = await this.childRange(parent, { ...options, refresh: false }, signal)
      const direct = new Set(result.range.ids)
      return this.renderList(result, options, binding, signal,
        { accept: item => isChild(item, parent, direct) })
    })
  }

  listOptions(input) {
    return this.operation(input, async (options, signal) => {
      pageOptions(scopeOptions(options))
      boolean(options.refresh, 'refresh')
      if (!options.role || !(options.withinId || options.countryCode)) invalid('role and a countryCode or withinId are required')
      if (options.refresh && options.cursor !== undefined) throw cursorInvalid()
      if (options.refresh && this.settings.offline) throw offlineMiss()
      const query = options.query === undefined ? undefined : lookupText(options.query)
      const binding = hash(['options', options.countryCode, options.withinId, options.role, options.includeSelf ?? false,
        options.language, options.sort, options.limit, query])
      const cursor = cursorValue(binding, options.cursor)
      const scope = await this.inferScope(options, signal)
      if (!scope.countryId || scope.unknown) return this.empty('INSUFFICIENT_DATA')
      const store = await this.store.get()
      const display = { ...options, sort: options.sort ?? (scope.withinId ? 'name' : 'id') }
      const { parent, unknown, ...descriptorScope } = scope
      if (query && !options.refresh) return this.searchInternal(query, options, signal, scope, binding, { verifiedOptions: true })
      const extraSelf = scopeSelf(scope, store)
      const term = query && normalize(query)
      const accept = (entity, graph) => (!term || this.matches(entity, term)) && optionMembership(entity, scope, graph)
      const needsPath = (entity, graph) => needsScopedPath(entity, scope, graph, true)
      const withSelf = result => ({ ...result, range: { ...result.range, ids: sorted([...result.range.ids, ...extraSelf]) } })

      if (parent?.noChildren) {
        const leaf = await this.childRange(parent, options, signal)
        return this.renderList(withSelf(leaf), options, binding, signal, { accept, needsPath })
      }

      const descriptor = { key: 'options:' + hash(descriptorScope), kind: 'options', scope: descriptorScope }
      const load = (db, shared, current, continuation, remainderLimit) => {
        let limit = remainderLimit ?? Math.max(options.limit, OPTION_BATCH_SIZE)
        if (!current && !options.refresh && !scope.withinId && display.sort === 'id' && options.limit < 20) {
          limit = Math.max(options.limit * 2, INITIAL_ID_BATCH_SIZE)
        } else if (!continuation && current?.complete && !current.requiresRevalidation) {
          limit = Math.max(current.proof?.length ?? 0, limit)
        }
        const known = continuation ? db.knownAncestors(current.ids, 192) : []
        const country = db.entity(scope.countryId)
        return this.source.options(scope, continuation ? current.proof ?? [] : [], limit, shared,
          { existing: id => db.entity(id), known, territorial: country?.territorial,
            cityState: country?.roles.includes('country') && country.roles.includes('city') })
      }
      const previous = store?.scope(descriptor.key)
      checkCursorGeneration(cursor, previous)
      if (cursor && ((!this.settings.offline && previous.requiresRevalidation) ||
          (display.sort === 'name' && previous.after))) throw cursorInvalid()
      if (!previous && this.settings.offline) {
        if (!extraSelf.length) throw offlineMiss()
        const range = { ids: extraSelf, complete: false, reason: 'LOCAL_ONLY', generation: hash(extraSelf) }
        return this.renderList({ range, source: 'sqlite' }, options, binding, signal, { accept, needsPath })
      }
      let result = await this.range(descriptor, options, signal, load)
      if (query) {
        await this.loadAliases(result.range.ids, signal)
        return this.searchInternal(query, options, signal, scope, binding,
          { verifiedOptions: true, source: result.source })
      }
      for (let loads = 0; ; loads++) {
        const page = withSelf(result)
        const pageable = display.sort !== 'name' || !page.range.after
        if (page.range.after && (!pageable || page.range.ids.length >= SCOPE_MAX - 100)) {
          page.range = { ...page.range, after: null, complete: false, reason: 'SCOPE_TOO_BROAD' }
        }
        const rendered = await this.renderList(page, display, binding, signal,
          { accept, needsPath, pageable, incremental: display.sort !== 'name' })
        if (rendered.items.length >= options.limit || !page.range.after || page.range.invalidated ||
            this.settings.offline || options.refresh || loads >= 2) return rendered
        let remainderLimit
        if (cursor && loads === 0 && rendered.items.length && page.range.proof?.length) {
          const eligible = cursor.index + rendered.items.length
          const rate = Math.min(1, eligible / page.range.proof.length)
          const needed = Math.ceil((options.limit - rendered.items.length + 4) / rate)
          remainderLimit = Math.min(Math.max(options.limit, OPTION_BATCH_SIZE), Math.max(24, needed))
        }
        result = await this.range(descriptor, { continueFrom: page.range.after }, signal,
          (db, shared, current, continuation) => load(db, shared, current, continuation, remainderLimit))
      }

    })
  }

  matches(entity, term, languages) {
    const accepts = key => !languages || languages.includes(key)
    return Object.entries(entity.labels).some(([key, label]) => accepts(key) && normalize(label).includes(term)) ||
      Object.entries(entity.aliases).some(([key, aliases]) => accepts(key) && aliases.some(label => normalize(label).includes(term)))
  }

  coverForSearch(scope, store) {
    if (scope.unknown) return undefined
    if (scope.role === 'country' && !scope.withinId && !scope.countryId) return store?.scope('countries')
    if (scope.parent?.noChildren && !scope.includeSelf) return store?.scope('children:' + scope.parent.id)
    if (!scope.role || !scope.countryId) return undefined
    const { parent, unknown, ...descriptor } = scope
    const range = store?.scope('options:' + hash(descriptor))
    return range && { ...range, ids: sorted([...range.ids, ...scopeSelf(scope, store)]) }
  }

  async loadAliases(ids, signal) {
    if (!this.source.completeAliases || this.settings.offline) return false
    const store = await this.store.get()
    const pending = ids.map(id => store.entity(id)).filter(hasUnloadedAliases)
    if (!pending.length) return false
    const key = 'aliases:' + hash(pending.map(item => [item.id, item.revision]))
    await this.work.join(key, signal, shared => this.commitCall(key, shared, async (_, transport) =>
      ({ records: await this.source.completeAliases(pending, transport) })))
    return true
  }

  async searchInternal(query, options, signal, scope, binding, { verifiedOptions = false, source = 'sqlite' } = {}) {
    const term = normalize(query)
    const explicitLanguage = options.searchLanguage === undefined ? undefined : language(options.searchLanguage)
    const langs = explicitLanguage ? languageKeys(explicitLanguage) : undefined
    const cursor = cursorValue(binding, options.cursor)
    let store = await this.store.get()
    let cover = this.coverForSearch(scope, store)
    let complete = cover?.complete && !cover.invalidated
    if (complete && this.source.completeAliases) {
      if (!cursor && cover.ids.length <= 200) {
        try {
          if (await this.loadAliases(cover.ids, signal)) source = 'wikidata'
          store = await this.store.get()
          cover = this.coverForSearch(scope, store)
        } catch (error) {
          aborted(signal)
          if (!error.retryable) throw error
        }
      }
      complete = cover?.complete && !cover.invalidated && !cover.ids.some(id => hasUnloadedAliases(store.entity(id)))
    }
    let ids = store?.search(term, langs, complete ? cover.ids : undefined) ?? []
    let time = cover?.fetchedAt
    let reason = complete ? undefined : 'LOCAL_ONLY'
    const paging = this.searchPages.get(binding)
    if (cursor && paging && paging.expires > this.now()) {
      ids = paging.ids
      time = paging.time
      reason = paging.reason
      complete = paging.complete
    } else if (cursor && !complete && !this.settings.offline) {
      throw cursorInvalid()
    } else if (!cursor && !complete && !this.settings.offline) {
      const force = options.refresh === true
      const key = 'search:' + hash([query, explicitLanguage ?? options.language, force])
      try {
        const found = await this.work.join(key, signal, shared => this.commitCall(key, shared, async (db, sharedSignal) => {
          const reusable = force ? undefined : id => {
            const entity = db.entity(id)
            if (entity?.id === id && !entity.raw.countrySummary && !this.isStale(entity.fetchedAt)) return entity
          }
          const records = await this.source.search(query, explicitLanguage ?? options.language, 50, sharedSignal, reusable)
          return { records, result: { ids: records.ids ?? records.entities.map(entity => entity.id) } }
        }))
        ids = sorted([...ids, ...found.ids])
        time = this.now()
        source = 'wikidata'
        reason = 'UPSTREAM_CANDIDATES'
        store = await this.store.get()
      } catch (error) {
        aborted(signal)
        if (!ids.length || !error.retryable) throw error
        reason = 'UPSTREAM_UNAVAILABLE'
      }
    }
    if (!ids.length && this.settings.offline && !store) throw offlineMiss()
    const remember = !complete && !this.settings.offline && !cursor
    if (remember && ids.length > SCOPE_MAX) {
      ids = ids.slice(0, SCOPE_MAX)
      reason = 'SCOPE_TOO_BROAD'
    }
    const result = { range: { ids, complete: !!complete, fetchedAt: time, reason,
      generation: hash([ids, reason]) }, source }
    const page = await this.renderList(result, options, binding, signal, {
      needsPath: (entity, graph) => needsScopedPath(entity, scope, graph, verifiedOptions),
      accept: (entity, graph) => {
        if (explicitLanguage && !this.matches(entity, term, langs)) return false
        if (verifiedOptions) return optionMembership(entity, scope, graph)
        const match = membership(entity, scope, graph)
        return match === 'unverified' ? match : match === 'match'
      }
    })
    if (remember && page.nextCursor) {
      this.searchPages.delete(binding)
      if (this.searchPages.size >= SEARCH_CACHE_SIZE) this.searchPages.delete(this.searchPages.keys().next().value)
      this.searchPages.set(binding, { ids, time, reason, complete: !!complete, expires: this.now() + SEARCH_TTL })
    }
    return page
  }

  search(input, opts = {}) {
    return this.operation(opts, async (options, signal) => {
      const query = lookupText(input)
      pageOptions(scopeOptions(options))
      if (options.searchLanguage !== undefined) options.searchLanguage = language(options.searchLanguage)
      const binding = hash(['search', query, options.countryCode, options.withinId, options.role, options.includeSelf ?? false,
        options.language, options.searchLanguage, options.sort, options.limit])
      cursorValue(binding, options.cursor)
      if (this.settings.offline && options.role === 'country' && !options.countryCode && !options.withinId) {
        await this.seedCountries(signal)
      }
      const scope = await this.inferScope(options, signal)
      if (scope.unknown) return this.empty('INSUFFICIENT_DATA')
      return this.searchInternal(query, options, signal, scope, binding)
    })
  }

  async details(ids, options, signal) {
    if (!ids.length) return []
    const loaded = await this.entities(ids, signal, { strict: options.strict })
    const entities = unique([...loaded.values()].flatMap(({ entity }) => entity ? [entity] : []))
    if (options.includePath) await this.ancestors(entities, signal)
    const store = await this.store.get()
    const graph = contextGraph(store, entities)
    return ids.map(id => {
      const { entity, error } = loaded.get(id)
      if (error && options.strict) throw error
      if (error) return { id, status: 'unavailable', reason: error.code, retryable: error.retryable,
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }) }
      if (!entity) return { id, status: 'not_found' }
      const current = graph.find(entity.id) ?? entity
      return { ...render(current, options, graph, store),
        ...(options.includePath ? pathFields(current, options, graph, store) : {}),
        ...(id === current.id ? {} : { requestedId: id }) }
    })
  }

  getById(input, opts = {}) {
    return this.operation(opts, async (options, signal) =>
      (await this.details([id(input)], { ...detailOptions(options), strict: true }, signal))[0])
  }

  getByIds(input, opts = {}) {
    return this.operation(opts, (options, signal) =>
      this.details(batch(input).map(value => id(value)), detailOptions(options), signal))
  }

  getPath(input, opts = {}) {
    return this.operation(opts, async (options, signal) => {
      const value = (await this.details([id(input)], { ...options, includePath: true, strict: true }, signal))[0]
      return { id: value.id, status: value.status, pathStatus: value.pathStatus ?? 'unavailable', path: value.path ?? null,
        paths: value.paths ?? [] }
    })
  }

  validateSelection(input, constraints) {
    return this.operation(constraints, async (options, signal) => {
      scopeOptions(options)
      boolean(options.requireFresh, 'requireFresh')
      const isBatch = Array.isArray(input)
      const selections = (isBatch ? batch(input) : [input]).map(selection)
      const ancestorIds = options.ancestorIds === undefined ? [] : batch(options.ancestorIds).map(value => id(value, 'ancestorIds'))
      if (ancestorIds.length > PATH_DEPTH || new Set(ancestorIds).size !== ancestorIds.length) invalid('Invalid ancestorIds')
      if (!selections.length) return []
      const loaded = await this.entities(selections.map(item => item.id), signal, { background: false })
      await this.ancestors([...loaded.values()].flatMap(({ entity }) => entity ? [entity] : []), signal)
      const store = await this.store.get()
      const graph = contextGraph(store, [...loaded.values()].flatMap(({ entity }) => entity ? [entity] : []))
      const withinId = options.withinId ? store?.getCanonical(options.withinId) ?? options.withinId : undefined
      const expected = ancestorIds.map(id => store?.getCanonical(id) ?? id)
      const within = withinId && graph.find(withinId)
      if (within && options.countryCode) {
        const path = graph.path(within)
        if (path.status === 'complete' && path.paths[0][0].countryCode !== options.countryCode) {
          invalid('The country and ancestor constraints conflict')
        }
      }
      const results = selections.map(item => {
        const { entity, error } = loaded.get(item.id)
        const answer = (status, reason, extra) => ({ id: entity?.id ?? item.id, status, reason, ...extra })
        if (error) return answer('unverified', error.code, { retryable: error.retryable })
        if (!entity) return answer('invalid', 'NOT_FOUND')
        const node = graph.find(entity.id) ?? entity
        const path = graph.path(node)
        const view = render(node, options, graph, store)
        const complete = path.status === 'complete'
        const ancestors = complete ? path.paths[0].slice(0, -1).map(value => value.id) : []
        const stale = this.isStale(node.fetchedAt) || (complete && path.paths[0].some(value => this.isStale(value.fetchedAt)))
        const fields = { dataVersion: view.dataVersion, stale, ancestorIds: ancestors }
        if (node.classificationPending || node.status === 'unverified') return answer('unverified', 'INSUFFICIENT_DATA', fields)
        if (item.dataVersion && item.dataVersion !== view.dataVersion && (complete || node.status === 'historical')) {
          if (item.dataVersion.startsWith('partial.')) return answer('unverified', 'PREVIOUS_VERSION_UNVERIFIED', fields)
          return answer('invalid', 'VERSION_CHANGED', fields)
        }
        if (node.status === 'historical') return answer('invalid', 'HISTORICAL', fields)
        const scope = membership(node, { role: options.role, withinId, includeSelf: options.includeSelf }, graph)
        if (scope === 'inactive') return answer('invalid', 'NOT_SELECTABLE', fields)
        if (scope === 'role') return answer('invalid', 'ROLE_MISMATCH', fields)
        if (scope === 'scope') return answer('invalid', 'OUTSIDE_SCOPE', fields)
        if (!complete || scope === 'unverified') {
          return answer('unverified', path.status === 'ambiguous' ? 'AMBIGUOUS_PATH' : 'INSUFFICIENT_DATA', fields)
        }
        if (options.countryCode && view.countryCode !== options.countryCode) return answer('invalid', 'COUNTRY_MISMATCH', fields)
        let position = 0
        for (const ancestor of ancestors) if (expected[position] === ancestor) position++
        if (position !== expected.length) return answer('invalid', 'PATH_MISMATCH', fields)
        if (options.requireFresh && stale) return answer('unverified', 'STALE_DATA', fields)
        return answer('valid', undefined, fields)
      })
      return isBatch ? results : results[0]
    })
  }

  resolveCode(input) {
    return this.operation(input, async (options, signal) => {
      scopeOptions(options)
      if (options.asOf !== undefined) invalid('asOf is unsupported')
      if (typeof options.scheme !== 'string' || typeof options.code !== 'string' || !options.code.trim()) {
        invalid('scheme and code must be nonempty strings')
      }
      if (options.type !== undefined && (typeof options.type !== 'string' || !options.type.trim())) invalid('Invalid type')
      if (!SCHEMES.has(options.scheme)) return { status: 'unsupported_scheme', items: [] }
      const country = options.scheme === 'ISO_3166_1_ALPHA2'
      const externalCode = country ? code(options.code, 'code') : options.code.trim().toUpperCase()
      if (!country && !/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(externalCode)) invalid('Invalid ISO 3166-2 code')
      if (options.countryCode && !externalCode.startsWith(options.countryCode)) invalid('Code and countryCode conflict')
      if (country && !ISO_BASELINE.has(externalCode)) return { status: 'not_found', items: [] }
      let store = await this.store.get()
      let matches = store?.code(options.scheme, externalCode) ?? []
      let checked = false
      if (!matches.length && country && this.loadCountrySnapshot) {
        try { await this.getCountry(externalCode, signal) }
        catch (error) { if (error.code !== 'OFFLINE_MISS') throw error }
        store = await this.store.get()
        matches = store?.code(options.scheme, externalCode) ?? []
      }
      if (!matches.length && !this.settings.offline) {
        if (country) {
          await this.getCountry(externalCode, signal)
        } else {
          const key = 'code:' + externalCode
          const result = await this.work.join(key, signal, shared => this.commitCall(key, shared, async (_, transport) => {
            const records = await this.source.code(externalCode, transport)
            return { records, result: { checked: records.complete } }
          }))
          checked = result.checked
        }
        store = await this.store.get()
        matches = store?.code(options.scheme, externalCode) ?? []
      }
      if (!matches.length) {
        return { status: 'unverified', items: [],
          reason: this.settings.offline ? 'OFFLINE_MISS' : checked ? 'SOURCE_NO_EVIDENCE' : 'INSUFFICIENT_DATA' }
      }
      const withinId = options.withinId ? store.getCanonical(options.withinId) : undefined
      const loaded = unique(matches.map(item => item.id)).map(id => store.entity(id)).filter(Boolean)
      if (withinId) await this.ancestors(loaded, signal)
      const graph = contextGraph(store)
      const filter = (entity, row) => {
        if (options.type && entity.type !== options.type) return false
        if (!withinId) return true
        const path = graph.path(entity)
        if (path.status !== 'complete') return undefined
        return path.paths[0].some(item => item.id === withinId) || (row.historical && entity.id === withinId)
      }
      let missingEvidence = false
      const good = []
      const old = []
      for (const row of matches) {
        const entity = graph.find(row.id)
        const match = entity && filter(entity, row)
        if (match === undefined) missingEvidence = true
        if (!match) continue
        const item = render(entity, options, graph, store)
        const target = row.historical || item.status === 'historical' ? old : good
        if (!target.some(before => before.id === item.id)) target.push(item)
      }
      if (good.length > 1) return { status: 'ambiguous', items: good }
      if (missingEvidence) return { status: 'unverified', reason: 'INSUFFICIENT_DATA', items: good }
      if (good.length === 1) return { status: 'matched', id: good[0].id, items: good }
      if (old.length) return { status: 'historical', items: old }
      return { status: 'not_found', items: [] }
    })
  }

  refresh(input, opts = {}) {
    return this.operation(opts, async (options, signal) => {
      id(input)
      if (this.settings.offline) throw offlineMiss()
      const store = await this.store.get()
      const canonical = store?.getCanonical(input) ?? input
      const before = store?.entity(canonical)
      const { entity } = (await this.entities([canonical], signal, { force: true, strict: true })).get(canonical)
      return { scope: 'entity', id: entity?.id ?? canonical, status: entity ? 'updated' : 'not_found',
        fetchedAt: displayDate(entity?.fetchedAt),
        changes: entity ? { added: before ? [] : [entity.id], removed: [],
          changed: before && json([before.raw, snapshot(before)]) !== json([entity.raw, snapshot(entity)]) ? [entity.id] : [] } :
          { added: [], removed: [], changed: [] } }
    })
  }

  refreshChildren(input, opts = {}) {
    return this.operation(opts, async (options, signal) => {
      if (input !== undefined) id(input, 'parentId')
      if (this.settings.offline) throw offlineMiss()
      const store = await this.store.get()
      const parent = input === undefined ? undefined : await this.getParent(input, signal)
      if (input !== undefined && (!parent || parent.status !== 'current')) {
        return { scope: 'children', id: input, status: 'not_found', fetchedAt: null, changes: { added: [], removed: [], changed: [] } }
      }
      const key = parent ? 'children:' + parent.id : 'countries'
      const before = store?.scope(key)
      const revisions = new Map(before?.ids.map(id => [id, store.entity(id)?.revision]))
      const { range } = parent ? await this.childRange(parent, { refresh: true }, signal) :
        await this.range(this.countriesDescriptor(), { refresh: true }, signal, (db, shared) => this.source.countries(shared, undefined, { existing: id => db.entity(id) }))
      const opened = await this.store.get()
      return { scope: parent ? 'children' : 'countries', id: parent?.id, status: range.complete ? 'updated' : 'partial',
        fetchedAt: displayDate(range.fetchedAt), changes: {
          added: range.ids.filter(id => !revisions.has(id)),
          removed: (before?.ids ?? []).filter(id => !range.ids.includes(id)),
          changed: range.ids.filter(id => revisions.has(id) && revisions.get(id) !== opened.entity(id)?.revision)
        } }
    })
  }

  preload(input) {
    return this.operation(input, async (options, signal) => {
      if (!Array.isArray(options.countries) || !options.countries.length || options.countries.length > 30) {
        invalid('preload requires one to thirty explicit country codes')
      }
      const countries = unique(options.countries.map(country => code(country)))
      const depth = integer(options.depth, 'depth', 0, 4)
      const succeeded = []
      const failures = []
      try {
        await this.seedCountries(signal)
        const result = await this.range(this.countriesDescriptor(), {}, signal, (db, shared) => this.source.countries(shared, undefined, { existing: id => db.entity(id) }))
        const entry = { scope: 'countries', fetchedAt: displayDate(result.range.fetchedAt) }
        if (result.range.complete && !result.range.invalidated) succeeded.push(entry)
        else failures.push({ ...entry, code: result.range.reason ?? 'INSUFFICIENT_DATA', retryable: true })
      } catch (error) {
        failures.push({ scope: 'countries', code: error.code ?? 'UPSTREAM_INVALID', retryable: error.retryable ?? false })
      }
      const visited = new Set()
      const queue = countries.map(code => ({ code, depth: 0 }))
      while (queue.length && visited.size < 500) {
        if (signal.aborted || !remainingMs(signal)) break
        const next = queue.shift()
        const key = next.id ?? next.code
        if (visited.has(key)) continue
        visited.add(key)
        try {
          const node = next.id ? await this.getParent(next.id, signal) : await this.getCountry(next.code, signal)
          if (!node) {
            failures.push({ scope: key, code: 'INSUFFICIENT_DATA', retryable: false })
            continue
          }
          if (next.depth < depth) {
            const result = await this.childRange(node, {}, signal)
            const { range } = result
            if (range.invalidated || !range.complete) {
              failures.push({ scope: key, code: range.reason ?? 'INSUFFICIENT_DATA', retryable: true })
            } else {
              succeeded.push({ scope: key, id: node.id, fetchedAt: displayDate(range.fetchedAt) })
            }
            if (next.depth + 1 < depth) {
              queue.push(...range.ids.map(id => ({ id, depth: next.depth + 1 })))
            }
          } else {
            succeeded.push({ scope: key, id: node.id, fetchedAt: displayDate(node.fetchedAt) })
          }
        } catch (error) {
          failures.push({ scope: key, code: error.code ?? 'UPSTREAM_INVALID', retryable: error.retryable ?? false })
        }
      }
      const stopped = signal.aborted || !remainingMs(signal)
      for (const next of queue) {
        failures.push({ scope: next.id ?? next.code, code: stopped ? 'ABORTED' : 'SCOPE_TOO_BROAD', retryable: true })
      }
      return { succeeded, failures }
    }, 60000)
  }

  close() {
    if (!this.closePromise) {
      this.closing.abort(closed())
      this.work.cancel()
      this.closePromise = Promise.allSettled([...this.operations])
        .then(() => this.work.drain())
        .then(() => this.store.close())
        .finally(() => {
          this.searchPages.clear()
          this.listViews.clear()
        })
    }
    return this.closePromise
  }
}

module.exports = { Regions, METHODS }
