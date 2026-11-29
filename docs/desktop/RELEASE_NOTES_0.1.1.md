# VISTA Lab Station 0.1.1 — release candidate

**Status:** private, unsigned candidate. The owner has not approved publication. There are no public download URLs.

## Source and distribution

- PR #9 was merged into `main`. Follow-up [PR #10](https://github.com/leduc121/vista_lab/pull/10) adds the Robotics source archive and pins the locally measured Linux artifacts. It must be reviewed and merged before a final release build.
- `buildSourceCommit` in the local manifest is `8b55a74e880efd199152cce12143178c4a549957`: this is the source used for the local Linux binaries. A later metadata commit does not change that binary provenance. Assets built by CI from the follow-up PR or its merge commit require their own provenance and SHA-256 records; do not substitute the local values for those builds.
- The proposed distribution mechanism is a GitHub Release `v0.1.1` in `leduc121/vista_lab`. It is not published. All manifest `downloadUrl` fields are null and the installer refuses normal installation until release approval.

## Candidate scope and acceptance

- Linux x64 AppImage, Linux amd64 DEB, and the optional Robotics source archive have locally measured names, sizes and SHA-256 in `releases/v0.1.1/manifest.json` and `SHA256SUMS`. The AppImage was installed into a disposable directory and its packaged Desktop opened in Xvfb; Demo and a local MuJoCo simulation ran. This is not a clean Ubuntu machine installation.
- The DEB was extracted into a disposable root and its payload and launcher were checked. A native `apt` installation on a clean Ubuntu machine has not been performed.
- Windows x64 NSIS and macOS Apple Silicon DMG are native CI build candidates. A successful build does not prove clean-machine installation, app launch, Demo or Simulation. Native acceptance instructions and the exact-hash release checklist are in `RELEASE_CANDIDATE_0.1.1.md`.
- No macOS Intel or other architecture artifact is verified; keep these unavailable.

## Known limitations

- Windows MQTT private-key ACL validation remains fail-closed. Eleven MQTT transport tests are intentionally skipped on Windows. This prevents the Windows runtime from using MQTT credentials that require ACL validation; do not weaken the check to enable connectivity. One POSIX `O_NOFOLLOW` test is also intentionally skipped on Windows. Windows ACL support is a separate security task.
- Unsigned NSIS and DMG packages may trigger platform warnings. Signing and notarization have not been completed.
- Minimum Ubuntu version, RAM and storage have not been established through clean-machine acceptance. The installer checks available space before writing and uses an isolated Python 3.12.14 Robotics environment, but that check is a working reserve, not a certified system minimum.
- No physical robot, Production MQTT, AWS integration or published download endpoint has been exercised in this candidate.
