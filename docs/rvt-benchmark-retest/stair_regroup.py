"""For reference stair IDs Reviter does not display, look for Reviter-displayed
stair parts (Runs/Landings/Stringers/Supports/Railings) inside the reference box.
Frames are aligned by the median offset of matched element box minima."""
import json, sys, numpy as np
refboxes, report, compare = sys.argv[1:4]
ref = json.load(open(refboxes)); rep = json.load(open(report)); c = json.load(open(compare))
els = {str(e['elementId']): e for e in rep['elementManifest']['elements']}
def rbox(e):  # Reviter feet Z-up -> metres glTF Y-up (x, z, -y)
    b = e['geometry'].get('boundsFeet')
    if not b: return None
    lo = np.array([b['min']['x'], b['min']['z'], -b['max']['y']]) * 0.3048
    hi = np.array([b['max']['x'], b['max']['z'], -b['min']['y']]) * 0.3048
    return lo, hi
offs = []
for k, e in els.items():
    if e['displayed'] and k in ref and e['category'] and e['category']['name'] in ('Walls', 'Floors', 'Columns'):
        r = rbox(e)
        if r: offs.append(np.array(ref[k][0]) - r[0])
off = np.median(offs, 0); spread = np.median(np.abs(np.array(offs) - off), 0)
print('frame offset m', off.round(3), 'median abs deviation', spread.round(4), 'from', len(offs))
parts = [(k, e['category']['name'], rbox(e)) for k, e in els.items() if e['displayed'] and e['category'] and any(w in e['category']['name'] for w in ('Runs', 'Landings', 'Stringer', 'Supports', 'Railing'))]
found = 0
for m in c['missingIds']:
    lo, hi = np.array(ref[m][0]) - 0.1, np.array(ref[m][1]) + 0.1
    inside = [(k, n) for k, n, r in parts if r and np.all(r[0] + off >= lo) and np.all(r[1] + off <= hi)]
    kinds = sorted({n for _, n in inside})
    found += bool(inside)
    print(m, 'in-manifest' if m in els else 'absent', 'size', (np.array(ref[m][1]) - ref[m][0]).round(2), '->', len(inside), kinds)
print(f'{found}/{len(c["missingIds"])} missing stair IDs have Reviter-drawn stair parts inside their reference box')
