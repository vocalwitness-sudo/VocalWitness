#!/usr/bin/env node
/**
 * Integrity gate: sealed media hashes must only come from media-pipeline.js
 * Fails CI if other js files compute SHA-256 on File/Blob for evidence.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const jsRoot = path.join(__dirname, '..', 'js');

const ALLOWED = new Set([
  'media-pipeline.js',
  'utils.js',           // generic computeSHA256 helper is fine
  'evidence-pack.js',   // body / pack core hashes only
]);

const FORBIDDEN_PATTERNS = [
  /computeSHA256\s*\(\s*(file|blob|audio|video|image)/i,
  /generateSha256Hash\s*\(\s*(file|blob|audio|video|image)/i,
  /crypto\.subtle\.digest\s*\(\s*['"]SHA-256['"]/i,
];

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

let failed = false;
const files = walk(jsRoot);

for (const file of files) {
  const base = path.basename(file);
  if (ALLOWED.has(base)) continue;

  const src = fs.readFileSync(file, 'utf8');

  // Skip pure utility comments / tests
  if (src.includes('// integrity-allowed') || src.includes('/* integrity-allowed */')) continue;

  for (const re of FORBIDDEN_PATTERNS) {
    if (re.test(src)) {
      console.error(`❌ Forbidden media hash path in: ${path.relative(process.cwd(), file)}`);
      console.error(`   Matched: ${re}`);
      failed = true;
    }
  }
}

if (failed) {
  console.error('\nOnly media-pipeline.js may produce the final SHA-256 of uploaded evidence bytes.');
  process.exit(1);
}

console.log('✅ Media hash path integrity gate passed');
