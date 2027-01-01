# ExcelsisView

ExcelsisView 1.1.60 is a Windows viewer for DXF, DWG, regular PDF, and 3D PDF
documents.

Version 1.1.60 fixes PDF sheets that stayed blank with only "Page N" when
scrolled into view after a zoom, window resize or sidebar change. The sheet
being read now also renders before sheets that were only scrolled past.

Version 1.1.59 keeps ordinary Text mode focused on the word under the
pointer. A PDF that draws each letter separately still gets one editable
target per word. Numbers appear for overlapping labels or covered text.
In Text mode, hold the right mouse button and draw a box. Release it to
choose **Recognize together**, **Move**, or **Delete**. Move lets you drag
the selection as a unit. One undo restores the entire selection. A short
right-click still opens the individual word menu. **Recognize area** and
the left-drag shortcut remain available.

Version 1.1.58 lets you click through cutouts and transparent areas on
regular PDF pages. Right-click a stack and choose **Select underneath**
or drag a numbered handle to reach covered artwork. In Objects mode you
can drag a picture or shape directly. Supported clipped pictures and
paths keep their original clipping outlines when moved or resized.
The toolbar identifies pictures with a matched drop shadow.

Each numbered tab sits by its own outline. Drag it to move, double-click
to edit or right-click for that item’s actions. In Text, right-click and
choose **Resize text**, then drag a corner. A text box also has edge
grips for changing the wrap width. After resizing, dragging moves again.
Area selection hides unrelated outlines until the selection is cleared.

In Text, select a word to change its font, size, color, weight, italic,
underline or strikethrough. **Add text box** accepts a click or a drag.
Use Enter for a new line and Ctrl+Enter to finish. Edited text uses the
closest available bundled font when the original cannot be reused.
In Objects, **Shape** offers outlines and solid fills. Set the line
thickness and both colors before drawing or on the selected shape.
Use Ctrl+X to cut artwork or text, Ctrl+V to place artwork or paste text
inside a text box, and Ctrl+Z to undo.

Version 1.1.57 improves regular PDF editing on dense drawings and rotated
scans. Double-click a word to edit it, or drag around several words to
move them together. Nearby overlapping items have numbered handles.
Protected documents open for viewing with editing disabled.

Version 1.1.56 restores text-first PDF recognition, independent word
targets, and precise movement of unchanged native words. Printed scans use
background local OCR with rotation recovery. The optional AI OCR command
uses the owner-configured Codex CLI and reuses the Print sheet picker.
Setup instructions are in `AI-OCR-README.md`.

Version 1.1.55 adds Text and Objects modes, numbered handles for overlapping
items, graphic copy and paste, and regular PDF page and drawing tools.
Single PDF printing has its own settings, a thumbnail sheet picker, area
printing and explicit clipping warnings. PDF tabs show filenames. The
scroll thumb previews the target page and hides after five idle seconds.

Version 1.1.54 brings in the document-view navigation boundary that public
1.1.52 added: each document view may only load its own entry page, navigation
anywhere else and embedded webviews are blocked (new windows were already
denied). Build tooling: cross-spawn 7.1.2 and minimatch 11.0.12 fix newly
published advisories; the dependency gate (`scripts/audit-dependencies.cjs`)
now requires a clean production tree and allows only the exact, reviewed,
non-critical tar/glob build-tool advisories listed in
`scripts/dependency-audit-exceptions.json`, which expire on 2027-03-11.

Version 1.1.53: Explorer's **Batch print PDFs with ExcelsisView** also appears
on folders. Selecting one or more folders opens one batch-print window with the
PDFs directly inside each folder (folder order, then name order; subfolders are
not searched). Folders without PDFs are skipped silently (a selection with no
PDFs at all opens nothing); beyond 100 PDFs the first 100 are listed and a
notice says so.

