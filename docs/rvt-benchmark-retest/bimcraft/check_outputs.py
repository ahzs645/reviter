#!/usr/bin/env python3
"""Per-model checks on retest outputs: rooms native vs imported, source-ID survival in GLB/IFC."""
import json, re, struct, sys, collections
from pathlib import Path

ROOT = Path('/tmp/claude-0/s/173251368089/scratchpad/bimcraft-retest')
out = {}
for model in sys.argv[1:]:
    folder = ROOT / 'results' / model
    s = json.loads((folder / 'summary.json').read_text())
    info = s['info'].get('parsed_output', {})
    el = info.get('elements', {})
    native_rooms = sum(c['elements'] for c in el.get('categories', []) if c.get('name') == 'Rooms')
    native_ids = {str(d.get('id')) for d in el.get('elements_detail', []) if d.get('id') is not None}
    res = s['import_export'].get('parsed_output', [])
    imp = next((x for x in res if isinstance(x, dict) and 'skipped' in x and 'elements' in x), {})
    r = {'native_rooms': native_rooms, 'native_inventory_total': el.get('total'), 'native_placed': el.get('placed'),
         'native_detail_ids': len(native_ids),
         'imported_categories': imp.get('elements'),
         'imported_total_incl_levels': sum(imp['elements'].values()) if imp else None,
         'imported_rooms': (imp.get('elements') or {}).get('room'),
         'room_related_diagnostics': [d for d in imp.get('skipped', []) if 'room' in d.lower()][:20]}
    glb = folder / 'imported.glb'
    if glb.exists():
        with glb.open('rb') as f:
            f.read(12); n, _ = struct.unpack('<I4s', f.read(8)); g = json.loads(f.read(n).decode().rstrip('\x00 '))
        names = [nd.get('name', '') for nd in g.get('nodes', [])]
        extras = [json.dumps(nd.get('extras', {})) for nd in g.get('nodes', [])]
        nums = set()
        for t in names + extras:
            nums.update(re.findall(r'\d{3,}', t))
        r['glb_node_name_examples'] = names[:5]
        r['glb_node_extras_examples'] = extras[:3]
        r['glb_numeric_tokens_matching_native_ids'] = len(nums & native_ids)
        r['glb_numeric_tokens'] = len(nums)
    ifc = folder / 'imported.ifc'
    if ifc.exists():
        tags = collections.Counter()
        names = set()
        pat = re.compile(r"^#\d+=\s*IFC(WALL|SLAB|DOOR|WINDOW|SPACE|COLUMN|ROOF|COVERING|FURNISHINGELEMENT|BUILDINGELEMENTPROXY|FOOTING|STAIR|RAILING|MEMBER|PLATE)\w*\((.*)\);", re.I)
        tagvals = set()
        for line in ifc.open(errors='replace'):
            m = pat.match(line)
            if m:
                args = re.findall(r"'((?:[^']|'')*)'|(\$|\*|[^,()]+)", m.group(2))
                strs = [a for a, _ in args if a]
                for sv in strs:
                    tagvals.update(re.findall(r'\b\d{3,}\b', sv))
        r['ifc_numeric_string_tokens'] = len(tagvals)
        r['ifc_numeric_tokens_matching_native_ids'] = len(tagvals & native_ids)
    out[model] = r
print(json.dumps(out, indent=1))
(ROOT / 'checks.json').write_text(json.dumps(out, indent=1))
