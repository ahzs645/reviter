"""Convert selected Reviter model-space primitives into a drawing-only intake."""
import hashlib
import importlib.util
import json
import math
import re
import sys
from pathlib import Path
from shapely import Point, STRtree

import ezdxf
import numpy as np

spec = importlib.util.spec_from_file_location("intake", Path(__file__).with_name("build-building-intake.py"))
intake = importlib.util.module_from_spec(spec)
spec.loader.exec_module(intake)


def write(path, obj):
    path.write_text(json.dumps(obj, allow_nan=False, separators=(',', ':')), encoding='utf-8')


def add_geometry(space, row):
    attrs = dict(layer=row['layer'])
    kind = row['type']
    if kind == 'ARC':
        return space.add_arc(row['centre'], row['radius'], math.degrees(row['startAngle']),
                             math.degrees(row['endAngle']), dxfattribs=attrs)
    if kind == 'CIRCLE':
        return space.add_circle(row['centre'], row['radius'], dxfattribs=attrs)
    if 'ellipse' in row:
        e = row['ellipse']
        return space.add_ellipse(e['center'], e['major'], e['ratio'], e['start'], e['end'], dxfattribs=attrs)
    if kind == 'LINE':
        return space.add_line(*row['points'], dxfattribs=attrs)
    if kind in ('LWPOLYLINE', 'POLYLINE', 'POLYLINE2D', 'POLYLINE3D', 'SOLID', 'SPLINE', 'ELLIPSE'):
        # Reviter already sampled bulges and transformed block curves.
        return space.add_lwpolyline(row['points'], close=row.get('closed', False), dxfattribs=attrs)
    return None


