// Decode one DWG with the same model-space filter and block expansion as Reviter.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { Dwg_File_Type, LibreDwg } from '@mlightcad/libredwg-web'
import { convertDwgEntities, dwgBlockDefinitions, modelSpaceHandle, planarEllipseParameters } from '../lib/reviter/dwg-entities.ts'
import { limitCensusWarning } from '../lib/reviter/limit-census.ts'
import { dwgLayoutSheets } from '../lib/reviter/dwg-layouts.ts'
import { entitiesWithin } from '../lib/reviter/dwg-plan.ts'

const script = fileURLToPath(new URL('../tools/dwg-analysis/stage-drawing.py', import.meta.url))
const usage = 'npm run cad:import -- --dwg FILE (--list | --recipe JSON --out NEW_FOLDER [--python PYTHON])'
async function main() {
  const { values } = parseArgs({ options: {
    ...Object.fromEntries(['dwg', 'recipe', 'out', 'python'].map(k => [k, { type: 'string' }])),
    list: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) return console.log(usage)
  if (!values.dwg || (values.list ? values.out || values.recipe : !values.out || !values.recipe)) throw Error(usage)
  const bytes = await readFile(values.dwg)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const recipe = values.recipe && JSON.parse(await readFile(values.recipe, 'utf8'))
  if (recipe && (recipe.version !== 1 || recipe.sourceSha256 !== sha256)) throw Error('Recipe requires version 1 and the exact DWG SHA256 from --list.')
  // Use the package's Node-capable Emscripten entry. The browser bundle
  // externalizes node:module, so its default async factory cannot run here.
  const dist = import.meta.resolve('@mlightcad/libredwg-web')
  const { default: createModule } = await import(new URL('../wasm/libredwg-web.js', dist))
  const lib = LibreDwg.createByWasmInstance(await createModule())
  // Keep decoder warnings out of the machine-readable layout listing.
  let db, pointer
  const log = console.log
  try {
    console.log = console.error
    pointer = lib.dwg_read_data(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), Dwg_File_Type.DWG)
    if (!pointer) throw Error('Could not read DWG')
    db = lib.convert(pointer)
  } finally {
    console.log = log
    if (pointer) lib.dwg_free(pointer)
  }
  const sources = new WeakMap()
  const entities = convertDwgEntities(db.entities, {
    ownerHandle: modelSpaceHandle(db), blocks: dwgBlockDefinitions(db),
    onSource: (drawing, raw) => sources.set(drawing, raw),
  })
  const warning = limitCensusWarning()
  if (warning) throw Error(warning)
  const sheets = dwgLayoutSheets(db.objects.LAYOUT, db.entities.filter(e => e.type === 'VIEWPORT'))
  const metadata = { sourceSha256: sha256, insunits: db.header.INSUNITS, name: basename(values.dwg) }
  if (values.list) {
    const layouts = sheets.map(({ name, bounds }) => {
      const rows = entitiesWithin(entities, bounds)
      return { name, bounds, layers: [...new Set(rows.map(row => row.layer))],
        attributes: [...new Set(rows.filter(row => row.tag).map(row => row.tag))] }
    })
    return console.log(JSON.stringify({ ...metadata, layouts }, null, 2))
  }
  const selected = new Map()
  for (const building of recipe.buildings) for (const floor of building.floors) {
    if (selected.has(floor.sheet)) continue
    const matches = sheets.filter(s => s.name === floor.sheet)
    if (matches.length !== 1) throw Error('Missing or ambiguous layout ' + floor.sheet)
    const { bounds } = matches[0]
    selected.set(floor.sheet, { bounds, rows: entitiesWithin(entities, bounds).map(entity => {
      const raw = sources.get(entity)
      const row = { ...entity, dwgHandle: raw.handle == null ? null : String(raw.handle) }
      // Recover the exact analytic ellipse for untransformed model-space curves.
      if (entity.type === 'ELLIPSE' && raw.type === 'ELLIPSE') {
        const major = raw.majorAxisEndPoint ?? raw.majorAxis ?? raw.endPoint
        const center = raw.center ?? raw.centre
        row.ellipse = { center: [center.x, center.y], major: [major.x, major.y],
          ratio: raw.axisRatio ?? raw.minorToMajorRatio ?? 1, ...planarEllipseParameters(raw) }
      }
      return row
    }) })
  }
  const out = resolve(values.out)
  await mkdir(out, { mode: 0o700 })
  await mkdir(resolve(out, 'source'))
  await mkdir(resolve(out, 'stage'))
  await writeFile(resolve(out, 'source', metadata.name), bytes)
  const child = spawnSync(values.python || 'python3', [script, out], { stdio: ['pipe', 'inherit', 'inherit'],
    input: JSON.stringify({ ...metadata, recipe, sheets: Object.fromEntries(selected) }) })
  if (child.error) throw child.error
  if (child.status !== 0) throw Error('Intake failed. Inspect the separate candidate before retrying.')
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
