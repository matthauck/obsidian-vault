#!/bin/sh
# Lists when each file of a vault was created and last changed, for
# `vaultctl import --dates`. Run it on the Mac: copying the files to another
# machine loses the dates they were created. Reads only.
#
#   scripts/list-dates.sh <vault> > dates.tsv
set -eu
[ $# -eq 1 ] && [ -d "$1" ] || { echo "usage: list-dates.sh <vault> > dates.tsv" >&2; exit 2; }
cd "$1"
exec find . -type f -exec /usr/bin/stat -f '%FB%t%Fm%t%N' {} +
