// Write a .br and a .gz next to every text file in a built site, for the server
// to send as they are. Usage: node scripts/precompress.mjs <dir>
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const TEXT = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.wasm']);
const dir = process.argv[2];
if (!dir) throw new Error('usage: node scripts/precompress.mjs <dir>');

let before = 0;
let after = 0;
for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !TEXT.has(extname(entry.name))) continue;
  const path = join(entry.parentPath, entry.name);
  const data = readFileSync(path);
  const br = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  writeFileSync(`${path}.br`, br);
  writeFileSync(`${path}.gz`, gzipSync(data, { level: 9 }));
  before += data.length;
  after += br.length;
}
if (before === 0) throw new Error(`nothing to compress in ${dir}`);
console.log(`precompressed ${before} bytes to ${after} (brotli)`);
