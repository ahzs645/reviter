# From an attributed DWG to a local floor review

Use this workflow for a DWG with named paper layouts, model-space floor plans
and room blocks with number and name attributes. Keep the working directory
outside the checkout and any web root. The analysis archive includes the
**entire original drawing**, even if only one floor was selected.

Install the locked Node dependencies and the Python dependencies listed in
`tools/dwg-analysis/requirements.txt` in a virtual environment. Use Node 22.13
or newer. Start by inspecting the drawing in Reviter and listing its layouts.

```sh
npm run --silent cad:import -- --dwg "$DWG" --list
```

Make a private recipe with the listed source hash, exact layout names,
attribute tags, linework layers and a scale justified by dimensions or
survey controls. Unspecified INSUNITS alone cannot establish the scale.
Count number tags on each panel independently. This synthetic example
uses a single building with two panels on one sheet.

```json
{
  "version": 1,
  "sourceSha256": "replace with the listed SHA256",
  "metresPerUnit": 0.001,
  "unitBasis": "A 5 m dimension measures 5000 drawing units.",
  "layers": ["Walls", "Doors"],
  "numberTag": "ROOMNUM",
  "nameTag": "ROOMUSE",
  "buildings": [{
    "code": "A",
    "name": "Example",
    "floors": [
      {"sheet": "Plans", "ordinal": 1, "name": "Ground", "expectedRooms": 5,
       "windows": [[0, 0, 20000, 10000]]},
      {"sheet": "Plans", "ordinal": 2, "name": "Upper", "expectedRooms": 3,
       "windows": [[22000, 0, 42000, 10000]], "splitLeafJambs": true}
    ]
  }]
}
```

- Omit `windows` for a whole layout. Each window uses drawing coordinates
  `[minX,minY,maxX,maxY]`. Multiple windows select separate panels in their
  sheet positions. Use the blank margins between panels. The importer
  checks label anchors, polyline vertices and arc centres. Inspect curves
  and check panel edges visually. Layouts with overlapping viewports need
  separate review.
- Use `excludeTypesByLayer` only for inspected annotations, for example
  `{"Scale":["LINE"]}`. The original DWG remains byte-for-byte intact.
  The staged DXF is a subset. It includes sampled curves for transformed
  blocks, splines and bulged polylines. The handle map and the recipe are
  in `stage/conversion.json`.
- `splitLeafJambs` adds a collinear vertex to a line extending past a swing
  hinge when another stroke ends at that hinge. This allows the door
  recognizer to evaluate the radial portion of a longer stroke. Review
  the comparison separately from any access decision.
- The lowest ordinal is the local reference. An optional `controls` array
  on another level lists at least three distributed pairs. Each pair
  uses the source and reference DWG LINE handles and endpoint indices,
  for example `[["4A", 0], ["B1", 1]]`. Choose corresponding points on
  shared structural features. The normal Reviter rigid fit checks them.
  Alternatively use the [floor control procedure](dwg-floor-analysis.md)
  after initial analysis.

Run each stage into a fresh path. Set DWG, WORK and PYTHON to absolute paths.

```sh
npm run cad:import -- --dwg "$DWG" --recipe "$WORK/recipe.json" \
  --python "$PYTHON" --out "$WORK/intake"
npm run cad:analyze -- --intake "$WORK/intake" --controls "$WORK/intake/controls.json" \
  --python "$PYTHON" --out "$WORK/analysis"
npm run cad:paths -- --package "$WORK/analysis" --interpret-building all \
  --python "$PYTHON" --out "$WORK/review"
npm run cad:preview -- --archive "$WORK/review/UNBC.cad-geometry.zip" \
  --out "$WORK/campus-interiors.json" --inventory "$WORK/rooms.csv"
```

The archive name is the existing analyzer convention. Open it with Reviter's
**Open model, DWG or project ZIP**. In **Floor plans**, compare actual strokes,
labels, shared areas, thresholds and path gaps. In **3D building**, select a
building and compare its levels. Floor spacing and wall heights are illustrative.
The archive keeps native graph edges empty. Access, ground contact, landing
heights and public routing require their own checks.

Use the optional private inventory to review one row per room tag. Start with
point-only labels, then shared cells. Check the source handle, proposed
thresholds, alignment, use and physical access before approving a change.

The optional preview command reuses the validated Reviter meshes and emits
millimetre-rounded Y-up positions for GeoToolkit. This private file includes
room data. It omits the original DWG and path graph. To display a reviewed
sketch, supply `--notes FILE` with the exact `geometrySha256` from
`floor-analysis.json` and a `traces` array. Each entry has a `floorId`,
`label` and `pointsMetres` in the floor's local XY frame before the additional
registration. Check the sketch against original strokes, openings and access
rules. It never becomes a route. Recheck notes and reviewed surfaces if the
geometry changes. A source hash alone does not preserve floor alignment.

## Edit inferred outlines and floor connections

Open the checked CAD ZIP in Reviter and choose **Edit boundaries**. The editor
starts on the floor with the most point labels. The editable list includes
point labels and shared areas. Select a label, tap corners around the inside
face of its boundary, enter a short reason and choose **Apply**. Drag a
corner to move it, tap an edge to add one, or select a corner and use
**Remove corner**. Zoom in for closely spaced vertices. **Snap to drawing
vertices** can be switched off at an open edge. **Redraw** keeps the
interior holes. **Cancel** abandons the current draft. **Undo** and **Redo**
move between applied edits for this session.

In **Floor links**, choose a stair or elevator, or select **Add link**.
Set the other level and place the marker at the corresponding symbol.
**Go to** switches ends so you can check both before applying. Switching
floors from the main selector instead begins a different review. Each link
has two explicit stops in the same building. A link spanning several levels
does not add a stop on an intermediate drawing. No links grant access or
certify step-free travel.

**3D building** shows applied edits. Toggle **Show drawing edits** for the
original comparison. Amber indicates inferred regions, purple marks stairs
and blue marks elevators. The **Floor plans** tab retains the original
analysis and path comparisons. When a stair shares the surface of a lobby
or foyer, its drawing overlay leaves the underlying region intact.

Use **Export edits** to keep a private JSON file before closing the editor.
**Import** replaces the working set after validating it against the same
source, geometry, registration and drawing paths. The editor checks for
crossings, other room labels, edited area overlap and protected openings.
These checks do not establish wall construction, floor support, door
placement or physical continuity.

~~~sh
npm run cad:editor -- --archive "$ARCHIVE" --out "$WORK/editor.html"
npm run cad:preview -- --archive "$ARCHIVE" --edits "$WORK/drawing-edits.json" \
  --out "$WORK/edited-interiors.json" --inventory "$WORK/edited-rooms.csv"
~~~

The first command builds a private standalone editor and 3D view. Supply
the same optional --edits argument to open a saved revision directly.
Both commands also accept a checksummed drawing-edits.json at the archive
root. A supplied file replaces those embedded edits in the output. Use
fresh output names. Keep any check-in sketches via the existing --notes
flag on cad:preview. The original DWG, graph, surveyed evidence and
reference geometry stay unchanged. Keep the generated HTML private.
