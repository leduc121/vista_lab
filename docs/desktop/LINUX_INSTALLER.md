# Linux setup assistant

`install.sh` provides Linux preflight, interactive package selection, and a
user-scoped AppImage installation. A disposable test mode also extracts the
DEB into a temporary root without invoking `apt` or `sudo`.

## Current local candidate

The v0.1.1 AppImage and DEB were rebuilt from Desktop source commit
`8b55a74e880efd199152cce12143178c4a549957`. `releases/v0.1.1/manifest.json`
records their actual byte sizes and SHA-256 values, plus a Robotics runtime
source archive assembled from the matching source tree. All records are
`local-verified-only`; the release is unsigned and not approved for public
distribution. Its GitHub Release destination is a proposed distribution
mechanism, not a published release URL. The `url` field and all artifact
`downloadUrl` fields are null.

No URL is assigned to `--base-url`. A release owner must approve a versioned
HTTPS artifact root and release before public downloads are enabled. The
installer refuses normal installation while the manifest remains a candidate.
Do not use a fabricated URL or pipe an unverified remote script to a shell.

## Use

Read-only checks:

```sh
bash install.sh --preflight-only
```

Interactive installation offers AppImage or DEB selection, then separately
asks whether to add the isolated Robotics Python profile and USB serial group
access. AppImage is stored under the user's XDG data directory. DEB installation
uses `apt` only after confirmation. Existing user configuration is retained;
AppImage versions are kept in separate version directories.

After approval, the release owner must provide the actual immutable HTTPS
artifact root as the `--base-url` argument. No public root is configured in this
candidate. For local disposable acceptance, use the actual build directory and
a path under `/tmp`:

```sh
bash install.sh --test-mode --source-dir dist/phase6-candidate --install-root /tmp/vista-install-check --appimage --yes
```

Test mode refuses install roots outside `/tmp`; its DEB path extracts files
without system package operations. `--yes` is only accepted with an explicit
package selection. `--robotics` installs the locked Python 3.12.14 profile in a
VISTA-owned environment using `uv`; it never uses system Python or Conda.
Optional USB access changes `dialout` membership only after a separate
interactive confirmation. Robot motion and model weights are not installed.

## Validation

`npm run test:installer` tests the manifest, pins, insufficient-disk and checksum rejection, both
package installation paths in temporary roots, launcher generation,
configuration preservation, and idempotent reruns. It does not install host
packages. The GUI Demo smoke test is separately run against the packaged
application under Xvfb when available.

The installer reserves space for downloaded and installed copies plus a working margin before writing. This is an early failure check, not a certified minimum disk requirement. The candidate was built on Ubuntu 26.04.1 x86_64. A minimum supported Ubuntu
version and minimum RAM/storage have not been established through clean-system
acceptance; the manifest leaves these values unset. Windows and macOS artifacts
are not included in this local candidate manifest.
