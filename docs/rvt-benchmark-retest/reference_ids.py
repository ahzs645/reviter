"""Independent re-implementation of the reference-ID extraction and Reviter comparison.

reference: Autodesk GLB nodes carry extras.autodeskDbId; the paired SVF zip's
property database maps dbId -> Revit ElementId. A reference ID is "visible"
when at least one triangle is drawn for it. Extents are in the GLB's own frame
(nominal metres, Y up).

Usage: python -I reference_ids.py MODEL AUTODESK_GLB SVF_ZIP REVITER_REPORT REVITER_GLB OUT_JSON
"""
import gzip, json, struct, sys, zipfile, collections
import numpy as np


def read_glb(path):
    raw = open(path, 'rb').read()
    magic, ver, length = struct.unpack_from('<4sII', raw)
    assert magic == b'glTF' and ver == 2 and length == len(raw), 'bad GLB header'
    at, doc, binary = 12, None, None
    while at < len(raw):
        n, t = struct.unpack_from('<II', raw, at); at += 8
        chunk = memoryview(raw)[at:at + n]; at += n
        if t == 0x4E4F534A: doc = json.loads(bytes(chunk))
        elif t == 0x004E4942: binary = chunk
    return doc, binary


DT = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}
DIM = {'SCALAR': 1, 'VEC3': 3}


def accessor(doc, binary, i):
    a = doc['accessors'][i]; v = doc['bufferViews'][a['bufferView']]
    dt = np.dtype(DT[a['componentType']]); dim = DIM[a['type']]
    off = v.get('byteOffset', 0) + a.get('byteOffset', 0)
    stride = v.get('byteStride', dt.itemsize * dim)
    return np.ndarray((a['count'], dim), dtype=dt, buffer=binary, offset=off, strides=(stride, dt.itemsize))


