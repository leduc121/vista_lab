const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const version = require(path.join(root, 'package.json')).version;
const args = process.argv.slice(2);
function value(flag) {
  const index = args.indexOf(flag);
  return index < 0 ? '' : args[index + 1] || '';
}
const artifactDir = path.resolve(value('--artifact-dir'));
const outputDir = path.resolve(value('--output-dir'));
if (version !== '0.1.1' || !value('--artifact-dir') || !value('--output-dir')) {
  console.error('Usage: node scripts/assemble-download-release.cjs --artifact-dir dist/phase6-candidate --output-dir releases/v0.1.1');
  process.exit(2);
}
const runtimeName = 'vista-lab-station-robotics-runtime-0.1.1.tar.gz';
const runtimePath = path.join(artifactDir, runtimeName);
fs.mkdirSync(artifactDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });
const tarArgs = [
  '--sort=name', '--mtime=UTC 2026-11-29', '--owner=0', '--group=0', '--numeric-owner',
  '--exclude=__pycache__', '--exclude=*.pyc', '--exclude=.venv', '--exclude=build', '--exclude=dist',
  '-czf', runtimePath,
  'edge/runtime.py', 'edge/calibration.py', 'edge/serial_ownership.py', 'edge/policy_manager.py',
  'edge/mqtt_transport.py', 'edge/safety_controller.py',
  'edge/teleoperation.py', 'edge/mujoco_simulation.py', 'edge/checkik_kinematics',
  'edge/robot-runtime/pyproject.toml', 'edge/robot-runtime/uv.lock', 'models/so101'
];
execFileSync('tar', tarArgs, { cwd: root, stdio: 'inherit' });
const input = [
  {
    id: 'linux-appimage-x86_64', os: 'linux', architecture: 'x86_64', installerType: 'appimage',
    fileName: 'VISTA-Lab-Station-0.1.1-x86_64.AppImage', localFileName: 'VISTA Lab Station-0.1.1-x86_64.AppImage',
    minimumRequirements: 'Linux x86_64; the minimum distribution, RAM, and disk space have not been established by a clean install.'
  },
  {
    id: 'linux-deb-amd64', os: 'linux', architecture: 'amd64', installerType: 'deb',
    fileName: 'vista-lab-station_0.1.1_amd64.deb', localFileName: 'VISTA Lab Station-0.1.1-amd64.deb',
    minimumRequirements: 'Ubuntu/Debian amd64 with the declared package dependencies; minimum distribution, RAM, and disk space remain unverified.'
  },
  {
    id: 'linux-robotics-source-x86_64', os: 'linux', architecture: 'x86_64', installerType: 'source-archive',
    fileName: runtimeName, localFileName: runtimeName,
    minimumRequirements: 'Optional isolated Python 3.12.14 CPU profile; requires uv, HTTPS access to locked package indexes, and sufficient free storage.'
  }
];
const artifacts = input.map((item) => {
  const localPath = path.join(artifactDir, item.localFileName);
  if (!fs.statSync(localPath).isFile()) throw new Error(`Expected release artifact is not a file: ${localPath}`);
  const bytes = fs.readFileSync(localPath);
  return {
    id: item.id, os: item.os, architecture: item.architecture, installerType: item.installerType,
    relativePath: item.fileName, fileName: item.fileName, localFileName: item.localFileName,
    localBuildPath: path.relative(root, localPath).split(path.sep).join('/'),
    sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    minimumRequirements: item.minimumRequirements, signed: false, availability: 'local-verified-only', downloadUrl: null
  };
});
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const manifest = {
  schemaVersion: 1,
  appName: 'VISTA Lab Station',
  version,
  releaseDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }),
  releaseStatus: 'release-candidate-not-publicly-approved',
  signingStatus: 'unsigned',
  buildSourceCommit: sourceCommit,
  supportedOS: ['linux'],
  unavailableOS: ['windows', 'macos'],
  minimumRequirements: {
    linux: {
      architecture: 'x86_64',
      verifiedOn: 'Ubuntu 26.04.1 x86_64',
      minimumDistribution: null,
      minimumMemoryGiB: null,
      minimumDiskGiB: null,
      debDependencies: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0'],
      roboticsProfile: { python: '3.12.14', lerobot: '0.6.1', torch: '2.7.1+cpu', torchvision: '0.22.1+cpu', numpy: '2.2.6', mujoco: '3.17.0', feetechServoSdk: '1.0.0', pyserial: '3.5' }
    }
  },
  distribution: { kind: 'GitHub Release', repository: 'leduc121/vista_lab', tag: `v${version}`, publicationStatus: 'not-published', url: null },
  artifacts
};
fs.writeFileSync(path.join(outputDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync(path.join(outputDir, 'SHA256SUMS'), `${artifacts.map((artifact) => `${artifact.sha256}  ${artifact.relativePath}`).join('\n')}\n`);
console.log(`Assembled ${artifacts.length} local-only candidate records for ${version}; no release was published.`);