Version 1.1.52: **Offset All Thread Holes** now defaults to -0.5 mm, so thread
holes shrink (Ø5 becomes Ø4); positive values still enlarge them. Selecting a
hole or feature in the DXF drawing scrolls the feature list on the right to the
selection (a later manual scroll is kept until the selection changes). The PDF
toolbar shows the full file name like the DXF side, wrapping instead of
clipping. PDF opening and Next/Prev are faster, especially on a NAS: each step
reads the file once (the 3D check uses those bytes) and the folder listing is
reused and refreshed in the background instead of before every step. Typed
FreeText annotations (for example blue typewriter text from other PDF tools) are
double-click editable in place and saved back into the annotation; page text
hidden under a white cover annotation is no longer selectable through it.
Labels changed by older Viewer versions (old text and a raster cover patch left
under the new text) now edit cleanly, without remnants of the earlier label.
DXF/DWG **Rename**, **Delete** and **Cut File** stay disabled while Previous/Next
is still loading the next folder file, so they can no longer act on that file
while the previous drawing is shown (PDF already behaved this way). A second
DXF Save pressed while the first is still being written now waits for it
instead of failing with "A document write is already in progress".
Electron is updated to 43.8.3 (same Chromium 150.0.7871.250) for its fix
distrusting compromised eMudhra intermediate certificates; the build-only
undici and fast-uri pins are refreshed for newly published advisories.

Version 1.1.51: after **Delete File** (recycled or permanently deleted, e.g. on
a NAS) the viewer opens the next file of the same type in that folder, or the
previous one when the deleted file was last, skipping files open in other tabs;
the status line names the deleted and the opened file. Only when no other file
remains does the view clear. A tile that continues this way is kept open.
DXF holes have a **Change all same size holes** tickbox: it selects every hole
of exactly that diameter, and Diameter/Radius **Set** then resizes them all in
one undoable step; unticking returns to the original hole. New toolbar button
**Offset All Thread Holes** finds holes drawn at a standard metric tap-drill size
(M3 Ø2.5, M4 Ø3.3, M5 Ø4.2, M6 Ø5, M8 Ø6.8, M10 Ø8.5, M12 Ø10.2, M14 Ø12, M16 Ø14,
M18 Ø15.5, M20 Ø17.5, M22 Ø19.5, M24 Ø21; ±0.01 mm), lists them per size with a
tickbox and offsets the chosen ones by one prompted amount (default 0.5 mm,
per side like Offset: Ø5 becomes Ø6). It is one undoable step; offsets that
would close a hole are refused. Its **Batch** tickbox instead processes every DXF
in the folder without a size list: each file is opened, all detected thread
holes are offset and the file is saved immediately (not undoable with Ctrl+Z).
Files without thread holes are not rewritten, files open in another window are
skipped and reported, and the view returns to the starting file. Below 1050 px the toolbar shows short labels
("Racetrack", "Thread Holes"); the single-row toolbar now needs 2100 px.

Version 1.1.50 fixes the Explorer right-click **Batch print** and **Merge PDFs**
commands for multi-file selections. Earlier registrations passed no file to
ExcelsisView, so batch print opened the launcher and merge reported that fewer
than two PDFs were selected. Windows now starts the command once per selected
PDF; ExcelsisView gathers those files (about a second after the last one) into
a single print or merge window, and only opens it after its startup integrity
checks finish. Paths containing spaces are passed intact.

Version 1.1.49 fixes double-click text replacement in ordinary PDFs: the first
typed character is kept while the label is prepared, adjacent fragments of one
label are edited together, and replacement text uses the complete bundled
Unicode editing font for preview and Save. Object separation now uses the same
optimized PDF.js rendering program as the page, so repeated edits and reopened
files no longer leave old glyphs behind. Selection properties sit in the editor
toolbar in place of the creation tools instead of floating over the page.
Each folder tab has its own **×**: it closes only that folder's documents, asks
Save/Discard changes/Cancel for each edited one in turn and stops on Cancel.
This replaces the separate 1.1.45 **Close tabs** button. Printing sets exact
physical page geometry, uses landscape for all-landscape jobs and applies fit
margins once; in-app Print includes current edits and view rotation. Explorer's
**Merge PDFs with ExcelsisView** takes two or more PDFs from one folder, opens
one review window (default order: oldest modified first; reorder or rotate),
and Save writes `Merged.pdf` (or the next free `Merged (n).pdf`) beside them
without a save prompt and without changing the originals. Physical printer
drivers and the installed Explorer menu still need on-site acceptance.

