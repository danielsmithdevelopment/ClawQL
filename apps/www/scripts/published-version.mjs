import fs from 'node:fs'

const sitePath = new URL('../src/lib/site.ts', import.meta.url)

/** `publishedVersion` from src/lib/site.ts, so the version is written in one place. */
export const PUBLISHED_VERSION = (() => {
  const match = /^export const publishedVersion = '([^']+)'$/m.exec(fs.readFileSync(sitePath, 'utf8'))
  if (!match) throw new Error('publishedVersion is missing from src/lib/site.ts')
  return match[1]
})()
