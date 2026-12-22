/**
 * predev/prebuild hook (see package.json's `predev`/`prebuild` scripts).
 *
 * Copies a WHITELIST of five `swagger-ui-dist` files out of
 * `node_modules/swagger-ui-dist/` into `public/vendor/swagger-ui/` so the
 * openapi-editor preview iframe can load them same-origin (no CDN fallback —
 * see SPEC.md Conventions). `public/vendor/` is .gitignore'd; this script is
 * what regenerates it. Executable pages (`index.html`, `oauth2-redirect.html`)
 * and source maps are deliberately NOT copied.
 *
 * Guards:
 *  - asserts the installed `swagger-ui-dist` version matches the pin below
 *    before copying anything.
 *  - `.version` marker = first line the pinned version, then one
 *    `<sha256>  <file>` line per whitelisted file (sorted by name).
 *  - idempotent: skips the copy when the marker already equals what the
 *    source files would produce AND every target file hashes to its marker
 *    entry; otherwise (re)copies.
 *
 * Plain node, no dependencies (mirrors vendor-ffmpeg.mjs style). The logic is
 * exported as `vendorSwaggerUi` so tests can drive it against temp dirs.
 * No shebang on purpose: tests import this file, and on a CRLF checkout a
 * shebang line becomes a SyntaxError once Vite transforms the module.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PINNED_SWAGGER_UI_VERSION = '5.34.1'

export const SWAGGER_UI_ASSETS = Object.freeze([
  'LICENSE',
  'NOTICE',
  'swagger-ui-bundle.js',
  'swagger-ui-bundle.js.LICENSE.txt',
  'swagger-ui.css',
])

/** @param {string} path */
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * @param {string} version
 * @param {Record<string, string>} hashes file name → sha256 hex
 */
export function buildMarker(version, hashes) {
  const lines = [version, ...Object.keys(hashes).sort().map((name) => `${hashes[name]}  ${name}`)]
  return `${lines.join('\n')}\n`
}

/**
 * @param {{ packageDir: string, vendorDir: string, pinnedVersion?: string }} input
 * @returns {{ status: 'copied' | 'skipped', version: string, hashes: Record<string, string> }}
 * @throws {Error} on a missing package / version mismatch / missing source file
 */
export function vendorSwaggerUi({ packageDir, vendorDir, pinnedVersion = PINNED_SWAGGER_UI_VERSION }) {
  const packageJsonPath = resolve(packageDir, 'package.json')
  if (!existsSync(packageJsonPath)) {
    throw new Error(`missing ${packageJsonPath} (did you run "npm install" first?)`)
  }
  const installed = JSON.parse(readFileSync(packageJsonPath, 'utf-8')).version
  if (installed !== pinnedVersion) {
    throw new Error(
      `installed swagger-ui-dist version "${installed}" does not match ` +
        `pinned version "${pinnedVersion}" (scripts/vendor-swagger-ui.mjs). ` +
        'Update the pin here and in package.json together, or reinstall the pinned version.',
    )
  }

  /** @type {Record<string, string>} */
  const hashes = {}
  for (const name of SWAGGER_UI_ASSETS) {
    const src = resolve(packageDir, name)
    if (!existsSync(src)) {
      throw new Error(`missing ${src} — swagger-ui-dist layout may have changed`)
    }
    hashes[name] = sha256File(src)
  }
  const marker = buildMarker(pinnedVersion, hashes)

  const markerPath = resolve(vendorDir, '.version')
  const upToDate =
    existsSync(markerPath) &&
    readFileSync(markerPath, 'utf-8') === marker &&
    SWAGGER_UI_ASSETS.every((name) => {
      const target = resolve(vendorDir, name)
      return existsSync(target) && sha256File(target) === hashes[name]
    })
  if (upToDate) return { status: 'skipped', version: pinnedVersion, hashes }

  mkdirSync(vendorDir, { recursive: true })
  for (const name of SWAGGER_UI_ASSETS) {
    copyFileSync(resolve(packageDir, name), resolve(vendorDir, name))
  }
  writeFileSync(markerPath, marker)
  return { status: 'copied', version: pinnedVersion, hashes }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = resolve(import.meta.dirname, '..')
  try {
    const result = vendorSwaggerUi({
      packageDir: resolve(root, 'node_modules', 'swagger-ui-dist'),
      vendorDir: resolve(root, 'public', 'vendor', 'swagger-ui'),
    })
    console.log(
      result.status === 'skipped'
        ? `vendor-swagger-ui: public/vendor/swagger-ui/ already at ${result.version}, skipping copy`
        : `vendor-swagger-ui: copied swagger-ui-dist ${result.version} (${SWAGGER_UI_ASSETS.length} files) to public/vendor/swagger-ui/`,
    )
  } catch (error) {
    console.error(`vendor-swagger-ui FAIL - ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
