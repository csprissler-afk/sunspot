# Task Brief — Phase 1b: Photo Intake

- **Agent:** `photo-intake` (`model: flash`, workspace: `branch`)
- **Owned directory:** `/src/intake` (write only here; never edit `/contracts`)
- **Contracts:** `contracts/types.ts` (`PhotoRecord`, `PhotoRejection`, `PhotoRejectionReason`, `UtcResolutionMethod`, `SpotCandidateGroup`)
- **Reference fixtures:** `contracts/fixtures/picton_reference.json` (site reference); create synthetic sample fixtures inside `/src/intake/__fixtures__/`
- **Contract changes:** If anything in `/contracts` must change, stop and write `docs/contract-requests/<date>-photo-intake.md`.

## Scope & Deliverables

Build the on-device photo intake module and PWA UI components in `/src/intake` (TypeScript, Vite PWA; photos never leave the device):

1. **EXIF & UTC Metadata Parser**
   - Support JPEG and HEIC/HEIF inputs (e.g., `exifr`; document bundle size and why a ≤ 50-line implementation won't do per `.agents/rules/project-rules.md`).
   - Resolve UTC strictly in fallback order:
     1. `DateTimeOriginal` + `OffsetTimeOriginal` (`offsetTimeOriginal`)
     2. `GPSDateStamp` + `GPSTimeStamp` (`gpsTimestamp`)
     3. `DateTimeOriginal` + timezone looked up from GPS coordinates (`gpsTimezoneLookup`)
     4. Explicit user confirmation (`userProvided`) when local time exists without offset/GPS UTC.
   - Return `utc` (ISO 8601 `Z`), `utcMethod`, and `utcConfidence` (0–1) on every `PhotoRecord`.
2. **Location & Orientation Extraction**
   - Extract GPS (`lat`, `lon`), `GPSImgDirection` (`headingDeg`, 0 = north clockwise), and capture-time device orientation (`headingDeg`, `devicePitchDeg`, `deviceRollDeg`) for in-app camera shots.
3. **Friendly Rejection of Unusable Images**
   - Detect screenshots, messaging-app forwards, and images missing usable date/location metadata.
   - Return `PhotoRejection` with one plain-language sentence telling the user what to do next and zero technical jargon (never mention "EXIF").
4. **Candidate Spot Grouping**
   - Group accepted `PhotoRecord[]` into `SpotCandidateGroup[]` (within 15 m haversine distance and compatible heading, degrading cleanly when heading is absent).
5. **PWA Capture & Picker UI Components (exported from `/src/intake`, using React)**
   - Add React (`react`, `react-dom`, `@types/react`, `@types/react-dom`, `@vitejs/plugin-react` as needed — Phase 1b only; `/src/engine` remains framework-free) and document exact dependency sizes in your Implementation Plan.
   - In-app camera (`getUserMedia`) with a semi-transparent "ghost" overlay of the previous photo for the same spot to line up repeat shots.
   - Multi-select album picker (`<input type="file" multiple accept="image/*,.heic,.heif">`) supporting single upload and batch selection.
   - Accessible UI: Okabe-Ito palette, tap targets ≥ 44 px, contrast ≥ 4.5:1, one ask per screen, no jargon.
6. **Tests (`/src/intake/*.test.ts`)**
   - Fixture suite of **≥ 10 sample JPEG/HEIC files** with known metadata covering every UTC resolution path plus stripped/screenshot rejections and spot grouping.
   - Print a per-file report of resolved `utc` and `utcMethod`. Provide a local test/preview path so the human can test 20 real yard photos entirely on-device.

## Acceptance Criteria (SPEC §8 + agent spec)

- **SPEC §8 (Phase 1b):** 20 real photos parsed; correct UTC on all with EXIF; clear rejection of stripped ones.
- Automated Vitest suite passes on ≥ 10 synthetic JPEG/HEIC + stripped fixtures, reporting UTC resolution method per file.
- Zero network uploads of photos (all parsing and previews stay local in browser memory).
- Passes `verifier` independent checks (including photos without timezone, DST timestamps, stripped files) and `ux-reviewer` checks on the intake UI.
- `npm run typecheck` and `npm test` pass with full command output pasted in walkthrough.

## Gate & Workflow

1. Submit an **Implementation Plan** artifact (including exact runtime dependency sizes/justifications) before writing code and wait for lead approval.
2. Implement in your `branch` worktree and paste exact test commands + output in your walkthrough.
3. Lead will run `verifier` and `ux-reviewer` before merging.