Version 1.1.48 improves regular-PDF editing. Native text replacement removes
the original glyph strings from the page content, preserving cursor advance,
other content and shared-form placements instead of only adding a cover.
Unsupported/ambiguous content fails without saving over the original. Hidden
duplicate text runs from older cover-and-add edits are consolidated for selection.
Native-image hit boxes use their actual placement rather than inflated duplicate
operation boxes. Small selections reuse the original page bitmap where possible.
A labelled selection panel offers multiline text, font size/style/family, colour,
spacing, dimensions and opacity; focused inputs retain decimal drafts and carets.
Size changes fit glyph bounds without shifting the baseline. Rectangle, ellipse
and opaque area Whiteout tools support undo/redo and Save. Whiteout covers all
visible pixels, including graphics, but is explicitly **not secure redaction**.
Native text removal
currently rejects inline-image content streams and unsupported font mappings.

Version 1.1.47 adds **Cut File** after Delete File in DXF, DWG and PDF (including
3D PDF). Edited files get Save and Cut / Discard changes and Cut / Cancel.
Failed Save or Cancel does not change the clipboard. Cut uses a Unicode Windows
file data object, not a text path, so Explorer can paste it as a move. The
view stays read-only, with a Cancel Cut button, until completion/cancellation.
Only the moved file is removed from the viewer; the module window and other
tabs remain, including an empty session ready for reopening the pasted file.
Copies, failed pastes and unavailable NAS paths never count as successful moves.
For Windows' unoptimized paste protocol, both successful MOVE receipts are
required before removing the unchanged original with one exact nonrecursive
file operation; any failure stops without retry or folder cleanup. The helper
is a bounded, one-hour, desktop OLE service, not a document decoder; it never
parses drawing contents. Clipboard replacement/cancellation unlocks the view.
Real Explorer/NAS interoperability still needs environment-specific acceptance.

Version 1.1.46 offers a **second, separate permanent-delete warning** when
Windows cannot recycle the current file (including network locations).
Cancel is the default. Canceling keeps the file and any unsaved edits open.
Only explicit approval permits a one-path, nonrecursive file unlink after
rechecking the current owner and file identity. Directories and symlinks are
rejected. Failure stops and displays the error, without retrying or removing
folders/neighboring files. Real NAS permission/locking acceptance is still
environment-specific; no network recovery-folder feature is enabled.

Version 1.1.45 adds **Close tabs** at the end of each module's folder tab bar.
It closes every open document in that module, including files beyond the six
visible tiles, without deleting any file. Each edited file gets its own
Save/Discard changes/Cancel prompt. A later Cancel or failed save keeps all
tabs open; earlier successful saves stay saved. Editors are paused during the
transaction to prevent late keyboard/pointer changes. The module window stays
open and can receive new files afterward.

ASCII DXF exports with the `EXCELSIS-DXF-META-V1` group-code-999 comment block
show the real disk filename and embedded `fullFilename` underneath each other
in the File panel, tile captions and opened-file list. Metadata is display-only:
it never changes Save/Rename/Delete paths or ownership permissions. Our DXF
serializer retains the original metadata/ownership comment values. Missing,
malformed, ambiguous or oversized metadata is ignored without blocking the
drawing. See `modules/dxf/METADATA.md` for the reader contract. Other CAD tools
may discard 999 comments when re-exporting DXF.

