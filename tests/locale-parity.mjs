// Guard the rule every assets/locales module states in its header: `en` and `zh`
// must export the same keys, so a missing translation fails here instead of
// surfacing as a raw key in the interface.
//
// Note for editors: client.js fetches these modules with the global
// ASSET_VERSION, so a string change only reaches an already-open page once that
// constant is bumped. This test deliberately does not check or bump it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'

const root = new URL('../assets/locales/', import.meta.url)
const files = (await readdir(root)).filter(name => name.endsWith('.mjs')).sort()

test('the assets/locales directory provides locale modules', () => {
  assert.ok(files.length > 0, 'assets/locales must contain at least one module')
})

for (const file of files) {
  test(`${file} keeps en and zh in sync`, async () => {
    const module = await import(new URL(file, root))
    for (const locale of ['en', 'zh']) {
      assert.equal(typeof module[locale], 'object', `${file} must export ${locale}`)
      assert.ok(module[locale] && !Array.isArray(module[locale]), `${file} ${locale} must be a plain object`)
    }
    assert.deepEqual(Object.keys(module.zh).sort(), Object.keys(module.en).sort(), `${file} en and zh must have identical keys`)
    for (const locale of ['en', 'zh']) {
      for (const [key, value] of Object.entries(module[locale])) {
        assert.equal(typeof value, 'string', `${file} ${locale}.${key} must be a string`)
        assert.ok(value.trim() !== '', `${file} ${locale}.${key} must not be empty`)
      }
    }
  })
}
