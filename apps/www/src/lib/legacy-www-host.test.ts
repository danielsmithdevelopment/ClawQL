import { describe, expect, it } from 'vitest'
import { onRequest } from '../../functions/_middleware'
import { isOntologiqlRedirectsEnabled, legacyWwwHostRedirectResponse } from './legacy-www-host'

describe('legacy clawql.com marketing host redirects', () => {
  it('stays OFF by default so deploying early never takes clawql.com down', () => {
    expect(isOntologiqlRedirectsEnabled(undefined)).toBe(false)
    expect(isOntologiqlRedirectsEnabled({})).toBe(false)
    expect(isOntologiqlRedirectsEnabled({ CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: 'false' })).toBe(false)
    expect(
      legacyWwwHostRedirectResponse({
        host: 'clawql.com',
        pathname: '/pricing/',
        search: '?plan=hosted',
      }),
    ).toBeNull()
    expect(
      legacyWwwHostRedirectResponse({
        host: 'www.clawql.com',
        pathname: '/security',
        search: '',
        env: { CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: 'false' },
      }),
    ).toBeNull()
  })

  it('redirects clawql.com and www.clawql.com pages with 308 when enabled', () => {
    const env = { CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: 'true' }
    const apex = legacyWwwHostRedirectResponse({
      host: 'clawql.com',
      pathname: '/pricing/',
      search: '?plan=hosted',
      env,
    })
    expect(apex?.status).toBe(308)
    expect(apex?.headers.get('location')).toBe('https://ontologiql.com/pricing/?plan=hosted')

    const www = legacyWwwHostRedirectResponse({
      host: 'www.clawql.com',
      pathname: '/security',
      search: '',
      env,
    })
    expect(www?.status).toBe(308)
    expect(www?.headers.get('location')).toBe('https://ontologiql.com/security')
  })

  it('never redirects ontologiql.com even when enabled', () => {
    expect(
      legacyWwwHostRedirectResponse({
        host: 'ontologiql.com',
        pathname: '/pricing/',
        search: '',
        env: { CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: 'true' },
      }),
    ).toBeNull()
  })

  it('wires legacyWwwHostRedirectResponse into Cloudflare Pages _middleware (OFF and ON)', async () => {
    const assets = { fetch: async () => new Response('ok') }
    const next = async () => new Response('ok', { status: 200 })

    const offRes = await onRequest({
      request: new Request('https://clawql.com/pricing/?plan=hosted'),
      next,
      env: { ASSETS: assets, CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: 'false' },
    })
    expect(offRes.status).toBe(200)
    expect(offRes.headers.get('location')).toBeNull()

    const onRes = await onRequest({
      request: new Request('https://clawql.com/pricing/?plan=hosted'),
      next,
      env: { ASSETS: assets, CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS: 'true' },
    })
    expect(onRes.status).toBe(308)
    expect(onRes.headers.get('location')).toBe('https://ontologiql.com/pricing/?plan=hosted')
  })
})
