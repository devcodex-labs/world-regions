const clean = value => value.normalize('NFKC').trim().toLocaleLowerCase('en')
const exact = (items, name) => items.filter(item => clean(item.name) === clean(name))

export async function importByNames(regions, rows, language = 'en') {
  const output = []
  for (const row of rows) {
    let withinId
    let result
    for (const [role, name] of [['country', row.country], ['province', row.province], ['city', row.city]]) {
      if (typeof name !== 'string' || !name.trim()) {
        result = { status: 'missing', role }
        break
      }
      try {
        const candidates = role === 'country' ? await regions.listCountries({ language }) :
          await regions.search(name, { withinId, role, language, limit: 100 })
        const matches = exact(candidates.items, name)
        if (matches.length !== 1) {
          result = { status: matches.length > 1 ? 'ambiguous' :
            candidates.meta.coverage === 'fetched' ? 'missing' : 'unverified', role, candidates: matches.map(item => item.id) }
          break
        }
        withinId = matches[0].id
        result = { status: 'matched', id: withinId }
      } catch (error) {
        result = { status: 'unavailable', reason: error.code, role }
        break
      }
    }
    output.push(result)
  }
  return output
}

export async function exportByCode(regions, rows) {
  const cache = new Map()
  const key = ({ scheme, code, countryCode }) => JSON.stringify([scheme, code, countryCode])
  for (const row of rows) {
    const token = key(row)
    if (cache.has(token)) continue
    try {
      cache.set(token, await regions.resolveCode({ scheme: row.scheme, code: row.code, countryCode: row.countryCode }))
    } catch (error) {
      cache.set(token, { status: 'unavailable', reason: error.code })
    }
  }
  return rows.map(row => {
    const result = cache.get(key(row))
    const item = result.status === 'matched' && result.items.find(item => item.id === result.id)
    return { ...row, status: result.status, ...(item && { id: item.id, name: item.name, dataVersion: item.dataVersion }) }
  })
}
