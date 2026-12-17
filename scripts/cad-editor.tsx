import { useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { gunzipSync, strFromU8 } from 'fflate'
import { DwgBuildingModel } from '../app/studio/DwgBuildingModel.tsx'
import { DwgBoundaryEditor } from '../app/studio/DwgBoundaryEditor.tsx'
import {
  withCadEdits,
  validateCadEdits,
  type CadEditContext,
  type CadEdits,
} from '../lib/reviter/dwg-review-edits.ts'
import type { CadBuildingScene } from '../lib/reviter/dwg-building-scene.ts'

const packed = document.getElementById('packet')!
const bytes = Uint8Array.from(atob(packed.textContent!), (c) => c.charCodeAt(0))
packed.remove()
const data: { base: CadBuildingScene[]; context: CadEditContext; edits: CadEdits } = JSON.parse(
  strFromU8(gunzipSync(bytes)),
  (_, v) => {
    if (v?.type === 'cad-f32' && typeof v.bytes === 'string')
      return new Float32Array(Uint8Array.from(atob(v.bytes), (c) => c.charCodeAt(0)).buffer)
    return v
  },
)
validateCadEdits(data.edits, data.context)
function Editor() {
  const [edits, change] = useState(data.edits)
  const [preview, setPreview] = useState(false)
  const [building, setBuilding] = useState<string>()
  const scenes = useMemo(() => withCadEdits(data.base, data.context, edits), [edits])
  return (
    <>
      <header>
        <strong>
          Reviter <span>Private drawing review</span>
        </strong>
        <button aria-pressed={!preview} onClick={() => setPreview(false)}>
          Edit boundaries
        </button>
        <button aria-pressed={preview} onClick={() => setPreview(true)}>
          3D building
        </button>
      </header>
      <div style={{ display: preview ? 'none' : 'contents' }}>
        <DwgBoundaryEditor context={data.context} edits={edits} onChange={change} onBuilding={setBuilding} />
      </div>
      {preview && <DwgBuildingModel buildings={scenes} initialBuildingCode={building} />}
    </>
  )
}
createRoot(document.getElementById('app')!).render(<Editor />)
