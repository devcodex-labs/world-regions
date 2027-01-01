import { createRegions } from '@devcodex/world-regions'

const regions = createRegions()
try {
  const { items: countries } = await regions.listCountries({ language: 'zh-CN' })
  const country = countries.find(item => item.countryCode === 'CN')
  if (!country) throw new Error('CN is absent from the returned country scope')
  const { items: provinces } = await regions.listChildren(country.id, { language: 'zh-CN', limit: 100 })
  const province = provinces.find(item => item.selectable && item.roles.includes('province'))
  if (!province) throw new Error('The returned page has no province options')
  const validated = await regions.validateSelection(
    { id: province.id, dataVersion: province.dataVersion },
    { withinId: country.id, countryCode: country.countryCode, role: 'province' }
  )
  if (validated.status !== 'valid') throw new Error(validated.reason)
  console.log(await regions.getById(validated.id, { language: 'en', includePath: true }))
} finally {
  await regions.close()
}
