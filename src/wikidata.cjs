'use strict'

const { setTimeout: wait } = require('node:timers/promises')
const { performance } = require('node:perf_hooks')
const { QID, ISO_BASELINE, RegionsError, unavailable, compare, sorted, unique, chunks } = require('./model.cjs')
const { Work, aborted, abortError, budget, remainingMs, waitFor, withCancellation } = require('./work.cjs')
const { projectionQuery, projectedRows, FIELD_KEYS } = require('./wikidata-projection.cjs')

const RULE_VERSION = 5
const API = 'https://www.wikidata.org/w/api.php'
const WDQS = 'https://query.wikidata.org/sparql'
const MAX_DIRECT = 350
const MAX_SCOPE_HOPS = 5
const MAX_PAYLOAD = 32 * 1024 * 1024
const RETRY_DELAY_MS = 150
const MAX_RETRY_WAIT_MS = 1000
const MAX_WDQS_ATTEMPT_MS = 25000
const MAX_SCOPE_DISCOVERY_MS = 7000
const KNOWN_FIELDS = FIELD_KEYS
const knownCountryTypes = new Map([
  ['Q3624078', 256], ['Q6256', 128], ['Q10711424', 96], ['Q779415', 64], ['Q161243', 32],
  ['Q46395', 32], ['Q719487', 24], ['Q185086', 24], ['Q462778', 24], ['Q36784', 24],
  ['Q11687019', 24], ['Q66724388', 24]
])
// ISO entries whose administrative types differ from sovereign countries and dependent territories.
const nestedTerritoryTypes = new Set(['Q161243', 'Q46395', 'Q779415'])
const isoExceptions = { AQ: 'Q51', AX: 'Q5689', BQ: 'Q27561', BV: 'Q23408', EH: 'Q6250', SJ: 'Q842829', UM: 'Q16645' }

// Administrative county subclasses checked against the Wikidata P279 hierarchy.
const usCountyTypes = (
  'Q110266209 Q117286571 Q11774062 Q11774097 Q11774149 Q11812346 Q1188782 Q12037308 Q12178655 Q12178928 ' +
  'Q12262532 Q131427665 Q13212489 Q13217186 Q13410400 Q13410403 Q13410411 Q13410422 Q13410428 Q13410431 ' +
  'Q13410433 Q13410438 Q13410444 Q13410447 Q13410454 Q13410464 Q13410485 Q13410496 Q13410508 Q13410520 ' +
  'Q13410522 Q13410524 Q13414354 Q13414358 Q13414361 Q13414369 Q13414753 Q13414754 Q13414755 Q13414757 ' +
  'Q13414758 Q13414759 Q13414760 Q13414761 Q13414763 Q13414764 Q13414765 Q13415365 Q13415366 Q13415367 ' +
  'Q13415368 Q13415369 Q13415370 Q13415371 Q139553869 Q139553870 Q47168 Q56064719 Q13360155'
).split(' ')
const usCityCounties = ['Q1266818', 'Q13218382', 'Q141162078', 'Q3301053']

// Audited Wikidata administrative classes. Product roles describe hierarchy rather than local terms.
const reviewedTypes = [
  ['Q7574799', ['korean_special_city', ['province', 'city']]],
  ['Q482821', ['korean_metropolitan_city', ['province', 'city']]],
  ['Q16181672', ['korean_autonomous_city', ['province', 'city']]],
  ['Q138649734', ['korean_integrated_special_city', ['province', 'city']]],
  ['Q4925355', ['korean_province', ['province']]],
  ['Q11279677', ['korean_autonomous_province', ['province']]],
  ['Q3336843', ['uk_constituent_country', ['province']]],
  ['Q36784', ['french_region', ['province']]],
  ['Q192498', ['french_administrative_area', []]],
  ['Q1221156', ['german_state', ['province']]],
  ['Q4426538', ['development_council', []]],
  ['Q50256', ['hong_kong_district', ['county']]],
  ['Q788104', ['autonomous_prefecture_of_china', []]],
  ['Q288653', ['league_of_china', []]],
  ['Q1045608', ['prefecture_of_china', []]],
  ['Q5327704', ['japanese_special_ward', ['county']]],
  ['Q467745', ['indian_union_territory', ['province']]],
  ['Q12443800', ['indian_state', ['province']]],
  ['Q20617590', ['brazilian_state', ['province']]],
  ['Q27495502', ['brazilian_federal_district', ['province']]],
  ['Q183342', ['russian_federal_city', ['province', 'city']]],
  ['Q43263', ['russian_federal_subject', ['province']]],
  ['Q11828004', ['canadian_province', ['province']]],
  ['Q5852411', ['australian_state', ['province']]],
  ['Q216712', ['new_zealand_region', ['province']]],
  ['Q590080', ['chilean_region', ['province']]],
  ['Q191093', ['south_african_province', ['province']]],
  ['Q204910', ['egyptian_governorate', ['province']]],
  ['Q269218', ['kenyan_county', ['province']]],
  ['Q465842', ['nigerian_state', ['province']]],
  ['Q845643', ['moroccan_region', ['province']]],
  ['Q48336', ['turkish_province', ['province']]],
  ['Q16110', ['italian_region', ['province']]],
  ['Q10742', ['spanish_autonomous_community', ['province']]],
  ['Q134390', ['dutch_province', ['province']]],
  ['Q15304003', ['constituent_country', []]],
  ['Q861184', ['peruvian_department', []]],
  ['Q192299', ['norwegian_county', ['province']]],
  ['Q755707', ['norwegian_municipality', ['county']]],
  ['Q24698', ['philippine_administrative_region', []]],
  ['Q23058', ['swiss_canton', ['province']]],
  ['Q200547', ['swedish_county', ['province']]],
  ['Q193512', ['finnish_region', ['province']]],
]
const reviewedClassIds = new Set(reviewedTypes.map(([id]) => id))
const navigationByParent = new Set(['french_administrative_area', 'constituent_country',
  'peruvian_department', 'philippine_administrative_region',
  'autonomous_prefecture_of_china', 'league_of_china', 'prefecture_of_china'])

