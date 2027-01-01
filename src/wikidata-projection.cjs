'use strict'

const { QID, unique } = require('./model.cjs')

const FIELD_KEYS = ['P17', 'P31', 'P131', 'P150', 'P297', 'P300', 'P442', 'P576', 'P1366', 'P3403', 'P47']
const MAX_PROJECTED_ENTITIES = 192

function projectionQuery(ids, { root, known = [] } = {}) {
  const set = unique(ids).map(id => 'wd:' + id).join(' ')
  const skip = unique([root, ...known.slice(0, 72)].filter(Boolean)).map(id => 'wd:' + id).join(', ')
  const ancestry = root ? ['wdt:P131', 'wdt:P131/wdt:P131'].map(path => `UNION {
      VALUES ?origin { ${set} }
      ?origin ${path} ?item .
      FILTER(?item NOT IN (${skip}))
    }`).join(' ') : ''
  const tables = FIELD_KEYS.map(key => '("' + key + '" p:' + key + ' ps:' + key + ')').join(' ')
  return `# regions: projection
SELECT ?item ?revision (COUNT(DISTINCT ?field) AS ?fieldCount) (GROUP_CONCAT(DISTINCT ?field; separator="|") AS ?fields) WHERE {
  hint:Query hint:optimizer "None" .
  { SELECT DISTINCT ?item WHERE { { VALUES ?item { ${set} } } ${ancestry} } LIMIT ${MAX_PROJECTED_ENTITIES + 1} }
  ?item schema:version ?revision .
  { BIND("entity" AS ?field) }
  UNION {
    ?item rdfs:label ?label .
    BIND(CONCAT("L:", ENCODE_FOR_URI(LANG(?label)), ":", ENCODE_FOR_URI(STR(?label))) AS ?field)
  }
  UNION {
    VALUES (?key ?property ?main) { ${tables} }
    ?item ?property ?statement .
    ?statement wikibase:rank ?rank; ?main ?value .
    FILTER(?rank != wikibase:DeprecatedRank)
    OPTIONAL { ?statement pqv:P580 ?startNode . ?startNode wikibase:timeValue ?start; wikibase:timePrecision ?startPrecision . }
    OPTIONAL { ?statement pqv:P582 ?endNode . ?endNode wikibase:timeValue ?end; wikibase:timePrecision ?endPrecision . }
    OPTIONAL { ?statement psv:P576/wikibase:timePrecision ?valuePrecision . }
    BIND(CONCAT(?key, ":", ENCODE_FOR_URI(STR(?statement)), ":", STRAFTER(STR(?rank), "#"), ":",
      ENCODE_FOR_URI(STR(?value)), ":", COALESCE(STR(?valuePrecision), ""), ":",
      ENCODE_FOR_URI(COALESCE(STR(?start), "")), ":", COALESCE(STR(?startPrecision), ""), ":",
      ENCODE_FOR_URI(COALESCE(STR(?end), "")), ":", COALESCE(STR(?endPrecision), "")) AS ?field)
  }
}
GROUP BY ?item ?revision`
}

function projectedRows(rows, until, { skipIncomplete = false } = {}) {
  if (rows.length > MAX_PROJECTED_ENTITIES) throw new Error('Projection exceeds its entity bound')
  const seen = new Set()
  const parseTime = (time, precision, end = false) =>
    time ? until({ time: time.startsWith('+') ? time : '+' + time, precision: Number(precision) }, end) : undefined

  const records = []
  for (const row of rows) {
    const id = /^https?:\/\/www\.wikidata\.org\/entity\/(Q[1-9][0-9]{0,18})$/.exec(row.item?.value ?? '')?.[1]
    const revision = Number(row.revision?.value)
    if (!id || !Number.isSafeInteger(revision) || revision < 1 || seen.has(id)) throw new Error('Invalid projected entity or revision')
    seen.add(id)
    const fields = row.fields?.value?.split('|')
    if (!fields?.includes('entity') || fields.length !== Number(row.fieldCount?.value)) {
      if (skipIncomplete) continue
      throw new Error('Projected row has missing or truncated fields')
    }
    const labels = Object.create(null)
    const statements = Object.create(null)
    const claims = new Map()
    for (const field of fields) {
      if (field === 'entity') continue
      const parts = field.split(':')
      if (parts[0] === 'L' && parts.length === 3) {
        const language = decodeURIComponent(parts[1]).toLowerCase()
        const label = decodeURIComponent(parts[2])
        if (!language) throw new Error('Unspecified language in a projected label')
        if (label.trim()) labels[language] = label
        continue
      }
      if (!FIELD_KEYS.includes(parts[0]) || parts.length !== 9) throw new Error('Invalid projected statement')
      const [key, statement, rank, ...encoded] = parts
      const [rawValue, precision, start, startPrecision, end, endPrecision] = encoded.map(decodeURIComponent)
      const data = key === 'P576' ? parseTime(rawValue, precision) :
        rawValue.replace(/^https?:\/\/www\.wikidata\.org\/entity\/(Q[1-9][0-9]{0,18})$/, '$1')
      if (key === 'P576' && !Number.isFinite(data)) continue
      if (['P17', 'P31', 'P131', 'P150', 'P1366', 'P3403', 'P47'].includes(key) && !QID.test(data)) {
        throw new Error('Unexpected value for projected entity property')
      }
      if (!['PreferredRank', 'NormalRank'].includes(rank)) throw new Error('Unexpected projected rank')
      if (!claims.has(statement)) {
        const claim = { value: data, rank: rank === 'PreferredRank' ? 'preferred' : 'normal', starts: [], ends: [] }
        claims.set(statement, claim)
        const byProperty = statements[key] ??= []
        byProperty.push(claim)
      }
      const claim = claims.get(statement)
      const starts = parseTime(start, startPrecision)
      const ends = parseTime(end, endPrecision, true)
      if (Number.isFinite(starts) && !claim.starts.includes(starts)) claim.starts.push(starts)
      if (Number.isFinite(ends) && !claim.ends.includes(ends)) claim.ends.push(ends)
    }
    records.push({ id, revision, raw: { labels, statements, aliases: {}, aliasesComplete: false } })
  }
  return records
}

module.exports = { projectionQuery, projectedRows, FIELD_KEYS }
