'use strict'

const { RegionsError, unavailable } = require('./model.cjs')
const { performance } = require('node:perf_hooks')

const deadlines = new WeakMap()
const deadline = signal => deadlines.get(signal)?.() ?? Infinity
const timeout = () => unavailable('UPSTREAM_TIMEOUT', 'Operation exceeded its time budget')

function remainingMs(signal) {
  return Math.max(0, Math.ceil(deadline(signal) - performance.now()))
}

function abortError(signal) {
  return signal.reason instanceof RegionsError ? signal.reason : new RegionsError('ABORTED', 'Operation cancelled')
}

function aborted(signal) {
  if (signal.aborted) throw abortError(signal)
  if (!remainingMs(signal)) throw timeout()
}

function waitFor(promise, signal) {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortError(signal))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function budget(parent, timeoutMs) {
  const controller = new AbortController()
  const { signal } = controller
  const end = performance.now() + timeoutMs
  deadlines.set(signal, () => Math.min(end, deadline(parent)))
  const timer = setTimeout(() => controller.abort(timeout()), timeoutMs)
  const onAbort = () => controller.abort(parent.reason)
  if (parent?.aborted) onAbort()
  else parent?.addEventListener('abort', onAbort, { once: true })
  return { signal, dispose() {
    clearTimeout(timer)
    parent?.removeEventListener('abort', onAbort)
  } }
}

function withCancellation(signal, cancellation) {
  const combined = AbortSignal.any([signal, cancellation])
  deadlines.set(combined, () => deadline(signal))
  return combined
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
      entry = { controller, waiters: new Set() }
      const waiters = entry.waiters
      deadlines.set(controller.signal, () => {
        // The work may continue while any subscriber still has time to receive it.
        let end = 0
        for (const waiter of waiters) end = Math.max(end, deadline(waiter.signal))
        return end
      })
      entry.promise = Promise.resolve()
        .then(() => { aborted(controller.signal); return run(controller.signal) })
        .finally(() => {
          if (this.active.get(key) === entry) this.active.delete(key)
          this.pending.delete(entry.promise)
        })
      this.active.set(key, entry)
      this.pending.add(entry.promise)
    }
    const waiter = { signal }
    entry.waiters.add(waiter)
    try {
      return await waitFor(entry.promise, signal)
    } finally {
      entry.waiters.delete(waiter)
      if (entry.waiters.size === 0 && this.active.get(key) === entry) {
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

module.exports = { Work, aborted, budget, waitFor, abortError, remainingMs, withCancellation }