const types = new Map([
  ['Q1208802', ['direct_administered_municipality', ['province', 'city']]],
  ['Q1615742', ['province_of_china', ['province']]],
  ['Q57362', ['autonomous_region_of_china', ['province']]],
  ['Q779415', ['special_administrative_region', ['province']]],
  ['Q35657', ['us_state', ['province']]],
  ['Q50337', ['japanese_prefecture', ['province']]],
  ['Q10864048', ['first_level_division', ['province']]],
  ['Q5098', ['province_of_indonesia', ['province']]],
  ['Q2824648', ['vietnamese_province', ['province']]],
  ['Q9383952', ['prefecture_city_without_counties', ['city']]],
  ['Q748149', ['prefecture_level_city', ['city']]],
  ['Q494721', ['japanese_city', ['city']]],
  ['Q1381899', ['vietnamese_city', ['city']]],
  ...usCityCounties.map(type => [type, ['us_city_county_equivalent', ['city', 'county']]]),
  ['Q13218391', ['us_charter_city', ['city']]],
  ['Q1093829', ['us_city', ['city']]],
  ['Q1065118', ['municipal_district', ['county']]],
  ...usCountyTypes.map(type => [type, ['us_county_or_equivalent', ['county']]]),
  ['Q1289426', ['county_of_china', ['county']]],
  ['Q1336099', ['autonomous_county', ['county']]],
  ['Q1070990', ['county_level_city', ['county', 'city']]],
  ['Q1059478', ['japanese_town', ['county']]],
  ['Q4174776', ['japanese_village', ['county']]],
  ['Q1054813', ['japanese_municipality', ['county']]],
  ['Q687188', ['vietnamese_ward', ['county']]],
  ['Q747074', ['italian_comune', ['city']]],
  ...reviewedTypes,
  ['Q515', ['city', ['city']]],
  ['Q50231', ['administrative_area_of_china', []]],
  ['Q496341', ['special_economic_zone', []]],
  ['Q15911581', ['administrative_area', []]]
])
const cityTypes = {
  CN: ['Q748149', 'Q1208802', 'Q1070990'],
  US: ['Q13218391', 'Q1093829', 'Q515', ...usCityCounties],
  JP: ['Q494721'],
  VN: ['Q1381899']
}
const countyTypes = {
  CN: ['Q1065118', 'Q1289426', 'Q1336099', 'Q1070990'],
  HK: ['Q50256'],
  US: [...usCountyTypes, ...usCityCounties],
  JP: ['Q5327704', 'Q1054813', 'Q1059478', 'Q4174776'],
  VN: ['Q687188']
}

function upstreamInvalid(message, cause) {
  return new RegionsError('UPSTREAM_INVALID', message, { cause })
}

function until(value, end = false) {
  if (!value || typeof value.time !== 'string') return undefined
  const match = /^\+(\d{4})-(\d{2})-(\d{2})T/.exec(value.time)
  if (!match) return undefined
  const [, year, month, day] = match
  if (value.precision < 10 || month === '00') return end ? Date.UTC(+year + 1, 0, 1) : Date.UTC(+year, 0, 1)
  if (value.precision < 11 || day === '00') return end ? Date.UTC(+year, +month, 1) : Date.UTC(+year, +month - 1, 1)
  return Date.UTC(+year, +month - 1, +day + (end ? 1 : 0))
}

function projection(entity) {
  return {
    labels: Object.fromEntries(Object.entries(entity.labels ?? {}).filter(([, value]) =>
      typeof value?.value === 'string' && value.value.trim()).map(([key, value]) => [key.toLowerCase(), value.value])),
    aliases: Object.fromEntries(Object.entries(entity.aliases ?? {}).filter(([, values]) => Array.isArray(values))
      .map(([key, values]) => [key.toLowerCase(), values.map(value => value?.value).filter(value => typeof value === 'string' && value.trim())])),
    statements: Object.fromEntries(KNOWN_FIELDS.map(key => [key, (entity.claims?.[key] ?? []).flatMap(claim => {
      const data = claim?.mainsnak?.datavalue?.value
      const value = typeof data === 'object' ? data?.id ?? (key === 'P576' ? until(data) : undefined) : data
      if (!['string', 'number'].includes(typeof value)) return []
      return [{ value, rank: claim.rank ?? 'normal',
        starts: (claim.qualifiers?.P580 ?? []).map(qualifier => until(qualifier.datavalue?.value)).filter(Number.isFinite),
        ends: (claim.qualifiers?.P582 ?? []).map(qualifier => until(qualifier.datavalue?.value, true)).filter(Number.isFinite) }]
    })]).filter(([, values]) => values.length))
  }
}

