const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-release-manifest-'));
test('assembles manifest and hashes from current Ubuntu artifacts without publishing URLs', (t) => {
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/assemble-download-release.cjs'), '--artifact-dir', path.join(root, 'dist/phase6-candidate'), '--output-dir', outputDir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.1');
  assert.equal(manifest.releaseStatus, 'release-candidate-not-publicly-approved');
  assert.equal(manifest.distribution.kind, 'GitHub Release');
  assert.equal(manifest.artifacts.length, 3);
  const runtimeArchive = path.join(root, 'dist/phase6-candidate/vista-lab-station-robotics-runtime-0.1.1.tar.gz');
  const archiveListing = spawnSync('tar', ['-tzf', runtimeArchive], { encoding: 'utf8' });
  assert.equal(archiveListing.status, 0, archiveListing.stderr);
  assert.ok(archiveListing.stdout.split(/\r?\n/).includes('edge/serial_ownership.py'), 'Robotics runtime archive must include edge/serial_ownership.py');
  assert.ok(archiveListing.stdout.split(/\r?\n/).includes('edge/policy_manager.py'), 'Robotics runtime archive must include edge/policy_manager.py');
  for (const artifact of manifest.artifacts) {
    assert.equal(artifact.downloadUrl, null);
    assert.equal(artifact.availability, 'local-verified-only');
    const bytes = fs.readFileSync(path.join(root, artifact.localBuildPath));
    assert.equal(bytes.length, artifact.sizeBytes);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
  }
  const lines = fs.readFileSync(path.join(outputDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
});
