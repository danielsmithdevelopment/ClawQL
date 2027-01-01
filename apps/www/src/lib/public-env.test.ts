import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const sources = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  .map((file) => ({ file, text: readFileSync(path.join(src, file), 'utf8') }))

describe('public settings reach the browser', () => {
  it('never reads settings through a copy of process.env, which is empty in a browser', () => {
    const indirect = sources.filter(({ text }) => /=\s*process\.env\s*[,;)\n]/.test(text)).map(({ file }) => file)
    expect(indirect).toEqual([])
  })

  it('writes out every setting that code reads from publicEnv', () => {
    const listed = sources.find(({ file }) => file.endsWith('public-env.ts'))!.text
    const read = sources
      .filter(({ text }) => text.includes('publicEnv') && !text.includes('export const publicEnv'))
      .flatMap(({ text }) => [...text.matchAll(/\benv\.(NEXT_PUBLIC_\w+)/g)].map((match) => match[1]!))
    expect(read.length).toBeGreaterThan(0)
    for (const name of new Set(read)) {
      expect(listed).toContain(`${name}: process.env.${name},`)
    }
  })
})