function current(raw, key, now, allRanks = false) {
  const candidates = (raw.statements[key] ?? []).filter(item => item.rank !== 'deprecated' &&
    !item.starts.some(value => value > now) && !item.ends.some(value => value <= now))
  const preferred = candidates.filter(item => item.rank === 'preferred')
  return unique((preferred.length && !allRanks ? preferred : candidates).map(item => item.value))
}

function countryScore(id, code, classification) {
  if (isoExceptions[code] === id) return 512
  return classification.reduce((score, type) => score + (knownCountryTypes.get(type) ?? 0), 0)
}

function classify(raw, id, revision, now) {
  if (!raw || !raw.labels || !raw.aliases || !raw.statements) return undefined
  const classes = current(raw, 'P31', now, true)
  const iso = current(raw, 'P297', now).filter(code => ISO_BASELINE.has(code))
  const countryCode = iso.length === 1 && countryScore(id, iso[0], classes) > 0 ? iso[0] : null
  const category = [...types].find(([key]) => classes.includes(key) && (!countryCode || !reviewedClassIds.has(key)))
  const archivedType = (raw.statements.P31 ?? []).some(item => types.has(item.value) &&
    item.rank !== 'deprecated' && item.ends.some(value => value <= now))
  const archival = current(raw, 'P576', now).some(value => typeof value === 'number' && value <= now) ||
    (!category && !countryCode && archivedType)
  const type = countryCode ? 'country_or_territory' : category?.[1][0] ?? 'unclassified'
  const disputedSubject = !countryCode && classes.includes('Q43263') && classes.includes('Q15239622')
  const cityState = countryCode && classes.includes('Q3624078') && classes.includes('Q133442')
  const roles = disputedSubject ? [] : sorted([...(countryCode ? ['country'] : []),
    ...(cityState ? ['city'] : []), ...(category?.[1][1] ?? [])])
  const declaredCountries = sorted(current(raw, 'P17', now).filter(item => QID.test(item) && item !== id))
  const countryIds = countryCode ? [id] : declaredCountries
  const territorial = !!countryCode && classes.some(type => nestedTerritoryTypes.has(type))
  const parents = countryCode ? [] : sorted(current(raw, 'P131', now).filter(item => QID.test(item) && item !== id))
  if (!countryCode && !parents.length && QID.test(raw.evidenceParent ?? '')) parents.push(raw.evidenceParent)
  const children = sorted(current(raw, 'P150', now, true).filter(item => QID.test(item) && item !== id))
  const isoCodes = current(raw, 'P300', now).filter(value => typeof value === 'string' && /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(value))
  const oldCodes = (raw.statements.P300 ?? []).filter(item => item.rank !== 'deprecated' &&
    item.ends.some(value => value <= now) && typeof item.value === 'string' &&
    /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(item.value) && !isoCodes.includes(item.value)).map(item => item.value)
  const codes = [
    ...(countryCode ? [{ scheme: 'ISO_3166_1_ALPHA2', code: countryCode, historical: archival }] : []),
    ...isoCodes.sort(compare).map(code => ({ scheme: 'ISO_3166_2', code, historical: archival })),
    ...sorted(oldCodes).map(code => ({ scheme: 'ISO_3166_2', code, historical: true }))
  ]
  let transitionAt = Infinity
  for (const [property, statements] of Object.entries(raw.statements)) {
    for (const statement of statements) {
      if (statement.rank === 'deprecated') continue
      for (const boundary of [...statement.starts, ...statement.ends, ...(property === 'P576' ? [statement.value] : [])]) {
        if (typeof boundary === 'number' && boundary > now) transitionAt = Math.min(transitionAt, boundary)
      }
    }
  }
  return {
    id, revision, raw, transitionAt: Number.isFinite(transitionAt) ? transitionAt : null, labels: raw.labels, aliases: raw.aliases, classes: sorted(classes),
    status: archival ? 'historical' : type === 'unclassified' || disputedSubject ? 'unverified' : 'current',
    countryCode, countryIds, territorial, sovereignCountryIds: territorial ? declaredCountries : [], parents, children, type, roles, codes,
    ...(disputedSubject ? { disputedSubject } : {}),
    classificationPending: (type === 'unclassified' || disputedSubject) && !archival,
    noChildren: type === 'prefecture_city_without_counties',
    navigation: navigationByParent.has(type) ||
      ['administrative_area_of_china', 'administrative_area', 'special_economic_zone', 'development_council'].includes(type),
    successors: sorted(current(raw, 'P1366', now, true).filter(item => QID.test(item) && item !== id)),
    relatedIds: sorted(current(raw, 'P3403', now, true).filter(item => QID.test(item) && item !== id))
  }
}

const value = (row, key) => row[key]?.value
const entityID = (row, key = 'item') => {
  const resource = value(row, key)
  const id = typeof resource === 'string' && /^https?:\/\/www\.wikidata\.org\/entity\/Q/.test(resource) ? resource.split('/').at(-1) : ''
  if (!QID.test(id)) throw upstreamInvalid('Unexpected entity in SPARQL result')
  return id
}
const wd = id => 'wd:' + id
const tuple = list => list.map(wd).join(' ')
const select = (variables, query, limit, order = '') => 'SELECT DISTINCT ' + variables +
  ' WHERE { ' + query + ' } ' + order + ' LIMIT ' + limit

