/** Separate drawing annotations. Never feed these points to the circulation solver. */
import pc from 'polygon-clipping'
import { cadPointInRings } from './dwg-stair-assumptions.ts'
import { cadPathReviewRegions } from './dwg-path-regions.ts'
import { cadPolygonTriangles, type CadBuildingScene } from './dwg-building-scene.ts'
import type { CadDrawingPaths } from './dwg-drawing-paths.ts'
import type { CadFloorSurfaces } from './dwg-floor-surfaces.ts'

export type XY = [number, number]
type Transform = { a: number; b: number; c: number; d: number; e: number; f: number }
type Binding = { sourceSha256: string; geometrySha256: string; analysisSha256: string; pathsSha256: string | null }
export type CadOutline = { floorId: string; roomKey: string; ringsMetres: XY[][]; reason: string }
export type Stop = { floorId: string; at: XY }
export type CadConnection = {
  id: string
  kind: 'stairs' | 'elevator'
  title: string
  start: Stop
  end: Stop
  reason: string
}
export type CadEdits = Binding & {
  format: 'reviter-cad-edits'
  version: 1
  routingEligible: false
  outlines: CadOutline[]
  connections: CadConnection[]
}
type Region = {
  roomKey: string
  number: string
  name: string
  anchorMetres: XY
  sharedRoomKeys: string[]
  ringsMetres: XY[][]
}
type Drawing = {
  floors: {
    id: string
    buildingCode: string
    name: string
    regions: Region[]
    primitives: { pointsMetres: XY[] }[]
    stairAreas: { ringsMetres: XY[][] }[]
  }[]
}
export type EditFloor = {
  id: string
  buildingCode: string
  name: string
  transform: Transform
  lines: XY[][]
  rooms: Region[]
  holes: XY[][]
  stairs: XY[][][]
  bounds: [number, number, number, number]
}
export type CadEditContext = { binding: Binding; floors: EditFloor[] }
export function cadEditContext(
  binding: Binding,
  geometry: Drawing,
  analysis: { floors: { id: string; additionalTransform: Transform }[] },
  paths: CadDrawingPaths | null,
  surfaces: CadFloorSurfaces | null,
): CadEditContext {
  return {
    binding,
    floors: geometry.floors.map((f) => {
      const path = paths?.floors.find((p) => p.id === f.id)
      const lines = (f.primitives ?? []).map((p) => p.pointsMetres)
      const bounds: EditFloor['bounds'] = [Infinity, Infinity, -Infinity, -Infinity]
      for (const line of lines)
        for (const [x, y] of line) {
          bounds[0] = Math.min(x, bounds[0])
          bounds[1] = Math.min(y, bounds[1])
          bounds[2] = Math.max(x, bounds[2])
          bounds[3] = Math.max(y, bounds[3])
        }
      return {
        id: f.id,
        buildingCode: f.buildingCode,
        name: f.name,
        lines,
        bounds,
        transform: analysis.floors.find((a) => a.id === f.id)!.additionalTransform,
        rooms: path ? cadPathReviewRegions(f.regions, path) : (f.regions ?? []),
        holes: surfaces?.surfaces.filter((s) => s.floorId === f.id).flatMap((s) => s.ringsMetres.slice(1)) ?? [],
        stairs: (f.stairAreas ?? []).map((s) => s.ringsMetres),
      }
    }),
  }
}
export function emptyCadEdits(context: CadEditContext): CadEdits {
  return {
    ...context.binding,
    format: 'reviter-cad-edits',
    version: 1,
    routingEligible: false,
    outlines: [],
    connections: [],
  }
}
export function projectCadPoint(t: Transform, [x, y]: XY): XY {
  return [t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f]
}
export function ringArea(ring: XY[]) {
  return (
    Math.abs(
      ring.reduce((n, p, i) => {
        const q = ring[(i + 1) % ring.length]
        return n + p[0] * q[1] - p[1] * q[0]
      }, 0),
    ) / 2
  )
}
function crosses(a: XY, b: XY, c: XY, d: XY) {
  if (
    Math.max(a[0], b[0]) < Math.min(c[0], d[0]) ||
    Math.max(c[0], d[0]) < Math.min(a[0], b[0]) ||
    Math.max(a[1], b[1]) < Math.min(c[1], d[1]) ||
    Math.max(c[1], d[1]) < Math.min(a[1], b[1])
  )
    return false
  const sign = (a: XY, b: XY, c: XY) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
  return sign(a, b, c) * sign(a, b, d) <= 0 && sign(c, d, a) * sign(c, d, b) <= 0
}
const overlaps = (a: XY[][], b: XY[][]) => pc.intersection(a, b).some((poly) => ringArea(poly[0]) > 1e-6)
const text = (s: string, limit = 600) => typeof s === 'string' && s.trim().length > 0 && s.length <= limit
function checkPoint(f: EditFloor, p: XY) {
  const [left, bottom, right, top] = f.bounds
  if (
    !Array.isArray(p) ||
    p.length !== 2 ||
    !p.every(Number.isFinite) ||
    p[0] < left ||
    p[0] > right ||
    p[1] < bottom ||
    p[1] > top
  )
    throw Error('Place all points inside this drawing.')
  if (f.holes.some((hole) => cadPointInRings(p, [hole]))) throw Error('Keep the opening to the level below clear.')
}
export function validateOutline(f: EditFloor, o: CadOutline, others: CadOutline[]) {
  const room = f.rooms.find((r) => r.roomKey === o.roomKey)
  if (f.id !== o.floorId || !room || (room.ringsMetres.length && room.sharedRoomKeys.length <= 1))
    throw Error('Select a point or shared area.')
  if (!text(o.reason)) throw Error('Describe the drawing assumption in 600 characters or fewer.')
  const rings = o.ringsMetres
  if (
    !Array.isArray(rings) ||
    !rings.length ||
    rings.length > 32 ||
    rings.reduce((n, r) => n + r.length, 0) > 1000
  )
    throw Error('Invalid drawing rings.')
  rings.forEach((ring, k) => {
    if (!Array.isArray(ring) || ring.length < 3) throw Error('Place at least three corners.')
    ring.forEach((p) => checkPoint(f, p))
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i],
        b = ring[(i + 1) % ring.length],
        c = ring[(i + 2) % ring.length]
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6) throw Error('Remove duplicate corners.')
      if (
        (a[0] - b[0]) * (c[1] - b[1]) === (a[1] - b[1]) * (c[0] - b[0]) &&
        (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0
      )
        throw Error('An edge doubles back.')
      for (let j = i + 2; j < ring.length; j++)
        if (!(i === 0 && j === ring.length - 1) && crosses(a, b, ring[j], ring[(j + 1) % ring.length]))
          throw Error('Remove crossing edges.')
      for (const other of rings.slice(0, k))
        if (other.some((p, j) => crosses(a, b, p, other[(j + 1) % other.length])))
          throw Error('Keep holes inside the outline and apart.')
    }
    if (ringArea(ring) < (k ? 1e-6 : 0.01)) throw Error('This outline is too small.')
    if (k && (!cadPointInRings(ring[0], [rings[0]]) || rings.slice(1, k).some((h) => overlaps([ring], [h]))))
      throw Error('Invalid interior ring.')
  })
  if (!cadPointInRings(room.anchorMetres, rings)) throw Error('The outline must contain its label.')
  if (f.rooms.some((r) => r !== room && cadPointInRings(r.anchorMetres, rings)))
    throw Error('Keep other labels outside the outline.')
  if (f.holes.some((h) => overlaps(rings, [h]))) throw Error('Keep the opening to the level below clear.')
  if (others.some((b) => b.floorId === f.id && b.roomKey !== o.roomKey && overlaps(b.ringsMetres, rings)))
    throw Error('This overlaps another edited outline.')
  // Stair symbols may already be included in a lobby drawing cell. Their overlay never replaces that cell.
  if (room.ringsMetres.length) {
    if (pc.difference(rings, room.ringsMetres).some((p) => ringArea(p[0]) > 1e-6))
      throw Error('Stay inside the shared region and preserve its holes.')
    return
  }
  const stair =
    f.stairs.some(
      (t) =>
        overlaps(rings, t) &&
        t[0].some((p) => Math.hypot(p[0] - room.anchorMetres[0], p[1] - room.anchorMetres[1]) < 3),
    ) && ringArea(rings[0]) < 70
  if (!stair && f.rooms.some((r) => r.ringsMetres.length && overlaps(rings, r.ringsMetres)))
    throw Error('This overlaps an existing drawing area.')
}
export function validateCadEdits(v: CadEdits, ctx: CadEditContext) {
  if (
    !v ||
    v.format !== 'reviter-cad-edits' ||
    v.version !== 1 ||
    v.routingEligible !== false ||
    (Object.keys(ctx.binding) as (keyof Binding)[]).some((k) => v[k] !== ctx.binding[k]) ||
    !Array.isArray(v.outlines) ||
    v.outlines.length > ctx.floors.reduce((n, f) => n + f.rooms.length, 0) ||
    !Array.isArray(v.connections) ||
    v.connections.length > 1000 ||
    'graphEdges' in v
  )
    throw Error('Edits must match the source, floor alignment and drawing paths.')
  const floor = (id: string) => {
    const f = ctx.floors.find((f) => f.id === id)
    if (!f) throw Error('Unknown drawing level.')
    return f
  }
  const seen = new Set<string>()
  const checked: CadOutline[] = []
  for (const o of v.outlines) {
    const key = JSON.stringify([o.floorId, o.roomKey])
    if (seen.has(key)) throw Error('Duplicate label edit.')
    seen.add(key)
    validateOutline(floor(o.floorId), o, checked)
    checked.push(o)
  }
  const ids = new Set<string>()
  for (const c of v.connections) {
    if (
      !text(c.id, 100) ||
      ids.has(c.id) ||
      !text(c.title, 120) ||
      !text(c.reason) ||
      !['stairs', 'elevator'].includes(c.kind)
    )
      throw Error('Each stair or elevator needs a unique ID, name and note.')
    ids.add(c.id)
    const a = floor(c.start.floorId),
      b = floor(c.end.floorId)
    if (a === b || a.buildingCode !== b.buildingCode) throw Error('Choose two different levels in one building.')
    checkPoint(a, c.start.at)
    checkPoint(b, c.end.at)
    const [x, y] = projectCadPoint(a.transform, c.start.at),
      [u, w] = projectCadPoint(b.transform, c.end.at)
    if (Math.hypot(x - u, y - w) > (c.kind === 'elevator' ? 2 : 12))
      throw Error('The stops are too far apart in the registered drawing.')
  }
  return v
}
/** Overlay the comparison on a fresh copy of the display. Never modify the base scene or graph. */
export function withCadEdits(
  buildings: CadBuildingScene[],
  ctx: CadEditContext,
  edits: CadEdits,
): CadBuildingScene[] {
  const level = (id: string) => ctx.floors.find((f) => f.id === id)!
  const project = (s: Stop) => projectCadPoint(level(s.floorId).transform, s.at)
  return buildings.map((b) => ({
    ...b,
    reviewLinks: edits.connections
      .filter((c) => level(c.start.floorId).buildingCode === b.code)
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        title: c.title,
        reason: c.reason,
        fromFloorId: c.start.floorId,
        toFloorId: c.end.floorId,
        from: project(c.start),
        to: project(c.end),
      })),
    floors: b.floors.map((f) => ({
      ...f,
      regions: [
        ...f.regions,
        ...edits.outlines
          .filter((o) => o.floorId === f.id)
          .map((o) => {
            const local = level(f.id),
              r = local.rooms.find((r) => r.roomKey === o.roomKey)!
            return {
              roomKey: r.roomKey,
              title: r.number + ' · ' + r.name,
              shared: false,
              assumption: o.reason,
              positions: new Float32Array(
                cadPolygonTriangles(o.ringsMetres, (p) => projectCadPoint(local.transform, p), 0.009),
              ),
            }
          }),
      ],
    })),
  }))
}
