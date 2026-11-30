const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const version = require(path.join(root, 'package.json')).version;
const args = process.argv.slice(2);
const at = args.indexOf('--artifact-dir');
if (at < 0 || !args[at + 1]) throw new Error('Usage: node scripts/validate-download-release.cjs --artifact-dir dist/phase6-candidate');
const artifactDir = path.resolve(args[at + 1]);
const releaseDir = path.join(root, 'releases', `v${version}`);
const manifest = JSON.parse(fs.readFileSync(path.join(releaseDir, 'manifest.json'), 'utf8'));
if (version !== '0.1.1' || manifest.schemaVersion !== 1 || manifest.version !== version || manifest.appName !== 'VISTA Lab Station') throw new Error('Release metadata does not match the current application.');
if (manifest.releaseStatus !== 'release-candidate-not-publicly-approved' || manifest.signingStatus !== 'unsigned') throw new Error('Release approval/signing status is inaccurate.');
if (!/^\d{4}-\d{2}-\d{2}$/.test(manifest.releaseDate)) throw new Error('Release date is invalid.');
if (JSON.stringify(manifest.supportedOS) !== JSON.stringify([]) || JSON.stringify(manifest.unavailableOS) !== JSON.stringify(['linux', 'windows', 'macos'])) throw new Error('Unaccepted platforms must remain unavailable.');
if (manifest.distribution?.publicationStatus !== 'not-published' || manifest.distribution.url !== null) throw new Error('Distribution metadata invents a public URL or claims publication.');
if (!/^[a-f0-9]{40}$/.test(manifest.buildSourceCommit) || !/^\d+$/.test(manifest.ciWorkflowRunId)) throw new Error('Missing immutable build provenance.');
for (const platform of ['linux', 'windows', 'macos']) {
  const provenance = fs.readFileSync(path.join(artifactDir, 'provenance', `${platform}.txt`), 'utf8').split('\n');
  if (!provenance.includes(`source_sha=${manifest.buildSourceCommit}`) || !provenance.includes(`workflow_run_id=${manifest.ciWorkflowRunId}`)) throw new Error(`Wrong ${platform} CI provenance.`);
}
const expected = [
  { id: 'linux-appimage-x86_64', file: 'VISTA-Lab-Station-0.1.1-x86_64.AppImage', local: 'VISTA Lab Station-0.1.1-x86_64.AppImage', os: 'linux', arch: 'x86_64', type: 'appimage' },
  { id: 'linux-deb-amd64', file: 'vista-lab-station_0.1.1_amd64.deb', local: 'VISTA Lab Station-0.1.1-amd64.deb', os: 'linux', arch: 'amd64', type: 'deb' },
  { id: 'windows-nsis-x64', file: 'VISTA-Lab-Station-Setup-0.1.1-x64.exe', local: 'VISTA Lab Station-0.1.1-x64-setup.exe', os: 'windows', arch: 'x64', type: 'nsis' },
  { id: 'macos-dmg-arm64', file: 'VISTA-Lab-Station-0.1.1-arm64.dmg', local: 'VISTA Lab Station-0.1.1-arm64.dmg', os: 'macos', arch: 'arm64', type: 'dmg' },
  { id: 'linux-robotics-source-x86_64', file: 'vista-lab-station-robotics-runtime-0.1.1.tar.gz', local: 'vista-lab-station-robotics-runtime-0.1.1.tar.gz', os: 'linux', arch: 'x86_64', type: 'source-archive' }
];
if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length !== expected.length) throw new Error('Expected exactly five release artifacts.');
const sums = [];
for (const [index, exp] of expected.entries()) {
  const item = manifest.artifacts[index];
  const availability = exp.type === 'source-archive' ? 'local-source-verified-only' : 'ci-build-verified-only';
  const runId = exp.type === 'source-archive' ? null : manifest.ciWorkflowRunId;
  if (item.id !== exp.id || item.fileName !== exp.file || item.relativePath !== exp.file || item.localFileName !== exp.local || item.os !== exp.os || item.architecture !== exp.arch || item.installerType !== exp.type || item.signed !== false || item.availability !== availability || item.downloadUrl !== null || item.sourceCommit !== manifest.buildSourceCommit || item.buildRunId !== runId) throw new Error(`Invalid artifact metadata at index ${index}.`);
  const file = path.join(artifactDir, item.localFileName);
  const bytes = fs.readFileSync(file);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== item.sizeBytes || hash !== item.sha256) throw new Error(`Size/SHA-256 mismatch: ${item.fileName}`);
  sums.push(`${hash}  ${item.relativePath}`);
}
if (fs.readFileSync(path.join(releaseDir, 'SHA256SUMS'), 'utf8') !== `${sums.join('\n')}\n`) throw new Error('SHA256SUMS does not match manifest.');
const installer = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
for (const item of manifest.artifacts.filter((artifact) => artifact.os === 'linux')) if (!installer.includes(item.sha256) || !installer.includes(item.fileName)) throw new Error(`Installer checksum pin does not match ${item.fileName}.`);
if (!installer.includes(`APP_VERSION='${version}'`)) throw new Error('Installer version does not match manifest.');
console.log(`PASS: manifest, local artifact sizes, SHA-256, and installer pins match ${expected.length} records; URLs remain unpublished.`);
