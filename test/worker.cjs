'use strict'

const { DatabaseSync, backup } = require('node:sqlite')
const { writeSync } = require('node:fs')
const { Store, APP_ID } = require('../src/store.cjs')
const { classify, RULE_VERSION } = require('../src/wikidata.cjs')
const { TestSource, instance } = require('./fixture.cjs')

const [mode, database] = process.argv.slice(2)

async function main() {
  if (mode === 'legacy') {
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      if (db.prepare('PRAGMA application_id').get().application_id !== APP_ID ||
          db.prepare('PRAGMA user_version').get().user_version !== 1) {
        const error = new Error('Legacy schema reader detected a newer database')
        error.code = 'STORAGE_INCOMPATIBLE'
        throw error
      }
      console.log(db.prepare('SELECT count(*) n FROM regions').get().n)
    } finally { db.close() }
    return
  }

  if (mode === 'kill-migration' || mode === 'migration-full') {
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2800)
    const mutate = new Store({ databasePath: database, requireExisting: true }, classify, RULE_VERSION, async (reader, file) => {
      await backup(reader, file)
      if (mode === 'kill-migration') {
        writeSync(1, 'migration-backup-ready\n')
        pause()
      }
    })
    if (mode === 'migration-full') {
      const original = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function (sql) {
        if (sql.includes('CREATE TABLE refresh_errors')) {
          const size = this.prepare('PRAGMA page_count').get().page_count
          original.call(this, 'PRAGMA max_page_count = ' + size)
          let index = 0
          while (this.prepare('PRAGMA freelist_count').get().freelist_count > 0) {
            original.call(this, 'CREATE TABLE storage_pressure_' + index++ + ' (n INTEGER)')
          }
        }
        original.call(this, sql)
      }
    }
    await mutate.get()
    await mutate.close()
    return
  }

  if (mode === 'check-readonly') {
    const { regions } = instance(null, { database })
    try { await regions.listCountries() } finally { await regions.close() }
    return
  }

  const source = new TestSource()
  const { regions } = instance(null, { database }, source)
  try {
    if (mode === 'kill-refresh') {
      await regions.listChildren('Q15175')
      source.change('Q16572', raw => { raw.labels.en = 'Uncommitted Guangzhou'; return raw })
      const store = await regions.store.get()
      const original = store.sql.bind(store)
      store.sql = sql => {
        if (sql.includes('INSERT INTO ranges')) {
          writeSync(1, 'entities-written-before-scope\n')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2800)
        }
        return original(sql)
      }
      await regions.refreshChildren('Q15175')
      return
    }
    if (mode === 'restart' || mode === 'initialize') {
      const result = await regions.listCountries()
      console.log(JSON.stringify({ source: result.meta.source, calls: source.calls.length,
        count: result.items.length, databasePath: regions.settings.databasePath }))
    }
  } finally {
    await regions.close()
  }
}
main().catch(error => {
  console.error(JSON.stringify({ code: error.code, cause: error.cause?.errcode, message: error.message }))
  process.exitCode = 1
})
