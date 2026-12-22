/**
 * sprint 19 (openapi-editor, T3.7): Scarf telemetry is switched off in two
 * independent layers (PLAN 〈依賴、vendor 與體積〉; both layers verified
 * effective on their own in S2):
 *   1. `package.json` `scarfSettings.enabled === false`;
 *   2. workflow-level `env: SCARF_ANALYTICS: 'false'` in both workflows
 *      (workflow level, not job level, so every job that runs `npm ci` —
 *      test.yml `test`, deploy.yml `windows-test` and `build` — is covered).
 * `swagger-ui-dist` drags in `@scarf/scarf`, whose install-time hook phones
 * home otherwise. Reads source files only; no dependency on `public/vendor/`.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** A column-0 `env:` block whose first entry is SCARF_ANALYTICS: 'false'. */
const WORKFLOW_LEVEL_SCARF_ENV = /^env:[ \t]*\r?\n[ \t]+SCARF_ANALYTICS:[ \t]*'false'[ \t]*\r?$/m

describe('Scarf telemetry opt-out', () => {
  it('package.json scarfSettings.enabled is exactly false', () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf-8'))
    expect(pkg.scarfSettings).toEqual({ enabled: false })
    expect(pkg.scarfSettings.enabled).toBe(false)
  })

  it.each(['test.yml', 'deploy.yml'])('%s sets SCARF_ANALYTICS: \'false\' at workflow level', (file) => {
    const text = readFileSync(resolve(repoRoot, '.github/workflows', file), 'utf-8')
    expect(text).toMatch(WORKFLOW_LEVEL_SCARF_ENV)
  })

  it('the workflow-level matcher rejects a job-level (indented) env and a wrong value', () => {
    expect("jobs:\n  test:\n    env:\n      SCARF_ANALYTICS: 'false'\n").not.toMatch(WORKFLOW_LEVEL_SCARF_ENV)
    expect("env:\n  SCARF_ANALYTICS: 'true'\n").not.toMatch(WORKFLOW_LEVEL_SCARF_ENV)
    expect("env:\n  SCARF_ANALYTICS: 'false'\n").toMatch(WORKFLOW_LEVEL_SCARF_ENV)
  })
})