function descendantPath(root, hops, target) {
  return Array.from({ length: hops }, (_, i) =>
    (i + 1 === hops ? target : '?level' + (i + 1)) + ' wdt:P131 ' + (i ? '?level' + i : wd(root)) + ' .'
  ).join(' ')
}

function scopedCandidates(root, candidate, limit) {
  // Anchor each join at the scope root. Checking one extra level detects a deeper, unenumerated branch.
  const paths = Array.from({ length: MAX_SCOPE_HOPS }, (_, i) =>
    '{ ' + descendantPath(root, i + 1, '?item') + ' }').join(' UNION ')
  return select('?item ?revision ?boundary', `
    hint:Query hint:optimizer "None" .
    { { SELECT DISTINCT ?item WHERE { ${paths} } } ${candidate} }
    UNION { SELECT (true AS ?boundary) WHERE { ${descendantPath(root, MAX_SCOPE_HOPS + 1, '?leaf')} } LIMIT 1 }
  `, limit + 1, 'ORDER BY DESC(BOUND(?boundary)) STR(?item)')
}

function retryAfter(header, now) {
  if (header === null) return undefined
  const seconds = Number(header)
  if (header.trim() && Number.isFinite(seconds)) {
    const ms = Math.max(0, Math.ceil(seconds * 1000))
    return Number.isSafeInteger(now + ms) ? ms : undefined
  }
  const until = Date.parse(header)
  return Number.isNaN(until) ? undefined : Math.max(0, until - now)
}

/** Bounded and shared across instances. */
class Gate {
  active = 0
  queue = []
  blockedUntil = 0

  async enterAfter(signal, retryAt, retryError, waitDeadline) {
    for (;;) {
      aborted(signal)
      const now = performance.now()
      const readyAt = Math.max(retryAt, this.blockedUntil)
      if (readyAt <= now) return this.enter(signal)
      const delay = Math.ceil(readyAt - now)
      if (readyAt > waitDeadline || delay >= remainingMs(signal)) {
        if (retryAt > this.blockedUntil) throw retryError
        throw new RegionsError('RATE_LIMITED', 'Wikidata requested a pause',
          { retryable: true, retryAfterMs: delay })
      }
      try { await wait(delay, undefined, { signal }) }
      catch { throw abortError(signal) }
    }
  }

  async enter(signal) {
    aborted(signal)
    if (this.active < 4) {
      this.active++
      return
    }
    return new Promise((resolve, reject) => {
      const next = () => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        const index = this.queue.indexOf(next)
        if (index >= 0) this.queue.splice(index, 1)
        reject(abortError(signal))
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.queue.push(next)
    })
  }

  release() {
    const next = this.queue.shift()
    if (next) next()
    else this.active--
  }
}

const gate = new Gate()
const requests = new Work()

function temporaryFailure(code, message, retryAfterMs) {
  if (retryAfterMs !== undefined) gate.blockedUntil = Math.max(gate.blockedUntil, performance.now() + retryAfterMs)
  return new RegionsError(code, message, { retryable: true, retryAfterMs })
}

async function decode(response, signal) {
  if (!response.body) throw upstreamInvalid('Wikidata returned an empty body')
  const length = Number(response.headers.get('content-length'))
  if (length > MAX_PAYLOAD) {
    response.body.cancel().catch(() => {})
    throw upstreamInvalid('Wikidata response exceeds the per-request byte limit')
  }
  const buffers = []
  let bytes = 0
  const stream = response.body.getReader()
  try {
    for (;;) {
      const chunk = await waitFor(stream.read(), signal)
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_PAYLOAD) {
        stream.cancel().catch(() => {})
        throw upstreamInvalid('Wikidata response exceeds the per-request byte limit')
      }
      buffers.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(buffers, bytes).toString('utf8'))
  } catch (error) {
    if (error instanceof SyntaxError) throw upstreamInvalid('Wikidata returned invalid JSON', error)
    throw error
  } finally {
    if (signal.aborted) stream.cancel().catch(() => {})
    stream.releaseLock()
  }
}

class Wikidata {
  constructor(userAgent, now = Date.now) {
    this.userAgent = userAgent
    this.now = now
  }

  request(endpoint, parameters, signal, scopeDiscovery = false) {
    const url = new URL(endpoint)
    url.search = new URLSearchParams(parameters)
    const key = JSON.stringify([this.userAgent, url.href, scopeDiscovery])
    return requests.join(key, signal, shared => this.fetch(url, shared, scopeDiscovery))
  }