Version 1.1.44 shows up to five trailing folders in the title-bar tabs when
space permits. Crowded tabs drop older leading folders before middle-shortening
the last three names; full paths remain in tooltips and tile captions keep
their three-folder suffix. Right-click a tab outside its small dropdown arrow
for **Open folder**, which opens that tab's folder in Windows Explorer only
when selected. The arrow remains the opened-file list. Both menus preserve
the current document and its view, including secondary native editors.

Version 1.1.43 keeps the current document visible when opening a folder tab's
file list. The dropdown overlays the selected editor rather than hiding it;
the same arrow, Escape, or an outside click dismisses it without switching
files or changing the view. Clicking a filename performs the actual switch.
The current file is marked in the list, keyboard navigation is supported,
and file-close Save/Discard/Cancel protection remains. This applies to DXF,
DWG, regular PDF and 3D PDF, including secondary native editor views.

Version 1.1.42 keeps DXF/DWG drawings centered and fitted when opening tiles
after resizing the overview or when the toolbar changes the viewport size.
Canvas layout changes are observed directly. Fitted views refit to the final
viewport; deliberate pan/zoom retains the same model point at the center and
the same zoom, without changing geometry, edits or history.

Version 1.1.41 fixes tile-to-editor sizing and overview return. DXF/DWG files
loaded in hidden views defer their first fit until the viewport has a real
size. Hidden regular-PDF editors no longer wait for display animation frames
before finishing their load. Only the selected native editor is attached to
the module window; hidden editors are throttled after preview preparation.
The grid button retains existing previews and refreshes only the file being
left, instead of rebuilding every image. Unchanged previews, tabs and tile
elements are reused, and unresponsive status checks cannot hang header actions
indefinitely. Busy operations, edits, folder paging and close confirmations
remain protected.

Version 1.1.40 sizes folder tabs to their path text instead of stretching a
single tab across the header. Multiple tabs share the available width only
when they need it; crowded labels still middle-shorten individual folder
names and keep full-path tooltips. Widening the window restores the full text.

Version 1.1.39 uses one module window each for DXF, DWG and PDF. Opening a
second file shows a read-only fitted-preview overview, with at most six tiles.
Further opens replace only the sixth tile; older documents remain available
in their folder tab's dropdown. Click a tile or its arrow to return to its
normal editor; the grid button returns to the overview. Each folder has its
own automatically compacted title-bar tab, beside native Windows caption
controls. Tabs and transparent tile captions show the last three folders,
shortening each folder name in the middle only when needed, with full-path
tooltips. Very many tabs can be scrolled horizontally.

Tile X closes the document without deleting its file. Unsaved DXF/PDF closes
offer Save, Discard changes and Cancel; a failed/canceled save keeps the
document open. Switching documents retains edits, selection, history and
navigation. Canceling a module close retains all its tabs. The normal folder
Previous/Next buttons and Left/Right shortcuts remain, scoped to the current
format. Explorer batch opens and multi-file PDF selection/drop are supported.
Previews use local vector/PDF/WebGL rendering, not network thumbnail caches.
Clean overflow renderers may be unloaded and restored on selection; dirty
sessions are kept. Session tabs are not restored after restarting Viewer.
DWG Save As opens the editable copy in the DXF module and keeps its original
DWG session. Existing navigation, manual macro updates and policy protections
remain included.

Version 1.1.38 uses a buffered drawing preview during DXF/DWG pan and zoom,
with a lower-resolution refill when the view leaves the buffer. Off-screen
geometry is culled conservatively. Full native-resolution detail returns on
pan release or after a short wheel pause; snapping, measurement, selection
and saved geometry keep the original coordinates. Drawing layers have a
bounded pixel budget, and oversized resting displays retain direct native
rendering. Recents is now the first normal toolbar button before Save in
DXF, DWG and PDF. PDF folder Previous / file counter / Next controls are in
a centered bottom bar, separate from page navigation. The existing network
Thumbs.db prevention and opt-in Update macros action are preserved.

