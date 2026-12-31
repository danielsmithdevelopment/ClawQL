#!/usr/bin/env node
/**
 * Run the nightly specs one file at a time, each on its own dev server, so one
 * file's compiled routes do not pile up in memory for the next. Every file runs,
 * and the exit code is 1 when any file fails.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const results = join(here, 'results')
const files = readdirSync(join(here, 'specs/nightly'))
  .filter((name) => name.endsWith('.spec.ts'))
  .sort()

const receiver = spawn(process.execPath, [join(here, 'harness/webhook-receiver.mjs')], { stdio: 'inherit' })
const outcome = []
try {
  for (const file of files) {
    console.log(`== ${file} ==`)
    const run = spawnSync(
      'npx',
      ['playwright', 'test', '-c', 'e2e-cloud/playwright.config.mjs', '--project=nightly', `nightly/${file}`],
      {
        cwd: join(here, '..'),
        stdio: 'inherit',
        env: { ...process.env, CLAWQL_E2E_HARNESS: '1', CLAWQL_CLOUD_E2E_START: '1' },
      },
    )
    const report = join(results, 'catalog-results.json')
    let stats = null
    try {
      stats = JSON.parse(readFileSync(report, 'utf8')).stats
      mkdirSync(join(results, 'nightly'), { recursive: true })
      renameSync(report, join(results, 'nightly', `${file}.json`))
      renameSync(join(results, 'html'), join(results, 'nightly', `${file}.html`))
    } catch (error) {
      console.error(`no report for ${file}: ${error.message}`)
    }
    outcome.push({
      file,
      passed: stats?.expected ?? 0,
      failed: stats?.unexpected ?? 0,
      ok: run.status === 0 && (stats?.expected ?? 0) > 0,
    })
  }
} finally {
  receiver.kill()
}

for (const { file, passed, failed, ok } of outcome) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${file}: ${passed} passed, ${failed} failed`)
}
const failedFiles = outcome.filter((o) => !o.ok).length
console.log(`nightly specs: ${outcome.reduce((n, o) => n + o.passed, 0)} passed, ${outcome.reduce((n, o) => n + o.failed, 0)} failed, ${failedFiles} of ${files.length} files failed`)
process.exitCode = failedFiles ? 1 : 0
