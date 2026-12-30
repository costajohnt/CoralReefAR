#!/bin/sh
# Tests for scripts/check-refs.mjs: a good site passes, and each kind of broken
# reference fails and is named, both for a directory and for a running server.
#
# Usage: sh scripts/check-refs.test.sh   (needs node)
# shellcheck disable=SC2016,SC2034 # check() conditions are single-quoted and eval'd
set -eu

SCRIPT="$(cd "$(dirname "$0")" && pwd)/check-refs.mjs"
WORK="$(mktemp -d)"
server=""
trap '[ -z "$server" ] || kill "$server" 2>/dev/null || true; rm -rf "$WORK"' EXIT
SITE="$WORK/site"

pass=0
failures=0
status=0
name=""
site() { # a good site, before each case breaks it; $1 is the prefix of asset links
  rm -rf "$SITE"; mkdir -p "$SITE/assets"
  echo 'console.log(1)' >"$SITE/assets/app.js"
  echo 'body{}' >"$SITE/assets/app.css"
  cat >"$SITE/app.html" <<HTML
<!doctype html>
<!-- <script src="$1assets/commented-out.js"></script> -->
<link rel="stylesheet" href="$1assets/app.css">
<script src="https://cdn.example/engine.js" async></script>
<script type="module" crossorigin src="$1assets/app.js"></script>
HTML
  printf '<!doctype html>\n<a href="app.html?mode=screen#top">App</a> <a href="https://example.com/">Out</a>\n' >"$SITE/index.html"
}
run() { # run <name> <check-refs arguments ...>
  name="$1"; shift
  status=0
  node "$SCRIPT" "$@" >"$WORK/out" 2>&1 || status=$?
}
check() { # check <description> <shell condition>
  if eval "$2"; then
    pass=$((pass + 1))
  else
    echo "not ok  $name: $1"
    sed 's/^/    out: /' "$WORK/out"
    failures=$((failures + 1))
  fi
}
passes() { check "passes" '[ "$status" = 0 ]'; }
fails_with() { # fails_with <text the output must contain>
  expected="$1"
  check "exits 1" '[ "$status" = 1 ]'
  check "says '$1'" 'grep -qF -- "$expected" "$WORK/out"'
}

# --- a directory --------------------------------------------------------------

site ./
run "dir: good site" "$SITE"
passes
check "checks both pages" 'grep -q "^2 pages checked, 0 problems" "$WORK/out"'

rm "$SITE/assets/app.js"
run "dir: missing script" "$SITE"
fails_with "app.html: <script> ./assets/app.js: ENOENT"

site ./; rm "$SITE/assets/app.css"
run "dir: missing stylesheet" "$SITE"
fails_with "app.html: <link> ./assets/app.css: ENOENT"

site /
run "dir: root-absolute links (#217)" "$SITE"
fails_with "app.html: <script> /assets/app.js: points outside the site directory"

site ./; cp "$SITE/index.html" "$SITE/assets/app.js"
run "dir: HTML where a script should be" "$SITE"
fails_with "app.html: <script> ./assets/app.js: is an HTML page"

site ./; mv "$SITE/app.html" "$SITE/renamed.html"
run "dir: link to a missing page" "$SITE"
fails_with "index.html: <a> app.html?mode=screen#top: ENOENT"

site ./; rm "$SITE/app.html"; echo '<!doctype html>' >"$SITE/index.html"
run "dir: nothing loads a script" "$SITE"
fails_with "loads a script"

# --- a running server ---------------------------------------------------------

cat >"$WORK/server.mjs" <<'EOF_SERVER'
// server.mjs <root> <port file>: 404 for a missing file, except under
// /fallback/, where it answers 200 with a page like a single-page-app host.
import { createServer } from 'node:http';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
const [root, portFile] = process.argv.slice(2);
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
const server = createServer((req, res) => {
  let path = new URL(req.url, 'http://x').pathname;
  const fallback = path.startsWith('/fallback/');
  if (fallback) path = path.slice('/fallback'.length);
  if (path.endsWith('/')) path += 'index.html';
  if (!existsSync(root + path)) {
    if (!fallback) return res.writeHead(404).end();
    path = '/index.html';
  }
  res.writeHead(200, { 'content-type': types[path.split('.').pop()] ?? 'text/plain' });
  res.end(readFileSync(root + path));
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(`${portFile}.tmp`, String(server.address().port));
  renameSync(`${portFile}.tmp`, portFile);
});
EOF_SERVER
node "$WORK/server.mjs" "$SITE" "$WORK/port" &
server=$!
tries=0
while [ ! -e "$WORK/port" ]; do
  tries=$((tries + 1))
  [ "$tries" -le 100 ] || { echo "test server never started"; exit 1; }
  sleep 0.1
done
URL="http://127.0.0.1:$(cat "$WORK/port")"

site /
run "http: good page" "$URL" /app.html
passes

run "http: missing page" "$URL" /app.html /gone.html
fails_with "/gone.html: HTTP 404"

run "http: page without a script" "$URL" /
fails_with "/: loads no script of its own"

rm "$SITE/assets/app.js"
run "http: missing script" "$URL" /app.html
fails_with "/app.html: <script> /assets/app.js: HTTP 404"

site ./; rm "$SITE/assets/app.js"
run "http: missing script answered with a page" "$URL" /fallback/app.html
fails_with "/fallback/app.html: <script> ./assets/app.js: is an HTML page"

site /; mv "$SITE/assets/app.js" "$SITE/assets/app.txt"
sed 's/app\.js/app.txt/' "$SITE/app.html" >"$SITE/typed.html"
run "http: script with the wrong content type" "$URL" /typed.html
fails_with 'has content type "text/plain"'

echo "$pass passed, $failures failed"
[ "$failures" -eq 0 ]
