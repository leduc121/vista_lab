#!/usr/bin/env node
'use strict';
/**
 * Gives this Station's approved-program executor its own Edge device identity (see ../physical-identity.js). Run it on the Station, with the
 * Desktop closed:
 *
 *   node scripts/provision-physical-identity.cjs --check                # validates the Station files, writes nothing
 *   node scripts/provision-physical-identity.cjs                        # School Admin e-mail and password are typed at the prompt (hidden), then a device bound to this robot is registered
 *   VISTA_ENROLLMENT_CODE=<code> node scripts/provision-physical-identity.cjs    # or use a one-time code that already exists for a device bound to this robot
 *
 * Options: --config-dir <dir> (default ~/.config/vista-lab-station), --api <https://…/api/v1> (default educationApi from environment.json),
 *          --name <device name>, --agent-dir <dir> and --python <file> (also repoint the Edge client used for approved programs), --check.
 * Credentials and codes are typed at the prompt or read from the environment; they are never printed or stored. Nothing is suspended or deleted.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { StationApi } = require('../station-api');
const { adoptPhysicalIdentity } = require('../physical-identity');

function argument(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }

async function ask(prompt, { hidden = false } = {}) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  if (hidden) { rl._writeToOutput = (text) => { if (text.includes(prompt)) process.stderr.write(prompt); }; }
  return new Promise((resolve) => rl.question(prompt, (answer) => { rl.close(); if (hidden) process.stderr.write('\n'); resolve(answer.trim()); }));
}

(async () => {
  const configDir = path.resolve(argument('--config-dir') || path.join(os.homedir(), '.config', 'vista-lab-station'));
  const dryRun = process.argv.includes('--check');
  // The same three public connection values the Desktop reads: environment variables win, then <config-dir>/environment.json.
  let saved = {}; try { saved = JSON.parse(fs.readFileSync(path.join(configDir, 'environment.json'), 'utf8')); } catch { /* none */ }
  const connection = {
    educationApi: argument('--api') || process.env.VISTA_EDUCATION_API || saved.educationApi || '',
    supabaseUrl: process.env.VISTA_SUPABASE_URL || saved.supabaseUrl || '',
    supabaseAnonKey: process.env.VISTA_SUPABASE_ANON_KEY || saved.supabaseAnonKey || '',
  };
  const api = new StationApi({ getConfig: () => connection });
  const enrollmentCode = dryRun ? '' : (process.env.VISTA_ENROLLMENT_CODE || '');
  const obtainCode = async ({ organizationId, robotId }) => {
    const email = process.env.VISTA_SCHOOL_ADMIN_EMAIL || await ask('School Admin e-mail: ');
    const password = process.env.VISTA_SCHOOL_ADMIN_PASSWORD || await ask('School Admin password (hidden): ', { hidden: true });
    await api.login({ email, password });
    const name = argument('--name') || `VISTA SO-101 Physical Edge ${new Date().toISOString().replace(/\D/g, '').slice(0, 12)}`;
    return (await api.registerDevice(organizationId, { name, robotId })).enrollmentCode;
  };
  const result = await adoptPhysicalIdentity({ configDir, api, enrollmentCode, obtainCode: dryRun ? undefined : obtainCode, dryRun, agentDir: argument('--agent-dir'), python: argument('--python') });
  if (result.dryRun) console.log(`OK (nothing written). This Station serves robot ${result.robotId} of school ${result.organizationId}; current device ${result.currentDeviceId || 'none'}.`);
  else {
    console.log(`Adopted device ${result.deviceId} for robot ${result.robotId}.`);
    console.log(`Identity file: ${result.identityFile}`);
    console.log(`Previous execution.json kept as: ${result.backup}`);
    console.log(`Previous device ${result.previousDeviceId || 'none'} was NOT suspended or changed. Restart VISTA Lab Station to use the new identity.`);
  }
})().catch((error) => { console.error(`FAILED: ${error.message}`); process.exit(1); });
