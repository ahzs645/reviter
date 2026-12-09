"""Accessor-level difference between two GLBs with the same node/accessor layout.
usage: glb_diff.py A.glb B.glb  -> counts of differing accessors and largest position change (file units)."""
import json, struct, sys
import numpy as np
def load(p):
    raw = open(p, 'rb').read(); at = 12; doc = bb = None
    while at < len(raw):
        n, t = struct.unpack_from('<II', raw, at); at += 8
        if t == 0x4E4F534A: doc = json.loads(raw[at:at+n])
        else: bb = raw[at:at+n]
        at += n
    return doc, bb
CT = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}; DIM = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
def acc(doc, bb, i):
    a = doc['accessors'][i]; v = doc['bufferViews'][a['bufferView']]; dt = np.dtype(CT[a['componentType']]); d = DIM[a['type']]
    return np.frombuffer(bb, dt, a['count'] * d, v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, d)
(da, ba), (db, bb_) = load(sys.argv[1]), load(sys.argv[2])
assert len(da['accessors']) == len(db['accessors']) and len(da['nodes']) == len(db['nodes'])
pos = {}
for mi, m in enumerate(da['meshes']):
    for p in m['primitives']: pos[p['attributes']['POSITION']] = mi
diff = []; worst = (0, None)
for i in range(len(da['accessors'])):
    x, y = acc(da, ba, i), acc(db, bb_, i)
    if x.shape != y.shape or not np.array_equal(x, y):
        d = float(np.abs(x.astype(float) - y.astype(float)).max()) if x.shape == y.shape else float('inf')
        diff.append((i, d))
        if i in pos and d > worst[0]: worst = (d, i)
nodes_by_mesh = {}
for ni, n in enumerate(da['nodes']):
    if 'mesh' in n: nodes_by_mesh.setdefault(n['mesh'], []).append((ni, n.get('name')))
posdiff = [(i, d) for i, d in diff if i in pos]
print(json.dumps({'accessors': len(da['accessors']), 'differing': len(diff), 'differing_position_accessors': len(posdiff),
  'position_diff_gt_1mm_m': sum(d * 0.3048 > 1e-3 for _, d in posdiff),
  'largest_position_change_feet': worst[0], 'largest_at_nodes': nodes_by_mesh.get(pos.get(worst[1]), [])[:3],
  'top': [(nodes_by_mesh.get(pos[i], [])[:1], round(d * 0.3048, 4)) for i, d in sorted(posdiff, key=lambda t: -t[1])[:8]]}, default=str))
