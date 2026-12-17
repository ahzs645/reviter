import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  emptyCadEdits,
  validateCadEdits,
  type CadEditContext,
  type EditFloor,
  type CadConnection,
  type CadOutline,
} from '../lib/reviter/dwg-review-edits.ts'
const floor: EditFloor = {
  id: 'a',
  name: 'Lobby',
  buildingCode: 'A',
  transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
  lines: [],
  stairs: [],
  bounds: [0, 0, 30, 30],
  holes: [
    [
      [6, 6],
      [7, 6],
      [7, 7],
      [6, 7],
    ],
  ],
  rooms: [
    { roomKey: 'a1', number: '01', name: 'Vestibule', anchorMetres: [3, 3], sharedRoomKeys: [], ringsMetres: [] },
    { roomKey: 'a2', number: '02', name: 'Office', anchorMetres: [12, 12], sharedRoomKeys: [], ringsMetres: [] },
  ],
}
const context: CadEditContext = {
  binding: { sourceSha256: 'src', geometrySha256: 'geo', analysisSha256: 'reg', pathsSha256: 'paths' },
  floors: [floor, { ...floor, id: 'b' }, { ...floor, id: 'c', buildingCode: 'C' }],
}
const outline: CadOutline = {
  floorId: 'a',
  roomKey: 'a1',
  ringsMetres: [
    [
      [1, 1],
      [5, 1],
      [5, 5],
      [1, 5],
    ],
  ],
  reason: 'Lobby west return',
}
const link: CadConnection = {
  id: 'lift',
  title: 'Lift',
  kind: 'elevator',
  start: { floorId: 'a', at: [3, 2] },
  end: { floorId: 'b', at: [3, 2] },
  reason: 'Matching lift symbols',
}
const v = { ...emptyCadEdits(context), outlines: [outline], connections: [link] }
test('portable edits preserve the original drawing, reject mismatched registration and deny routing authority', () => {
  const snapshot = structuredClone(context)
  assert.deepEqual(validateCadEdits(JSON.parse(JSON.stringify(v)), context), v)
  assert.deepEqual(snapshot, context)
  for (const k of Object.keys(context.binding))
    assert.throws(() => validateCadEdits({ ...v, [k]: 'stale' }, context))
  assert.throws(() => validateCadEdits({ ...v, routingEligible: true as false }, context))
  assert.throws(() => validateCadEdits({ ...v, outlines: [outline, outline] }, context), /Duplicate/)
})
test('exclude openings, crossing edges, foreign labels and duplicate areas', () => {
  const check = (ringsMetres: CadOutline['ringsMetres']) =>
    validateCadEdits({ ...v, outlines: [{ ...outline, ringsMetres }] }, context)
  assert.throws(() => check([[]]), /three/)
  assert.throws(
    () =>
      check([
        [
          [1, 1],
          [5, 5],
          [1, 5],
          [5, 1],
        ],
      ]),
    /crossing/,
  )
  assert.throws(
    () =>
      check([
        [
          [1, 1],
          [8, 1],
          [8, 8],
          [1, 8],
        ],
      ]),
    /opening/,
  )
  assert.throws(
    () =>
      check([
        [
          [1, 1],
          [14, 1],
          [14, 14],
          [1, 14],
        ],
      ]),
    /other labels/,
  )
  assert.throws(
    () =>
      check([
        [
          [1, 1],
          [5, 1],
          [5, 5],
          [1, 5],
        ],
        [
          [2, 2],
          [4, 2],
          [4, 4],
          [2, 4],
        ],
      ]),
    /contain/,
  )
  assert.throws(
    () =>
      check([
        [
          [1, 1],
          [1, 1],
          [4, 2],
        ],
      ]),
    /duplicate/,
  )
  assert.throws(
    () =>
      check([
        [
          [1, 1],
          [NaN, 1],
          [6, 1],
        ],
      ]),
    /inside/,
  )
  assert.throws(
    () =>
      validateCadEdits(
        {
          ...v,
          outlines: [
            outline,
            {
              ...outline,
              roomKey: 'a2',
              ringsMetres: [
                [
                  [4, 2],
                  [15, 2],
                  [15, 14],
                  [10, 14],
                  [10, 4],
                  [4, 4],
                ],
              ],
            },
          ],
        },
        context,
      ),
    /overlaps/,
  )
})
test('connections use matched drawing levels, aligned positions and distinct IDs', () => {
  const check = (end: CadConnection['end']) => validateCadEdits({ ...v, connections: [{ ...link, end }] }, context)
  assert.throws(() => check({ floorId: 'b', at: [10, 9] }), /too far/)
  assert.throws(() => check({ floorId: 'b', at: [6.5, 6.5] }), /opening/)
  assert.throws(() => check({ floorId: 'a', at: [3, 2] }), /different levels/)
  assert.throws(() => check({ floorId: 'c', at: [3, 2] }), /one building/)
  assert.throws(() => validateCadEdits({ ...v, connections: [link, link] }, context), /unique ID/)
  assert.equal(
    validateCadEdits({ ...v, connections: [{ ...link, kind: 'stairs' }] }, context).connections[0].kind,
    'stairs',
  )
})
