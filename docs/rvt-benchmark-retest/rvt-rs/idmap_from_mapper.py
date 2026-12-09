"""glb-source-ids.json (benchmark map_glb_source_ids.py output) -> {node_index: element_id}
for glb_elements.py idmap mode. usage: idmap_from_mapper.py IN.json OUT.json"""
import json, sys
d = json.load(open(sys.argv[1]))
m = {n['node_index']: n['source_element_id'] for n in d['nodes'] if n['has_mesh'] and n['source_element_id'] is not None}
json.dump(m, open(sys.argv[2], 'w'))
print(json.dumps(d['counts']), json.dumps(d['evidence_counts']))
