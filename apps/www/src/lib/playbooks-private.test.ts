import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { findProblems } from '../../scripts/assert-playbooks-private.mjs'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const STUB = '<main><h1>Not published</h1></main>'

function site(changes: Record<string, string | null> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'playbooks-'))
  dirs.push(dir)
  const files: Record<string, string | null> = {
    'idp/gtm/index.html': STUB,
    'inference/gtm/index.html': STUB,
    'enterprise/gtm/index.html': STUB,
    'index.html': '<a href="/idp/">IDP</a>',
    'sitemap.xml': '<loc>https://clawql.com/idp/</loc>',
    ...changes,
  }
  for (const [name, text] of Object.entries(files)) {
    if (text === null) continue
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

describe('internal playbooks stay off the website', () => {
  it('passes when each address says "Not published" and nothing links to it', () => {
    expect(findProblems(site())).toEqual([])
  })

  it.each([
    ['a playbook in the sitemap', { 'sitemap.xml': '<loc>https://clawql.com/inference/gtm/</loc>' }],
    ['a link on a page', { 'index.html': '<a href="/idp/gtm/">Playbook</a>' }],
    ['a link in llms.txt', { 'llms.txt': '- https://clawql.com/enterprise/gtm/' }],
    ['the old text', { 'idp/gtm/index.html': `${STUB}<p>Do not distribute externally</p>` }],
    ['a price', { 'inference/gtm/index.html': `${STUB}<p>Costs $5 per page</p>` }],
    ['a missing page', { 'enterprise/gtm/index.html': null }],
  ])('fails on %s', (_name, changes) => {
    expect(findProblems(site(changes))).toHaveLength(1)
  })
})
