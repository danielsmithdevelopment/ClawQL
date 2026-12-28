/**
 * Builds the website for production and reads the files a visitor's browser gets.
 * Unit tests cannot catch a setting that Next.js left out of the browser code,
 * because `process.env` is full when they run.
 *
 * Hosted sign-up stays closed. These builds only set the public addresses so the
 * export can show whether they reached the browser code and the CSP.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const site = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(site, '../..')
const ALWAYS = ["'self'", 'https://docs.clawql.com', 'https://gateway.clawql.app']
const SIGNUP = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://signin-build-test.example',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-build-test',
  NEXT_PUBLIC_CLAWQL_CONSOLE_URL: 'https://console-build-test.example',
  NEXT_PUBLIC_CLAWQL_CHECKOUT_API: 'https://checkout-build-test.example/payments/checkout/session',
}

let workDir
let scratch
let www
let shipped
let configured

function cleanEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('NEXT_PUBLIC_')))
  return { ...env, NEXT_TELEMETRY_DISABLED: '1', ...extra }
}

async function browserCode(out) {
  const dir = join(out, '_next/static')
  const files = (await readdir(dir, { recursive: true })).filter((file) => file.endsWith('.js'))
  return (await Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')))).join('\n')
}

async function connectSrc(out) {
  const text = await readFile(join(out, '_headers'), 'utf8')
  const line = text.split('\n').find((entry) => entry.includes('Content-Security-Policy:'))
  assert.ok(line, 'production _headers must include a Content-Security-Policy')
  const directive = line.split(';').find((part) => part.trim().startsWith('connect-src '))
  assert.ok(directive, 'the policy must include connect-src')
  return directive.trim().split(/\s+/).slice(1)
}

async function build(name, extraEnv) {
  const out = join(workDir, name)
  await rm(join(www, '.next'), { recursive: true, force: true })
  await rm(join(www, 'out'), { recursive: true, force: true })
  const run = spawnSync('npm', ['run', 'build'], {
    cwd: www,
    env: cleanEnv(extraEnv),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (run.status !== 0) throw new Error(`${name} build failed:\n${run.stdout}\n${run.stderr}`)
  await cp(join(www, 'out'), out, { recursive: true })
  return out
}

describe('website production build', () => {
  before(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'www-signup-build-'))
    scratch = await mkdtemp(join(tmpdir(), 'www-signup-src-'))
    www = join(scratch, 'apps/www')
    await cp(site, www, {
      recursive: true,
      filter: (path) => !/\/apps\/www\/(node_modules|\.next|out)(\/|$)/.test(path),
    })
    for (const path of [
      'package.json',
      'package-lock.json',
      'scripts/install.sh',
      '.cursor/skills',
      'docs/benchmarks',
    ]) {
      await cp(join(repo, path), join(scratch, path), { recursive: true })
    }
    const copied = ['-al', '-a'].some(
      (how) => spawnSync('cp', [how, join(site, 'node_modules'), join(www, 'node_modules')]).status === 0,
    )
    if (!copied) throw new Error('Run `npm ci` in apps/www first.')
    shipped = await build('shipped', { NEXT_PUBLIC_SITE_URL: 'https://clawql.com' })
    configured = await build('configured', { NEXT_PUBLIC_SITE_URL: 'https://clawql.com', ...SIGNUP })
  })

  after(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true })
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  it('puts the sign-up settings in the browser code', async () => {
    const code = await browserCode(configured)
    for (const name of [
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_CLAWQL_CONSOLE_URL',
      'NEXT_PUBLIC_CLAWQL_CHECKOUT_API',
    ]) {
      assert.ok(code.includes(SIGNUP[name]), `${name} is missing from the browser code`)
    }
  })

  it('allows exactly the configured sign-in and checkout origins', async () => {
    assert.deepEqual(await connectSrc(configured), [
      ...ALWAYS,
      'https://signin-build-test.example',
      'https://checkout-build-test.example',
    ])
    const policy = (await readFile(join(configured, '_headers'), 'utf8'))
      .split('\n')
      .find((entry) => entry.includes('Content-Security-Policy:'))
    assert.equal(policy.includes('*'), false)
  })

  it('leaves the shipped site as it was', async () => {
    assert.deepEqual(await connectSrc(shipped), ALWAYS)
    const code = await browserCode(shipped)
    assert.equal(code.includes('build-test'), false)
    assert.equal((await readFile(join(shipped, 'signup/index.html'), 'utf8')).includes('type="password"'), false)
  })
})
