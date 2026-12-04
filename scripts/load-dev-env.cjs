'use strict';
// Development convenience: read ONLY the three VISTA_* connection variables from this repository's git-ignored .env and never anything else
// (the file may sit next to unrelated secrets). Values already present in the real environment win. Nothing is printed or logged.
const fs = require('node:fs');
const path = require('node:path');
const KEYS = Object.freeze(['VISTA_SUPABASE_URL', 'VISTA_SUPABASE_ANON_KEY', 'VISTA_EDUCATION_API']);

function parseDevEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || !KEYS.includes(m[1])) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) out[m[1]] = v;
  }
  return out;
}
function loadDevEnv(baseEnv, file = path.join(__dirname, '..', '.env')) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { env: baseEnv, loaded: [] }; }
  const parsed = parseDevEnv(text); const env = { ...baseEnv }; const loaded = [];
  for (const [k, v] of Object.entries(parsed)) if (!env[k]) { env[k] = v; loaded.push(k); }
  return { env, loaded };
}
module.exports = { loadDevEnv, parseDevEnv, KEYS };
