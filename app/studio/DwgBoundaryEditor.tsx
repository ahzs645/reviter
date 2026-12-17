'use client'
import { useMemo, useRef, useState, type PointerEvent } from 'react'
import {
  projectCadPoint,
  ringArea,
  validateCadEdits,
  type CadEditContext,
  type CadEdits,
  type CadConnection,
  type XY,
} from '../../lib/reviter/dwg-review-edits.ts'

type Props = {
  context: CadEditContext
  edits: CadEdits
  onChange: (v: CadEdits) => void
  onBuilding?: (code: string) => void
}
const shape = (r: XY[]) => (r.length ? 'M' + r.map((p) => p[0] + ',' + -p[1]).join('L') : '')
const outline = (rings: XY[][]) =>
  rings
    .filter((r) => r.length)
    .map((r) => shape(r) + 'Z')
    .join(' ')
const fmt = (v: number) => Math.round(v * 100000) / 100000
type View = { x: number; y: number; w: number }
type Drag = { x: number; y: number; corner?: number; pin?: boolean; v: View; matrix: DOMMatrix; move: boolean }
function around([x, y]: XY, w: number): View {
  return { x, y, w }
}
function fit(r: XY[], min: number): View {
  const xs = r.map((p) => p[0]),
    ys = r.map((p) => p[1]),
    x = Math.min(...xs),
    y = Math.min(...ys),
    w = Math.max(...xs) - x,
    h = Math.max(...ys) - y
  return { x: x + w / 2, y: y + h / 2, w: Math.max(min, w * 1.5, h * 1.65) }
}
// Keep the exact source strokes. Avoid asking SVG to tessellate the entire
// building when editing a single bay on a dense floor plan.
function useDrawingLayers(f: CadEditContext['floors'][number], view: View) {
  const lines = useMemo(
    () =>
      f.lines.map((line) => {
        let xmin = Infinity,
          ymin = Infinity,
          xmax = -Infinity,
          ymax = -Infinity
        for (const [x, y] of line) {
          xmin = Math.min(xmin, x)
          xmax = Math.max(xmax, x)
          ymin = Math.min(ymin, y)
          ymax = Math.max(ymax, y)
        }
        return { xmin, xmax, ymin, ymax, path: shape(line) }
      }),
    [f],
  )
  const source = useMemo(
    () =>
      lines
        .filter(
          (l) =>
            l.xmax >= view.x - 2 * view.w &&
            l.xmin <= view.x + 2 * view.w &&
            l.ymax >= view.y - view.w &&
            l.ymin <= view.y + view.w,
        )
        .map((l) => l.path)
        .join(' '),
    [lines, view],
  )
  const baseline = useMemo(
    () => Array.from(new Set(f.rooms.filter((r) => r.ringsMetres.length).map((r) => outline(r.ringsMetres)))),
    [f],
  )
  return { source, baseline }
}
export function DwgBoundaryEditor({ context, edits, onChange, onBuilding }: Props) {
  const floors = context.floors
  const count = (id: string) => floors.find((f) => f.id === id)!.rooms.filter((r) => !r.ringsMetres.length).length
  const first = floors.reduce((best, f) => (count(f.id) > count(best.id) ? f : best))
  const initial =
    first.rooms.filter((r) => !r.ringsMetres.length).sort((a, b) => a.number.localeCompare(b.number))[0] ??
    first.rooms.find((r) => r.sharedRoomKeys.length > 1)
  const [id, setId] = useState(first.id),
    [key, setKey] = useState(initial?.roomKey)
  const roomEdit = (roomKey: string, floorId: string) =>
    edits.outlines.find((o) => o.roomKey === roomKey && o.floorId === floorId)
  const firstEdit = roomEdit(initial?.roomKey, id)
  const [rings, setRings] = useState<XY[][]>(firstEdit?.ringsMetres ?? [[]]),
    [note, setNote] = useState(firstEdit?.reason ?? '')
  const [view, setView] = useState<View>(() =>
    firstEdit ? fit(firstEdit.ringsMetres[0], 10) : around(initial?.anchorMetres ?? [0, 0], 15),
  )
  const [link, setLink] = useState<CadConnection | null>(null),
    [links, setLinks] = useState(false)
  const [corner, setCorner] = useState(-1),
    [draw, setDraw] = useState(!firstEdit),
    [snap, setSnap] = useState(true)
  const [message, setMessage] = useState(''),
    [dirty, setDirty] = useState(false),
    [history, setHistory] = useState<CadEdits[]>([]),
    [future, setFuture] = useState<CadEdits[]>([])
  const svg = useRef<SVGSVGElement>(null),
    drag = useRef<Drag | null>(null),
    input = useRef<HTMLInputElement>(null)
  const f = floors.find((f) => f.id === id)!
  const rooms = f.rooms
    .filter((r) => !r.ringsMetres.length || r.sharedRoomKeys.length > 1)
    .sort(
      (a, b) =>
        Number(!!a.ringsMetres.length) - Number(!!b.ringsMetres.length) || a.number.localeCompare(b.number),
    )
  const room = rooms.find((r) => r.roomKey === key)
  const choices = edits.connections.filter((c) => c.start.floorId === id || c.end.floorId === id)
  const getFloor = (id: string) => floors.find((f) => f.id === id)!
  const other = (c: CadConnection) => (c.start.floorId === id ? c.end : c.start)
  const end = link?.start.floorId === id ? 'start' : 'end'
  const current = link?.[end].at
  const { source, baseline } = useDrawingLayers(f, view)
  const saved = edits.outlines.filter((o) => o.floorId === id)
  const pending = f.rooms.filter((r) => !r.ringsMetres.length && !roomEdit(r.roomKey, id)).length
  const color = (c: CadConnection) => (c.kind === 'stairs' ? '#8245b5' : '#116cb1')
  const allow = () => !dirty || window.confirm('Discard the current unsaved shape or floor connection?')
  function choose(
    floorId: string,
    roomKey?: string,
    c?: CadConnection | null,
    showLinks = links,
    sourceEdits = edits,
  ) {
    const floor = getFloor(floorId)
    setId(floorId)
    onBuilding?.(floor.buildingCode)
    setLinks(showLinks)
    setDirty(false)
    setCorner(-1)
    setMessage('')
    const r =
      floor.rooms.find((r) => r.roomKey === roomKey) ??
      floor.rooms
        .filter((r) => !r.ringsMetres.length || r.sharedRoomKeys.length > 1)
        .sort(
          (a, b) =>
            Number(!!a.ringsMetres.length) - Number(!!b.ringsMetres.length) || a.number.localeCompare(b.number),
        )[0]
    setKey(r?.roomKey)
    const o = sourceEdits.outlines.find((o) => o.floorId === floorId && o.roomKey === r?.roomKey)
    setRings(o?.ringsMetres ?? [[]])
    setNote(o?.reason ?? '')
    setDraw(!o)
    const l = showLinks
      ? (c ??
        sourceEdits.connections.find((l) => l.start.floorId === floorId || l.end.floorId === floorId) ??
        null)
      : null
    setLink(l)
    if (l) setView(around(l.start.floorId === floorId ? l.start.at : l.end.at, 14))
    else if (!showLinks && o) setView(fit(o.ringsMetres[0], 10))
    else if (!showLinks && r) setView(around(r.anchorMetres, 14))
    else
      setView(
        fit(
          [
            [floor.bounds[0], floor.bounds[1]],
            [floor.bounds[2], floor.bounds[3]],
          ],
          10,
        ),
      )
  }
  function commit(next: CadEdits, status: string, newLink?: CadConnection | null) {
    try {
      validateCadEdits(next, context)
      setHistory([...history.slice(-49), edits])
      setFuture([])
      onChange(next)
      choose(id, key, newLink, links, next)
      setMessage(status + ' · Export edits to keep your changes.')
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Check the drawing file.')
    }
  }
  function save(remove = false) {
    if (links && link) {
      const connections = edits.connections.filter((l) => l.id !== link.id)
      if (!remove) connections.push(link)
      commit({ ...edits, connections }, remove ? 'Connection removed' : 'Connection applied', remove ? null : link)
    } else if (room) {
      const outlines = edits.outlines.filter((o) => o.floorId !== id || o.roomKey !== key)
      if (!remove) outlines.push({ roomKey: key, floorId: id, ringsMetres: rings, reason: note.trim() })
      commit({ ...edits, outlines }, remove ? 'Outline removed' : 'Outline applied')
    }
  }
  function go(back: boolean) {
    const next = (back ? history : future).at(-1)
    if (!next || !allow()) return
    setHistory(back ? history.slice(0, -1) : [...history, edits])
    setFuture(back ? [...future, edits] : future.slice(0, -1))
    onChange(next)
    choose(
      id,
      key,
      next.connections.find((c) => c.id === link?.id),
      links,
      next,
    )
  }
  function changeLink(delta: Partial<CadConnection>) {
    if (link) {
      setLink({ ...link, ...delta })
      setDirty(true)
      setMessage('')
    }
  }
  function switchEnd() {
    if (!link) return
    const stop = other(link)
    setId(stop.floorId)
    setView(around(stop.at, 14))
  }
  function matching(floorId: string, at: XY): XY {
    const t = getFloor(floorId).transform,
      [x, y] = projectCadPoint(f.transform, at),
      det = t.a * t.d - t.b * t.c
    return [fmt(((x - t.e) * t.d - (y - t.f) * t.c) / det), fmt(((y - t.f) * t.a - (x - t.e) * t.b) / det)]
  }
  const targets = floors.filter((b) => b.buildingCode === f.buildingCode && b.id !== id)
  function addLink() {
    if (!allow() || !targets.length) return
    const target = targets[0].id,
      at: XY = [fmt(view.x), fmt(view.y)]
    setLink({
      id: crypto.randomUUID(),
      title: '',
      kind: 'stairs',
      start: { floorId: id, at },
      end: { floorId: target, at: matching(target, at) },
      reason: '',
    })
    setDirty(true)
    setMessage('Drag the marker, then inspect the other stop.')
  }
  function changeRing(ring: XY[]) {
    setRings([ring, ...rings.slice(1)])
    setDirty(true)
    setMessage('')
  }
  function locate(clientX: number, clientY: number, matrix: DOMMatrix): XY {
    const p = new DOMPoint(clientX, clientY).matrixTransform(matrix)
    let at: XY = [fmt(p.x), fmt(-p.y)]
    if (snap) {
      let best = Math.min(0.24, 9 * matrix.a)
      for (const line of f.lines)
        for (const q of line) {
          const d = Math.hypot(q[0] - p.x, q[1] + p.y)
          if (d < best) {
            best = d
            at = q
          }
        }
    }
    return at
  }
  function start(e: PointerEvent<SVGSVGElement>) {
    if (drag.current || !e.isPrimary) return
    const el = e.target as SVGElement
    const index = el.dataset.corner === undefined ? undefined : Number(el.dataset.corner)
    if (index != null) setCorner(index)
    drag.current = {
      corner: index,
      pin: el.dataset.pin === 'yes',
      move: false,
      x: e.clientX,
      y: e.clientY,
      v: view,
      matrix: svg.current!.getScreenCTM()!.inverse(),
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  function move(e: PointerEvent<SVGSVGElement>) {
    const d = drag.current
    if (!d || !e.isPrimary) return
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y
    if (!d.move && Math.hypot(dx, dy) < 3) return
    d.move = true
    if (d.corner != null)
      changeRing(rings[0].map((p, i) => (i === d.corner ? locate(e.clientX, e.clientY, d.matrix) : p)))
    else if (d.pin) changeLink({ [end]: { floorId: id, at: locate(e.clientX, e.clientY, d.matrix) } })
    else setView({ ...d.v, x: d.v.x - dx * d.matrix.a, y: d.v.y + dy * d.matrix.d })
  }
  function stop(e: PointerEvent<SVGSVGElement>) {
    if (!e.isPrimary) return
    const d = drag.current
    drag.current = null
    if (!d || d.move || d.corner != null || d.pin) return
    const at = locate(e.clientX, e.clientY, d.matrix)
    if (links && link) changeLink({ [end]: { floorId: id, at } })
    else if (draw && room) changeRing([...rings[0], at])
    else if (room) {
      const ring = rings[0]
      let best = 0.18,
        idx = -1
      ring.forEach(([x, y], i) => {
        const b = ring[(i + 1) % ring.length],
          u = b[0] - x,
          v = b[1] - y,
          t = Math.min(1, Math.max(0, ((at[0] - x) * u + (at[1] - y) * v) / (u * u + v * v)))
        const dist = Math.hypot(at[0] - x - t * u, at[1] - y - t * v)
        if (dist < best) {
          best = dist
          idx = i
        }
      })
      if (idx >= 0) {
        changeRing([...ring.slice(0, idx + 1), at, ...ring.slice(idx + 1)])
        setCorner(idx + 1)
      }
    }
  }
  function zoom(factor: number) {
    setView({ ...view, w: Math.max(1, Math.min(1500, view.w * factor)) })
  }
  function download() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(edits, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'drawing-edits.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  async function load(file: File) {
    try {
      if (file.size > 8000000) throw Error('Drawing edits exceed 8 MB.')
      const next = JSON.parse(await file.text())
      if (allow()) commit(next, 'Edits imported')
    } catch {
      setMessage('Choose a valid drawing edits JSON file under 8 MB.')
    }
  }
  const r = view.w / 110
  const compact = view.w > 18
  const visibleCorners: XY[] = []
  function showCorner(p: XY, i: number) {
    if (!compact || i === corner) return true
    if (visibleCorners.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < r * 1.52)) return false
    visibleCorners.push(p)
    return true
  }
  const hasSaved = links ? choices.some((c) => c.id === link?.id) : !!roomEdit(key, id)
  return (
    <div className="dwg-edit">
      <div className="de-tools">
        <select
          aria-label="Drawing floor"
          value={id}
          onChange={(e) => {
            if (allow()) choose(e.target.value)
          }}
        >
          {floors.map((b) => (
            <option key={b.id} value={b.id}>
              {b.buildingCode} · {b.name}
            </option>
          ))}
        </select>
        <div className="de-switch">
          <button
            aria-pressed={!links}
            onClick={() => {
              if (allow()) choose(id, key, null, false)
            }}
          >
            Boundaries
          </button>
          <button
            aria-pressed={links}
            onClick={() => {
              if (allow()) choose(id, key, null, true)
            }}
          >
            Floor links
          </button>
        </div>
        <span className="de-space" />
        <button onClick={() => go(true)} disabled={!history.length}>
          Undo
        </button>
        <button onClick={() => go(false)} disabled={!future.length}>
          Redo
        </button>
        <input
          hidden
          ref={input}
          type="file"
          accept=".json"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void load(file)
            e.target.value = ''
          }}
        />
        <button onClick={() => input.current?.click()}>Import</button>
        <button className="de-primary" disabled={dirty} onClick={download}>
          Export edits
        </button>
      </div>
      <div className="de-canvas">
        <svg
          ref={svg}
          role="img"
          aria-label="Editable drawing"
          viewBox={[view.x - view.w / 2, -view.y - view.w * 0.45, view.w, view.w * 0.9].join(' ')}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={stop}
          onPointerCancel={() => {
            drag.current = null
          }}
          onWheel={(e) => zoom(e.deltaY > 0 ? 1.18 : 0.85)}
        >
          <g fillRule="evenodd">
            {baseline.map((d, i) => (
              <path key={i} d={d} fill="#dceae7" />
            ))}
            {saved
              .filter((o) => links || o.roomKey !== key)
              .map((o) => (
                <path
                  key={o.roomKey}
                  d={outline(o.ringsMetres)}
                  fill="#f8e7bd"
                  stroke="#c39752"
                  strokeWidth={0.012}
                />
              ))}
            {f.stairs.map((a, i) => (
              <path key={i} d={outline(a)} fill="#e2d7f5" />
            ))}
            {f.holes.map((h, i) => (
              <path key={i} d={outline([h])} fill="#f3f4f5" stroke="#d45415" strokeWidth={0.05} />
            ))}
            <path d={source} fill="none" stroke="#385566" strokeWidth={Math.min(0.045, r * 0.11)} />
            {room && !links && (
              <>
                <path d={outline(rings)} stroke="#007d6e" strokeWidth={r * 0.36} fill="#1fb7a64a" />
                <text
                  x={room.anchorMetres[0]}
                  y={-room.anchorMetres[1]}
                  fill="#063f39"
                  textAnchor="middle"
                  paintOrder="stroke"
                  stroke="white"
                  strokeWidth={r * 0.5}
                  fontSize={r * 2.1}
                  className="de-name"
                  fontWeight={700}
                >
                  {room.number}
                </text>
                {rings[0].map(
                  ([x, y], i) =>
                    showCorner([x, y], i) && (
                      <circle
                        key={i}
                        cx={x}
                        cy={-y}
                        r={r * (rings[0].length > 18 ? 0.65 : 1)}
                        data-corner={i}
                        stroke="#006d5f"
                        strokeWidth={r * 0.24}
                        fill={i === corner ? '#efaa2b' : 'white'}
                      />
                    ),
                )}
              </>
            )}
            {links &&
              choices
                .filter((l) => l.id !== link?.id)
                .map((l) => {
                  const [x, y] = (l.start.floorId === id ? l.start : l.end).at
                  return <circle key={l.id} cx={x} cy={-y} r={r} fill={color(l)} />
                })}
            {links && link && current && (
              <g transform={'translate(' + current[0] + ',' + -current[1] + ')'}>
                <circle data-pin="yes" r={r * 2.3} fill={color(link)} stroke="white" strokeWidth={r * 0.42} />
                <path
                  d={`M0 ${-r * 1.4}V${r * 1.4} M${-r * 0.65} ${-r * 0.8}L0 ${-r * 1.45}L${r * 0.65} ${-r * 0.8} M${-r * 0.65} ${r * 0.8}L0 ${r * 1.45}L${r * 0.65} ${r * 0.8}`}
                  fill="none"
                  stroke="white"
                  strokeWidth={r * 0.31}
                  pointerEvents="none"
                />
              </g>
            )}
          </g>
        </svg>
        <div className="de-zoom">
          <button
            onClick={() =>
              setView(
                fit(
                  [
                    [f.bounds[0], f.bounds[1]],
                    [f.bounds[2], f.bounds[3]],
                  ],
                  8,
                ),
              )
            }
          >
            Floor
          </button>
          <button
            onClick={() =>
              setView(
                links && current
                  ? around(current, 14)
                  : !links && rings[0].length
                    ? fit(rings[0], 10)
                    : around(room?.anchorMetres ?? [0, 0], 14),
              )
            }
          >
            Focus
          </button>
          <button aria-label="Zoom out" onClick={() => zoom(1.4)}>
            −
          </button>
          <button aria-label="Zoom in" onClick={() => zoom(0.7)}>
            +
          </button>
        </div>
      </div>
      <aside>
        {!links ? (
          <>
            <h2>Room boundaries</h2>
            <p>
              {count(id) - pending} of {count(id)} point labels outlined · {rooms.length - count(id)} shared labels
            </p>
            <label>
              Label
              <select
                aria-label="Boundary label"
                value={key ?? ''}
                onChange={(e) => {
                  if (allow()) choose(id, e.target.value)
                }}
              >
                {rooms.map((r) => (
                  <option key={r.roomKey} value={r.roomKey}>
                    {roomEdit(r.roomKey, id) ? '✓ ' : ''}
                    {r.number} · {r.name || 'No drawing name'}
                    {r.ringsMetres.length ? ' · shared' : ''}
                  </option>
                ))}
              </select>
            </label>
            {room && (
              <>
                <strong>
                  {ringArea(rings[0])
                    ? (ringArea(rings[0]) - rings.slice(1).reduce((n, r) => n + ringArea(r), 0)).toFixed(1) +
                      ' m² · '
                    : ''}
                  {rings[0].length} corners
                </strong>
                <p>
                  {draw
                    ? 'Tap the plan to place successive corners. Apply to close the outline.'
                    : 'Drag a corner, or tap an edge to add a corner. Drag empty space to pan.'}
                </p>
                <div className="de-row">
                  <button
                    onClick={() => {
                      setDraw(true)
                      setCorner(-1)
                      changeRing([])
                    }}
                  >
                    Redraw
                  </button>
                  <button
                    disabled={!rings[0].length}
                    onClick={() => {
                      changeRing(rings[0].filter((_, i) => i !== (corner < 0 ? rings[0].length - 1 : corner)))
                      setCorner(-1)
                    }}
                  >
                    Remove {corner < 0 ? 'last' : 'corner'}
                  </button>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <h2>Stairs &amp; elevators</h2>
            <p>
              {choices.length} connections on {f.name} · assumed stops
            </p>
            <label>
              Connection
              <select
                aria-label="Floor connection"
                value={link?.id ?? ''}
                onChange={(e) => {
                  if (allow())
                    choose(
                      id,
                      key,
                      choices.find((c) => c.id === e.target.value),
                    )
                }}
              >
                {!hasSaved && <option value={link?.id ?? ''}>New connection</option>}
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title} → {getFloor(other(c).floorId).name}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={addLink} disabled={!targets.length}>
              + Add link
            </button>
            {link && (
              <>
                <label>
                  Type
                  <select
                    value={link.kind}
                    onChange={(e) => changeLink({ kind: e.target.value as CadConnection['kind'] })}
                  >
                    <option value="stairs">Stairs</option>
                    <option value="elevator">Elevator</option>
                  </select>
                </label>
                <label>
                  Name
                  <input
                    value={link.title}
                    maxLength={120}
                    onChange={(e) => changeLink({ title: e.target.value })}
                  />
                </label>
                <label>
                  Other stop
                  <select
                    value={other(link).floorId}
                    onChange={(e) =>
                      changeLink({
                        [end === 'start' ? 'end' : 'start']: {
                          floorId: e.target.value,
                          at: matching(e.target.value, link[end].at),
                        },
                      })
                    }
                  >
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button onClick={switchEnd}>Go to {getFloor(other(link).floorId).name}</button>
                <p>Drag the marker or tap to place this stop. Check both ends before applying.</p>
              </>
            )}
          </>
        )}
        {(links ? !!link : !!room) && (
          <>
            <label className="de-snap">
              <input type="checkbox" checked={snap} onChange={(e) => setSnap(e.target.checked)} /> Snap to drawing
              vertices
            </label>
            <label>
              Assumption
              <textarea
                rows={3}
                maxLength={600}
                value={links ? link!.reason : note}
                onChange={(e) => {
                  if (links) changeLink({ reason: e.target.value })
                  else {
                    setNote(e.target.value)
                    setDirty(true)
                  }
                }}
              />
            </label>
            <div className="de-row">
              <button className="de-primary" disabled={!dirty} onClick={() => save()}>
                Apply
              </button>
              <button
                disabled={!dirty}
                onClick={() =>
                  choose(
                    id,
                    key,
                    choices.find((c) => c.id === link?.id),
                  )
                }
              >
                Cancel
              </button>
              {hasSaved && <button onClick={() => save(true)}>Remove</button>}
            </div>
          </>
        )}
        <p role="status">
          {message ||
            (dirty
              ? 'Unapplied changes'
              : edits.outlines.length + ' assumed outlines · ' + edits.connections.length + ' links')}
        </p>
        <p className="de-hint">
          Drawing preview only. Heights, access and elevator service are unverified. Edits leave original drawings
          and walking directions unchanged.
        </p>
      </aside>
    </div>
  )
}
