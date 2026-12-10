"""Independent per-element world bounds from a GLB.

usage: glb_elements.py MODE GLB OUT.json [extra]
MODE autodesk : extra = SVF zip; node extras.autodeskDbId -> SVF property ElementId
MODE idmap    : extra = JSON {node_index: element_id} (e.g. from WASM entity mapping)
MODE wasm     : extra = wasm-entity-source-ids.json; node extras.entityIndex -> source id
MODE features : Reviter GLB; per-vertex _FEATURE_ID_0 -> primitive extras.revitElementIds (EXT_mesh_features)
Output: {element_id: {min,max,triangles,nodes}} in composed world frame (metres for both).
"""
import gzip, json, struct, sys, zipfile
import numpy as np

mode, glb_path, out_path = sys.argv[1:4]
extra = sys.argv[4] if len(sys.argv) > 4 else None

raw = open(glb_path, 'rb').read()
magic, ver, length = struct.unpack_from('<4sII', raw)
assert magic == b'glTF' and ver == 2 and length == len(raw)
at = 12; doc = None; binbuf = None
while at < len(raw):
    n, t = struct.unpack_from('<II', raw, at); at += 8
    if t == 0x4E4F534A: doc = json.loads(raw[at:at + n])
    elif t == 0x004E4942: binbuf = raw[at:at + n]
    at += n

CT = {5120: 'i1', 5121: 'u1', 5122: '<i2', 5123: '<u2', 5125: '<u4', 5126: '<f4'}
DIM = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
def acc(i):
    a = doc['accessors'][i]; bv = doc['bufferViews'][a['bufferView']]
    dt = np.dtype(CT[a['componentType']]); d = DIM[a['type']]
    off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    stride = bv.get('byteStride', dt.itemsize * d)
    return np.ndarray((a['count'], d), dtype=dt, buffer=binbuf, offset=off, strides=(stride, dt.itemsize))

def local(nd):
    if 'matrix' in nd: return np.array(nd['matrix'], float).reshape(4, 4, order='F')
    m = np.eye(4); x, y, z, w = nd.get('rotation', [0, 0, 0, 1])
    r = np.array([[1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w)],
                  [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w)],
                  [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y)]])
    m[:3, :3] = r @ np.diag(nd.get('scale', [1, 1, 1])); m[:3, 3] = nd.get('translation', [0, 0, 0])
    return m

idof = {}
if mode == 'autodesk':
    z = zipfile.ZipFile(extra)
    g = lambda s: json.loads(gzip.decompress(z.read(next(n for n in z.namelist() if n.endswith(s)))))
    attrs, offs, avs, vals = g('objects_attrs.json.gz'), g('objects_offs.json.gz'), g('objects_avs.json.gz'), g('objects_vals.json.gz')
    eattr = {i for i, a in enumerate(attrs) if isinstance(a, list) and a[0] == 'ElementId'}
    def dbid_eid(db):
        s = offs[db] * 2; e = offs[db + 1] * 2 if db + 1 < len(offs) else len(avs)
        for k in range(s, e, 2):
            if avs[k] in eattr: return str(vals[avs[k + 1]])
        return None
elif mode == 'idmap':
    m = json.load(open(extra)); idof = {int(k): str(v) for k, v in m.items() if v is not None}
elif mode == 'wasm':
    ents = {r['entity_index']: r['source_element_id'] for r in json.load(open(extra))}

nodes = doc['nodes']; scene = doc['scenes'][doc.get('scene', 0)]
el = {}; stats = {'meshNodes': 0, 'unmapped': 0, 'triangles': 0}
def walk(i, parent):
    nd = nodes[i]; w = parent @ local(nd)
    if 'mesh' in nd:
        stats['meshNodes'] += 1; ex = nd.get('extras', {}) or {}
        if mode == 'features': eid = None
        elif mode == 'autodesk': eid = dbid_eid(ex['autodeskDbId']) if 'autodeskDbId' in ex else None
        elif mode == 'idmap': eid = idof.get(i)
        else:
            sid = ents.get(ex.get('entityIndex')); eid = str(sid) if sid is not None else None
        if mode != 'features' and (eid is None or eid in ('', 'None')): stats['unmapped'] += 1
        for p in doc['meshes'][nd['mesh']]['primitives']:
            if p.get('mode', 4) != 4: continue
            v = acc(p['attributes']['POSITION']).astype(float)
            idx = acc(p['indices']).reshape(-1) if 'indices' in p else np.arange(len(v))
            stats['triangles'] += len(idx) // 3
            if not len(idx): continue
            if mode == 'features':
                if '_FEATURE_ID_0' not in p['attributes']:
                    stats['unmapped'] += 1; continue
                fid = acc(p['attributes']['_FEATURE_ID_0']).reshape(-1).astype(np.int64)
                table = p['extras']['revitElementIds']
                used = np.unique(idx); wv = v[used] @ w[:3, :3].T + w[:3, 3]
                for f in np.unique(fid[used]):
                    if f >= len(table): continue
                    pts = wv[fid[used] == f]; key = str(table[f])
                    e = el.setdefault(key, {'min': [np.inf]*3, 'max': [-np.inf]*3, 'triangles': 0, 'nodes': []})
                    e['min'] = np.minimum(e['min'], pts.min(0)).tolist(); e['max'] = np.maximum(e['max'], pts.max(0)).tolist()
                    e['triangles'] += int((fid[idx[0::3]] == f).sum())
                continue
            vv = v[np.unique(idx)]; vv = vv[np.isfinite(vv).all(1)]
            if not len(vv): continue
            vv = vv @ w[:3, :3].T + w[:3, 3]
            if eid is None or eid in ('', 'None'): continue
            e = el.setdefault(eid, {'min': [np.inf]*3, 'max': [-np.inf]*3, 'triangles': 0, 'nodes': []})
            e['min'] = np.minimum(e['min'], vv.min(0)).tolist(); e['max'] = np.maximum(e['max'], vv.max(0)).tolist()
            e['triangles'] += len(idx) // 3
        if eid: el.get(eid, {}).setdefault('nodes', []).append(i) if eid in el else None
    for c in nd.get('children', []): walk(c, w)
for r in scene['nodes']: walk(r, np.eye(4))
stats['elementIds'] = len(el)
json.dump({'stats': stats, 'elements': el}, open(out_path, 'w'))
print(json.dumps(stats))
