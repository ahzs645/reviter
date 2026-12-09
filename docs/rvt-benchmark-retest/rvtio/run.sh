#!/bin/bash
# usage: run.sh label mode heapGiB
set -u
R=${RVTIO_RETEST_ROOT:?set RVTIO_RETEST_ROOT to the RvtIO retest workspace}
L=$1; M=$2; H=${3:-4}
D=$R/results/$L/$M; mkdir -p $D
SRC=$R/inputs/$L.rvt
CLI="$R/dotnet/dotnet $R/src/src/RvtIO.Cli/bin/Release/net10.0/RvtIO.Cli.dll"
case $M in
 info) ARGS="info $SRC $D/info.json --format json";;
 export-geometry*) ARGS="$SRC --ifc $D/model.ifc --glb $D/model.glb --csv $D/elements.csv --ifc-revit-parameters --ifc-timestamp 2026-12-09T00:00:00Z --report $D/export-report.json";;
 print-sheet) ARGS="print $SRC $D/sheet-A102.pdf --sheet A102";;
 coverage) ARGS="coverage $SRC --report $D/coverage.json";;
 sheets-r22) ARGS="sheets $SRC $D/sheets.json --params --r22-layout";;
esac
sha256sum -L $SRC > $D/input-before.sha256 2>/dev/null || sha256sum "$(readlink -f $SRC)" > $D/input-before.sha256
export DOTNET_ROOT=$R/dotnet DOTNET_PROCESSOR_COUNT=2 DOTNET_GCHeapHardLimit=$(printf '0x%x' $((H*1024*1024*1024))) DOTNET_CLI_TELEMETRY_OPTOUT=1
cd $D
/usr/bin/time -v -o $D/time.txt $CLI $ARGS > $D/stdout.log 2> $D/stderr.log
echo "exit=$?" > $D/exit.txt
sha256sum "$(readlink -f $SRC)" > $D/input-after.sha256
echo "$L $M $(cat $D/exit.txt) $(grep -E 'Elapsed|Maximum resident' $D/time.txt | tr -s ' ' | tr '\n' ' ')"
