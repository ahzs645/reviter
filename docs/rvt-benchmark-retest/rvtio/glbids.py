"""Independent re-implementation: per-source-ElementId world bounds from a GLB.
usage: glbids.py autodesk|rvtio GLB [SVF_ZIP] OUT.json"""
import json, struct, sys, zipfile, gzip
import numpy as np

def load_glb(p):
    raw = open(p, 'rb').read()
    assert raw[:4] == b'glTF'
    at = 12; doc = binv = None
    while at < len(raw):
        n, t = struct.unpack_from('<II', raw, at); at += 8
        if t == 0x4E4F534A: doc = json.loads(raw[at:at+n])
        elif t == 0x004E4942: binv = memoryview(raw)[at:at+n]
        at += n
    return doc, binv

def svf_ids(zp):
    z = zipfile.ZipFile(zp)
    def g(s):
        n = next(n for n in z.namelist() if n.endswith(s))
        return json.loads(gzip.decompress(z.read(n)))
    attrs, offs, avs, vals = (g(f'objects_{x}.json.gz') for x in ('attrs', 'offs', 'avs', 'vals'))
    eid_attr = [i for i, a in enumerate(attrs) if isinstance(a, list) and a[0] == 'ElementId']
    cat_attr = [i for i, a in enumerate(attrs) if isinstance(a, list) and a[0] == 'Category']
    out = {}
    for db in range(1, len(offs)):
        s = offs[db]*2; e = offs[db+1]*2 if db+1 < len(offs) else len(avs)
        eid = cat = None
        for k in range(s, e, 2):
            if avs[k] in eid_attr: eid = vals[avs[k+1]]
            if avs[k] in cat_attr: cat = vals[avs[k+1]]
        if eid is not None and str(eid).isdigit(): out[db] = (str(eid), cat)
    return out

def mat(n):
    if 'matrix' in n: return np.array(n['matrix'], float).reshape(4, 4, order='F')
    x, y, z, w = n.get('rotation', [0, 0, 0, 1])
    R = np.array([[1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w)], [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w)], [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y)]])
    m = np.eye(4); m[:3, :3] = R @ np.diag(n.get('scale', [1, 1, 1])); m[:3, 3] = n.get('translation', [0, 0, 0]); return m

kind, glb = sys.argv[1], sys.argv[2]
ids = svf_ids(sys.argv[3]) if kind == 'autodesk' else None
outp = sys.argv[-1]
doc, binv = load_glb(glb)
CT = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}; DM = {'SCALAR': 1, 'VEC3': 3}
def acc(i):
    a = doc['accessors'][i]; v = doc['bufferViews'][a['bufferView']]; dt = np.dtype(CT[a['componentType']]); d = DM[a['type']]
    st = v.get('byteStride', dt.itemsize*d)
    return np.ndarray((a['count'], d), dt, binv, v.get('byteOffset', 0)+a.get('byteOffset', 0), (st, dt.itemsize))
nodes = doc['nodes']; roots = doc['scenes'][doc.get('scene', 0)]['nodes']
el = {}
stack = [(r, np.eye(4)) for r in roots]
while stack:
    i, P = stack.pop(); n = nodes[i]; W = P @ mat(n)
    if 'mesh' in n:
        ex = n.get('extras', {}) or {}
        if kind == 'autodesk':
            r = ids.get(ex.get('autodeskDbId')); eid, cat = r if r else (None, None)
        else:
            eid = str(ex['elementId']) if 'elementId' in ex else None; cat = ex.get('category')
        if eid is not None:
            for pr in doc['meshes'][n['mesh']]['primitives']:
                if pr.get('mode', 4) != 4: continue
                v = acc(pr['attributes']['POSITION']).astype(float)
                ix = acc(pr['indices']).reshape(-1) if 'indices' in pr else np.arange(len(v))
                if not len(ix): continue
                vv = v[np.unique(ix)]; vv = vv[np.isfinite(vv).all(1)]
                if not len(vv): continue
                vv = vv @ W[:3, :3].T + W[:3, 3]
                lo, hi = vv.min(0), vv.max(0)
                e = el.setdefault(eid, {'cat': cat, 'min': lo, 'max': hi})
                e['min'] = np.minimum(e['min'], lo); e['max'] = np.maximum(e['max'], hi)
    for c in n.get('children', []): stack.append((c, W))
json.dump({k: {'cat': v['cat'], 'min': list(v['min']), 'max': list(v['max'])} for k, v in el.items()}, open(outp, 'w'))
print(kind, glb.split('/')[-1], 'element ids with triangles:', len(el))
