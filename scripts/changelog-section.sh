#!/bin/sh
# Prints the CHANGELOG section of one version, without its heading. The release
# workflow uses it as the GitHub Release notes, so a missing or empty section
# is an error.
#
# Usage: sh scripts/changelog-section.sh <version, e.g. 0.7.0> [changelog file]
set -eu

version="${1:?usage: changelog-section.sh <version> [changelog file]}"
file="${2:-CHANGELOG.md}"

section=$(awk -v heading="## [$version]" '
  index($0, heading) == 1 { found = 1; next }
  found && /^## / { exit }
  found && (started || NF) { started = 1; print }
' "$file")

if [ -z "$section" ]; then
  echo "error: $file has no notes under a \"## [$version]\" heading; add them before tagging the release" >&2
  exit 1
fi
printf '%s\n' "$section"
