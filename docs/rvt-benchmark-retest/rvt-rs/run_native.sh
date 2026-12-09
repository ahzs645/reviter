#!/bin/bash
# usage: run_native.sh BIN_DIR IN_DIR OUT_DIR MODEL [stage...]   stages: info ifc gltf (default all)
# Benchmark's exact rvt-rs CLI arguments (run_large_models.py), timed by run.sh.
bin=$1 in=$2 out=$3 m=$4; shift 4; stages=${*:-info ifc gltf}
here=$(cd "$(dirname "$0")" && pwd); d=$out/$m; mkdir -p "$d"
for s in $stages; do case $s in
  info) "$here/run.sh" "$d/info" "$bin/rvt-info" "$in/$m.rvt" --json ;;
  ifc)  "$here/run.sh" "$d/ifc" "$bin/rvt-ifc" "$in/$m.rvt" -o "$d/model.ifc" --mode geometry \
          --revit-property-sets --diagnostics "$d/diagnostics.json" --export-decisions --observation "$d/observation.json" ;;
  gltf) "$here/run.sh" "$d/gltf" "$bin/rvt-gltf" "$in/$m.rvt" -o "$d/model.glb" --verbose ;;
esac; done
