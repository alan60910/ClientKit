import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PINNED_SWAGGER_UI_VERSION, SWAGGER_UI_ASSETS, vendorSwaggerUi } from './vendor-swagger-ui.mjs'

const repoRoot = resolve(import.meta.dirname, '..')
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

let tmp = ''
let pkg = ''
let out = ''

function makePackage(version: string) {
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'swagger-ui-dist', version }))
  for (const name of SWAGGER_UI_ASSETS) writeFileSync(join(pkg, name), `content of ${name}`)
  // Present in the real package but must never be copied.
  for (const name of ['index.html', 'oauth2-redirect.html', 'swagger-ui-bundle.js.map', 'swagger-initializer.js']) {
    writeFileSync(join(pkg, name), `excluded ${name}`)
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vendor-swagger-ui-'))
  pkg = join(tmp, 'pkg')
  out = join(tmp, 'public', 'vendor', 'swagger-ui')
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('importable scripts', () => {
  // A CRLF checkout (Windows CI) turns a shebang line into a SyntaxError once
  // Vite transforms the module; an LF working copy hides that, so pin the rule.
  it.each(['vendor-swagger-ui.mjs', 'verify-dist-checks.mjs'])('%s has no shebang', (name) => {
    expect(readFileSync(join(repoRoot, 'scripts', name), 'utf-8').startsWith('#!')).toBe(false)
  })
})

describe('vendorSwaggerUi (temp dirs, no public/vendor dependency)', () => {
  it('whitelist is exactly the five files', () => {
    expect([...SWAGGER_UI_ASSETS].sort()).toEqual(
      ['LICENSE', 'NOTICE', 'swagger-ui-bundle.js', 'swagger-ui-bundle.js.LICENSE.txt', 'swagger-ui.css'].sort(),
    )
  })

  it('copies only the whitelist (no .html / .map / extras) and writes the marker', () => {
    makePackage(PINNED_SWAGGER_UI_VERSION)
    const result = vendorSwaggerUi({ packageDir: pkg, vendorDir: out })
    expect(result.status).toBe('copied')
    expect(readdirSync(out).sort()).toEqual([...SWAGGER_UI_ASSETS, '.version'].sort())
    for (const name of SWAGGER_UI_ASSETS) expect(readFileSync(join(out, name), 'utf-8')).toBe(`content of ${name}`)
    const lines = readFileSync(join(out, '.version'), 'utf-8').trimEnd().split('\n')
    expect(lines[0]).toBe(PINNED_SWAGGER_UI_VERSION)
    expect(lines.slice(1)).toEqual(
      [...SWAGGER_UI_ASSETS].sort().map((name) => `${sha(`content of ${name}`)}  ${name}`),
    )
  })

  it('is idempotent: second run skips and leaves the marker untouched', () => {
    makePackage(PINNED_SWAGGER_UI_VERSION)
    vendorSwaggerUi({ packageDir: pkg, vendorDir: out })
    const marker = readFileSync(join(out, '.version'), 'utf-8')
    expect(vendorSwaggerUi({ packageDir: pkg, vendorDir: out }).status).toBe('skipped')
    expect(readFileSync(join(out, '.version'), 'utf-8')).toBe(marker)
  })

  it('re-copies when a target file was tampered with or removed', () => {
    makePackage(PINNED_SWAGGER_UI_VERSION)
    vendorSwaggerUi({ packageDir: pkg, vendorDir: out })
    writeFileSync(join(out, 'swagger-ui.css'), 'tampered')
    expect(vendorSwaggerUi({ packageDir: pkg, vendorDir: out }).status).toBe('copied')
    expect(readFileSync(join(out, 'swagger-ui.css'), 'utf-8')).toBe('content of swagger-ui.css')
    rmSync(join(out, 'NOTICE'))
    expect(vendorSwaggerUi({ packageDir: pkg, vendorDir: out }).status).toBe('copied')
    expect(existsSync(join(out, 'NOTICE'))).toBe(true)
  })

  it('re-copies when the source content changed (marker hashes differ)', () => {
    makePackage(PINNED_SWAGGER_UI_VERSION)
    vendorSwaggerUi({ packageDir: pkg, vendorDir: out })
    writeFileSync(join(pkg, 'swagger-ui-bundle.js'), 'new bundle')
    expect(vendorSwaggerUi({ packageDir: pkg, vendorDir: out }).status).toBe('copied')
    expect(readFileSync(join(out, '.version'), 'utf-8')).toContain(`${sha('new bundle')}  swagger-ui-bundle.js`)
  })

  it('refuses a version that differs from the pin and copies nothing', () => {
    makePackage('5.99.0')
    expect(() => vendorSwaggerUi({ packageDir: pkg, vendorDir: out })).toThrow(/does not match/)
    expect(existsSync(out)).toBe(false)
  })

  it('fails on a missing package or missing whitelisted file', () => {
    expect(() => vendorSwaggerUi({ packageDir: pkg, vendorDir: out })).toThrow(/npm install/)
    makePackage(PINNED_SWAGGER_UI_VERSION)
    rmSync(join(pkg, 'NOTICE'))
    expect(() => vendorSwaggerUi({ packageDir: pkg, vendorDir: out })).toThrow(/NOTICE/)
    expect(existsSync(out)).toBe(false)
  })
})

describe('version pins agree', () => {
  const readJson = (...parts: string[]) => JSON.parse(readFileSync(join(repoRoot, ...parts), 'utf-8'))

  it('script pin = package.json pin = installed node_modules version', () => {
    const pinned = readJson('package.json').dependencies['swagger-ui-dist']
    expect(pinned).toBe(PINNED_SWAGGER_UI_VERSION)
    expect(readJson('node_modules', 'swagger-ui-dist', 'package.json').version).toBe(pinned)
  })

  it('golden oracle generatedWith.swaggerUi = package.json pin', () => {
    const oracle = readJson('tools', 'openapi-editor', '__fixtures__', 'golden', 'swagger-oracle.json')
    expect(oracle.generatedWith.swaggerUi).toBe(readJson('package.json').dependencies['swagger-ui-dist'])
  })
})
