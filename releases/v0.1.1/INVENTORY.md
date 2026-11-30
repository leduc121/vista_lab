# v0.1.1 canonical release inventory

Binary source commit: `23e48708fd8b9f9916d1c98e12743f8294c86a3d`. CI run: [46327273326](https://github.com/leduc121/vista_lab/actions/runs/46327273326).
The Robotics archive was produced from the same source tree with the deterministic archive command in `scripts/assemble-download-release.cjs`. The metadata commit carrying this inventory is separate from the binary source commit. Rebuilding binaries after metadata-only edits is neither required nor part of this candidate.

All URLs are null; the GitHub Release and tag do not yet exist. All Web downloads remain unavailable.

| Asset | Bytes | SHA-256 | Build | Install | Launch | Demo | Simulation | Shutdown |
| --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| `VISTA-Lab-Station-0.1.1-x86_64.AppImage` | 188535322 | `9a83dca09df7bdece0e6d91f036a782e11690b03ff554a46df511b917a4e91d1` | CI PASS | PASS: disposable /tmp | PASS: Xvfb | PASS: Demo | PASS: MuJoCo | PASS: window close |
| `vista-lab-station_0.1.1_amd64.deb` | 131403906 | `7d1b910575bc8663061426e4d22f167fceb50da99dace98a26905646bb16b452` | CI PASS | PASS: clean Ubuntu 24.04 container apt | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| `VISTA-Lab-Station-Setup-0.1.1-x64.exe` | 131021031 | `54b22c0f8e9bf79ecfb8243a2e5d7a838c3a1377763eb1a4a52118df528e3b38` | CI PASS | NOT RUN native | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| `VISTA-Lab-Station-0.1.1-arm64.dmg` | 160384222 | `5ba10bfd1a50e33f7810f4c613029b7b9b7de742c1793c1e439bb45e3c82aefb` | CI PASS | NOT RUN native | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| `vista-lab-station-robotics-runtime-0.1.1.tar.gz` | 7886984 | `dfc2542e403674a8b5b6d6fb992942fdc6dab685f079c9760394b95d886ac1f5` | source archive PASS | PASS: isolated Python 3.12.14 | N/A | N/A | PASS: MuJoCo step | N/A |

CI upload ZIP digest verification:

- Ubuntu ZIP `sha256:06e029bc1cc091d8bc0ba628f4a321821278ae298e957d05a26f17f563b9cd69`.
- Windows ZIP `sha256:a4b48977d81c562d75b19bb4158624f33075f89084378ba019eb81f92eca091a`.
- macOS ZIP `sha256:6e59707c805c6e32d865461f5969546b67c90e344d5a9c85643329003ad0fbd7`.

Each CI ZIP contains `BUILD_PROVENANCE.txt` with the source commit and run ID above. The four installers match their respective CI `SHA256SUMS`; the staged five-asset `SHA256SUMS` also passes `sha256sum -c`. The NSIS wrapper is PE i386 as expected; its packaged application executable is PE x86-64. The DMG contains a Mach-O arm64 application executable. The DEB metadata is version 0.1.1, architecture amd64.

A proposed post-approval `install.sh` is staged separately for owner review, with SHA-256 `46b752cf47589b76131b60ec74baf0049f7f8cbb6bb03d35cc327bc8a2081522`. It contains the final canonical Linux and Robotics pins. The repository copy remains candidate-gated until owner approval. Do not publish the staged script early.

Limitations: Ubuntu AppImage GUI acceptance used Xvfb with Electron sandbox disabled only for the restricted test container. Clean graphical Ubuntu desktop acceptance, native Windows installation, and native macOS installation remain NOT RUN. Windows MQTT private-key ACL validation remains fail-closed; 11 related tests are intentionally skipped on Windows, plus the POSIX `O_NOFOLLOW` test. No macOS Intel or Windows ARM64 asset is included. The Robotics source archive is release v0.1.1 while its internal Python project declares version 0.1.0; the locked dependency profile is the tested contract.
