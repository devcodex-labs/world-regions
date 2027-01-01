import { createRegions, type ListResult } from '@devcodex/world-regions'

const regions = createRegions({ language: 'en' })
try {
  const countries: ListResult = await regions.listCountries()
  const country = countries.items.find(item => item.countryCode === 'CN')
  if (!country) throw new Error('CN is absent from the returned country scope')
  const result = await regions.getPath(country.id, { language: 'zh-CN' })
  if (result.pathStatus !== 'complete' || !result.path) throw new Error(result.pathStatus)
  console.log(result.pathStatus, result.path.map(node => node.label))
} finally {
  await regions.close()
}