  async fetch(url, signal, scopeDiscovery = false) {
    const wdqs = url.hostname === 'query.wikidata.org'
    let longerWdqs = false
    let retryAt = 0
    let retryError
    for (let attempt = 0; attempt < 2; attempt++) {
      let deadline
      const waitDeadline = performance.now() + MAX_RETRY_WAIT_MS
      for (;;) {
        await gate.enterAfter(signal, retryAt, retryError, waitDeadline)
        // Recheck at dispatch because another response could have started a cooldown.
        if (gate.blockedUntil <= performance.now()) break
        gate.release()
      }
      try {
        aborted(signal)
        const remaining = remainingMs(signal)
        // Give WDQS lookups with longer budgets more time while retaining room for a retry.
        // The parent budget still bounds both attempts and the optional projection keeps its own shorter cap.
        longerWdqs ||= wdqs && Number.isFinite(remaining) && remaining > 10000
        let attemptMs = wdqs ? 4200 : 7000
        if (longerWdqs) {
          const share = attempt === 0 ? Math.floor((remaining - RETRY_DELAY_MS) * 0.6) : remaining
          attemptMs = Math.min(MAX_WDQS_ATTEMPT_MS, Math.max(attemptMs, share))
        } else if (scopeDiscovery && attempt === 0 && Number.isFinite(remaining)) {
          // Required candidate discovery can take over four seconds. Reserve budget for hydration.
          attemptMs = Math.max(attemptMs, Math.min(MAX_SCOPE_DISCOVERY_MS, Math.floor(remaining * 0.74)))
        }
        deadline = budget(signal, attemptMs)
        const response = await waitFor(fetch(url, { headers: { Accept: 'application/json', 'User-Agent': this.userAgent },
          redirect: 'error', signal: deadline.signal }), deadline.signal)
        const defer = retryAfter(response.headers.get('retry-after'), Date.now())
        if (response.ok) {
          const object = await decode(response, deadline.signal)
          aborted(deadline.signal)
          if (object?.error) {
            const code = object.error.code
            if (['maxlag', 'ratelimited'].includes(code)) {
              throw temporaryFailure('RATE_LIMITED', 'Wikidata is throttling requests', defer)
            }
            if (code === 'cirrussearch-too-busy-error') {
              throw temporaryFailure('UPSTREAM_UNAVAILABLE', 'Wikidata search is temporarily busy', defer)
            }
            throw upstreamInvalid('Wikidata returned an API error: ' + String(object.error.code).slice(0, 80))
          }
          return object
        }
        response.body?.cancel().catch(() => {})
        if (response.status === 429 || response.status === 503) {
          throw temporaryFailure('RATE_LIMITED', 'Wikidata is temporarily limiting requests', defer ?? 250)
        }
        if (response.status >= 500) {
          throw temporaryFailure('UPSTREAM_UNAVAILABLE', 'Wikidata service returned ' + response.status, defer)
        }
        throw upstreamInvalid('Wikidata rejected the request (' + response.status + ')')
      } catch (cause) {
        aborted(signal)
        const error = deadline?.signal.aborted ? abortError(deadline.signal) : cause instanceof RegionsError ? cause :
          unavailable('UPSTREAM_UNAVAILABLE', 'Cannot connect to Wikidata', cause)
        const delay = error.retryAfterMs ?? RETRY_DELAY_MS
        if (!error.retryable || attempt === 1 || delay > MAX_RETRY_WAIT_MS || delay >= remainingMs(signal)) throw error
        retryError = error
        retryAt = performance.now() + delay
      } finally {
        deadline?.dispose()
        gate.release()
      }
    }
  }

  async sparql(query, signal, scopeDiscovery = false) {
    const result = await this.request(WDQS, { query }, signal, scopeDiscovery)
    if (!Array.isArray(result?.results?.bindings)) throw upstreamInvalid('SPARQL response has no result rows')
    return result.results.bindings
  }

  async entities(ids, signal, countryRows = undefined) {
    if (!ids.length) return { entities: [], redirects: [], missing: [] }
    if (ids.length > 50 || ids.some(id => !QID.test(id))) throw upstreamInvalid('Invalid entity batch')
    const props = countryRows ? 'info|labels' : 'info|labels|aliases|claims'
    const response = await this.request(API, { action: 'wbgetentities', format: 'json', props,
      redirects: 'yes', ids: ids.join('|') }, signal)
    if (!response?.entities || typeof response.entities !== 'object') throw upstreamInvalid('Invalid wbgetentities response')
    if (response.redirects !== undefined && !Array.isArray(response.redirects)) throw upstreamInvalid('Invalid redirect list')
    const redirects = (response.redirects ?? []).map(item => ({ from: item?.from, to: item?.to }))
    if (redirects.some(({ from, to }) => !QID.test(from) || !QID.test(to) || from === to) ||
        new Set(redirects.map(item => item.from)).size !== redirects.length) throw upstreamInvalid('Invalid Wikidata redirects')
    const reachable = new Set(ids)
    for (const { from, to } of redirects) if (reachable.has(from)) reachable.add(to)
    const entities = new Map()
    const missing = new Set()
    for (const [key, entity] of Object.entries(response.entities)) {
      if (!QID.test(key) || !reachable.has(key) || key !== entity?.id) throw upstreamInvalid('Unexpected entity ID in Wikidata response')
      if (entity.missing !== undefined) { missing.add(key); continue }
      if (!Number.isSafeInteger(entity.lastrevid) || entity.lastrevid < 1 ||
          !entity.labels || typeof entity.labels !== 'object' || Array.isArray(entity.labels) ||
          (!countryRows && (!entity.claims || typeof entity.claims !== 'object' || Array.isArray(entity.claims)))) {
        throw upstreamInvalid('Incomplete Wikidata entity')
      }
      let raw
      try { raw = projection(entity) } catch (error) { throw upstreamInvalid('Malformed Wikidata entity fields', error) }
      if (countryRows) {
        const selection = countryRows.get(key)
        if (!selection) throw upstreamInvalid('Country candidates changed during fetch')
        raw.statements.P31 = selection.types.map(value => ({ value, rank: 'normal', starts: [], ends: [] }))
        raw.statements.P297 = [{ value: selection.code, rank: 'normal', starts: [], ends: [] }]
        raw.countrySummary = true
        raw.aliasesComplete = false
      }
      const region = classify(raw, key, entity.lastrevid, this.now())
      if (!region) throw upstreamInvalid('Invalid region fields')
      entities.set(key, region)
    }
    const mapping = new Map(redirects.map(({ from, to }) => [from, to]))
    for (const id of ids) {
      let actual = id
      const seen = new Set()
      while (mapping.has(actual)) {
        if (seen.has(actual)) throw upstreamInvalid('Cyclic Wikidata redirects')
        seen.add(actual)
        actual = mapping.get(actual)
      }
      if (!entities.has(actual) && !missing.has(actual)) throw upstreamInvalid('Wikidata omitted a requested entity')
    }
    return { entities: [...entities.values()], redirects, missing: [...missing] }
  }

