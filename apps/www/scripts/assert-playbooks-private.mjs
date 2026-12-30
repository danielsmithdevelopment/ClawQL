#!/usr/bin/env node
/**
 * The internal sales playbooks were once public at these addresses. Each address must keep a
 * "Not published" page, so that a deploy replaces the old text, and nothing on the site may
 * list or link to it.
 *
 * Run after the build: node scripts/assert-playbooks-private.mjs [out]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLAYBOOKS = ['idp/gtm', 'inference/gtm', 'enterprise/gtm']
const PLAYBOOK_LINK = /\/(?:idp|inference|enterprise)\/gtm(?![\w-])/
/** Wording from the old pages. The "Not published" pages contain none of it. */
const PLAYBOOK_TEXT =
  /in this playbook|do not distribute externally|objection handler|entry trigger|migration pitch|revenue motion|\$\d/i
const TEXT_FILE = /\.(?:html|txt|md|xml|json)$|(?:^|\/)_(?:headers|redirects)$/

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    return entry.isDirectory() ? listFiles(file) : [file]
  })
}

const visibleText = (html) =>
  html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')

export function findProblems(outDir) {
  const problems = []
  for (const page of PLAYBOOKS) {
    const file = path.join(outDir, page, 'index.html')
    if (!fs.existsSync(file)) {
      problems.push(`/${page}/ has no page, so nothing replaces the old one`)
      continue
    }
    const text = visibleText(fs.readFileSync(file, 'utf8'))
    if (!text.includes('Not published')) problems.push(`/${page}/ does not say "Not published"`)
    const found = PLAYBOOK_TEXT.exec(text)
    if (found) problems.push(`/${page}/ contains playbook text: "${found[0]}"`)
  }
  for (const file of listFiles(outDir)) {
    const name = path.relative(outDir, file).split(path.sep).join('/')
    if (!TEXT_FILE.test(name) || PLAYBOOKS.some((page) => name.startsWith(`${page}/`))) continue
    if (PLAYBOOK_LINK.test(fs.readFileSync(file, 'utf8'))) problems.push(`${name} lists a playbook page`)
  }
  return problems
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = findProblems(path.resolve(process.argv[2] ?? 'out'))
  for (const problem of problems) console.error(`::error::${problem}`)
  if (problems.length > 0) process.exit(1)
  console.log('Playbook pages: not published, not in the sitemap, and not linked.')
}
