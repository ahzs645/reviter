"""Direct ElementId join between reference and candidate element-bound files.
usage: compare_ids.py REF.json CAND.json [OUT.json]
Extent error = max over axes of |ref extent - cand extent| (translation-free)."""
import json, sys
import numpy as np
ref = json.load(open(sys.argv[1]))['elements']
got = json.load(open(sys.argv[2]))['elements']
ids = sorted(set(ref) & set(got), key=int)
err = {}
for i in ids:
    r, g = ref[i], got[i]
    re_ = np.array(r['max']) - np.array(r['min']); ge = np.array(g['max']) - np.array(g['min'])
    err[i] = float(np.max(np.abs(re_ - ge)))
e = np.array(list(err.values())) if err else np.zeros(0)
res = {'referenceIds': len(ref), 'candidateIds': len(got), 'directMatched': len(ids),
       'missing': len(set(ref) - set(got)), 'extra': len(set(got) - set(ref)),
       'within5cm': int((e <= .05).sum()), 'within1cm': int((e <= .01).sum()),
       'within4cm': int((e <= .04).sum()), 'within6cm': int((e <= .06).sum()),
       'medianErr': float(np.median(e)) if len(e) else None}
print(json.dumps(res))
if len(sys.argv) > 3:
    json.dump({'summary': res, 'missingIds': sorted(set(ref) - set(got), key=int), 'errors': err}, open(sys.argv[3], 'w'))
