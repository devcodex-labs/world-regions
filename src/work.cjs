'use strict'

const { RegionsError, unavailable } = require('./model.cjs')

function abortError(signal) {
  return signal.reason instanceof RegionsError ? signal.reason : new RegionsError('ABORTED', 'Operation cancelled')
}

function aborted(signal) {
  if (signal.aborted) throw abortError(signal)
}

function waitFor(promise, signal) {
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function budget(parent, timeoutMs) {
  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(() => controller.abort(unavailable('UPSTREAM_TIMEOUT', 'Operation exceeded its time budget')), timeoutMs)
  const onAbort = () => controller.abort(parent.reason)
  if (parent?.aborted) onAbort()
  else parent?.addEventListener('abort', onAbort, { once: true })
  return { signal, dispose() {
    clearTimeout(timer)
    parent?.removeEventListener('abort', onAbort)
  } }
}

class Work {
  constructor() {
    this.active = new Map()
    this.pending = new Set()
  }

  async join(key, signal, run) {
    aborted(signal)
    let entry = this.active.get(key)
    if (!entry) {
      const controller = new AbortController()
      entry = { controller, waiters: 0 }
      entry.promise = Promise.resolve()
        .then(() => { aborted(controller.signal); return run(controller.signal) })
        .finally(() => {
          if (this.active.get(key) === entry) this.active.delete(key)
          this.pending.delete(entry.promise)
        })
      this.active.set(key, entry)
      this.pending.add(entry.promise)
    }
    entry.waiters++
    try {
      return await waitFor(entry.promise, signal)
    } finally {
      entry.waiters--
      if (entry.waiters === 0 && this.active.get(key) === entry) {
        this.active.delete(key)
        entry.controller.abort(new RegionsError('ABORTED', 'No remaining callers'))
      }
    }
  }

  cancel() {
    for (const entry of this.active.values()) entry.controller.abort(new RegionsError('CLOSED', 'Instance closing'))
  }

  drain() {
    return Promise.allSettled([...this.pending])
  }
}

module.exports = { Work, aborted, budget, waitFor, abortError }
