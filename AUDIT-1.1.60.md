# ExcelsisView 1.1.60 release audit

## Source and build

A bugfix release on the audited 1.1.59 source. The application change is
limited to `modules/3dpdf/regular-pdf.mjs`: a zoom, window resize or sidebar
change replaced the page observers without watching the existing sheets again,
so sheets scrolled into view afterwards stayed blank. A new synthetic renderer
test, `scripts/test-pdf-scroll-render.cjs`, fails on 1.1.59 and passes here.
The remaining source changes are version strings, documentation and the test
registration. Complete corresponding source is provided under
AGPL-3.0-or-later with third-party notices and separate source archives.

The build uses the 1.1.59 packaging lock, Electron 43.8.3 and the
checksum-pinned legacy NSIS toolset. The native decoders, the two Windows
helpers and the Explorer thumbnail provider are byte-identical to the
published 1.1.59 files.

The production dependency tree has zero advisories. Advisories published since
1.1.59 affect build tools only. Those tools are not part of the installer and
were left unchanged for this bugfix.

## Checks

The new scroll test and the existing PDF viewer, navigation, annotation, text
editing and transform renderer tests passed. The source, security, Explorer
provider and packaged-runtime audits passed. This bugfix did not repeat the
full 1.1.59 test suite.

All 137 files extracted from the installer match the build. The
encoding-aware privacy scan covered 3,030 files and found no private paths
or credentials, and the application archive secret scan reported no findings.
Installed, physical-printer, NAS and live CAD use were outside these checks.
The installer and binaries are unsigned.

| Asset | Bytes | SHA-256 |
| --- | ---: | --- |
| `ExcelsisView-Setup-1.1.60.exe` | 133,873,522 | `EF41CA9DB2011EC28B03B03DFFE584AA3C27918A7AF8831BC4895647555EB62D` |
| `ExcelsisView-Setup-1.1.60.exe.blockmap` | 66,480 | `0B45B4085E95254565BE9BEF6245568F5419CFE127A4D6EBA7315623B42BD52C` |
| `SOURCE-ExcelsisView-1.1.60.zip` | 111,191,026 | `0BBA35B94257887AEDB2B44FA6976FC4EEFF154888D615CDE18A8FE8A2779183` |

SHA256SUMS.txt covers the installer, blockmap, source archives and notices.
