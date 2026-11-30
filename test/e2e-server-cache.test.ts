import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { KIRBY_BINARY_BODY, startKirbyStandIn } from './helpers/kirby'

describe('server cache', async () => {
  // The delay holds a request open long enough for a second one to arrive while the first is in flight.
  const kirby = await startKirbyStandIn({ delay: 100 })
  // The cache outlives the test that filled it, so each test below queries something of its own.
  beforeEach(() => {
    kirby.requests.length = 0
  })
  afterAll(() => kirby.close())
  const storageDir = await mkdtemp(join(tmpdir(), 'nuxt-kirby-cache-'))
  afterAll(() => rm(storageDir, { recursive: true, force: true }))

  await setup({
    server: true,
    rootDir: join(import.meta.dirname, 'fixture'),
    nuxtConfig: {
      kirby: {
        url: kirby.url,
        server: {
          cache: true,
          storage: 'kirby',
          // Long enough that a repeated request within one test cannot expire.
          maxAge: 60,
        },
      },
      nitro: {
        storage: {
          kirby: { driver: 'fs', base: storageDir },
        },
      },
    },
  })

  function postQuery(query: string, headers?: Record<string, string>) {
    return fetch('/api/__kirby__/api/kql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    })
  }

  // First, so that the mount holds no entry of an earlier test.
  it('keeps its entries in the Nitro storage mount that server.storage names', async () => {
    await fetch('/api/__kirby__/api/pages/stored')

    // The entry is written after the response is sent.
    await vi.waitFor(async () =>
      expect(await readdir(storageDir, { recursive: true })).not.toEqual([]),
    )
  })

  it('answers a repeated KQL query without reaching Kirby again', async () => {
    const first = await postQuery('repeated')
    const second = await postQuery('repeated')

    expect(await second.json()).toEqual(await first.json())
    expect(kirby.requests).toHaveLength(1)
  })

  it('answers a repeated request for a binary body byte for byte without reaching Kirby again', async () => {
    await fetch('/api/__kirby__/api/binary')
    const response = await fetch('/api/__kirby__/api/binary')

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(KIRBY_BINARY_BODY)
    expect(kirby.requests).toHaveLength(1)
  })

  it('answers a query reformatted with whitespace from the cache', async () => {
    for (const body of ['{"query":"spelled"}', '{ "query": "spelled" }']) {
      await fetch('/api/__kirby__/api/kql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    }

    expect(kirby.requests).toHaveLength(1)
  })

  it('answers a repeated KQL query to the KQL path with a trailing slash from the cache', async () => {
    for (let index = 0; index < 2; index++) {
      await fetch('/api/__kirby__/api/kql/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'slashed' }),
      })
    }

    expect(kirby.requests).toHaveLength(1)
  })

  it('answers concurrent identical queries with one request to Kirby', async () => {
    await Promise.all([postQuery('concurrent'), postQuery('concurrent')])

    expect(kirby.requests).toHaveLength(1)
  })

  it('reaches Kirby again for the same query in another language', async () => {
    await postQuery('translated', { 'x-language': 'en' })
    const response = await postQuery('translated', { 'x-language': 'de' })

    expect(await response.json()).toMatchObject({
      result: { language: 'de' },
    })
    expect(kirby.requests).toHaveLength(2)
  })

  it('answers a repeated 204 without reaching Kirby again', async () => {
    await fetch('/api/__kirby__/api/empty')
    const response = await fetch('/api/__kirby__/api/empty')

    expect(response.status).toBe(204)
    expect(kirby.requests).toHaveLength(1)
  })

  it('answers a repeated 404 without reaching Kirby again', async () => {
    await fetch('/api/__kirby__/api/pages/missing')
    const response = await fetch('/api/__kirby__/api/pages/missing')

    expect(response.status).toBe(404)
    expect(kirby.requests).toHaveLength(1)
  })

  it('reaches Kirby again after a 403', async () => {
    await fetch('/api/__kirby__/api/pages/forbidden')
    await fetch('/api/__kirby__/api/pages/forbidden')

    expect(kirby.requests).toHaveLength(2)
  })

  it('reaches Kirby again after a query that failed with 500', async () => {
    await postQuery('fail')
    const response = await postQuery('fail')

    expect(response.status).toBe(500)
    expect(kirby.requests).toHaveLength(2)
  })

  it('passes cache-control from Kirby on to the client', async () => {
    await postQuery('headed')
    const response = await postQuery('headed')

    expect(response.headers.get('cache-control')).toBe('max-age=60')
    expect(kirby.requests).toHaveLength(1)
  })

  it('keeps the set-cookie header Kirby sent out of the response and the cache', async () => {
    const response = await postQuery('session')

    expect(response.headers.has('set-cookie')).toBe(false)
    // Every answer of the stand-in sets `kirby_session`, so a stored entry would hold one.
    const storedEntries = await vi.waitFor(async () => {
      const files = (await readdir(storageDir, { recursive: true, withFileTypes: true })).filter(
        (entry) => entry.isFile(),
      )
      expect(files).not.toEqual([])
      return Promise.all(files.map((file) => readFile(join(file.parentPath, file.name), 'latin1')))
    })
    expect(storedEntries.join('')).not.toContain('kirby_session')
  })
})
