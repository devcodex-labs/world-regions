/** In-memory example of one process's business transaction and authorization boundary. */
export function createOrders(regions, authorize, { beforeCommit = () => {} } = {}) {
  let records = new Map()
  let replies = new Map()

  function transaction(write) {
    const nextRecords = new Map(records)
    const nextReplies = new Map(replies)
    const result = write(nextRecords, nextReplies)
    beforeCommit()
    records = nextRecords
    replies = nextReplies
    return result
  }

  return {
    get(id, actor) {
      if (!authorize(actor, id)) return { status: 'forbidden' }
      return records.get(id) ?? { status: 'not_found' }
    },
    async edit(id, patch, actor, { key, required = false, constraints = {} } = {}) {
      if (!authorize(actor, id)) return { status: 'forbidden' }
      const previous = records.get(id)
      const idempotency = key ? JSON.stringify([actor.id, id, key]) : null
      if (idempotency && replies.has(idempotency)) return replies.get(idempotency)
      let region = previous?.region ?? null
      let snapshot = previous?.snapshot ?? null
      if (Object.hasOwn(patch, 'region')) {
        if (patch.region === null) {
          if (required) return { status: 'invalid', reason: 'REQUIRED' }
          region = null
          snapshot = null
        } else {
          if (!patch.region || typeof patch.region.id !== 'string' || !patch.region.id) {
            return { status: 'invalid', reason: 'INVALID_ID' }
          }
          const result = await regions.validateSelection(patch.region, constraints)
          if (result.status !== 'valid') return result
          region = { id: result.id, ancestorIds: result.ancestorIds, dataVersion: result.dataVersion }
          const display = await regions.getById(region.id, { includePath: true })
          snapshot = 'name' in display && display.pathStatus === 'complete' ?
            { name: display.name, path: display.path.map(item => item.name) } : null
        }
      } else if (!previous && required) {
        return { status: 'invalid', reason: 'REQUIRED' }
      }
      if (!authorize(actor, id)) return { status: 'forbidden' }
      return transaction((rows, keys) => {
        if (idempotency && keys.has(idempotency)) return keys.get(idempotency)
        if (rows.get(id) !== previous) return { status: 'conflict' }
        const order = { id, region, snapshot, notes: patch.notes ?? previous?.notes ?? '' }
        rows.set(id, order)
        const reply = { status: 'saved', order }
        if (idempotency) keys.set(idempotency, reply)
        return reply
      })
    }
  }
}
