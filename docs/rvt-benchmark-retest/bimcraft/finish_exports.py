#!/usr/bin/env python3
"""Complete IFC export when an earlier GLB failure ended the CLI command chain."""
import argparse
import json
from pathlib import Path
from run_benchmark import CLI, ROOT, execute, ifc_stats, sha256

ap=argparse.ArgumentParser()
ap.add_argument('models',nargs='+')
args=ap.parse_args()
for model in args.models:
    folder=ROOT/'results'/model
    summary=folder/'summary.json'
    d=json.loads(summary.read_text())
    snapshot=folder/'imported.bimc'
    out=folder/'imported.ifc'
    if out.exists():
        print(json.dumps({'model':model,'status':'already_exported'}),flush=True)
        continue
    if not snapshot.exists():
        print(json.dumps({'model':model,'status':'no_imported_snapshot'}),flush=True)
        continue
    d['supplemental_ifc_export']=execute([CLI,'convert',snapshot,out],folder,'ifc-export',3072,2,300)
    d['supplemental_ifc_export']['reason']='Earlier GLB failure prevented next save argument; this loads the intact saved model and exports IFC without modifying it.'
    if out.exists():
        d['outputs']['ifc']={'path':str(out),'bytes':out.stat().st_size,'sha256':sha256(out),**ifc_stats(out)}
    d['source_sha256_after_supplemental']=sha256(d['source'])
    d['source_unchanged']=d['source_sha256_before']==d['source_sha256_after_supplemental']
    summary.write_text(json.dumps(d,indent=2))
    print(json.dumps({'model':model,'ifc_exit':d['supplemental_ifc_export']['exit_code'],
                      'ifc_seconds':d['supplemental_ifc_export']['wall_seconds'],
                      'ifc_bytes':out.stat().st_size if out.exists() else 0,
                      'source_unchanged':d['source_unchanged']}),flush=True)
