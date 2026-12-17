/** Export Reviter's validated floor meshes, without shipping the archive or its routing graph. */
import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { validateCadEdits, withCadEdits } from '../lib/reviter/dwg-review-edits.ts'
import { buildCadBuildingScenes } from '../lib/reviter/dwg-building-scene.ts'
import { cadPathReviewRegions } from '../lib/reviter/dwg-path-regions.ts'
import { readCadReviewPackage } from '../lib/reviter/dwg-review-package.ts'

const round = (n) => {
  if (!Number.isFinite(n)) throw Error('Non-finite position')
  return Math.round(n * 1000) / 1000
}
const positions = (values) => Array.from(values, round)
const usage =
  'npm run cad:preview -- --archive CAD.zip --out NEW_FILE.json [--notes JSON] [--edits JSON] [--inventory NEW_FILE.csv]'

async function main() {
  const { values } = parseArgs({
    options: {
      archive: { type: 'string' },
      edits: { type: 'string' },
      inventory: { type: 'string' },
      out: { type: 'string' },
      notes: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) return console.log(usage)
  if (!values.archive || !values.out) throw Error(usage)
  const { context, edits, geometry, analysis, evidence, paths, assumptions, surfaces } =
    await readCadReviewPackage(await readFile(values.archive))
  if (!paths) throw Error('Run cad:paths before exporting a drawing review.')
  const notes = values.notes ? JSON.parse(await readFile(values.notes, 'utf8')) : null
  if (
    notes &&
    (notes.geometrySha256 !== analysis.geometrySha256 ||
      !Array.isArray(notes.traces) ||
      notes.traces.some((t) => !analysis.floors.some((f) => f.id === t.floorId)))
  )
    throw Error('Notes do not match the floor geometry')
  const review = values.edits ? validateCadEdits(JSON.parse(await readFile(values.edits, 'utf8')), context) : edits
  const scenes = withCadEdits(
    buildCadBuildingScenes(geometry, analysis, evidence, paths, assumptions, surfaces),
    context,
    review,
  )
  const inventory = [
    [
      'Building',
      'Floor',
      'Number',
      'Drawing use',
      'Outline',
      'Drawing path status',
      'DWG insert',
      'Access',
      'Review action',
    ],
  ]
  const actions = {
    point: 'Inspect wall faces and thresholds',
    shared: 'Check if one continuous area or separate units',
    assumed: 'Verify assumed boundary on site',
    single: 'Confirm boundaries and physical door',
  }
  const buildings = scenes.map(({ code, floors, reviewLinks }) => ({
    code,
    floors: floors.map((f) => {
      const original = geometry.floors.find((g) => g.id === f.id)
      const drawing = paths.floors.find((p) => p.id === f.id)
      const t = analysis.floors.find((a) => a.id === f.id).additionalTransform
      function project([x, y]) {
        return [round(t.a * x + t.c * y + t.e), round(-t.b * x - t.d * y - t.f)]
      }
      const cells = cadPathReviewRegions(original.regions, drawing)
      const traces = (notes?.traces ?? [])
        .filter((n) => n.floorId === f.id)
        .map((n) => {
          if (
            !n.label ||
            typeof n.label !== 'string' ||
            n.pointsMetres.length < 2 ||
            !n.pointsMetres.every((p) => p.length === 2 && p.every(Number.isFinite))
          )
            throw Error('Invalid drawing annotation')
          return { label: n.label, points: n.pointsMetres.map(project) }
        })
      const overlays = new Map(review.outlines.filter((o) => o.floorId === f.id).map((o) => [o.roomKey, o.reason]))
      const connections = reviewLinks.flatMap((l) => {
        if (l.fromFloorId !== f.id && l.toFloorId !== f.id) return []
        const start = l.fromFloorId === f.id
        const [x, y] = start ? l.from : l.to
        return [
          {
            id: l.id,
            title: l.title,
            kind: l.kind,
            to: start ? l.toFloorId : l.fromFloorId,
            at: [round(x), round(-y)],
            reason: l.reason,
          },
        ]
      })
      const rooms = cells.map((r) => ({
        number: r.number,
        name: r.name,
        at: project(r.anchorMetres),
        assumption: overlays.get(r.roomKey),
        boundary: overlays.has(r.roomKey)
          ? 'assumed'
          : !r.ringsMetres.length
            ? 'point'
            : r.sharedRoomKeys.length > 1
              ? 'shared'
              : 'single',
      }))
      if (values.inventory)
        rooms.forEach((room, i) => {
          const key = cells[i].roomKey
          const source = original.rooms?.find((r) => r.key === key)?.source
          const status = drawing?.rooms.find((r) => r.roomKey === key)?.status
          inventory.push([
            code,
            f.name,
            room.number,
            room.name,
            room.boundary,
            status ?? 'Unchecked',
            source?.handle ?? '',
            'Unverified',
            room.assumption ?? actions[room.boundary],
          ])
        })
      console.log(f.id, rooms.length, 'labels,', rooms.filter((r) => r.boundary === 'point').length, 'points only')
      return {
        id: f.id,
        name: f.name,
        rooms,
        traces,
        ...(connections.length ? { connections } : {}),
        strokes: positions(f.source),
        walls: positions(f.walls),
        doors: positions(f.doors),
        stairs: positions(f.stairs),
        treads: positions(f.treads),
        regions: [...f.regions, ...f.surfaces].map((r) => ({
          room: cells.findIndex((c) => c.roomKey === r.roomKey),
          shared: !!r.shared,
          ...(r.assumption ? { assumed: true } : {}),
          positions: positions(r.positions),
        })),
      }
    }),
  }))
  const packet = {
    format: 'reviter-drawing-preview',
    version: 1,
    routingEligible: false,
    sourceSha256: analysis.sourceSha256,
    geometrySha256: analysis.geometrySha256,
    buildings,
  }
  const options = { flag: 'wx', mode: 0o600 }
  await writeFile(values.out, JSON.stringify(packet), options)
  if (values.inventory) {
    // Drawing strings are untrusted and may look like spreadsheet formulas.
    function field(value) {
      const text = String(value)
      const safe = /^\s*[=+@-]|^[\r\n\t]/.test(text) ? "'" + text : text
      return '"' + safe.replaceAll('"', '""') + '"'
    }
    const csv = inventory.map((row) => row.map(field).join(',')).join('\r\n')
    await writeFile(values.inventory, '\uFEFF' + csv + '\r\n', options)
  }
}
main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
