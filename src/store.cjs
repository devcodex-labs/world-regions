'use strict'

const { DatabaseSync, backup } = require('node:sqlite')
const { randomUUID } = require('node:crypto')
const { existsSync, lstatSync, mkdirSync, realpathSync, statSync } = require('node:fs')
const { dirname, sep } = require('node:path')
const { RegionsError, hash, json, normalize, sorted } = require('./model.cjs')

const APP_ID = 0x5752474e
const SCHEMA_VERSION = 2
const SCOPED_PATH_RULE = 5
const RECHECK_ONLINE = 2
const BUSY_MS = 450
const MAX_CACHED_ENTITIES = 512
const MAX_CACHED_ENTITY_CHARS = 6 * 1024 * 1024
const CREATE_NAMES_INDEX = 'CREATE INDEX names_term ON names(term, language)'

const BASE_SCHEMA = `
  CREATE TABLE regions (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    ticket INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    data TEXT NOT NULL
  ) STRICT;
  CREATE TABLE names (
    id TEXT NOT NULL REFERENCES regions(id) ON DELETE CASCADE,
    language TEXT NOT NULL,
    term TEXT NOT NULL,
    PRIMARY KEY(id, language, term)
  ) STRICT, WITHOUT ROWID;
  ${CREATE_NAMES_INDEX};
  CREATE TABLE edges (
    child TEXT NOT NULL REFERENCES regions(id) ON DELETE CASCADE,
    parent TEXT NOT NULL,
    PRIMARY KEY(child, parent)
  ) STRICT;
  CREATE INDEX edges_parent ON edges(parent, child);
  CREATE TABLE codes (
    id TEXT NOT NULL REFERENCES regions(id) ON DELETE CASCADE,
    scheme TEXT NOT NULL,
    code TEXT NOT NULL,
    historical INTEGER NOT NULL,
    PRIMARY KEY(id, scheme, code, historical)
  ) STRICT;
  CREATE INDEX codes_exact ON codes(scheme, code, historical, id);
  CREATE TABLE redirects (
    old_id TEXT PRIMARY KEY,
    new_id TEXT NOT NULL,
    ticket INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE ranges (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    members TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    ticket INTEGER NOT NULL,
    invalidated INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL
  ) STRICT;
  CREATE INDEX ranges_kind ON ranges(kind);
  CREATE TABLE metadata (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  ) STRICT;
  INSERT INTO metadata VALUES ('ticket', 0), ('rules', 0);
`
const FAILURES_SCHEMA = `
  CREATE TABLE refresh_errors (
    key TEXT PRIMARY KEY,
    tick INTEGER NOT NULL,
    consecutive INTEGER NOT NULL,
    retry_at INTEGER NOT NULL,
    code TEXT NOT NULL
  ) STRICT;
`
const TABLES = ['regions', 'names', 'edges', 'codes', 'redirects', 'ranges', 'metadata', 'refresh_errors']

function storageError(error) {
  if (error instanceof RegionsError) return error
  const busy = (error?.errcode & 255) === 5 || (error?.errcode & 255) === 6
  return new RegionsError(busy ? 'STORAGE_BUSY' : 'STORAGE_ERROR',
    busy ? 'Region database is busy' : 'Region database operation failed', { retryable: busy, cause: error })
}

function region(row) {
  if (!row) return undefined
  return { ...JSON.parse(row.data), ticket: row.ticket, fetchedAt: row.fetched_at, revision: row.revision }
}

function scopeRow(row) {
  if (!row) return undefined
  return { key: row.key, kind: row.kind, scope: JSON.parse(row.scope), ids: JSON.parse(row.members),
    fetchedAt: row.fetched_at, ticket: row.ticket, invalidated: !!row.invalidated,
    requiresRevalidation: row.invalidated === RECHECK_ONLINE, ...JSON.parse(row.state) }
}

function tx(db, run) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function checkStructure(db) {
  for (const table of TABLES) db.prepare('SELECT * FROM ' + table + ' LIMIT 0').all()
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new RegionsError('STORAGE_ERROR', 'Region database integrity check failed')
  }
}

function initialize(db) {
  db.exec(BASE_SCHEMA + FAILURES_SCHEMA)
  db.exec('PRAGMA application_id = ' + APP_ID + '; PRAGMA user_version = ' + SCHEMA_VERSION)
}

