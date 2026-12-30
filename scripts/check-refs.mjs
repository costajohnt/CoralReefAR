#!/usr/bin/env node
// Checks that everything an HTML page references really loads.
//
//   node scripts/check-refs.mjs <dir>                    every .html file of a built static site
//   node scripts/check-refs.mjs <base-url> <page> ...    the given pages of a running server
//
// A directory is treated as if it were hosted under a sub-path, the way GitHub
// Pages serves /CoralReefAR/, so a reference starting with "/" is an error.
// Files on other origins (the AR engine's CDN) are not fetched. Exits 1 and
// lists every problem if anything is broken.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [target, ...pageArgs] = process.argv.slice(2);
const overHttp = /^https?:\/\//.test(target ?? '');
if (!target || overHttp !== pageArgs.length > 0) {
  console.error('usage: check-refs.mjs <dir> | check-refs.mjs <base-url> <page> ...');
  process.exit(2);
}
const base = new URL(overHttp ? target : 'http://site.invalid/sub/path/');

const isHtml = (body) => /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype html|html|head|body)\b/i.test(body);

async function load(url) {
  if (overHttp) {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return { body: await res.text(), type: res.headers.get('content-type') ?? '' };
  }
  if (!url.pathname.startsWith(base.pathname)) throw new Error('points outside the site directory');
  const path = decodeURIComponent(url.pathname.slice(base.pathname.length));
  const file = path === '' || path.endsWith('/') ? `${path}index.html` : path;
  return { body: await readFile(join(target, file), 'utf8') };
}

const TAG = /<(script|link|img|a|source|video|audio|iframe)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
const ATTR = /\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

function references(html) {
  const markup = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/gi, '$1');
  const found = [];
  for (const [, tag, attrs] of markup.matchAll(TAG)) {
    const m = ATTR.exec(attrs);
    if (m) found.push({ tag: tag.toLowerCase(), ref: (m[1] ?? m[2] ?? m[3]).replaceAll('&amp;', '&') });
  }
  return found;
}

const pages = overHttp
  ? pageArgs
  : (await readdir(target, { recursive: true })).filter((f) => f.endsWith('.html')).sort();
const problems = [];
let totalScripts = 0;

for (const page of pages) {
  const pageUrl = new URL(page, base);
  let html;
  try {
    html = (await load(pageUrl)).body;
    if (!isHtml(html)) throw new Error('is not an HTML page');
  } catch (err) {
    problems.push(`${page}: ${err.message}`);
    continue;
  }
  let files = 0;
  let scripts = 0;
  for (const { tag, ref } of references(html)) {
    try {
      const url = new URL(ref, pageUrl);
      if (url.origin !== base.origin) continue;
      files += 1;
      if (tag === 'script') scripts += 1;
      const { body, type } = await load(url);
      // A server with an index.html fallback answers 200 for a missing file.
      if (tag !== 'a' && tag !== 'iframe' && isHtml(body)) throw new Error('is an HTML page');
      if (tag === 'script' && overHttp && !/javascript/i.test(type)) {
        throw new Error(`has content type "${type}", expected JavaScript`);
      }
    } catch (err) {
      problems.push(`${page}: <${tag}> ${ref}: ${err.message}`);
    }
  }
  // Every page the server is asked for is an app page. A static site may also
  // have plain pages (the Pages landing page), so there only the total counts.
  if (overHttp && scripts === 0) problems.push(`${page}: loads no script of its own`);
  totalScripts += scripts;
  console.log(`${page}: ${files} local references, ${scripts} scripts`);
}
if (totalScripts === 0) problems.push(`no page in ${target} loads a script`);

for (const p of problems) console.error(`broken: ${p}`);
console.log(`${pages.length} pages checked, ${problems.length} problems`);
process.exitCode = problems.length > 0 ? 1 : 0;
