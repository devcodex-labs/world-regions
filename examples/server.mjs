import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { createRegions } from '@devcodex/world-regions'
import { createOrders } from './orders.mjs'

async function readJson(request) {
  let size = 0
  const body = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > 16 * 1024) throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
    body.push(chunk)
  }
  return JSON.parse(Buffer.concat(body).toString())
}

export function createDemo(regions) {
  const countryCode = 'CN'
  const actor = { id: 'local-demo' }
  const orders = createOrders(regions, (actor, id) => actor.id === 'local-demo' && id === 'demo')
  return createServer(async (request, response) => {
    const cancelled = new AbortController()
    response.on('close', () => cancelled.abort())
    const send = (status, value) => {
      if (!response.destroyed) {
        response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify(value))
      }
    }
    try {
      const url = new URL(request.url, 'http://localhost')
      const param = key => url.searchParams.get(key) ?? undefined
      const options = { language: param('language') ?? 'en', signal: cancelled.signal }
      if (request.method === 'GET') {
        if (url.pathname === '/') {
          const html = await readFile(new URL('./form.html', import.meta.url))
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
          return
        }
        if (url.pathname === '/api/countries') {
          const result = await regions.listCountries(options)
          return send(200, { ...result, items: result.items.filter(item => item.countryCode === countryCode) })
        }
        if (url.pathname === '/api/children') {
          const parent = param('parent')
          const proof = await regions.validateSelection(parent, { countryCode, signal: cancelled.signal })
          if (proof.status !== 'valid') return send(403, proof)
          return send(200, await regions.listChildren(parent, { ...options, cursor: param('cursor') }))
        }
        if (url.pathname === '/api/search') {
          return send(200, await regions.search(param('q'), { ...options, countryCode, role: 'city',
            withinId: param('within'), searchLanguage: param('inputLanguage'), cursor: param('cursor') }))
        }
        if (url.pathname === '/api/region') {
          const detail = await regions.getById(param('id'), { ...options, format: 'option', includePath: true })
          return detail.countryCode === countryCode ? send(200, detail) : send(404, { status: 'not_found' })
        }
        if (url.pathname === '/api/order') return send(200, orders.get('demo', actor))
      }
      if (request.method === 'POST' && url.pathname === '/api/order') {
        const body = await readJson(request)
        const result = await orders.edit('demo', body, actor, {
          key: request.headers['idempotency-key'], required: true,
          constraints: { countryCode, role: 'city', signal: cancelled.signal }
        })
        return send(result.status === 'saved' ? 200 : 422, result)
      }
      send(404, { status: 'not_found' })
    } catch (error) {
      send(error.statusCode ?? (error.code === 'INVALID_ARGUMENT' || error instanceof SyntaxError ? 400 : 503),
        { code: error.code ?? 'REQUEST_FAILED', retryable: error.retryable ?? false })
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const regions = createRegions()
  const server = createDemo(regions)
  server.listen(3000, '127.0.0.1', () => console.log('http://127.0.0.1:3000'))
  const stop = () => {
    server.close()
    regions.close().catch(error => { console.error(error); process.exitCode = 1 })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
