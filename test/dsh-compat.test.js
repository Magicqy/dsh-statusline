import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import semver from 'semver'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const compat = JSON.parse(await readFile(new URL('../dsh-compat.json', import.meta.url), 'utf8'))

test('declares a valid DSH range that includes every tested version', () => {
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'package.json engines.dsh must be a string')
  assert.notEqual(semver.validRange(range, { includePrerelease: true }), null, `invalid engines.dsh range: ${range}`)
  assert.ok(Array.isArray(compat.tested) && compat.tested.length > 0, 'dsh-compat.json tested must be a non-empty array')
  for (const version of compat.tested) {
    assert.equal(semver.valid(version), version, `invalid tested DSH version: ${version}`)
    assert.ok(
      semver.satisfies(version, range, { includePrerelease: true }),
      `engines.dsh ${range} does not include tested DSH ${version}`,
    )
  }
})
