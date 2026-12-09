#!/bin/bash
# usage: summ.sh model stage evidenceStage
R=${RVTIO_RETEST_ROOT:?set RVTIO_RETEST_ROOT to the RvtIO retest workspace}; m=$1; st=$2; es=$3
D=$R/results/$m/$st; cd $R
cat $D/exit.txt; grep -E "Elapsed|Maximum resident" $D/time.txt; cmp -s $D/input-before.sha256 $D/input-after.sha256 && echo input-unchanged
python3 -I -c "
import json;r=json.load(open('$D/export-report.json'));e=r['elements'];print('read',r['status'],e['inTable'],e['decoded'],len(e.get('undecoded',[])))
x=r['export'];print('ifc',x['considered'],x['exported'],x['geometry']);g=r['glbExport'];print('glb',g['exported'],g['nodes'],g['meshes'])"
nice python3 -I scripts/glbids.py rvtio $D/model.glb got-$m.json && python3 -I scripts/compare.py ref/$m.json got-$m.json
nice python3 -I scripts/ifcdup.py $D/model.ifc > $D/ifcdup.json; python3 -I -c "
import json;d=json.load(open('$D/ifcdup.json'));print({k:v for k,v in d.items() if k!='duplicates'});[print(' ',g,v) for g,v in d['duplicates'].items()]"
echo "hash compare vs evidence ($es):"
python3 -I -c "
import json,hashlib
d=json.load(open('../evidence/rvtio/results/$m/$es/run.json'))
for o in d['outputs']:
  n=o['path'].split('/')[-1]
  try: h=hashlib.sha256(open('$D/'+n,'rb').read()).hexdigest()
  except FileNotFoundError: h=None
  print(' ',n, o['bytes'], 'SAME' if h==o['sha256'] else ('absent' if h is None else 'DIFF'))"
