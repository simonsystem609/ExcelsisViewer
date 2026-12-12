# ExcelsisView 1.1.59 release audit

## Source and build

The release improves PDF word selection and adds right-drag actions for groups
of words. It includes the earlier PDF editing, printing, filename tabs and
local OCR changes. The document-view navigation boundary and manual Helper
macro updater remain in place. The complete corresponding source is provided
under AGPL-3.0-or-later with third-party notices and separate source archives.

The clean build uses Electron 43.8.3, the reviewed electron-builder lock and
checksum-pinned legacy NSIS toolset from the prior public release. The full and
production dependency audits reported zero findings. The five retained native
decoder outputs match the previous public bytes. The two Windows helpers and
the Explorer thumbnail provider were built from source with the official
Zig 0.16.0 archive. The build reran the PDF, Explorer verbs, workspace,
update, decoder, containment and package checks. Native mitigations, the ASAR
integrity hash and nine Electron fuses passed the package audit.

## Local and optional AI OCR

Printed-text OCR uses the bundled, previously audited English and Hungarian
runtime files. The optional AI OCR command requires a configured Codex CLI.
Starting it sends images of the selected pages, including current edits, to
Codex. Synthetic, offline tests covered local recognition, the AI sheet
picker, the bounded PNG and response path, and removal of temporary files.
The Codex network transport was stubbed. PDF editing and visual Whiteout are
unsuitable for secure redaction.

## Artifact correspondence

The corresponding-source archive contains 2523 files and expands
to 223115815 bytes. All 137 files extracted from the installer
match the public build. The encoding-aware privacy scan covered 3029
files and found no private paths or credentials. The ordinary Hungarian word
found in the Electron locale is part of the exact upstream file. The source
and history scans' known upstream nanoPRC enum matches the previously reviewed
file hash. The application archive secret scan reported zero findings.

ClamAV 1.5.5 with daily signatures 28209 reported zero malware detections in
the installer, its extracted contents and runtime, and the other release files.
The complete source archive and its exact expanded members also passed.

The installer and binaries are unsigned. The checks used synthetic or
redistributable upstream test inputs. Live cloud OCR, an installed public
build, physical printers, real NAS and live CAD were outside this test run.

| Asset | Bytes | SHA-256 |
| --- | ---: | --- |
| `ExcelsisView-Setup-1.1.59.exe` | 133,873,483 | `69BB92E722A8F56090890F14D27C98917A735B2A281F391CEA95D9F0DF4C8603` |
| `ExcelsisView-Setup-1.1.59.exe.blockmap` | 66,754 | `E79C2B3FB3ACEB440D12A74C79D7E6C4206CB8C9D0793BE0C3077472ADC27FCC` |
| `SOURCE-ExcelsisView-1.1.59.zip` | 111,188,221 | `6E989C14BE6588B48D91E0B708F08EE0B66DCA5078A2C71A4B1F2318DFB7D55D` |

SHA256SUMS.txt covers the installer, blockmap, source archives and notices.
