'use strict'

const { Regions, METHODS } = require('./regions.cjs')
const { RegionsError } = require('./model.cjs')

function createRegions(options = {}) {
  const service = new Regions(options)
  return Object.freeze({
    databasePath: service.settings.databasePath,
    ...Object.fromEntries(METHODS.map(method => [method, service[method].bind(service)]))
  })
}

module.exports = { createRegions, RegionsError }
