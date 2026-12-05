'use strict';
/**
 * Which VISTA an INSTALLED app talks to. A launcher opened from a browser has no environment variables, so the operator of the machine writes
 * `<userData>/environment.json` (or `/etc/vista-lab-station/environment.json` for every user). Only the three public connection values are read.
 * Environment variables win; nothing is built in, so an unconfigured release never connects anywhere. URL safety is enforced where they are used.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEYS = Object.freeze(['educationApi', 'supabaseUrl', 'supabaseAnonKey']);

function readEnvironmentConfig(userData, { readFile = fs.readFileSync, systemFile = '/etc/vista-lab-station/environment.json' } = {}) {
  for (const file of [path.join(userData, 'environment.json'), systemFile]) {
    let data;
    try { data = JSON.parse(readFile(file, 'utf8')); } catch { continue; }
    const found = {};
    for (const key of KEYS) if (typeof data?.[key] === 'string' && data[key].length <= 2048) found[key] = data[key].trim();
    return found;
  }
  return {};
}

/** Fills only what the environment did not set. */
function withEnvironmentConfig(config, file) {
  const merged = { ...config };
  for (const key of KEYS) if (!merged[key] && file[key]) merged[key] = file[key];
  return merged;
}

module.exports = { readEnvironmentConfig, withEnvironmentConfig };
