# v0.1.1 release owner checklist

This is an unpublished release candidate. PR #10 targets `main`; do not publish, deploy, or enable Web downloads until the owner completes the gates below.

## Artifact identity

The local Linux files in `releases/v0.1.1/manifest.json` and `SHA256SUMS` were built from source `8b55a74e880efd199152cce12143178c4a549957`. The later manifest commit records their measured hashes; it did not create those binaries. CI packages from PR #10 and the eventual merge commit are different builds and must be measured separately. For each final asset, save its exact filename, version, CPU architecture, source commit from `BUILD_PROVENANCE.txt`, byte size and SHA-256. Compare each asset to its own checksum file before publication. Never reuse a hash from another build or rename a binary without updating the release record.

| Platform | Target asset | Local acceptance | Native acceptance |
| --- | --- | --- | --- |
| Linux x64 | AppImage, DEB | AppImage installed in disposable `/tmp` and opened under Xvfb; DEB extracted and launcher checked | Clean Ubuntu `apt` installation and AppImage launch pending |
| Windows x64 | NSIS `.exe` | Native CI build and automated tests only | Clean Windows install and launch pending |
| macOS Apple Silicon | DMG `.dmg` | Native CI build and automated tests only | Clean Apple Silicon install and launch pending |
| Linux x64 optional Robotics | `.tar.gz` source archive | Local archive integrity and isolated Python environment checked | Clean-machine dependency sync pending |
| macOS Intel and other architectures | None | No verified artifact | Unavailable |

The Linux manifest intentionally marks local artifacts `local-verified-only`. It does not grant public availability. The Windows and macOS packages must be added to the final release asset record after their exact files are inspected and native acceptance passes.

## Minimum requirements and limitations

- Verified build/test host: Ubuntu 26.04.1 x86_64. The minimum supported Ubuntu/Debian version, RAM and disk capacity have not been established by clean-machine tests. Do not publish a numeric minimum as proven. The installer requires x86_64, `sha256sum`, and, for the optional Robotics profile, `tar`, `uv` or HTTPS for bootstrapping it, plus package-index access for the locked Python environment.
- The Robotics profile uses isolated Python 3.12.14 and pinned LeRobot 0.6.1, PyTorch 2.7.1+cpu and MuJoCo 3.17.0. It does not install CUDA, model weights or robot drivers onto system Python.
- Windows MQTT private-key ACL validation is fail-closed, so credentialed MQTT runtime connection is unavailable there. Eleven related Windows tests remain intentionally skipped; the POSIX `O_NOFOLLOW` check is also skipped. Keep these security checks intact.
- Packages are unsigned. macOS notarization and Windows signing are pending. No macOS Intel build is established.

## Native installation acceptance

1. Use a disposable clean OS account or VM. Record OS release, architecture, `BUILD_PROVENANCE.txt`, final asset name, byte size and SHA-256. Use only the asset whose checksum matches the candidate record.
2. Linux: install the DEB with `apt` in the disposable VM, verify dependency resolution, desktop launcher and menu entry, launch Demo, run MuJoCo Simulation, close normally, then uninstall/reinstall and check user settings survive. Separately run the AppImage as a normal user, verify launcher, Demo, Simulation and clean shutdown. Run the Smart Installer with an empty isolated profile, a compatible profile and a deliberately incompatible profile; confirm prompts and explicit refusal paths. Do not install host packages during automated acceptance on the owner machine.
3. Windows: verify NSIS installer SHA-256 with `Get-FileHash`, install as a standard user, launch Demo and Simulation, close and reopen, then uninstall/reinstall. Confirm that MQTT with a private key remains blocked by the fail-closed ACL check; do not bypass it.
4. macOS Apple Silicon: verify DMG SHA-256 with `shasum -a 256`, mount and install in a disposable account, launch Demo and Simulation, close and reopen, then remove/reinstall. Record any Gatekeeper or signing warning. Do not claim Intel support from an arm64 DMG.
5. Mark each step PASS, FAIL or NOT RUN. A CI build is build evidence only; it is not installation, launch or Demo/Simulation evidence.

## Publish and rollback sequence

1. Owner reviews and merges [Desktop PR #10](https://github.com/leduc121/vista_lab/pull/10). Build from the approved merge commit, save CI run ID and per-platform provenance, then verify each exact asset and regenerate a final manifest plus `SHA256SUMS` for that build.
2. Complete the native acceptance above. If a platform fails, leave its download unavailable and describe the failure in the release notes.
3. Owner approves and publishes GitHub Release `v0.1.1` with only verified assets, checksums, release notes and source provenance. Do not infer a public URL from an unpublished tag or CI artifact URL.
4. Download every public asset through its actual HTTPS URL and verify size and SHA-256 against the final manifest. Only then update the Web Download manifest and Quick Install command in a separate Web PR. Review and merge that PR; owner separately approves Production deployment; verify all three Download tabs on `skynex.best`.
5. If a published asset or Web link is wrong, disable the affected Web download first, preserve the last known good release and its checksum, withdraw or replace the incorrect release asset only with owner approval, and rebuild the manifest from the exact replacement binary. AppImage releases live in versioned directories; existing user configuration stays in the XDG config directory. Roll back by selecting the previously verified version rather than deleting user data.
