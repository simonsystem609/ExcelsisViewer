# ExcelsisView 1.1.54 release audit

## Source and build

The release adds an Explorer folder batch-print action. A batch lists top-level
PDFs in folder and filename order, skips empty folders and limits the print
list to 100 PDFs. A synthetic cold-start test verified that the application
collects late arrivals into one window. A separate synthetic check verified
the limit, overflow notice and empty-folder behavior.

The document-view entry guard and its test match the previous public release
byte-for-byte. The manually operated Helper macro updater remains. The native
nanoPRC, U3D and LibreDWG source and five previously audited native outputs
match the public 1.1.52 baseline. The Explorer thumbnail provider was rebuilt.
The release carries complete corresponding source under AGPL-3.0-or-later,
with separately licensed components and their notices.

The clean build retains Electron 43.8.3 and the checksum-pinned legacy NSIS
toolset. It uses electron-builder 27.0.0-alpha.17 and a patched locked toolchain.
Full and production dependency audits reported zero findings. The build used
no temporary dependency advisory exceptions. The updated ASAR verifier checks
the actual header hash and all nine Electron fuse settings.

The full producer gate was reviewed. The public stage independently reran the
focused renderer, DXF and PDF workflows, Explorer verbs, update metadata and
thumbnail tests, dependency and security audits, and the final package gate.
No installed public build, physical printer, real NAS or live CAD acceptance
is claimed. Installer and binaries are unsigned.

## Artifact correspondence

The corresponding-source archive contains 2,504 files and expands to
222,687,982 bytes. All 136 files extracted from the installer match the
public build. The Electron and Chromium notices and both packaged locales
match the checksum-verified upstream Electron archive. The installer uses the
same audited elevation helper as the previous public release.

The source and reachable history secret scans flagged one unchanged upstream
nanoPRC enum identifier. Its full source file hash matches the prior audited
release. The application archive secret scan reported zero findings.
The encoding-aware privacy scan covered 2,993 files and found no private
paths or credentials. The ordinary Hungarian word found in the Electron
locale belongs to the exact upstream file.

| Asset | Bytes | SHA-256 |
| --- | ---: | --- |
| `ExcelsisView-Setup-1.1.54.exe` | 133,835,544 | `06F5FB4B452224B05AA99A50FBC1A7321C42212F8349C45FE4E907566A45D9BD` |
| `ExcelsisView-Setup-1.1.54.exe.blockmap` | 66,312 | `37DC5EF92C535229B0CCC66268193AF6CAEF673866D29F746E92797BF74B8FCB` |
| `SOURCE-ExcelsisView-1.1.54.zip` | 111,052,642 | `F0CEA6412AFAF8A7250156AADA31C5D470AF9539FE7E2E7D4FBDCC1114B62239` |

`SHA256SUMS.txt` covers the installer, source archives, blockmap and notices.

## Malware scan

ClamAV 1.5.5 with daily signatures 28208 reported zero detections in the
installer, its extracted contents and runtime, and the other release files.
The combined source ZIP reached the scanner's nested file-count limit. Its
exact expanded source was checked in three groups. The scanner reported zero
detections across 2,500 nonempty members. The remaining four members are empty.
The release and scan inputs were rehashed after the checks.
