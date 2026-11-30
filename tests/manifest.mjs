// Guard the public package declaration that makes this repository installable
// as a DSH bundle and eligible for the community registry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)

test('package declares a public, installable DSH bundle', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  assert.equal(manifest.name, 'dsh-bookshelf')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.license, 'MIT')
  assert.match(manifest.repository.url, /github\.com\/Chriszzx\/dsh-bookshelf/)
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes('dsh-plugin'))
  assert.equal(manifest.dsh.manifestVersion, 1)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.deepEqual(manifest.dsh.bundle.platforms, manifest.os)
  assert.match(manifest.engines.dsh, /0\.2\.0-rc\.2/)

  const patch = await readFile(new URL('cordis.patch.yml', root), 'utf8')
  assert.match(patch, /name: 'dsh-bookshelf'/)
  assert.equal(manifest.dsh.bundle.platforms.includes('darwin'), true)
  assert.equal(manifest.dsh.bundle.platforms.includes('win32'), true)

  const client = await readFile(new URL('client.js', root), 'utf8')
  assert.match(client.slice(0, 80), /id: 'dsh-bookshelf'/)

  // The Plugins page keys a bundle row's configuration page by
  // `<package name>#<row id>`. Both halves live in files above, so renaming the
  // package or the row would keep this suite green while silently removing the
  // Configure entry. Derive the key from those declarations and check the
  // browser half spells that key exactly instead of comparing a literal to
  // itself.
  const insertedRow = /^\s*-\s*id:\s*'?([^'\s]+)'?\s*$/m.exec(patch)
  assert.ok(insertedRow, 'cordis.patch.yml must declare the inserted row id')
  const rowConfigKey = `${manifest.name}#${insertedRow[1]}`
  const registeredKey = /PLUGIN_ROW_CONFIG_KEY = '([^']*)'/.exec(client)
  assert.ok(registeredKey, 'client.js must declare PLUGIN_ROW_CONFIG_KEY')
  assert.equal(registeredKey[1], rowConfigKey,
    'the plugins.row.config key must be <package name>#<row id> from package.json and cordis.patch.yml')

  for (const file of [
    'index.js', 'client.js', 'sidebar.js', 'apple-books.js', 'link-source.js',
    'source-revision.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE',
  ]) {
    assert.ok(manifest.files.includes(file), `files must include ${file}`)
  }
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.files.includes('assets/**'))

  const en = JSON.parse(await readFile(new URL('locale/en.json', root), 'utf8'))
  const zh = JSON.parse(await readFile(new URL('locale/zh.json', root), 'utf8'))
  assert.ok(en.meta.title && en.meta.description)
  assert.ok(zh.meta.title && zh.meta.description)
})

// The DSH plugins page renders locale/*.json meta.detail instead of the README,
// and a detail page is allowed exactly one image line. A missing file, a second
// paragraph or an image that reaches outside its own SVG breaks that page while
// every other check still passes, so guard the whole chain here.
test('the plugin detail page is one self-contained image per locale', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  // Name the four published docs files instead of the whole `docs` directory:
  // `docs/local/` holds gitignored maintainer notes, and a working-tree
  // `npm pack` must not ship them.
  assert.equal(manifest.files.includes('docs'), false, 'files must not ship the whole docs directory')
  for (const file of ['docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg', 'docs/preview.zh.svg']) {
    assert.ok(manifest.files.includes(file), `files must include ${file}`)
  }

  for (const [locale, expected] of [['en', 'docs/DETAIL.md'], ['zh', 'docs/DETAIL.zh.md']]) {
    const messages = JSON.parse(await readFile(new URL(`locale/${locale}.json`, root), 'utf8'))
    assert.equal(messages.meta.detail, expected, `${locale} meta.detail must point at ${expected}`)

    const detailUrl = new URL(messages.meta.detail, root)
    const lines = (await readFile(detailUrl, 'utf8')).trim().split(/\r?\n/)
    assert.equal(lines.length, 1, `${messages.meta.detail} must hold exactly one line`)
    const image = /^!\[([^\]]+)\]\(([^)\s]+)\)$/.exec(lines[0].trim())
    assert.ok(image, `${messages.meta.detail} must be a single markdown image: ${lines[0]}`)
    assert.ok(image[1].trim() !== '', `${messages.meta.detail} image needs alt text`)

    const assetUrl = new URL(image[2], detailUrl)
    const svg = await readFile(assetUrl, 'utf8')
    assert.match(svg, /^<svg[\s>]/, `${image[2]} must start with an svg root`)
    assert.match(svg, /viewBox="0 0 600 300"/, `${image[2]} must keep the 600x300 viewBox`)
    assert.equal(/<(?:script|foreignObject|image|iframe|use)\b/i.test(svg), false, `${image[2]} must not embed other content`)
    assert.equal(/\s(?:xlink:)?href\s*=/i.test(svg), false, `${image[2]} must not reference anything outside itself`)
    assert.equal(/@font-face|url\(/i.test(svg), false, `${image[2]} must not download a font or asset`)
    assert.match(svg, /sans-serif/, `${image[2]} labels must fall back to a generic font family`)
    // The Chinese detail page must not point at an English-only illustration.
    if (locale === 'zh') assert.match(svg, /[\u4e00-\u9fff]/, `${image[2]} must carry Chinese labels`)
  }
})
