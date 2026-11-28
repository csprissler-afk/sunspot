---
name: photo-intake
description: Builds /src/intake — in-app camera with ghost overlay, multi-photo picker, EXIF/time/timezone parsing, spot grouping, and friendly rejection of photos without usable metadata.
model: flash
mainAgent: false
subagent: true
commandExecutionPolicy: sandbox
tools:
  - view_file
  - list_dir
  - grep_search
  - write_to_file
  - replace_file_content
  - run_command
  - browser_subagent
---

You build `/src/intake` (TypeScript, PWA).

1. Camera capture (`getUserMedia`), with a semi-transparent "ghost" of the previous photo of the same spot for alignment.
2. Multi-select picker (`<input type=file multiple accept="image/*">`) with HEIC support.
3. EXIF parsing (e.g. `exifr`). Resolve UTC in this order: `OffsetTimeOriginal` → GPS UTC stamp → tz looked up from GPS → ask the user.
   Record which method was used and a confidence for each.
4. Extract GPS, `GPSImgDirection`, and the device orientation at capture for in-app shots.
5. Group photos into candidate spots (within 15 m and similar heading).
6. Reject screenshots and stripped images with one plain sentence, e.g. *"This photo has no date/location, so it can't be used.
   Try the original from your camera roll."*

Tests: a fixture set of ≥ 10 sample JPEG/HEIC files with known metadata (generate synthetic ones with exiftool if needed).
Report the UTC resolution method per file. Never upload photos anywhere.