def node_matrix(n):
    if 'matrix' in n:
        return np.array(n['matrix'], float).reshape((4, 4), order='F')
    m = np.eye(4); x, y, z, w = n.get('rotation', [0, 0, 0, 1])
    r = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                  [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                  [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
    m[:3, :3] = r @ np.diag(n.get('scale', [1, 1, 1])); m[:3, 3] = n.get('translation', [0, 0, 0])
    return m


def svf_element_ids(svf_zip):
    with zipfile.ZipFile(svf_zip) as z:
        def get(suffix):
            name = next(n for n in z.namelist() if n.endswith(suffix))
            return json.loads(gzip.decompress(z.read(name)))
        attrs, offs, avs, vals = (get(f'objects_{x}.json.gz') for x in ('attrs', 'offs', 'avs', 'vals'))
    want = {i for i, a in enumerate(attrs) if isinstance(a, list) and a and a[0] == 'ElementId'}
    cat = {i for i, a in enumerate(attrs) if isinstance(a, list) and a and a[0] == 'Category'}
    out = {}
    for dbid in range(1, len(offs)):
        start = offs[dbid] * 2; stop = offs[dbid + 1] * 2 if dbid + 1 < len(offs) else len(avs)
        eid = c = None
        for k in range(start, stop, 2):
            if avs[k] in want: eid = str(vals[avs[k + 1]])
            elif avs[k] in cat: c = vals[avs[k + 1]]
        if eid and eid.isdigit():
            out[dbid] = (eid, c)
    return out


def reference(glb, svf):
    doc, binary = read_glb(glb)
    props = svf_element_ids(svf)
    nodes = doc['nodes']; roots = doc['scenes'][doc.get('scene', 0)]['nodes']
    els = {}

    def walk(i, parent):
        n = nodes[i]; world = parent @ node_matrix(n)
        if 'mesh' in n:
            hit = props.get(n.get('extras', {}).get('autodeskDbId'))
            for p in doc['meshes'][n['mesh']]['primitives']:
                if p.get('mode', 4) != 4 or hit is None: continue
                idx = accessor(doc, binary, p['indices']).reshape(-1) if 'indices' in p else None
                pos = accessor(doc, binary, p['attributes']['POSITION']).astype(float)
                if idx is not None:
                    if len(idx) < 3: continue
                    pos = pos[np.unique(idx)]
                pos = pos @ world[:3, :3].T + world[:3, 3]
                e = els.setdefault(hit[0], {'category': hit[1], 'min': pos.min(0), 'max': pos.max(0)})
                e['min'] = np.minimum(e['min'], pos.min(0)); e['max'] = np.maximum(e['max'], pos.max(0))
        for c in n.get('children', []): walk(c, world)

    for r in roots: walk(r, np.eye(4))
    return els


def reviter_glb_facts(path):
    doc, _ = read_glb(path)
    root = [n for n in doc['nodes'] if 'children' in n]
    mesh_nodes = [n for n in doc['nodes'] if 'mesh' in n]
    keys = collections.Counter(k for n in mesh_nodes for k in n.get('extras', {}))
    prim_keys = collections.Counter(k for m in doc['meshes'] for p in m['primitives'] for k in p.get('extras', {}))
    attrs = collections.Counter(k for m in doc['meshes'] for p in m['primitives'] for k in p['attributes'])
    lo = np.min([doc['accessors'][m['primitives'][0]['attributes']['POSITION']]['min'] for m in doc['meshes']], 0)
    hi = np.max([doc['accessors'][m['primitives'][0]['attributes']['POSITION']]['max'] for m in doc['meshes']], 0)
    return {
        'meshNodes': len(mesh_nodes), 'rootTransforms': [{k: v for k, v in n.items() if k != 'children'} for n in root],
        'nodeExtrasKeys': dict(keys), 'primitiveExtrasKeys': dict(prim_keys), 'primitiveAttributes': dict(attrs),
        'docExtrasKeys': sorted(doc.get('extras', {})), 'localExtentRaw': (hi - lo).tolist(),
    }


def main():
    model, aglb, svf, report, rglb, out = sys.argv[1:7]
    ref = reference(aglb, svf)
    json.dump({k: (v['max'] - v['min']).tolist() for k, v in ref.items()}, open(out.replace('.json', '-refdims.json'), 'w'))
    json.dump({k: [v['min'].tolist(), v['max'].tolist(), v['category']] for k, v in ref.items()}, open(out.replace('.json', '-refboxes.json'), 'w'))
    rep = json.load(open(report))
    els = rep['elementManifest']['elements']
    displayed = {str(e['elementId']): e for e in els if e.get('displayed')}
    shared = sorted(set(ref) & set(displayed), key=int)
    missing = sorted(set(ref) - set(displayed), key=int)
    # bounds comparison: Reviter boundsFeet (Z up) -> metres, axes mapped to glTF Y up: (x, z, -y)
    within = 0; compared = 0; worst = []
    for eid in shared:
        b = displayed[eid]['geometry'].get('boundsFeet')
        if not b: continue
        dims_r = np.array([b['max']['x'] - b['min']['x'], b['max']['z'] - b['min']['z'], b['max']['y'] - b['min']['y']]) * 0.3048
        dims_a = ref[eid]['max'] - ref[eid]['min']
        d = np.abs(dims_r - dims_a).max(); compared += 1
        if d <= 0.05: within += 1
        else: worst.append((float(d), eid, ref[eid]['category']))
    ref_ext = np.max([e['max'] for e in ref.values()], 0) - np.min([e['min'] for e in ref.values()], 0)
    result = {
        'model': model,
        'referenceVisibleIds': len(ref),
        'reviterDisplayedIds': len(displayed),
        'directShared': len(shared),
        'missing': len(missing),
        'missingByCategory': dict(collections.Counter(ref[m]['category'] for m in missing)),
        'missingIds': missing[:200],
        'bboxCompared': compared,
        'bboxAllDimsWithin5cm': within,
        'bboxWorst': sorted(worst, reverse=True)[:15],
        'referenceSceneExtentMetres': ref_ext.tolist(),
        'reviterGlb': reviter_glb_facts(rglb),
    }
    raw = result['reviterGlb']['localExtentRaw']
    result['unitCheck'] = {
        'reviterRawExtentSorted': sorted(raw), 'referenceExtentSorted': sorted(ref_ext.tolist()),
        'ratioOfLargestExtents': max(raw) / max(ref_ext),
        'note': 'ratio ~3.28 means the Reviter GLB is in feet while the Autodesk GLB is in metres',
    }
    json.dump(result, open(out, 'w'), indent=1, default=float)
    print(json.dumps({k: v for k, v in result.items() if k not in ('missingIds', 'reviterGlb')}, default=float)[:1500])
    print(json.dumps(result['reviterGlb'], default=float)[:800])


main()