Version 1.1.37 fixes missing DWG/DXF geometry in nested blocks and forward
block references. The LibreDWG ASCII-DXF writer no longer skips block
definitions following older polyline sequences. Old conversion caches are
invalidated. Referenced block expansion has cycle, depth and size limits.
The opt-in Update macros action from public 1.1.36 is retained; it never
installs macros in the background. Same-major runtime/build dependencies
are refreshed to their patched versions.

Version 1.1.36 improves 3D PDF navigation: wheel zoom tracks the picked
surface point and can inspect small parts in spread-out assemblies; close-up
pan and rotation have bounded speed boosts. Existing mouse gestures remain
middle-drag rotate, Alt+middle-drag roll, right-drag pan, and wheel zoom.

Version 1.1.34 adds same-size multi-contour parameter editing for holes,
straight racetracks, rectangles and rounded rectangles. Selection size fields
accept comma or dot decimals and retain 0.1-step up/down controls.

Version 1.1.33 attempts to apply Windows' network thumbnail-cache storage
policy for the current user during installation and packaged-app startup.
When Windows permits the write, Explorer avoids network `Thumbs.db` caching.
Some user profiles restrict the policy key so neither normal startup nor an
installer running under a different administrator account can configure the
actual user's policy. In that case the cache prevention is NOT active.
Thumbnail display stays enabled; local thumbnail caches are not disabled.
The policy affects Explorer for that Windows user, not only ExcelsisView files.
There is no switch. Any pre-existing user/machine value is preserved; if an
explicit policy conflicts or Windows denies access, Viewer does not override it.
Startup records the outcome in local `NetworkThumbnailCachePolicy.json` beside
the app's local settings, without document paths or process output.