  async listingRecords(ids, signal, { revisions = new Map(), existing, root, known } = {}) {
    const byId = new Map()
    if (!ids.length) return { entities: [], redirects: [], missing: [], members: [] }
    for (const batch of chunks(ids, 50)) {
      // Projection is optional. Keep part of the remaining budget for the authoritative API.
      aborted(signal)
      const attempt = budget(signal, Math.min(3600, Math.floor(remainingMs(signal) / 2)))
      try {
        const rows = await this.sparql(projectionQuery(batch, { root, known }), attempt.signal)
        for (const { id, revision, raw } of projectedRows(rows, until, { skipIncomplete: true })) {
          const entity = classify(raw, id, revision, this.now())
          if (!entity) throw upstreamInvalid('Cannot classify a projected entity')
          byId.set(id, entity)
        }
      } catch (error) {
        aborted(signal)
        // Keep the authoritative API fallback for projection failures.
      } finally {
        attempt.dispose()
      }
    }
    const required = new Set(ids)
    const unresolved = unique([...ids, ...byId.keys()]).filter(id => {
      const row = byId.get(id)
      const cached = existing?.(id)
      return !row || (revisions.has(id) && row.revision !== revisions.get(id)) ||
        (cached && cached.raw?.aliasesComplete !== false && row.revision > cached.revision)
    })
    for (const id of unresolved) byId.delete(id)
    const full = await this.hydrate(unresolved, signal)
    for (const item of full.entities) byId.set(item.id, item)
    for (const { to } of full.redirects) required.add(to)
    return { entities: [...byId.values()], redirects: full.redirects, missing: full.missing,
      members: [...byId.values()].filter(item => required.has(item.id)) }
  }

  async completeAliases(entities, signal) {
    const combined = { entities: [], redirects: [], missing: [] }
    for (const group of chunks(entities, 50)) {
      const ids = group.map(entity => entity.id)
      const result = await this.request(API, { action: 'wbgetentities', format: 'json', props: 'info|aliases',
        redirects: 'yes', ids: ids.join('|') }, signal)
      const changed = []
      for (const entity of group) {
        const resource = result?.entities?.[entity.id]
        if (!resource || resource.missing !== undefined || resource.lastrevid !== entity.revision || !resource.aliases) {
          changed.push(entity.id)
          continue
        }
        const raw = { ...entity.raw, aliases: projection(resource).aliases, aliasesComplete: true }
        combined.entities.push(classify(raw, entity.id, entity.revision, this.now()))
      }
      const full = await this.hydrate(changed, signal)
      combined.entities.push(...full.entities)
      combined.redirects.push(...full.redirects)
      combined.missing.push(...full.missing)
    }
    return combined
  }

  async hydrate(ids, signal, countries) {
    const records = { entities: [], redirects: [], missing: [] }
    const batches = chunks(ids, 50)
    const results = new Array(batches.length)
    const stop = new AbortController()
    const groupSignal = withCancellation(signal, stop.signal)
    let next = 0
    const worker = async () => {
      while (next < batches.length && !groupSignal.aborted) {
        const index = next++
        try {
          results[index] = await this.entities(batches[index], groupSignal, countries)
        } catch (error) {
          stop.abort(error)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(batches.length, countries ? 3 : 1) }, worker))
    aborted(groupSignal)
    for (const value of results) {
      records.entities.push(...value.entities)
      records.redirects.push(...value.redirects)
      records.missing.push(...value.missing)
    }
    return records
  }

