#!/bin/bash
# usage: run.sh OUTPREFIX cmd...   -> OUTPREFIX.stdout/.stderr/.time
out=$1; shift
mkdir -p "$(dirname "$out")"
export RAYON_NUM_THREADS=2 OMP_NUM_THREADS=1 PYTHONUNBUFFERED=1 SOURCE_DATE_EPOCH=1796774400
/usr/bin/time -v -o "$out.time" "$@" > "$out.stdout" 2> "$out.stderr"
rc=$?
echo "rc=$rc $(grep -E 'Elapsed|Maximum resident' "$out.time" | sed 's/^\s*//' | tr '\n' ' ')"
