import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { wwwJsonLdScriptBodies } from '../../scripts/csp-script-hashes.mjs'
import { PUBLISHED_VERSION } from '../../scripts/published-version.mjs'
import { publishedVersion, site } from './site'

describe('published version', () => {
  it('is one value for the pages, the structured data and the agent files', () => {
    expect(PUBLISHED_VERSION).toBe(publishedVersion)
    expect(site.releaseNote).toContain(publishedVersion)
    expect(wwwJsonLdScriptBodies('https://clawql.com').join()).toContain(`"softwareVersion":"${publishedVersion}"`)
  })

  it('is written only in site.ts', () => {
    for (const file of [
      'scripts/generate-agent-assets.mjs',
      'scripts/csp-script-hashes.mjs',
      'src/components/SiteStructuredData.tsx',
      'src/lib/agent-discovery.ts',
    ]) {
      const source = readFileSync(join(import.meta.dirname, '../..', file), 'utf8')
      expect(source, file).not.toContain(publishedVersion)
      expect(source, file).not.toContain('8.0.0')
    }
  })
})