async function migrate(db, filename, makeBackup) {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (db.prepare('PRAGMA user_version').get().user_version === 1) {
      const copy = filename + '.schema1-' + randomUUID() + '.backup'
      const before = db.prepare('SELECT COUNT(*) n FROM regions').get().n
      const reader = new DatabaseSync(filename, { readOnly: true, timeout: BUSY_MS })
      try {
        await makeBackup(reader, copy)
      } finally {
        reader.close()
      }
      const snapshot = new DatabaseSync(copy, { readOnly: true })
      try {
        if (snapshot.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
            snapshot.prepare('PRAGMA application_id').get().application_id !== APP_ID ||
            snapshot.prepare('PRAGMA user_version').get().user_version !== 1 ||
            snapshot.prepare('SELECT COUNT(*) n FROM regions').get().n !== before) {
          throw new RegionsError('STORAGE_ERROR', 'Database backup validation failed')
        }
      } finally {
        snapshot.close()
      }
      db.exec(FAILURES_SCHEMA)
      checkStructure(db)
      if (db.prepare('SELECT COUNT(*) n FROM regions').get().n !== before) {
        throw new RegionsError('STORAGE_ERROR', 'Database migration did not preserve region data')
      }
      db.exec('PRAGMA user_version = ' + SCHEMA_VERSION)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

class Store {
  constructor(config, classify, ruleVersion, makeBackup = backup, now = Date.now) {
    this.config = config
    this.filename = config.databasePath
    this.classify = classify
    this.ruleVersion = ruleVersion
    this.makeBackup = makeBackup
    this.now = now
    this.statements = new Map()
    this.cachedEntities = new Map()
    this.cacheChars = 0
    this.ownViewVersion = 0
  }

  async get(create = false) {
    if (this.db) {
      this.run(() => this.applyTransitions())
      return this
    }
    if (this.opening) return this.opening
    if (!create && !this.config.requireExisting && !existsSync(this.filename)) return undefined
    this.opening = this.open(create).finally(() => { this.opening = undefined })
    return this.opening
  }

  async open(create) {
    let db
    try {
      const present = existsSync(this.filename)
      const size = present ? statSync(this.filename).size : 0
      if (this.config.requireExisting && (!present || !size)) {
        throw new RegionsError('STORAGE_ERROR', 'Expected an initialized region database')
      }
      if (!present && lstatSync(this.filename, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new RegionsError('STORAGE_ERROR', 'Region database path is a broken symbolic link')
      }
      if (!present && !create) return undefined
      if (present && !statSync(this.filename).isFile()) {
        throw new RegionsError('STORAGE_ERROR', 'Region database path must point to a file')
      }
      const directory = dirname(this.filename)
      mkdirSync(directory, { recursive: true })
      const physicalPath = present ? realpathSync(this.filename) : realpathSync(directory)
      if (physicalPath.split(sep).some(part => part.toLowerCase() === 'node_modules')) {
        throw new RegionsError('STORAGE_ERROR', 'Resolved database path is inside node_modules')
      }
      db = new DatabaseSync(this.filename, { timeout: BUSY_MS })
      const headers = db.prepare(`SELECT
        (SELECT application_id FROM pragma_application_id) AS appId,
        (SELECT user_version FROM pragma_user_version) AS version`)
      const inspect = () => headers.get()
      let { appId, version } = inspect()
      if (!appId && !this.config.requireExisting) {
        // Another process can open the file before its initialization transaction commits.
        let empty
        db.exec('BEGIN IMMEDIATE')
        try {
          const actual = inspect()
          const hasObjects = db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()
          empty = !actual.appId && !actual.version && !hasObjects && !size
          if (empty && create) {
            initialize(db)
            db.exec('COMMIT')
          }
        } finally {
          if (db.isTransaction) db.exec('ROLLBACK')
        }
        if (empty && !create) {
          db.close()
          return undefined
        }
        const actual = inspect()
        appId = actual.appId
        version = actual.version
      }
      if (appId !== APP_ID) throw new RegionsError('STORAGE_ERROR', 'File is not an initialized world-regions database')
      if (![1, SCHEMA_VERSION].includes(version)) {
        throw new RegionsError('STORAGE_INCOMPATIBLE', 'Unsupported world-regions database schema: ' + version)
      }
      if (version === 1) await migrate(db, this.filename, this.makeBackup)
      if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL')
      }
      db.exec('PRAGMA synchronous = FULL')
      this.db = db
      this.ensureRules()
      this.applyTransitions()
      return this
    } catch (error) {
      db?.close()
      this.db = undefined
      this.statements.clear()
      throw storageError(error)
    }
  }

  sql(query) {
    let statement = this.statements.get(query)
    if (!statement) {
      statement = this.db.prepare(query)
      this.statements.set(query, statement)
    }
    return statement
  }

  run(action) {
    try { return action() } catch (error) { throw storageError(error) }
  }

  nextTicket() {
    return this.run(() => this.sql("UPDATE metadata SET value = value + 1 WHERE key = 'ticket' RETURNING value").get().value)
  }

  scope(key) {
    return this.run(() => scopeRow(this.sql('SELECT * FROM ranges WHERE key = ?').get(key)))
  }

  seedCountries(snapshot) {
    return this.run(() => tx(this.db, () => {
      const key = 'countries'
      if (this.scope(key)) return
      const accepted = new Map()
      const unresolvedCodes = []
      const ticket = this.nextTicket()
      const rebuildIndex = !this.sql('SELECT 1 FROM names LIMIT 1').get()
      if (rebuildIndex) this.db.exec('DROP INDEX IF EXISTS names_term')
      const names = []
      let fetchedAt = snapshot.timestamp
      for (const country of snapshot.rows) {
        const current = this.snapshotCountry(country, ticket, snapshot.timestamp, names)
        if (!current || accepted.has(current.id)) {
          unresolvedCodes.push(country.code)
        } else {
          accepted.set(current.id, current)
          fetchedAt = Math.min(fetchedAt, current.fetchedAt)
        }
      }
      this.sql(`INSERT OR IGNORE INTO names(id, language, term)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
        FROM json_each(?)`).run(json(names))
      if (rebuildIndex) this.db.exec(CREATE_NAMES_INDEX)
      this.writeRange({ key, kind: 'countries', scope: {}, ids: sorted(accepted.keys()),
        complete: !unresolvedCodes.length, reason: unresolvedCodes.length ? 'INSUFFICIENT_DATA' : undefined,
        after: null, generation: hash([key, ticket]), issues: { unresolvedCodes, collisions: snapshot.collisions } }, ticket, fetchedAt, id => accepted.get(id))
    }))
  }

  seedCountry(country, timestamp) {
    return this.run(() => tx(this.db, () => {
      if (this.scope('countries')) return
      this.snapshotCountry(country, this.nextTicket(), timestamp)
    }))
  }

  snapshotCountry(country, ticket, timestamp, names) {
    const known = this.code('ISO_3166_1_ALPHA2', country.code).filter(item => !item.historical)
    const current = known.length === 1 ? this.entity(known[0].id) : this.entity(country.id)
    if (current || known.length || this.getCanonical(country.id) !== country.id) {
      return known.length <= 1 && current?.status === 'current' && current.countryCode === country.code ? current : undefined
    }
    const entity = this.classify(country.raw, country.id, country.revision, this.now())
    if (!entity || entity.status !== 'current' || entity.countryCode !== country.code) {
      throw new RegionsError('STORAGE_ERROR', 'Country snapshot classification is inconsistent')
    }
    this.writeEntity(entity, ticket, timestamp, names)
    return { ...entity, fetchedAt: timestamp }
  }

  getCanonical(input) {
    return this.run(() => {
      const visited = new Set()
      let id = input
      let row
      do {
        if (visited.has(id)) throw new RegionsError('STORAGE_ERROR', 'Redirect cycle in region database')
        visited.add(id)
        row = this.sql('SELECT new_id FROM redirects WHERE old_id = ?').get(id)
        if (row) id = row.new_id
      } while (row)
      return id
    })
  }

  viewStamp() {
    return this.run(() => this.sql('PRAGMA data_version').get().data_version + ':' + this.ownViewVersion)
  }

  entity(id) {
    return this.run(() => {
      const canonical = this.getCanonical(id)
      const select = this.sql('SELECT * FROM regions WHERE id = ?')
      if (this.db.isTransaction) return region(select.get(canonical))
      const version = this.sql('PRAGMA data_version').get().data_version
      if (this.dataVersion !== version) {
        this.cachedEntities.clear()
        this.cacheChars = 0
        this.dataVersion = version
      }
      const cached = this.cachedEntities.get(canonical)
      if (cached) return cached.value
      const row = select.get(canonical)
      const value = region(row)
      if (value && row.data.length <= MAX_CACHED_ENTITY_CHARS) {
        while (this.cachedEntities.size >= MAX_CACHED_ENTITIES ||
               this.cacheChars + row.data.length > MAX_CACHED_ENTITY_CHARS) {
          this.evictEntity(this.cachedEntities.keys().next().value)
        }
        this.cachedEntities.set(canonical, { value, chars: row.data.length })
        this.cacheChars += row.data.length
      }
      return value
    })
  }

  evictEntity(id) {
    const entry = this.cachedEntities.get(id)
    if (entry) this.cacheChars -= entry.chars
    this.cachedEntities.delete(id)
  }

  search(term, languages, allowedIds) {
    return this.run(() => {
      const set = allowedIds ? new Set(allowedIds) : null
      const accepts = languages ? new Set(languages) : null
      return sorted(this.sql('SELECT id, language FROM names WHERE instr(term, ?) > 0').all(term)
        .filter(row => (!set || set.has(row.id)) && (!accepts || accepts.has(row.language))).map(row => row.id))
    })
  }

  code(scheme, code) {
    return this.run(() => this.sql('SELECT id, historical FROM codes WHERE scheme = ? AND code = ? ORDER BY id').all(scheme, code))
  }

  children(id) {
    return this.run(() => this.sql('SELECT child FROM edges WHERE parent = ? ORDER BY child').all(id).map(row => row.child))
  }

  knownAncestors(ids, limit) {
    return this.run(() => this.sql(`WITH RECURSIVE known(id) AS (
      SELECT value FROM json_each(?)
      UNION
      SELECT edges.parent FROM edges JOIN known ON edges.child = known.id
    )
    SELECT known.id FROM known JOIN regions ON regions.id = known.id ORDER BY known.id LIMIT ?`)
      .all(json(ids), limit).map(row => row.id))
  }

  failure(key) {
    return this.run(() => this.sql('SELECT * FROM refresh_errors WHERE key = ?').get(key))
  }

  markFailure(key, ticket, now, error) {
    return this.run(() => tx(this.db, () => {
      const before = this.failure(key)
      if (before && before.tick > ticket) return
      const consecutive = (before?.consecutive ?? 0) + 1
      const delay = Math.max(Math.min(300000, 1000 * (2 ** Math.min(consecutive, 8))), error.retryAfterMs ?? 0)
      this.sql(`INSERT INTO refresh_errors VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET tick=excluded.tick, consecutive=excluded.consecutive,
          retry_at=excluded.retry_at, code=excluded.code`).run(key, ticket, consecutive, now + delay, error.code ?? 'UPSTREAM_INVALID')
    }))
  }

  ensureRules() {
    const storedRule = () => this.sql("SELECT value FROM metadata WHERE key = 'rules'").get().value
    const needsUpdate = () => {
      const current = storedRule()
      if (current > this.ruleVersion) throw new RegionsError('STORAGE_INCOMPATIBLE', 'Unsupported world-regions rules version')
      return current !== this.ruleVersion
    }
    if (!needsUpdate()) return
    tx(this.db, () => {
      if (!needsUpdate()) return
      const priorRule = storedRule()
      const affected = this.reclassify(this.sql('SELECT * FROM regions ORDER BY id').all(), this.now())
      if (priorRule < SCOPED_PATH_RULE && this.ruleVersion >= SCOPED_PATH_RULE) {
        // Path-based options changed even when an old range contains no entity to reclassify.
        this.sql("UPDATE ranges SET invalidated = ? WHERE kind = 'options'").run(RECHECK_ONLINE)
        this.sql("DELETE FROM refresh_errors WHERE key GLOB 'options:*'").run()
        for (const parent of affected.affectedParents) {
          const key = 'children:' + parent
          this.sql("UPDATE ranges SET invalidated = ? WHERE kind = 'children' AND key = ?").run(RECHECK_ONLINE, key)
          this.sql('DELETE FROM refresh_errors WHERE key = ?').run(key)
        }
        this.ownViewVersion++
      }
      this.updateNextTransition()
      this.sql("UPDATE metadata SET value = ? WHERE key = 'rules'").run(this.ruleVersion)
    })
  }

  applyTransitions() {
    const next = () => this.sql("SELECT value FROM metadata WHERE key = 'next_transition'").get()?.value
    const now = this.now()
    const dueAt = next()
    if (!dueAt || dueAt > now) return
    tx(this.db, () => {
      const dueAt = next()
      if (!dueAt || dueAt > now) return
      const due = this.sql("SELECT * FROM regions WHERE json_extract(data, '$.transitionAt') <= ?").all(now)
      this.reclassify(due, now)
      this.updateNextTransition()
    })
  }

  updateNextTransition() {
    const min = this.sql("SELECT MIN(json_extract(data, '$.transitionAt')) AS next FROM regions").get().next
    this.sql("INSERT OR REPLACE INTO metadata VALUES ('next_transition', ?)").run(min ?? 0)
  }

  reclassify(rows, now) {
    const impact = { invalidate: new Set(), countries: new Set(), affectedParents: new Set(), countriesChanged: false, redirectsChanged: new Set() }
    for (const row of rows) {
      const before = region(row)
      const after = this.classify(before.raw, before.id, before.revision, now) ??
        { ...before, roles: [], status: 'unverified', parents: [], children: [], codes: [],
          classificationPending: true, transitionAt: null }
      if (membership(before) === membership(after) && before.transitionAt === after.transitionAt) continue
      if (membership(before) !== membership(after)) this.affected(impact, before, after)
      this.writeEntity(after, before.ticket, before.fetchedAt)
    }
    this.invalidateRanges(undefined, impact)
    return impact
  }

  affected(impact, before, after) {
    impact.invalidate.add(after.id)
    for (const item of [before, after]) {
      for (const country of item.countryIds) impact.countries.add(country)
      for (const parent of item.parents) impact.affectedParents.add(parent)
    }
    const directoryMembership = item => item.status === 'current' && item.roles.includes('country') ? item.countryCode : null
    if (directoryMembership(before) !== directoryMembership(after)) impact.countriesChanged = true
  }

  writeEntity(entity, ticket, now, snapshotNames) {
    this.ownViewVersion++
    this.evictEntity(entity.id)
    const { revision, fetchedAt: _fetchedAt, ticket: _ticket, ...data } = entity
    this.sql(`INSERT INTO regions VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, ticket=excluded.ticket,
        fetched_at=excluded.fetched_at, data=excluded.data`).run(entity.id, revision, ticket, now, json(data))
    this.sql('DELETE FROM edges WHERE child = ?').run(entity.id)
    this.sql('DELETE FROM names WHERE id = ?').run(entity.id)
    this.sql('DELETE FROM codes WHERE id = ?').run(entity.id)
    for (const parent of entity.parents) this.sql('INSERT INTO edges VALUES (?, ?)').run(entity.id, parent)
    const names = []
    for (const [lang, label] of Object.entries(entity.labels)) names.push([lang, normalize(label)])
    for (const [lang, aliases] of Object.entries(entity.aliases)) {
      for (const alias of aliases) names.push([lang, normalize(alias)])
    }
    if (snapshotNames) {
      for (const [lang, term] of names) if (term) snapshotNames.push([entity.id, lang, term])
    } else {
      this.sql(`INSERT OR IGNORE INTO names(id, language, term)
        SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        WHERE json_extract(value, '$[1]') <> ''`).run(entity.id, json(names))
    }
    if (entity.transitionAt) {
      this.sql(`INSERT INTO metadata VALUES ('next_transition', ?)
        ON CONFLICT(key) DO UPDATE SET value = CASE WHEN value = 0 THEN excluded.value ELSE min(value, excluded.value) END`)
        .run(entity.transitionAt)
    }
    for (const code of entity.codes) {
      this.sql('INSERT OR IGNORE INTO codes VALUES (?, ?, ?, ?)').run(entity.id, code.scheme, code.code, Number(code.historical))
    }
  }

  commit({ ticket, now, entities, redirects = [], range, key }) {
    return this.run(() => tx(this.db, () => {
      const beforeRange = range && this.scope(range.key)
      if (beforeRange && beforeRange.ticket > ticket) return beforeRange
      const changes = new Map()
      for (const incoming of entities) {
        const before = this.entity(incoming.id)
        const canWrite = !before || (ticket >= before.ticket && incoming.revision >= before.revision &&
          !(incoming.raw?.countrySummary && !before.raw?.countrySummary) &&
          !(incoming.raw?.aliasesComplete === false && before.raw?.aliasesComplete !== false && !before.raw?.countrySummary))
        if (canWrite) changes.set(incoming.id, { before, incoming })
        else if (range?.kind !== 'countries' && range?.ids.includes(incoming.id) && membership(before) !== membership(incoming)) {
          throw new RegionsError('UPSTREAM_INVALID', 'Range member changed during retrieval')
        }
      }

      const graph = id => changes.get(id)?.incoming ?? this.entity(id)
      const verified = new Set()
      const visit = (id, ancestors) => {
        if (ancestors.has(id)) throw new RegionsError('UPSTREAM_INVALID', 'Candidate administrative relationships contain a cycle')
        if (verified.has(id)) return
        if (ancestors.size > 48) throw new RegionsError('UPSTREAM_INVALID', 'Too many administrative ancestors')
        const node = graph(id)
        if (!node || node.status === 'historical') return
        const next = new Set([...ancestors, id])
        for (const parent of node.parents) visit(parent, next)
        verified.add(id)
      }
      for (const id of changes.keys()) visit(id, new Set())

      const redirectMap = new Map(redirects.map(({ from, to }) => [from, to]))
      for (const [from, to] of redirectMap) {
        const visited = new Set([from])
        let current = to
        for (;;) {
          if (visited.has(current)) throw new RegionsError('UPSTREAM_INVALID', 'Candidate redirects contain a cycle')
          visited.add(current)
          const following = redirectMap.get(current) ?? this.getCanonical(current)
          if (following === current) break
          current = following
        }
      }

      const impact = { invalidate: new Set(), countries: new Set(), affectedParents: new Set(), countriesChanged: false, redirectsChanged: new Set() }
      for (const { before, incoming } of changes.values()) {
        if (before && membership(before) !== membership(incoming)) this.affected(impact, before, incoming)
        this.writeEntity(incoming, ticket, now)
      }
      for (const { from, to } of redirects) {
        this.ownViewVersion++
        this.sql(`INSERT INTO redirects VALUES (?, ?, ?)
          ON CONFLICT(old_id) DO UPDATE SET new_id=excluded.new_id, ticket=excluded.ticket
          WHERE excluded.ticket >= redirects.ticket`).run(from, to, ticket)
        impact.invalidate.add(from)
        impact.redirectsChanged.add(from)
      }
      if (range && range.kind === 'children' && beforeRange && json(beforeRange.ids) !== json(range.ids)) {
        impact.affectedParents.add(range.scope.parent)
        const parent = graph(range.scope.parent)
        for (const country of parent?.countryIds ?? []) impact.countries.add(country)
      }
      this.invalidateRanges(range?.key, impact)
      if (range) this.writeRange(range, ticket, now, graph)
      this.sql('DELETE FROM refresh_errors WHERE key = ? AND tick <= ?').run(key, ticket)
      return range ? this.scope(range.key) : undefined
    }))
  }

  writeRange(range, ticket, now, find) {
    this.ownViewVersion++
    const version = hash(range.ids.map(id => {
      const item = find(id)
      return [id, item?.revision, membership(item)]
    }))
    const { key: rangeKey, kind, scope, ids, firstFetchedAt, ...state } = range
    this.sql(`INSERT INTO ranges VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(key) DO UPDATE SET members=excluded.members, fetched_at=excluded.fetched_at,
      ticket=excluded.ticket, invalidated=0, state=excluded.state`)
      .run(rangeKey, kind, json(scope), json(ids), firstFetchedAt ?? now, ticket, json({ ...state, version }))
  }

  invalidateRanges(except, { invalidate, countries, affectedParents, countriesChanged, redirectsChanged }) {
    if (!invalidate.size && !countries.size && !affectedParents.size && !countriesChanged) return
    for (const row of this.sql('SELECT * FROM ranges WHERE invalidated = 0').all()) {
      if (row.key === except) continue
      const entry = scopeRow(row)
      const affected = entry.kind === 'countries' ? countriesChanged || entry.ids.some(id => redirectsChanged.has(id)) :
        entry.ids.some(id => invalidate.has(id)) ||
        (entry.kind === 'children' && (affectedParents.has(entry.scope.parent) || invalidate.has(entry.scope.parent))) ||
        (entry.kind === 'options' && (countries.has(entry.scope.countryId) || affectedParents.has(entry.scope.withinId)))
      if (affected) {
        this.ownViewVersion++
        this.sql('UPDATE ranges SET invalidated = 1 WHERE key = ?').run(row.key)
      }
    }
  }

  async close() {
    if (this.opening) await Promise.allSettled([this.opening])
    if (!this.db) return
    try { this.db.close() } catch (error) { throw storageError(error) }
    finally {
      this.db = undefined
      this.statements.clear()
      this.cachedEntities.clear()
      this.cacheChars = 0
    }
  }
}

function membership(entity) {
  return entity && hash([entity.status, entity.type, entity.parents, entity.children,
    entity.roles, entity.countryIds, entity.countryCode, entity.territorial ?? false, entity.sovereignCountryIds ?? [],
    entity.codes, entity.noChildren, entity.classificationPending, entity.navigation, entity.disputedSubject ?? false])
}

module.exports = { Store, APP_ID, SCHEMA_VERSION, BASE_SCHEMA }
