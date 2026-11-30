const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-release-manifest-'));
test('assembles canonical CI artifacts and Robotics archive without publishing URLs', (t) => {
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const sourceCommit = '23e48708fd8b9f9916d1c98e12743f8294c86a3d';
  const ciRunId = '46327273326';
  const command = [path.join(root, 'scripts/assemble-download-release.cjs'), '--artifact-dir', path.join(root, 'dist/phase6-candidate'), '--output-dir', outputDir, '--source-commit', sourceCommit, '--ci-run-id', ciRunId];
  const result = spawnSync(process.execPath, command, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.1');
  assert.equal(manifest.releaseStatus, 'release-candidate-not-publicly-approved');
  assert.equal(manifest.distribution.kind, 'GitHub Release');
  assert.equal(manifest.buildSourceCommit, sourceCommit);
  assert.equal(manifest.ciWorkflowRunId, ciRunId);
  assert.equal(manifest.artifacts.length, 5);
  assert.deepEqual(manifest.supportedOS, []);
  const runtimeArchive = path.join(root, 'dist/phase6-candidate/vista-lab-station-robotics-runtime-0.1.1.tar.gz');
  const archiveListing = spawnSync('tar', ['-tzf', runtimeArchive], { encoding: 'utf8' });
  assert.equal(archiveListing.status, 0, archiveListing.stderr);
  assert.ok(archiveListing.stdout.split(/\r?\n/).includes('edge/serial_ownership.py'), 'Robotics runtime archive must include edge/serial_ownership.py');
  assert.ok(archiveListing.stdout.split(/\r?\n/).includes('edge/policy_manager.py'), 'Robotics runtime archive must include edge/policy_manager.py');
  for (const artifact of manifest.artifacts) {
    assert.equal(artifact.downloadUrl, null);
    assert.equal(artifact.availability, artifact.installerType === 'source-archive' ? 'local-source-verified-only' : 'ci-build-verified-only');
    const bytes = fs.readFileSync(path.join(root, artifact.localBuildPath));
    assert.equal(bytes.length, artifact.sizeBytes);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
  }
  const lines = fs.readFileSync(path.join(outputDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 5);
  const wrongRun = spawnSync(process.execPath, command.slice(0, -1).concat('1'), { encoding: 'utf8' });
  assert.notEqual(wrongRun.status, 0, 'Incorrect CI run ID must be rejected');
});
