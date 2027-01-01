export function createFormState(initial = [], max = 10) {
  const starting = new Map(initial.map(item => [item.id, item]))
  let selected = new Map(starting)
  let request = 0
  let controller
  let parent = null

  return {
    values: () => [...selected.values()],
    setParent(id) {
      if (parent === id) return
      parent = id
      selected.clear()
      this.cancelRequests()
    },
    add(item) {
      if (!selected.has(item.id) && selected.size >= max) return false
      selected.set(item.id, item)
      return true
    },
    remove(id) { selected.delete(id) },
    cancelRequests() {
      request++
      controller?.abort()
    },
    reset() {
      this.cancelRequests()
      selected.clear()
    },
    restore() {
      this.cancelRequests()
      selected = new Map(starting)
    },
    async load(fetchPage) {
      this.cancelRequests()
      controller = new AbortController()
      const current = request
      try {
        const value = await fetchPage(controller.signal)
        return current === request ? { status: 'ready', value } : { status: 'obsolete' }
      } catch (error) {
        return current === request ? { status: 'failed', error } : { status: 'obsolete' }
      }
    }
  }
}

export function tablePage(rows, { page = 1, size = 20, sortBy = 'id', totalKnown = true } = {}) {
  const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0
  const sorted = [...rows].sort((a, b) => compare(a[sortBy], b[sortBy]) || compare(a.id, b.id))
  return { items: sorted.slice((page - 1) * size, page * size), total: totalKnown ? rows.length : null }
}

export function filterOrders(rows, ancestorIds) {
  const ids = new Set(ancestorIds)
  return rows.filter(order => ids.has(order.region?.id) || order.region?.ancestorIds?.some(id => ids.has(id)))
}

export function historyLabel(order) {
  return order.snapshot ? { status: 'snapshot', ...order.snapshot } :
    { status: 'snapshot_missing', id: order.region?.id ?? null }
}
