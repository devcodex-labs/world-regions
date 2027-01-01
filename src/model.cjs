'use strict'

const { createHash } = require('node:crypto')
const { resolve, sep } = require('node:path')
const { name: packageName, version: packageVersion, bugs } = require('../package.json')

const DAY = 86400000
const BATCH_LIMIT = 200
const ROLES = new Set(['country', 'province', 'city', 'county'])
const SCHEMES = new Set(['ISO_3166_1_ALPHA2', 'ISO_3166_2'])
const QID = /^Q[1-9][0-9]{0,18}$/
const ISO_BASELINE = new Set((
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ ' +
  'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM ' +
  'SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' '))

class RegionsError extends Error {
  constructor(code, message, { retryable = false, retryAfterMs, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'RegionsError'
    this.code = code
    this.retryable = retryable
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

function invalid(message, code = 'INVALID_ARGUMENT') {
  throw new RegionsError(code, message)
}

function unavailable(code, message, cause) {
  return new RegionsError(code, message, { retryable: true, cause })
}

function json(value) { return JSON.stringify(value) }

function hash(value) {
  return createHash('sha256').update(json(value)).digest('base64url').slice(0, 28)
}

function compare(a, b) { return a < b ? -1 : a > b ? 1 : 0 }

function unique(values) { return [...new Set(values)] }

function sorted(values) { return unique(values).sort(compare) }

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(name + ' must be an object')
  return value
}

function id(value, name = 'id') {
  if (typeof value !== 'string' || !QID.test(value)) invalid(name + ' must be a Wikidata QID')
  return value
}

function code(value, name = 'countryCode') {
  if (typeof value !== 'string' || !/^[A-Za-z]{2}$/.test(value)) invalid(name + ' must contain two ASCII letters')
  return value.toUpperCase()
}

function integer(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    invalid(name + ' must be an integer between ' + min + ' and ' + max)
  }
  return value
}

function boolean(value, name) {
  if (value !== undefined && typeof value !== 'boolean') invalid(name + ' must be a boolean')
  return value
}

function language(value) {
  if (typeof value !== 'string' || value.length > 60 || !value.length) invalid('Invalid language tag')
  try {
    return Intl.getCanonicalLocales(value.replaceAll('_', '-'))[0]
  } catch {
    invalid('Invalid language tag')
  }
}

function languageKeys(tag) {
  const key = tag.toLowerCase()
  if (key === 'zh' || !key.startsWith('zh-')) {
    if (key.startsWith('yue-')) return [key, 'yue']
    return unique([key, key.split('-')[0]])
  }
  if (/-(hant|tw|hk|mo)(-|$)/.test(key)) return unique([key, 'zh-hant', 'zh-tw', 'zh-hk', 'zh-mo'])
  if (/-(hans|cn|sg|my)(-|$)/.test(key)) return unique([key, 'zh-hans', 'zh-cn', 'zh-sg', 'zh-my'])
  return [key]
}

function localized(labels, requested, nativeLanguages = []) {
  const tag = requested.toLowerCase()
  const accepts = key => Object.hasOwn(labels, key) && labels[key]
  let match = accepts(tag) ? tag : languageKeys(requested).find(accepts)

  if (!match) {
    const primary = tag.split('-')[0]
    if (primary !== 'zh' && primary !== 'yue') {
      const prefix = primary + '-'
      for (const key of Object.keys(labels)) {
        if (key.startsWith(prefix) && accepts(key) && (!match || key < match)) match = key
      }
    }
  }

  if (!match) match = accepts('en') ? 'en' : nativeLanguages.find(accepts)
  if (!match) {
    for (const key of Object.keys(labels)) {
      if (accepts(key) && (!match || key < match)) match = key
    }
  }

  return { name: match ? labels[match] : null, requestedLanguage: requested,
    resolvedLanguage: match ?? null, fallback: match !== tag }
}

function normalize(value) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

function lookupText(value) {
  if (typeof value !== 'string' || value.length > 200) invalid('query must be a string of at most 200 characters')
  if (!normalize(value)) invalid('query must contain a letter or number')
  return value.trim()
}

function batch(items) {
  if (!Array.isArray(items)) invalid('Expected an array')
  if (items.length > BATCH_LIMIT) invalid('At most 200 items per batch', 'BATCH_LIMIT')
  return items
}

function operationOptions(value, defaultLanguage) {
  const input = object(value, 'options')
  const options = { ...input, language: language(input.language ?? defaultLanguage),
    timeoutMs: integer(input.timeoutMs ?? 10000, 'timeoutMs', 1, 120000) }
  if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) invalid('signal must be an AbortSignal')
  return options
}

function scopeOptions(options) {
  if (options.countryCode !== undefined) options.countryCode = code(options.countryCode)
  if (options.withinId !== undefined) id(options.withinId, 'withinId')
  if (options.role !== undefined && !ROLES.has(options.role)) invalid('Unsupported role')
  boolean(options.includeSelf, 'includeSelf')
  return options
}

function pageOptions(options) {
  options.limit = integer(options.limit ?? 20, 'limit', 1, 100)
  if (options.cursor !== undefined && (typeof options.cursor !== 'string' || options.cursor.length > 3000)) {
    invalid('Invalid cursor', 'CURSOR_INVALID')
  }
  if (options.sort !== undefined && options.sort !== 'name' && options.sort !== 'id') invalid('sort must be name or id')
  return options
}

function detailOptions(options) {
  boolean(options.includePath, 'includePath')
  if (options.format !== undefined && !['region', 'option'].includes(options.format)) invalid('Invalid format')
  return options
}

function config(value) {
  const options = object(value, 'configuration')
  const database = options.database === undefined ? './data/world-regions.sqlite' : options.database
  if (typeof database !== 'string' || !database.trim() || database.includes('\0') || database === ':memory:') {
    invalid('database must be a filesystem path')
  }
  const databasePath = resolve(database)
  if (databasePath.split(sep).some(part => part.toLowerCase() === 'node_modules')) {
    invalid('database must be outside node_modules')
  }
  const interval = options.refreshInterval === undefined ? 180 : options.refreshInterval
  const refreshInterval = interval === false ? false : integer(interval, 'refreshInterval', 1, 1000000)
  const userAgent = options.userAgent ??
    'devcodex-world-regions/' + packageVersion + ' (' + packageName + '; ' + bugs.url + ')'
  if (typeof userAgent !== 'string' || !/^[\x20-\x7e]{4,256}$/.test(userAgent)) invalid('Invalid userAgent')
  return Object.freeze({ databasePath, refreshInterval, userAgent,
    language: language(options.language ?? 'en'), offline: boolean(options.offline, 'offline') ?? false,
    requireExisting: boolean(options.requireExisting, 'requireExisting') ?? false })
}

function chunks(values, size) {
  const batches = []
  for (let i = 0; i < values.length; i += size) batches.push(values.slice(i, i + size))
  return batches
}

module.exports = {
  DAY, QID, ISO_BASELINE, SCHEMES, ROLES, RegionsError, invalid, unavailable, json, hash, compare, unique, sorted,
  id, code, integer, boolean, language, languageKeys, localized, normalize, lookupText, batch,
  operationOptions, scopeOptions, pageOptions, detailOptions, config, chunks, object
}
