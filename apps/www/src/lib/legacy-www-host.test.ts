import { describe, expect, it } from 'vitest'
import { legacyWwwHostRedirectResponse } from './legacy-www-host'

describe('legacy clawql.com marketing host redirects', () => {
  it('redirects clawql.com pages to the same page on ontologiql.com with 308', () => {
    const res = legacyWwwHostRedirectResponse({
      host: 'clawql.com',
      pathname: '/pricing/',
      search: '?plan=hosted',
    })
    expect(res?.status).toBe(308)
    expect(res?.headers.get('location')).toBe('https://ontologiql.com/pricing/?plan=hosted')
  })

  it('redirects www.clawql.com pages to the same page on ontologiql.com', () => {
    const res = legacyWwwHostRedirectResponse({
      host: 'www.clawql.com',
      pathname: '/security',
      search: '',
    })
    expect(res?.status).toBe(308)
    expect(res?.headers.get('location')).toBe('https://ontologiql.com/security')
  })

  it('returns null for ontologiql.com', () => {
    expect(
      legacyWwwHostRedirectResponse({
        host: 'ontologiql.com',
        pathname: '/pricing/',
        search: '',
      }),
    ).toBeNull()
  })
})