Uninstall restores original absence only for a still-unchanged value Viewer
created for the invoking Windows user; upgrades keep ownership. Later policy
changes to that policy key retire ownership conservatively. An identical write
that Windows treats as a no-op cannot be distinguished from an unchanged value.
Other Windows user profiles are not enumerated or modified on uninstall.
Existing `Thumbs.db` files are not deleted, and already-open Explorer handles
are not forcibly closed. Close affected Explorer windows or sign out/in if an
old handle persists. This is preventive, not a forced-unlock operation.
See [Microsoft's network thumbnail-cache policy](https://learn.microsoft.com/en-us/windows/client-management/mdm/policy-csp-admx-thumbnails#disablethumbsdbonnetworkfolders).

Version 1.1.32's Left/Right previous/next-folder-file shortcuts are retained for
DXF, DWG and PDF. PDF file buttons are separate from page navigation. Typing,
dialogs, modified/repeated keys and busy operations do not trigger a file change;
unsaved DXF/PDF edits retain the existing save/cancel protection.

Version 1.1.31 adds Mirror and Scale to regular PDF pages. Mirror flips left/right
or top/bottom; Scale uses linked or independent X/Y percentages (1-1000%). Both
can target the current page or all pages and save a new copy, including unsaved
editor changes and the current view rotation. The original and existing target
files cannot be overwritten by these tools. Vector/text content stays vector/text;
cropped and rotated pages and supported annotation appearances move with it.
Scale changes the physical page size as well as the content, not the zoom.
Interactive forms, signatures, multimedia and unsupported annotation types are
rejected without saving; the tools do not flatten them or transform 3D models.

Version 1.1.30 adds Rename File and Delete File after Discard Changes in the
CAD toolbar and shares these controls with PDF (including 3D PDF). Rename
prefills the full filename, selects its basename for easy editing, preserves
unsaved edits, keeps the file type/folder, and never overwrites another file.
Delete first requires confirmation and tries the Windows Recycle Bin.
Since 1.1.46, failure offers a separate native permanent-delete warning;
it never silently falls back to permanent deletion or recursive cleanup.
Both actions update Recents and require the current file not to be open in
another window. PDF also gains Discard Changes.

The CAD toolbar places Fit and Show Original after Rotate, and Connect with
racetrack directly after Add Chamfer/Fillet. When the toolbar uses two rows,
the second always begins with Dissolve. Chamfer/fillet, contour repair/removal,
and racetrack are hidden for read-only DWG views and remain DXF-only.

Version 1.1.29 introduced Recents in every document window. Its button is now
in the toolbar before Save, not over the right-hand scrollbar. The
closable near-full-window popup shares local history across windows, shows
only the current DXF, DWG or PDF section, and supports file/folder search.
Selecting a recent entry focuses an already-open document or adds it to its
module window, preserving current unsaved edits. History starts with this version,
stays on this computer, and retains up to 60 files per section.

The DXF editor also adds Connect with racetrack: pick two snapped vertices,
circle centers, or arbitrary points as the rounded end centers. Choose
Straight or Curved, edit track width or its linked end radius, and independently
set the curved centerline radius and left/right bend. A live dialog preview
shows the result. Curves use the minor arc (up to 180 degrees), require a curve
radius at least half the point spacing and greater than the end radius, and
save as closed LWPOLYLINEs with exact circular bulges. Source geometry stays
unchanged; additions support Undo before Save. DWG remains read-only; use
Save As to create an editable DXF.

The build-only js-yaml override is 4.3.2 to address
[GHSA-2883-xcg3-v3hh](https://github.com/advisories/GHSA-2883-xcg3-v3hh).

Version 1.1.28 adds a parameterized Add Chamfer/Fillet command to the DXF
editor. It accepts either two connected selected LINE entities or one
click-picked straight-sided polyline/shared-LINE vertex. Chamfer size is an
equal setback along both edges; fillet size is the exact tangent radius. The
command trims the adjacent edges, writes exact LINE/ARC or LWPOLYLINE bulge
geometry, preserves entity layer/style metadata, participates in Undo and
normal DXF Save, and rejects arc-adjacent, collinear, ambiguous, or oversized
corners before changing the drawing.

Version 1.1.27 adds a Non-uniform checkbox to percentage and line-reference
scaling. Percentage mode switches between one factor and independent X/Y
percentages. Line mode switches between uniform target-length scaling and a
parallel target length plus a perpendicular percentage (100% is unchanged).
The line defines the scale axes, not a drawing rotation; both modes stay
anchored at the drawing origin and preserve exact elliptical geometry.

Version 1.1.26 keeps connected CAD geometry closed when the drawing is scaled
by different X and Y factors. Circular arcs, circles, and polyline bulges become
mathematically exact DXF ellipse entities instead of retaining an incompatible
geometric-mean radius; the viewer uses a smooth sampled preview while the saved
DXF retains the exact conic. Uniform scaling and scale-from-line keep their
existing circular ARC/CIRCLE and bulge behavior. Wrapped partial DXF ellipses
are also distinguished correctly from full ellipses. The live dependency gate
additionally pins patched `@xmldom/xmldom` 0.8.15 and `fast-uri` 3.1.7 after
new advisories superseded the previous build-only dependency versions.

Version 1.1.25 makes Update Center compare the currently installed application
versions with the validated latest public releases. It reads the fixed Viewer
and Helper NSIS uninstall identities from the Windows registry, displays
Installed and Latest values for both products, and distinguishes Install,
Update available, Up to date, and Installed version is newer. Equal or newer
installed versions disable the action, and the main process repeats the check
immediately before any download to prevent stale-page downgrades. The Helper's
public artifact suffix (for example `1.4.8-public.1`) is displayed but correctly
compared using its installed application version (`1.4.8`).

Version 1.1.24 keeps the CAD Rotate button as the existing one-click 90-degree
clockwise operation and adds a split menu for signed-degree rotation and
horizontal alignment from a selected straight line or straight polyline
segment. Rotations remain centered on the drawing body and are serialized into
saved DXF output. The launcher now exposes separate DXF, DWG, and PDF choices,
plus a constrained Update Center for ExcelsisView and Excelsis Helper. It reads
only the two fixed public GitHub release feeds, accepts immutable full releases,
downloads into the user's Downloads folder, verifies the release SHA-256,
exact byte count, and PE signature, and only then asks Windows to run the
installer.

Version 1.1.23 opens only the active DXF/DWG model or paper space, preventing
translated model/layout duplicates from being drawn side-by-side. Large
read-only DWGs use cached batched canvas paths, indexed pointer hit-testing,
bounded feature-list DOM output, and defer editable contour analysis until
Save As DXF. The supplied 3.76 MB regression drawing therefore keeps 46,001
active expanded entities instead of drawing 90,258 entities from both spaces.

Version 1.1.22 keeps DXF toolbar button labels on one line when the application
window narrows. The toolbar compacts first, then automatically becomes two
rows instead of scrolling or allowing labels to escape below their button
boxes; regular PDF and 3D PDF behavior is unchanged.

Version 1.1.20 makes the generated Three.js/pako/browser-buffer runtime fully
reproducible from pinned source tarballs, replaces Three.js object-identifier
randomness with Web Crypto, narrows the nanoPRC image decoder to its declared
JPEG/PNG formats, and keeps all file-controlled allocation arithmetic wide and
checked. The focused UUID, image-decoder, synthetic PRC/PDF, and existing
security tests run automatically before packaging.

Version 1.1.19 keeps the installer as one standalone offline executable while
placing the non-runtime corresponding-source archives beside it instead of
nesting more than 137 MB of already-compressed development sources inside the
NSIS payload. All application runtimes, native decoders, Explorer integration,
licenses, and notices remain in the installer; the adjacent sources remain the
exact AGPL/GPL compliance materials for redistribution.

The release also uses PDF.js 6.2.108 and Electron 43.8.3, keeps PDF.js dynamic
evaluation and scripting disabled in every production loader, and retains the
isolated native-parser and exact packaged-runtime gates.

Version 1.1.18 evaluates Auto print orientation independently for every page.
Mixed A4 portrait and A3 landscape sheets remain one ordered, collated,
duplex-capable printer job; landscape content is rotated inside the physical
sheet coordinate instead of splitting the document into separate spool jobs.
Manual Portrait and Landscape continue to force every selected page.

Version 1.1.17 adds a shared in-app and Explorer-batch print preview with exact
Auto/Portrait/Landscape orientation, margins, actual/custom scaling, printable-
area fitting, and borderless paper-edge fitting. PDF pages render from the
source at selectable 150/300/600 DPI instead of printing the current viewer
canvas; large jobs adapt within explicit memory limits. The regular PDF viewer
also uses higher adaptive supersampling for crisper technical text while keeping
the existing smooth compositor zoom.

Version 1.1.16 adds distinct Royal Vivid DXF, DWG, and PDF identities while
keeping the red ExcelsisView launcher unchanged. Viewer titlebar/taskbar icons
follow the currently open format, including DXF/DWG navigation and DWG-to-DXF
Save As. Windows Explorer uses the matching per-format icon as its fallback in
Details, List, and other modes where it does not display document thumbnails;
thumbnail-capable views continue to use the existing thumbnail provider. The
release also pins the fixed brace-expansion 5.0.9, fast-uri 3.1.7, and Undici
6.28.0/7.29.0 transitive build dependencies after the current advisory gate
identified their superseded versions.

Version 1.1.15 automatically detects whether a 3D PDF embeds PRC or ECMA-363
U3D. PRC continues through nanoPRC; U3D is extracted in a background worker
and decoded by the pinned Apache-2.0 U3D reference implementation behind the
same native AppContainer, Job Object, resource, cache, and scene-complexity
limits. Both formats use the same assembly tree, component selection,
hide/isolate/delete, opacity, edge, fit, pan, zoom, and quaternion-rotation
viewer. U3D JPEG/PNG texture dimensions, pitches, component counts, input
reads, allocations, reallocations, resize buffers, and render copies now pass
through checked size boundaries. Null output pointers in the animation and
subdivision paths are rejected before dereference, and mandatory hostile tests
cover overflow, excessive dimensions and pitches, allocation failure, and
truncated JPEG/PNG texture continuations.

Version 1.1.13 keeps the in-place regular-PDF Save button and compact Save As
menu, and improves image OCR typography. Every editable word is now painted as
one uniformly transformed text run with normal kerning; related small words
share the same mask-selected font, size, scale, and spacing. Editable SVG text
also exposes normal glyph overhang so the final character is not clipped by
its word box. A bundled light sans family plus remembered per-box regular,
bold, slanted, bold-slanted, color, and character-spacing controls provide
closer manual fine tuning.

Version 1.1.10 gives embedded PDF text priority over overlapping background
image objects, while the image remains selectable outside known text zones.
Double-clicking text opens an in-place editor on the page; Enter applies the
edit, Escape restores the previous text, and the toolbar stays synchronized.

Version 1.1.9 automatically edits embedded PDF text directly and falls back
to offline OCR only for raster text. Native edits preserve the embedded font,
font size, horizontal scale, character spacing, rotation, baseline, and fixed
left edge. OCR results are split into smaller independently editable words and
use per-word visual typography matching.

Version 1.1.8 makes the uniform selected-contour Offset use the same exact
bounding-box transform as Per direction with equal X/Y values. Open or
otherwise unrecognized straight contours now grow or shrink by the requested
millimetres on every side instead of using aspect-dependent radial scaling.

Version 1.1.7 extends the opt-in less-safe chamfer/fillet cleanup to complex
branched outer-offset exports. It only activates when at least four coherent
short bridges isolate one unique global exterior contour; slot cleanup and
strict mode keep their previous behavior. Repeated contour analysis is now
non-mutating, and Save As notifies other windows when overwriting an open DXF.

Version 1.1.6 adds a compact Save As menu beside the DXF Save button and an
opt-in relaxed chamfer/fillet cleanup mode. Relaxed cleanup accepts only
unambiguous pairs of nested closed contours with matching shape and a nearly
uniform offset of 2 mm or less, including drawings whose short cross-bridges
vary around corners. Strict bridge-proven cleanup remains the default.

Version 1.1.5 keeps expensive DXF contour analysis, 3D PDF decoding and mesh
preparation, PDF.js rendering, OCR, image separation, and inpainting away from
the window UI event loop. It also reduces redundant DXF redraw, hit-testing,
feature-list DOM work, and regular-PDF render contention so controls remain
responsive while documents are processed.

Version 1.1.4 adds a fixed lower-left X/Y coordinate-system indicator and a
zoom-aware royal-purple marker at the DXF world origin `(0, 0)`. The origin
marker remains legible over geometry by keeping a black gap between its center
dot and outer ring.

Version 1.1.3 preserves the source font metrics and left anchor when native PDF
text is edited. DXF selection is now red, arc and bulge bounds use exact
quadrant extrema, safe contours support independent X/Y offsets, and
measurement mode adds arc-center, quadrant, and tangent snaps.

Version 1.1.2 added smooth live PDF zooming, remembered multi-PDF batch-print
settings with a first-document preview, conservative removal of narrow
duplicated DXF chamfer/fillet contours, and persistent dissolved DXF entities
until the user explicitly chooses Rebuild.

Copyright in the authored ExcelsisView product code is licensed under the GNU
Affero General Public License version 3 or later
(`AGPL-3.0-or-later`). The complete license text is in `LICENSE.txt`.

Third-party components are not relicensed by this declaration. In particular,
nanoPRC is `AGPL-3.0-or-later`, LibreDWG is `GPL-3.0-or-later`, the U3D
reference implementation is `Apache-2.0`, and the other bundled libraries
retain the individual licenses listed in `THIRD_PARTY_NOTICES.md`.

Corresponding-source contents and the clean Windows build procedure are
documented in `SOURCE.md`.
