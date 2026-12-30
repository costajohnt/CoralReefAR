#!/bin/sh
# Tests for scripts/changelog-section.sh.
#
# Usage: sh scripts/changelog-section.test.sh
set -eu

SCRIPT="$(cd "$(dirname "$0")" && pwd)/changelog-section.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cat >"$WORK/log.md" <<'LOG'
# Changelog

## [Unreleased]

- later

## [1.10.0] - 2026-01-03

## [1.1.0] - 2026-01-02

### Fixed

- one

## [1.0.0] - 2026-01-01

- first
LOG

pass=0
failures=0
is() { # is <description> <actual> <expected>
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1))
  else
    printf 'not ok  %s\n  got:      %s\n  expected: %s\n' "$1" "$2" "$3"
    failures=$((failures + 1))
  fi
}
section() { sh "$SCRIPT" "$1" "$WORK/log.md" 2>"$WORK/err" || echo "exit $?"; }

is "a section stops at the next version" "$(section 1.1.0)" "### Fixed

- one"
is "the last section runs to the end" "$(section 1.0.0)" "- first"
is "a missing version fails" "$(section 2.0.0)" "exit 1"
is "the error names the heading" "$(grep -c '## \[2.0.0\]' "$WORK/err")" 1
is "a prefix of a version is not a match" "$(section 1.1)" "exit 1"
is "dots are literal" "$(section 1x1x0)" "exit 1"
is "an empty section fails" "$(section 1.10.0)" "exit 1"

echo "$pass passed, $failures failed"
[ "$failures" -eq 0 ]
