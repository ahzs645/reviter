#!/usr/bin/env python3
"""Reproducible local BIMCraft RVT benchmark. Does not modify source files."""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import resource
import signal
import struct
import subprocess
import time

# Set BIMCRAFT_ROOT (results go to $BIMCRAFT_ROOT/results) and BIMCRAFT_CLI (built bimcraft-cli).
ROOT = Path(os.environ['BIMCRAFT_ROOT'])
CLI = Path(os.environ['BIMCRAFT_CLI'])

def sha256(path):
    with Path(path).open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()

def glb_stats(path):
    with path.open('rb') as f:
        magic, version, length = struct.unpack('<4sII', f.read(12))
        n, kind = struct.unpack('<I4s', f.read(8))
        data = json.loads(f.read(n).decode().rstrip('\x00 '))
    accessors = data.get('accessors', [])
    primitives = [p for m in data.get('meshes', []) for p in m.get('primitives', [])]
    triangles = 0
    modes = collections.Counter()
    for p in primitives:
        mode = p.get('mode', 4)
        modes[mode] += 1
        n = accessors[p['indices']]['count'] if 'indices' in p else accessors[p['attributes']['POSITION']]['count']
        if mode == 4:
            triangles += n // 3
        elif mode in (5, 6):
            triangles += max(n-2, 0)
    instances = sum(1 for n in data.get('nodes', []) if 'mesh' in n)
    return {'magic':magic.decode(errors='replace'), 'version':version,
            'declared_bytes':length,'actual_bytes':path.stat().st_size,
            'nodes':len(data.get('nodes', [])), 'mesh_instances':instances,
            'meshes':len(data.get('meshes', [])), 'primitives':len(primitives),
            'materials':len(data.get('materials', [])), 'unique_mesh_triangles':triangles,
            'primitive_modes':dict(modes), 'note':'Triangle count sums stored mesh primitives; not a fidelity score.'}

def ifc_stats(path):
    import re
    counts = collections.Counter()
    with path.open(errors='replace') as f:
        for line in f:
            m = re.match(r'\s*#\d+\s*=\s*(IFC\w+)\s*\(', line)
            if m:
                counts[m.group(1)] += 1
    return {'step_entity_count':sum(counts.values()),'entities_by_type':dict(sorted(counts.items())),
            'note':'STEP entity counts from exported file; not claimed to equal Revit element counts.'}

