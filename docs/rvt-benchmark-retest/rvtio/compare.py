import json, sys, numpy as np
ref = json.load(open(sys.argv[1])); got = json.load(open(sys.argv[2]))
m = sorted(set(ref) & set(got), key=int)
err = []
for i in m:
    r = np.subtract(ref[i]['max'], ref[i]['min']); g = np.subtract(got[i]['max'], got[i]['min'])
    err.append(np.max(np.abs(r-g)))
err = np.array(err)
miss = sorted(set(ref)-set(got), key=int)
from collections import Counter
print(json.dumps({'reference_ids': len(ref), 'direct_matches': len(m), 'within_5cm': int((err <= .05).sum()), 'within_1cm': int((err <= .01).sum()),
  'missing_by_category': Counter(ref[i]['cat'] for i in miss).most_common(8)}))
