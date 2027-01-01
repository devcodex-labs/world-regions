const { createRegions } = require('@devcodex/world-regions')

async function main() {
  const regions = createRegions()
  try {
    const { items } = await regions.listCountries()
    const namibia = items.find(item => item.countryCode === 'NA')
    if (!namibia) throw new Error('NA is absent from the returned country scope')
    console.log(namibia.name)
  } finally {
    await regions.close()
  }
}

main().catch(error => {
  console.error(error.code, error.message)
  process.exitCode = 1
})
