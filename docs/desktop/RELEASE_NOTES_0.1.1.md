# VISTA Lab Station 0.1.1 — Release Candidate

**Status:** private candidate; not approved or published for public download. Installers are unsigned. No public download URL is assigned.

## Build and package evidence

- Desktop PR: [#9](https://github.com/leduc121/vista_lab/pull/9), branch `codex/final-overnight-completion`, head `029566aab28c43df531b212729bd27afd5c1e033`.
- Native CI run: [46270096514](https://github.com/leduc121/vista_lab/actions/runs/46270096514). Ubuntu x64 Linux AppImage/DEB, Windows x64 NSIS, and macOS Apple Silicon DMG jobs passed their build workflows. CI provided per-platform artifact archives; their archive contents could not be downloaded for independent package filename, size, or SHA-256 verification. A successful CI build does not establish installation or application launch on a clean machine.
- Independently measured local v0.1.1 Linux packages were built from source commit `12fd55b83b8540489a69cb7df7d8ff4a359064ef`, not the PR head:
  - Linux x86_64 AppImage, `VISTA Lab Station-0.1.1-x86_64.AppImage`, 199,606,972 bytes, SHA-256 `170670d517ffb72ff3da915bb35032309a7ac6039395bc4cf14c288913d6dfb1`.
  - Linux amd64 DEB, `VISTA Lab Station-0.1.1-amd64.deb`, 148,159,408 bytes, SHA-256 `2355c39fc3971855f9e78c1dc896240ab3e0782e652664822255246a94e6dea2`.
- Local Linux installer regression passed for disposable AppImage and DEB installs, checksum validation, launcher creation, configuration preservation and idempotent reruns. The installer harness reports its in-install Demo/Simulation smoke as **NOT RUN**. A separate Desktop renderer smoke passed with the Demo fixture; this does not establish a clean-machine installation or physical-robot readiness.
- No macOS Intel artifact is verified. No Windows or macOS package has been installed or launched on a clean machine. A clean operating-system VM acceptance has not been run. Linux minimum OS, memory and disk requirements remain unverified.

## Known security limitation

On Windows, MQTT private-key ACL validation is not implemented and fails closed. Eleven MQTT transport tests are intentionally skipped on Windows for this reason; the POSIX `O_NOFOLLOW` symlink test is also platform-specific. Do not weaken ACL validation to enable MQTT. The Windows Desktop may be built and its local UI/simulation can be evaluated, but MQTT transport requiring validated private-key ACLs remains unavailable. Implementing and reviewing Windows ACL validation is a separate security task.

## Distribution

The manifest at `releases/v0.1.1/manifest.json` marks the Linux files `local-verified-only`; their download URLs remain null. Windows and macOS are unavailable pending independently verified package contents and installation/launch acceptance. Do not publish this candidate or describe CI archives as downloadable installers until the release owner verifies the files and approves publication.