  async countries(signal, onlyCode, { existing } = {}) {
    const rows = await this.sparql(select('?item ?code ?type', `
      ?item wdt:P297 ?code; wdt:P31 ?type .
      ${onlyCode ? 'VALUES ?code { ' + JSON.stringify(onlyCode) + ' }' : 'FILTER(REGEX(STR(?code), "^[A-Z]{2}$"))'}
      FILTER NOT EXISTS { ?item wdt:P576 ?dissolved . FILTER (?dissolved <= NOW()) }
    `, 1600), signal)
    const byCode = new Map()
    for (const row of rows) {
      const code = value(row, 'code')
      if (!ISO_BASELINE.has(code)) continue
      const id = entityID(row)
      if (!byCode.has(code)) byCode.set(code, new Map())
      const candidates = byCode.get(code)
      if (!candidates.has(id)) candidates.set(id, [])
      candidates.get(id).push(entityID(row, 'type'))
    }
    const accepted = new Map()
    const warnings = []
    const collisions = {}
    for (const code of onlyCode ? [onlyCode] : ISO_BASELINE) {
      const candidates = [...(byCode.get(code) ?? [])].map(([id, types]) =>
        ({ id, code, types: sorted(types), score: countryScore(id, code, unique(types)) }))
      candidates.sort((a, b) => b.score - a.score || compare(a.id, b.id))
      if (candidates.length > 1) collisions[code] = candidates.map(({ id, score }) => ({ id, score }))
      const candidate = candidates[0]
      if (!candidate || !candidate.score || candidate.score === candidates[1]?.score || accepted.has(candidate.id)) {
        warnings.push(code)
      } else {
        accepted.set(candidate.id, candidate)
      }
    }
    if (!accepted.size && !onlyCode) throw upstreamInvalid('No valid country entries in Wikidata result')
    const records = await this.hydrate([...accepted.keys()], signal, accepted)
    const present = records.entities.filter(item => {
      const before = existing?.(item.id)
      return before && !before.raw?.countrySummary && item.revision > before.revision
    })
    if (present.length) {
      const details = await this.hydrate(present.map(item => item.id), signal)
      const exact = new Map(details.entities.map(item => [item.id, item]))
      if (details.redirects.length || details.missing.length ||
          present.some(item => exact.get(item.id)?.countryCode !== item.countryCode ||
            exact.get(item.id)?.revision !== item.revision)) {
        throw upstreamInvalid('Country identity changed while refreshing details')
      }
      records.entities = records.entities.map(item => exact.get(item.id) ?? item)
    }
    return { ...records, ids: records.entities.map(entity => entity.id),
      complete: rows.length < 1600 && !warnings.length && !records.missing.length,
      reason: warnings.length || records.missing.length ? 'INSUFFICIENT_DATA' : undefined,
      issues: { unresolvedCodes: warnings, collisions } }
  }

  async children(parent, signal, context) {
    if (parent.noChildren) return { entities: [], redirects: [], ids: [], complete: true, notApplicable: true }
    const scopeTypes = [...types.keys()].filter(type => !['Q515', 'Q15911581', 'Q496341', 'Q50231'].includes(type))
    const rows = await this.sparql(select('?item ?relation', `
      { ${wd(parent.id)} wdt:P150 ?item . BIND("declared" AS ?relation) }
      UNION
      { ?item wdt:P131 ${wd(parent.id)}; wdt:P31 ?kind .
        FILTER(?kind IN (${scopeTypes.map(wd).join(', ')}))
        BIND("reverse" AS ?relation) }
    `, MAX_DIRECT + 1), signal)
    const direct = new Set(rows.filter(row => value(row, 'relation') === 'declared').map(row => entityID(row)))
    const candidates = sorted(rows.map(row => entityID(row)).filter(id => id !== parent.id))
    const records = await this.listingRecords(candidates.slice(0, MAX_DIRECT), signal, context)
    const accepted = records.members.filter(entity => isChild(entity, parent, direct))
    for (const entity of accepted) {
      if (!entity.parents.length) {
        entity.parents = [parent.id]
        entity.raw.evidenceParent = parent.id
      }
    }
    const knownOmissions = rows.length > MAX_DIRECT || records.missing.length > 0
    const acceptedIds = new Set(accepted.map(entity => entity.id))
    const unconfirmed = !accepted.length || records.members.some(entity =>
      direct.has(entity.id) && !acceptedIds.has(entity.id) && !entity.countryCode && (entity.status === 'unverified' ||
        (entity.status === 'current' && (countryConflict(entity, parent) ||
          (parent.countryCode && entity.roles.includes('province'))))))
    return { ...records, ids: accepted.map(entity => entity.id), complete: !knownOmissions && !unconfirmed,
      reason: knownOmissions ? 'SCOPE_TOO_BROAD' : unconfirmed ? 'INSUFFICIENT_DATA' : undefined }
  }

