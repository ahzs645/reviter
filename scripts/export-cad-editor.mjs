/** Package a standalone private editor with checked data and local application code only. */
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { parseArgs } from 'node:util'
import { readCadReviewPackage } from '../lib/reviter/dwg-review-package.ts'
import { buildCadBuildingScenes } from '../lib/reviter/dwg-building-scene.ts'
import { validateCadEdits } from '../lib/reviter/dwg-review-edits.ts'

async function main() {
  const { values } = parseArgs({
    options: { archive: { type: 'string' }, out: { type: 'string' }, edits: { type: 'string' } },
  })
  if (!values.archive || !values.out)
    throw Error('npm run cad:editor -- --archive CAD.zip --out NEW.html [--edits drawing-edits.json]')
  const root = resolve(import.meta.dirname, '..')
  const read = (name) => readFile(resolve(root, name), 'utf8')
  const { context, edits, geometry, analysis, evidence, paths, assumptions, surfaces } =
    await readCadReviewPackage(await readFile(values.archive))
  const review = values.edits ? validateCadEdits(JSON.parse(await readFile(values.edits, 'utf8')), context) : edits
  const base = buildCadBuildingScenes(geometry, analysis, evidence, paths, assumptions, surfaces)
  const packet = JSON.stringify({ context, edits: review, base }, (_, v) =>
    v instanceof Float32Array
      ? { type: 'cad-f32', bytes: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') }
      : v,
  )
  const bytes = gzipSync(packet).toString('base64')
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['scripts/cad-editor.tsx'],
    bundle: true,
    jsx: 'automatic',
    minify: true,
    legalComments: 'inline',
    write: false,
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const globals = await read('app/globals.css')
  const css = globals
    .split('\n')
    .filter((l) => l.includes('.cad-building-') || l.startsWith('.cad-door-buttons'))
    .join('\n')
  const licenses = await Promise.all(
    ['three/LICENSE', 'polygon-clipping/LICENSE.md', 'react/LICENSE', 'react-dom/LICENSE', 'fflate/LICENSE'].map(
      (n) => read('node_modules/' + n),
    ),
  )
  const code = (
    '/*\n' +
    licenses.join('\n').replaceAll('*/', '* /') +
    '*/\n' +
    result.outputFiles[0].text
  ).replace(/<\/script/gi, '<\\/script')
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; base-uri 'none'">
 <title>Reviter · Private drawing editor</title><style>
 *{box-sizing:border-box}body{margin:0;color:#183347;font:14px system-ui}#app{display:flex;flex-direction:column;height:100vh;height:100dvh}
 header{display:flex;align-items:center;gap:6px;padding:10px 15px;background:#103f40;color:white}
 header strong{font-size:17px;margin-right:auto}header span{font-size:14px;font-weight:400;margin-left:8px}
 header button{border:1px solid #649f99;border-radius:7px;color:white;background:transparent;font:inherit;padding:8px 12px;cursor:pointer}
 header button[aria-pressed=true]{background:white;color:#16423f}
 @media(max-width:630px){header{font-size:12px;padding:8px}header span{display:none}header button{padding:7px}}
 ${css}
 ${await read('app/studio/dwg-editor.css')}
 </style></head><body><main id="app">Reading private floor drawings…</main>
 <script type="application/octet-stream" id="packet">${bytes}</script><script>${code}</script></body></html>`
  await writeFile(values.out, html, { flag: 'wx', mode: 0o600 })
  console.log(
    'Private editor exported with',
    review.outlines.length,
    'assumed outlines and',
    review.connections.length,
    'floor connections.',
  )
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
