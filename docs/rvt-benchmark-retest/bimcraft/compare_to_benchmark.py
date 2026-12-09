"""Compare a retest summary.json with the benchmark's. usage: compare_to_benchmark.py RETEST_RESULTS BENCH_RESULTS model..."""
import json, sys
from pathlib import Path
def imp(s):
    return next((x for x in s['import_export'].get('parsed_output', []) if isinstance(x, dict) and 'elements' in x and 'skipped' in x), {})
def row(s):
    i = imp(s); el = s['info'].get('parsed_output', {}).get('elements', {}); o = s.get('outputs', {})
    rooms = sum(c['elements'] for c in el.get('categories', []) if c.get('name') == 'Rooms')
    return {'native_total': el.get('total'), 'native_placed': el.get('placed'), 'native_rooms': rooms,
            'imported_total': sum(i['elements'].values()) if i else None, 'imported_rooms': (i.get('elements') or {}).get('room'),
            'skipped_messages': len(i.get('skipped', [])) if i else None,
            'import_exit': s['import_export']['exit_code'], 'timed_out': s['import_export']['timed_out'],
            'seconds': s['import_export']['wall_seconds'], 'peak_rss_mib': round(s['import_export']['peak_rss_kib'] / 1024, 1),
            'glb_mesh_instances': o.get('glb', {}).get('mesh_instances'), 'glb_triangles': o.get('glb', {}).get('unique_mesh_triangles'),
            'ifc_bytes': o.get('ifc', {}).get('bytes'), 'ifc_entities': o.get('ifc', {}).get('step_entity_count'),
            'bimc_bytes': o.get('bimc', {}).get('bytes'), 'stderr_tail': None}
out = {}
for m in sys.argv[3:]:
    a = json.loads((Path(sys.argv[1]) / m / 'summary.json').read_text()); b = json.loads((Path(sys.argv[2]) / m / 'summary.json').read_text())
    ra, rb = row(a), row(b)
    out[m] = {'retest': ra, 'benchmark': rb, 'differs': sorted(k for k in ra if k not in ('seconds', 'peak_rss_mib', 'stderr_tail') and ra[k] != rb[k])}
print(json.dumps(out, indent=1))
