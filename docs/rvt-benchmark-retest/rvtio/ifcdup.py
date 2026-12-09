"""Count duplicate IfcRoot GlobalIds and classify the entities carrying them."""
import sys, json, collections, ifcopenshell
f = ifcopenshell.open(sys.argv[1])
roots = f.by_type('IfcRoot')
by = collections.defaultdict(list)
for e in roots: by[e.GlobalId].append(e)
d = {g: v for g, v in by.items() if len(v) > 1}
phys = [e for e in f.by_type('IfcElement')]
print(json.dumps({'schema': f.schema, 'ifcroot': len(roots), 'ifcelement': len(phys),
  'with_representation': sum(1 for e in phys if e.Representation),
  'duplicate_globalids': len(d),
  'duplicates': {g: [f'#{e.id()}={e.is_a()}' for e in v] for g, v in d.items()}}, indent=1))