  async options(scope, prefix, limit, signal, context) {
    const { role, countryCode, countryId, withinId } = scope
    const allowed = role === 'city' ? cityTypes[countryCode] : role === 'county' ? countyTypes[countryCode] :
      [...types].filter(([, entry]) => entry[1].includes(role)).map(([key]) => key)
    const classification = allowed ?? [...types].filter(([, entry]) => entry[1].includes(role)).map(([key]) => key)
    if (!classification.length) return { entities: [], redirects: [], ids: [], complete: false, reason: 'INSUFFICIENT_DATA' }
    // Territories can be independent ISO entrances while their members declare a sovereign country.
    const ancestor = withinId && withinId !== countryId ? withinId : context?.territorial ? countryId : undefined
    const cityState = role === 'city' && context?.cityState
    const anchored = !!(ancestor || cityState)
    const typePattern = anchored ?
      `?item wdt:P31 ?kind . FILTER(?kind IN (${classification.map(wd).join(', ')})) ?item schema:version ?revision .` :
      `VALUES ?kind { ${tuple(classification)} }
      ?item wdt:P31 ?kind; schema:version ?revision .`
    const candidate = `${typePattern}
      FILTER NOT EXISTS { ?item wdt:P576 ?dissolved . FILTER (?dissolved <= NOW()) }
    `
    const cap = prefix.length + limit + 1
    const country = `?item wdt:P17 ${wd(countryId)} .`
    const query = ancestor ? scopedCandidates(ancestor, candidate, cap) : select('?item ?revision',
      cityState ? `hint:Query hint:optimizer "None" . ${country} ${candidate}` : `${candidate} ${country}`,
      cap, 'ORDER BY STR(?item)')
    const rows = await this.sparql(query, signal, anchored)
    const boundary = rows.some(row => value(row, 'boundary') === 'true')
    const candidates = rows.filter(row => value(row, 'boundary') !== 'true')
      .map(row => [entityID(row), Number(value(row, 'revision'))])
    const consistent = candidates.every(([id, revision], index) =>
      Number.isSafeInteger(revision) && revision > 0 && (!index || compare(candidates[index - 1][0], id) < 0))
    if (!consistent) {
      if (prefix.length) throw new RegionsError('CURSOR_INVALID', 'Wikidata continuation is no longer stable')
      return { entities: [], redirects: [], ids: [], complete: false, reason: 'SCOPE_TOO_BROAD' }
    }
    if (JSON.stringify(candidates.slice(0, prefix.length)) !== JSON.stringify(prefix)) {
      throw new RegionsError('CURSOR_INVALID', 'Wikidata changed a previously retrieved part of the list')
    }
    const page = candidates.slice(prefix.length, prefix.length + limit)
    const chosen = page.map(([id]) => id)
    const revisions = new Map(page)
    const records = await this.listingRecords(chosen, signal, { ...context, root: countryId, revisions })
    if (records.redirects.length || records.members.some(item => item.revision !== revisions.get(item.id))) {
      throw new RegionsError('CURSOR_INVALID', 'Candidate revisions changed before the page could be verified')
    }
    const missingEvidence = records.missing.length > 0 || (ancestor === countryId && candidates.length === 0)
    return { ...records, ids: chosen,
      proof: [...prefix, ...page],
      after: candidates.length > prefix.length + limit ? chosen.at(-1) : null,
      complete: candidates.length <= prefix.length + limit && !missingEvidence && !boundary,
      reason: missingEvidence ? 'INSUFFICIENT_DATA' : boundary ? 'SCOPE_TOO_BROAD' : undefined }
  }

  async search(query, language, limit, signal, reusable) {
    const lower = language.toLowerCase()
    const inputLanguage = /^(zh-(cn|tw|hk|mo|hans|hant|sg|my)|pt-br)$/.test(lower) ? lower : lower.split('-')[0]
    const response = await this.request(API, { action: 'wbsearchentities', format: 'json', search: query,
      type: 'item', language: inputLanguage, uselang: inputLanguage, limit: Math.min(50, limit) }, signal)
    if (!Array.isArray(response?.search)) throw upstreamInvalid('Invalid Wikidata search response')
    const ids = unique(response.search.map(item => item.id))
    if (ids.some(id => !QID.test(id))) throw upstreamInvalid('Invalid Wikidata search result ID')
    const cached = reusable ? ids.map(reusable).filter(Boolean) : []
    const cachedIds = new Set(cached.map(entity => entity.id))
    const records = await this.hydrate(ids.filter(id => !cachedIds.has(id)), signal)
    const fetched = new Map(records.entities.map(entity => [entity.id, entity]))
    const aliases = await this.completeAliases(cached.filter(entity =>
      entity.raw.aliasesComplete === false && !fetched.has(entity.id)), signal)
    for (const entity of aliases.entities) {
      if (!fetched.has(entity.id) || entity.revision > fetched.get(entity.id).revision) fetched.set(entity.id, entity)
    }
    return { entities: [...fetched.values()], redirects: [...records.redirects, ...aliases.redirects],
      missing: unique([...records.missing, ...aliases.missing]).filter(id => !fetched.has(id)),
      ids: unique([...cached.filter(entity => entity.raw.aliasesComplete !== false).map(entity => entity.id), ...fetched.keys()]) }
  }

  async code(code, signal) {
    const rows = await this.sparql(select('?item', '?item p:P300/ps:P300 ' + JSON.stringify(code) + ' .', 51), signal)
    const records = await this.hydrate(unique(rows.map(row => entityID(row))).slice(0, 50), signal)
    return { ...records, complete: rows.length <= 50 && !records.missing.length }
  }
}

function countryConflict(entity, parent) {
  return !!(parent?.countryCode && entity.countryIds?.length && !entity.countryIds.includes(parent.id) &&
    !parent.sovereignCountryIds?.some(id => entity.countryIds.includes(id)))
}

function isChild(entity, parent, direct = new Set()) {
  if (!entity || entity.id === parent.id || entity.status !== 'current') return false
  if (entity.navigation && !direct.has(entity.id) && !navigationByParent.has(entity.type)) return false
  if (!entity.roles.length && !entity.navigation) return false
  if (entity.roles.includes('country') && entity.countryCode !== parent.countryCode) return false
  if (parent.type === 'prefecture_city_without_counties') return false
  if (parent.countryCode === 'CN' && !entity.roles.includes('province') && !direct.has(entity.id)) return false
  if (parent.type === 'province_of_china' && entity.roles.includes('county') && !direct.has(entity.id)) return false
  if (countryConflict(entity, parent)) {
    // A snapshot of a nested territory omits P17. A matching P131 can still be checked by path hydration.
    return !!(parent.territorial && parent.raw?.countrySummary && entity.parents.includes(parent.id))
  }
  if (entity.parents.includes(parent.id)) return true
  return direct.has(entity.id) && entity.parents.length === 0 && parent.children?.includes(entity.id)
}

module.exports = { Wikidata, RULE_VERSION, classify, projection, upstreamInvalid, isChild, countryConflict }
