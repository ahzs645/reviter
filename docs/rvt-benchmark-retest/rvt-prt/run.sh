#!/bin/bash
# usage: run.sh RVT_PRT_BIN IN_DIR OUT_DIR
# Benchmark's exact commands (rust-print/run_large_models.py, run_print_samples.py).
prt=$1 in=$2 out=$3; here=$(cd "$(dirname "$0")/../rvt-rs" && pwd)
for m in rac school snowdon unbc; do mkdir -p "$out/$m"; "$here/run.sh" "$out/$m/sheets" "$prt" list "$in/$m.rvt" --json; done
for pair in rac:A102 school:A1; do m=${pair%%:*} sheet=${pair#*:}
  for fmt in pdf dwfx dxf; do
    o="$out/$m/sample-sheet.$fmt"; [ $fmt = dxf ] && o="$out/$m/dxf"
    "$here/run.sh" "$out/$m/print-$fmt" "$prt" print "$in/$m.rvt" -o "$o" -f $fmt --sheet "$sheet" \
      -j 1 --geometry-jobs 1 --sheet-timeout 90 --memory-limit 4
  done; done
