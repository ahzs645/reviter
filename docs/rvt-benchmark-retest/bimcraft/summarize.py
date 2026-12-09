#!/usr/bin/env python3
import csv
import json
import re
from pathlib import Path

ROOT=Path('/tmp/claude-0/s/173251368089/scratchpad/bimcraft-retest')
rows=[]
details={}
for model in ['rac','school','snowdon','unbc','unbc-retry']:
    path=ROOT/'results'/model/'summary.json'
    if not path.exists():continue
    d=json.loads(path.read_text())
    info=d['info'].get('parsed_output',{})
    results=d['import_export'].get('parsed_output',[])
    imp=next((x for x in results if isinstance(x,dict) and 'skipped' in x and 'elements' in x),{})
    inspect=next((x for x in results if isinstance(x,dict) and 'counts' in x),{})
    glb=d['outputs'].get('glb',{})
    ifc=d['outputs'].get('ifc',{})
    stderr=Path(d['import_export']['stderr']).read_text()
    cap=re.search(r'shows (\d+) triangles.+\((\d+)\)',stderr)
    row={'model':model,'source_bytes':d['source_bytes'],'rvt_release':info.get('revit',{}).get('release'),
         'native_inventory_elements':info.get('elements',{}).get('total'),
         'native_inventory_placed':info.get('elements',{}).get('placed'),
         'native_inventory_partitions':info.get('elements',{}).get('partitions_count'),
         'native_info_seconds':d['info']['wall_seconds'],
         'import_status':'completed' if imp else 'timeout' if d['import_export']['timed_out'] else 'not_completed',
         'imported_elements_including_levels':sum(imp['elements'].values()) if imp else None,
         'import_export_command_seconds':d['import_export']['wall_seconds'],
         'import_export_peak_rss_mib':round(d['import_export'].get('peak_rss_kib',0)/1024,2),
         'import_export_command_exit_code':d['import_export']['exit_code'],
         'glb_status':'exported' if glb else 'triangle_cap' if cap else 'not_exported',
         'glb_meshes':glb.get('meshes'),'glb_triangles':glb.get('unique_mesh_triangles'),
         'scene_triangles_reported_at_cap':int(cap[1]) if cap else None,
         'ifc_status':'exported' if ifc else 'not_exported','ifc_bytes':ifc.get('bytes'),
         'ifc_step_entity_count':ifc.get('step_entity_count'),
         'supplemental_ifc_seconds':d.get('supplemental_ifc_export',{}).get('wall_seconds'),
         'source_unchanged':d['source_unchanged']}
    rows.append(row)
    details[model]={'import_categories':imp.get('elements'),'moved':imp.get('moved'),
                    'import_diagnostics':imp.get('skipped'),'model_warnings':inspect.get('warnings'),
                    'command_error':stderr,'source_sha256':d['source_sha256_before'],
                    'timing_note':'Initial command includes native import, inspect, BIMC save and sequential exports; not a pure import-time measurement.'}
    (path.parent/'diagnostics.json').write_text(json.dumps(details[model],indent=2))
(ROOT/'comparison.json').write_text(json.dumps({'rows':rows,'details':details},indent=2))
if rows:
    with (ROOT/'comparison.csv').open('w',newline='') as f:
        writer=csv.DictWriter(f,fieldnames=list(rows[0]));writer.writeheader();writer.writerows(rows)
print(json.dumps(rows,indent=2))