def split_jambs(rows, layers, scale):
    """Add a collinear vertex where a radial LINE extends across a wall cap.
    Require an independent finite endpoint on the source line at the hinge.
    Never move a point, bridge a gap or decide that a symbol is a door.
    """
    lines = [r['points'] for r in rows if r['type'] == 'LINE' and r['layer'] in layers]
    endpoints = [p for line in lines for p in line]
    tree = STRtree([Point(p) for p in endpoints])
    by_tip = {}
    for arc in rows:
        if arc['type'] != 'ARC' or arc['layer'] not in layers or not .65 <= arc['radius'] * scale <= 2.45:
            continue
        if not 82 <= math.degrees((arc['endAngle'] - arc['startAngle']) % (2 * math.pi)) <= 98:
            continue
        c = arc['centre']
        for angle in (arc['startAngle'], arc['endAngle']):
            tip = [c[i] + arc['radius'] * fn(angle) for i, fn in enumerate((math.cos, math.sin))]
            for i in tree.query(Point(tip), predicate='dwithin', distance=.00001 / scale):
                a, b = lines[i // 2]
                if min(math.dist(a, c), math.dist(b, c)) * scale > .25:
                    continue
                delta = np.subtract(b, a)
                if np.linalg.norm(delta) * scale < .65:
                    continue
                t = float((np.subtract(c, a) @ delta) / (delta @ delta))
                q = a + delta * t
                if not 0 < t < 1 or math.dist(q, c) * scale > 1e-8:
                    continue
                if not .04 <= min(math.dist(q, a), math.dist(q, b)) * scale <= .25:
                    continue
                if len(tree.query(Point(q), predicate='dwithin', distance=1e-8 / scale)):
                    by_tip[id(lines[i // 2])] = q.tolist()
    return by_tip


def panel(sheet, spec, recipe, space, handles, claimed):
    windows = spec.get('windows')
    if windows is not None and (not windows or any(len(w) != 4 or not all(map(math.isfinite, w))
                                                    or w[0] >= w[2] or w[1] >= w[3] for w in windows)):
        raise ValueError("Expected drawing windows [minX,minY,maxX,maxY]")

    def inside(p):
        return windows is None or any(a <= p[0] <= c and b <= p[1] <= d for a, b, c, d in windows)

    uses = {e['insert']: e['text'].strip(' " ') for e in sheet['rows'] if e.get('tag') == recipe['nameTag'] and e.get('insert')}
    rooms, lines = [], []
    splits = split_jambs(sheet['rows'], recipe['layers'], recipe['metresPerUnit']) if spec.get('splitLeafJambs') else {}
    for index, row in enumerate(sheet['rows']):
        if row['type'] in recipe.get('excludeTypesByLayer', {}).get(row['layer'], []):
            continue
        if row.get('tag') == recipe['numberTag'] and row.get('insert'):
            anchor = row.get('anchor', row['centre'])
            if not inside(anchor):
                continue
            rooms.append(dict(number=row['text'].strip(), name=uses.get(row['insert'], ''),
                              anchor=anchor, handle=row['insert']))
        elif row.get('layer') in recipe['layers'] and (row.get('points') or row.get('centre')):
            points = row.get('points') or [row['centre']]
            if not any(map(inside, points)):
                continue
            if not all(map(inside, points)):
                raise ValueError(f"Panel cuts through source {row.get('dwgHandle')}")
            split = splits.get(id(points))
            if split:
                entity = space.add_lwpolyline([points[0], split, points[1]], dxfattribs=dict(layer=row['layer']))
            else:
                entity = add_geometry(space, row)
            if entity is None:
                continue
            handle = entity.dxf.handle
            handles[handle] = dict(sheet=spec['sheet'], row=index, dwgHandle=row['dwgHandle'],
                                   type=row['type'], splitAtDrawing=split, sampled=row.get('sampled', False) and 'ellipse' not in row)
            ps = [list(p[:2]) for p in intake.recovery.flatten_entity_points(entity, .002 / recipe['metresPerUnit'])]
            if len(ps) >= 2:
                lines.append(dict(points=ps, type=entity.dxftype(), layer=row['layer'], handle=handle))
        else:
            continue
        key = (spec['sheet'], index)
        if key in claimed:
            raise ValueError(f"Overlapping floor selection at {key}")
        claimed.add(key)
    if not lines or not rooms or len(rooms) != spec['expectedRooms']:
        raise ValueError(f"{spec['sheet']} · {spec['name']}: found {len(rooms)} tags and {len(lines)} primitives, check bounds and counts")
    return dict(rooms=rooms, linework=lines, spec=spec, bounds=sheet['bounds'])


def make_floor(code, base, data, scale):
    cfg = data['spec']
    ordinal = cfg['ordinal']
    if not isinstance(ordinal, int):
        raise ValueError('Floor ordinal must be an integer')
    fid = f'cad-{code}-{ordinal}'
    alignment = (dict(rotationDegrees=0, translationMetres=[0, 0], status='local-reference',
                      originDrawing=np.mean([r['anchor'] for r in base['rooms']], axis=0).tolist(),
                      method='base drawing axes', overlapScore=1, alternativeScore=0)
                 if data is base else intake.fit_stack(base, data, scale))
    def local(p):
        return intake.local_point(p, alignment, scale)
    rooms = [dict(key=f"{fid}:{r['handle']}", number=r['number'], name=r['name'], ringsMetres=[],
                  anchorMetres=local(r['anchor']), matchMode='attribute', enclosureVerified=False, routingEligible=False,
                  source=dict(handle=r['handle'], sheet=cfg['sheet'], anchorDrawing=r['anchor'], roomNumberFloor=None))
             for r in data['rooms']]
    if len({r['key'] for r in rooms}) != len(rooms):
        raise ValueError('Duplicate room attribute identity')
    lines = [dict(sourceHandle=e['handle'], type=e['type'], layer=e['layer'], pointsMetres=[local(p) for p in e['points']])
             for e in data['linework']]
    bounds = data['bounds']
    whole = [bounds[key] for key in ('minX', 'minY', 'maxX', 'maxY')]
    panels = [dict(sheet=cfg['sheet'], bounds=w, floorEvidence='drawing recipe', label=None)
              for w in cfg.get('windows', [whole])]
    return dict(id=fid, ordinal=ordinal, name=cfg['name'], alignment=alignment, panels=panels, rooms=rooms,
                linework=lines, stairSymbols=intake.stair_symbols.detect_tread_runs(lines), numberFloorHints=[],
                elevationMetres=None, nativeLevelId=None, issues=['Drawing placement and floor support require review'])


def control_pairs(floor, base, pairs, handles):
    def endpoint(f, witness):
        handle, index = witness
        matches = [line for line in f['linework'] if handles[line['sourceHandle']]['dwgHandle'] == handle
                   and line['type'] == 'LINE']
        if len(matches) != 1 or index not in (0, 1):
            raise ValueError(f"Missing or ambiguous control on {f['id']} at {handle}")
        return matches[0]['sourceHandle'], matches[0]['pointsMetres'][index]
    result = []
    for i, (a, b) in enumerate(pairs):
        source, point = endpoint(floor, a)
        target, ref = endpoint(base, b)
        result.append(dict(id=str(i), sourceHandle=source, referenceHandle=target,
                           pointMetres=point, referencePointMetres=ref))
    return dict(floorId=floor['id'], referenceFloorId=base['id'], pairs=result)


def stage(source, out):
    recipe = source['recipe']
    scale = recipe['metresPerUnit']
    if not math.isfinite(scale) or scale <= 0 or not recipe['unitBasis'].strip():
        raise ValueError('Provide a positive scale and its basis')
    doc = ezdxf.new('R2010')
    doc.units = 0  # the actual scale lives in unitEvidence
    buildings, handles, claimed, controls = [], {}, set(), []
    for building in recipe['buildings']:
        code = building['code']
        if not re.fullmatch('[A-Za-z0-9_-]+', code) or any(b['code'] == code for b in buildings):
            raise ValueError('Expected distinct building codes')
        panels = [panel(source['sheets'][cfg['sheet']], cfg, recipe, doc.modelspace(), handles, claimed)
                  for cfg in sorted(building['floors'], key=lambda c: c['ordinal'])]
        floors = [make_floor(code, panels[0], p, scale) for p in panels]
        if not floors or len({f['id'] for f in floors}) != len(floors):
            raise ValueError('Expected distinct floor ordinals')
        for floor, p in zip(floors, panels):
            if 'controls' in p['spec']:
                controls.append(control_pairs(floor, floors[0], p['spec']['controls'], handles))
        buildings.append(dict(id='cad-building-' + code, code=code, name=building['name'], floors=floors,
                              coordinateSystem='building-local-metres', placement=None, connectors=[], issues=[]))
    if not buildings:
        raise ValueError('No buildings selected')
    path = out/'stage/floorplans.dxf'
    doc.saveas(path)
    decoder = 'LibreDWG via Reviter model space and ezdxf'
    write(out/'stage/conversion.json', dict(decoder=decoder, handles=handles, recipe=recipe))
    original = out/'source'/source['name']
    digest = intake.sha(original)
    if digest != recipe['sourceSha256']:
        raise ValueError('Source binding changed')
    data = dict(format='openindoormaps-cad-intake', version=1, sourceSha256=digest,
                sourceFiles=[dict(name=original.name, sha256=digest, bytes=original.stat().st_size)],
                conversionEvidence=dict(floorDxfSha256=intake.sha(path), decoder=decoder,
                                        conversionSha256=intake.sha(out/'stage/conversion.json')),
                unitEvidence=dict(metresPerDrawingUnit=scale, method=recipe['unitBasis'], insunits=source['insunits']),
                buildings=buildings, campusReference=None, graphEdges=[], appliedToNativeGeometry=False)
    data['evidenceSha256'] = hashlib.sha256(json.dumps(data, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    write(out/'intake.json', data)
    write(out/'controls.json', dict(format='reviter-cad-floor-controls', version=1,
                                  sourceSha256=digest, intakeSha256=intake.sha(out/'intake.json'), floors=controls))
    for b in buildings:
        for f in b['floors']:
            print(f['id'], f['name'], len(f['rooms']), 'labels', len(f['linework']), 'primitives', f['alignment']['status'])


if __name__ == '__main__':
    stage(json.load(sys.stdin), Path(sys.argv[1]))