def execute(argv, folder, label, limit_mib, threads, timeout):
    stdout = folder / (label + '.stdout')
    stderr = folder / (label + '.stderr')
    timing = folder / (label + '.time')
    cmd = list(map(str, argv))
    env = os.environ.copy()
    env.update(RAYON_NUM_THREADS=str(threads), OMP_NUM_THREADS=str(threads))
    def restrict():
        os.setsid()
        if limit_mib:
            resource.setrlimit(resource.RLIMIT_AS, (limit_mib*1024**2, limit_mib*1024**2))
        affinity = sorted(os.sched_getaffinity(0))
        os.sched_setaffinity(0, affinity[:threads])
    started = time.perf_counter()
    timed_out = False
    last_progress = 0.0
    with stdout.open('w') as out, stderr.open('w') as err:
        proc = subprocess.Popen(cmd, stdout=out, stderr=err, env=env, preexec_fn=restrict)
        while True:
            pid, status, usage = os.wait4(proc.pid, os.WNOHANG)
            if pid:
                code = os.waitstatus_to_exitcode(status)
                proc.returncode = code
                break
            elapsed = time.perf_counter()-started
            if elapsed-last_progress >= 5:
                progress = {'pid':proc.pid,'elapsed_seconds':round(elapsed,1)}
                try:
                    for line in Path(f'/proc/{proc.pid}/status').read_text().splitlines():
                        if line.startswith(('VmRSS:','VmSize:','VmPeak:','VmHWM:')):
                            k,v=line.split(':',1)
                            progress[k+'_kib']=int(v.strip().split()[0])
                except OSError:
                    pass
                (folder/(label+'.progress.json')).write_text(json.dumps(progress,indent=2))
                last_progress = elapsed
            if time.perf_counter()-started > timeout and not timed_out:
                timed_out = True
                os.killpg(proc.pid, signal.SIGKILL)
            time.sleep(0.05)
    timing.write_text(json.dumps({'user_seconds':usage.ru_utime,'system_seconds':usage.ru_stime,
                                  'peak_rss_kib':usage.ru_maxrss,'exit_code':code},indent=2))
    result = {'command':list(map(str,argv)),'wall_seconds':round(time.perf_counter()-started,3),
              'exit_code':code,'timed_out':timed_out,'memory_limit_mib':limit_mib,
              'thread_and_affinity_limit':threads,'stdout':str(stdout),'stderr':str(stderr),'time_log':str(timing),
              'peak_rss_kib':usage.ru_maxrss,'user_seconds':usage.ru_utime,'system_seconds':usage.ru_stime}
    if label == 'info':
        try:
            result['parsed_output'] = json.loads(stdout.read_text())
        except (ValueError, OSError):
            pass
    else:
        parsed = []
        for line in stdout.read_text().splitlines():
            try:
                parsed.append(json.loads(line))
            except ValueError:
                pass
        result['parsed_output'] = parsed
    return result

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('inputs',nargs='+',type=Path)
    ap.add_argument('--memory-mib',type=int,default=3072)
    ap.add_argument('--threads',type=int,default=2)
    ap.add_argument('--timeout',type=int,default=300)
    ap.add_argument('--output-label',help='Separate attempt folder; permitted only with one input')
    args = ap.parse_args()
    if args.output_label and len(args.inputs) != 1:
        ap.error('--output-label requires exactly one input')
    for source in args.inputs:
        source = source.resolve()
        case = args.output_label or source.stem
        folder = ROOT / 'results' / case
        folder.mkdir(parents=True,exist_ok=True)
        if (folder/'summary.json').exists():
            raise RuntimeError(f'Refusing to overwrite existing benchmark results: {folder}')
        result = {'case_name':case,'source':str(source),'source_bytes':source.stat().st_size,'source_sha256_before':sha256(source),
                  'tool_version':'1.0.0-pre.1','tool_commit':'f76d1858013334836a959c3af4c272e9e625df47 (local source build)'}
        result['info'] = execute([CLI,'info',source,'--elements-detail'],folder,'info',args.memory_mib,args.threads,args.timeout)
        (folder/'partial-summary.json').write_text(json.dumps(result,indent=2))
        argv = [CLI,'run',source,'--cmd','inspect {}','--save',folder/'imported.bimc',
                '--save',folder/'imported.glb','--save',folder/'imported.ifc']
        result['import_export'] = execute(argv,folder,'import-export',args.memory_mib,args.threads,args.timeout)
        result['outputs'] = {}
        for suffix in ['bimc','glb','ifc']:
            path = folder/f'imported.{suffix}'
            if path.exists():
                stats = {'path':str(path),'bytes':path.stat().st_size,'sha256':sha256(path)}
                try:
                    if suffix == 'glb': stats.update(glb_stats(path))
                    if suffix == 'ifc': stats.update(ifc_stats(path))
                except Exception as e:
                    stats['stats_error'] = str(e)
                result['outputs'][suffix] = stats
        result['source_sha256_after'] = sha256(source)
        result['source_unchanged'] = result['source_sha256_before'] == result['source_sha256_after']
        (folder/'summary.json').write_text(json.dumps(result,indent=2))
        (folder/'partial-summary.json').unlink(missing_ok=True)
        print(json.dumps({'model':source.stem,'case_name':case,'info_exit':result['info']['exit_code'],
                          'import_exit':result['import_export']['exit_code'],
                          'seconds':result['import_export']['wall_seconds'],'outputs':list(result['outputs']),
                          'source_unchanged':result['source_unchanged']}),flush=True)

if __name__ == '__main__':
    main()
