# ExcelsisView corresponding source

ExcelsisView 1.1.59 is licensed under the GNU Affero General Public License
version 3 or later (AGPL-3.0-or-later). The complete
application source is supplied beside the installer as
`SOURCE-ExcelsisView-1.1.59.zip`. It
includes `package.json`, `package-lock.json`, `main.cjs`, `viewer-workspace.cjs`, the preload scripts,
`modules/`, `launcher/`, native source, Explorer integration source, build
scripts, exact third-party notices, and the pinned source tarballs for the
generated Three.js/pako/browser-buffer runtime.

The exact modified nanoPRC source is supplied beside the installer as
`SOURCE-nanoPRC-66cacb70.zip`. It contains
the pinned upstream tree, both locally modified C files, `probe.c`, generated
headers, the modification notice, and a portable build script. nanoPRC is
AGPL-3.0-or-later and is pinned to commit
`66cacb70ac1072e9f23b677c5ae8dd83e61709c5`.

The exact modified U3D reference implementation source is supplied beside the
installer as `SOURCE-U3D-5c141d9f.zip`. It contains the pinned upstream tree,
every locally modified
portability, runtime-selection, pointer-safety, and texture-size source file,
the added checked-size helper and hostile native test, the independently
written application bridge, modification notes, and the reproducible build
script. U3D is
Apache-2.0 and is pinned to commit
`5c141d9f0d366357e2b7cf93af2eade284a334be`.

The pinned upstream LibreDWG 0.14.8492 source is supplied beside the installer
as `SOURCE-LibreDWG-0.14.8492.tar.gz`. The locally rebuilt converter's exact
changed `out_dxf.c`, generated MinGW64 configuration, and CMake file are in
`third_party/libredwg/excelsis/`, both installed and included in the complete
application source ZIP. Combine these files with the upstream archive;
`scripts/build-libredwg.cjs` performs that extraction and rebuild. The local
ASCII-DXF writer fix prevents polyline sequences from skipping block headers.
The other bundled LibreDWG DLLs remain unmodified upstream binaries.
LibreDWG is GPL-3.0-or-later and is pinned to commit
`c34d1efb8fce8dfcd5bd7b4308c0d5e0b9de0a30`.

## Reproducible local build

Requirements:

- Windows 10 or later, x64
- Node.js 24 and npm
- PowerShell 5.1 or later
- MSYS2 MinGW64 with GCC, CMake, Ninja, libiconv, zlib, libpng, libjpeg-turbo, and
  winpthreads development/runtime packages
- Zig 0.16.0, either at
  `tools/zig-0.16.0/zig-x86_64-windows-0.16.0/zig.exe` relative to the
  extracted source workspace, on `PATH`, or selected with `EXCELSIS_ZIG`

Extract `SOURCE-ExcelsisView-1.1.59.zip`, then from
`ExcelsisView-1.1.59-source/ExcelsisView-1.1.59/app-asar-extract`:

```powershell
npm ci --legacy-peer-deps --ignore-scripts
node node_modules/electron/install.js
node node_modules/esbuild/install.js
npm run dist
```

The source archive intentionally contains no Git metadata. The U3D build and
source-packaging steps verify the exact pinned commit from
`u3d/UPSTREAM-COMMIT.txt`; when run from a full Git checkout they additionally
verify the checkout commit and tracked-file list directly.

`npm run dist` rebuilds the native process guard, independently authored Windows
file clipboard helper (`native/file-clipboard.cpp`), LibreDWG converter, nanoPRC bridge, U3D bridge,
the Three.js/pako/browser-buffer 3D runtime, PDF editing runtime, and Explorer
thumbnail provider; generates and decodes
an upstream-owned synthetic teapot PRC-in-PDF fixture; extracts and decodes
the Apache-licensed U3D group and JPEG/PNG texture fixtures; runs checked-size,
truncated-image, decoder, dependency, security, and exact packaged-runtime
test suites; and creates the NSIS installer. No
mandatory test requires a private PDF, private PRC/U3D file, or a private
vendor decoder.

An additional private-fixture regression can be run when authorized local
fixtures are available:

```powershell
npm run test:nanoprc:private -- <single-part.pdf> <assembly.pdf>
```

This optional test is not required for a clean corresponding-source build and
no private fixture is included in the source archive.

The lockfile pins electron-builder 27.0.0-alpha.17 and a patched build-tool
graph. `--legacy-peer-deps` omits the optional Squirrel.Windows peer. This
release uses the checksum-pinned legacy NSIS 3.0.4.1 toolset.

The build-only `@electron/get` dependency is pinned to 5.0.0 for both Electron
and electron-builder. This removes the older downloader's `got`/HTTP-cache
and `global-agent`/`sprintf-js` dependency chains. Node.js 24 is required.
This helper uses native Fetch options and standard HTTP_PROXY/HTTPS_PROXY/
NO_PROXY variables, not Got-specific options or GLOBAL_AGENT-prefixed proxy
variables. The normal build has no custom Got options. A mandatory synthetic
download test exercises electron-builder's actual helper integration,
checksum rejection, cache reuse, and HTTP errors without contacting a server.

The third-party license inventory is in `THIRD_PARTY_NOTICES.md`; exact
license texts are in `third_party/licenses/`, the LibreDWG bundle, nanoPRC
source package, U3D source package, and the verified npm source tarballs under
`third_party/source/web-runtime/`. The local Three.js UUID hardening is applied
and verified by `scripts/build-3d-runtime.mjs`.

The Windows binaries may be unsigned. The owner-accepted SmartScreen and
publisher-identity tradeoff is recorded in
`DISTRIBUTION-RISK-ACCEPTANCE.md`.
