# Task Brief — Phase 2: Tier A Shadow Analysis + Result Card

- **Agent:** `shadow-analyst` (`model: pro`, workspace: `branch`)
- **Owned directory:** `/src/analysis` (write only here; lead coordinates any thin app-shell wiring in `src/main.ts` or shared UI mounting; never edit `/contracts`, `/src/engine`, or `/src/intake`)
- **Contracts:** `contracts/types.ts` (`Spot`, `Observation`, `HorizonMask`, `DayResult`, `SeasonSummary`, `PhotoRecord`, `LeafState`)
- **Engine inputs:** `/src/engine` (`sunPosition`, `evaluateDay`, `seasonSummary`, `svf`)
- **Intake inputs:** `/src/intake` (`PhotoRecord`, `SpotCandidateGroup`, `PhotoIntakeFlow`)
- **Confirmed Android Photo Picker constraint (Option 1):** Field testing on Galaxy S23 Ultra + Chrome confirmed Android's photo picker strips EXIF GPS (`20261124_105012.jpg` → `1000039883.jpg`). Therefore **never reject a photo for missing GPS when a spot location is set** — reject only for a missing or unusable timestamp. Phase 2 UI must let the user set/confirm the spot location (via browser geolocation or map/pin coordinates, defaulting cleanly for the active spot) and attach GPS-less timestamped photos directly to that spot.
- **Contract changes:** If `/contracts` must change, stop and write `docs/contract-requests/<date>-shadow-analyst.md`.

## Scope & Deliverables

### 1. Tier A Lit/Shaded Classification & Spot Re-Identification (`/src/analysis`)
1. **Spot Re-Identification (`reidentifySpot`):**
   - Given photos for one spot and the user's tap `(x, y)` in a reference photo, propose the corresponding `(x, y)` in other photos of the same spot via feature/patch matching (e.g., ORB/FAST+BRIEF or normalized cross-correlation) and return a confidence `[0, 1]`.
   - Below `0.7` confidence, signal the UI to ask for a 1-tap confirmation from the user.
2. **Classical Luminance/Chroma Classifier (`classifyPointClassical`):**
   - Pure on-device classifier (zero network calls) inspecting a patch around the tapped point vs the scene's sunlit and shaded clusters (luminance + chromaticity — shadows on outdoor surfaces are darker and bluer).
   - **Dappled light rule:** if local patch variance is high, return `confidence < 0.5` rather than guessing.
   - Emits `Observation` (`kind: 'lit' | 'shaded'`, `confidence`, `sunAzDeg`, `sunElDeg` from `/src/engine`, `leaf` from date with default PEC May 20–Oct 20 leaf-on + override).
3. **Optional Opt-In Gemini Vision Classifier (`classifyPointGemini`):**
   - Runs **only with explicit user consent** (never called automatically or during default tests).
   - Strips all EXIF/GPS metadata and sends **only the cropped image patch** needed around the marked point.
   - Returns the same `Observation` shape with `confidence`.
4. **Horizon Mask Updater (`applyObservationsToMask`):**
   - Starts from `[0, 90]` per 1° bin (`lo`, `hi`, length 360) per `leaf` (`'on'` | `'off'`).
   - Applies high-confidence Tier A observations: `lit` → `hi[A] = min(hi[A], E)`, `shaded` → `lo[A] = max(lo[A], E)` (ignoring or down-weighting `confidence < 0.5` dappled observations).
   - Computes "enough photos" status per SPEC §2 (bins along the growing-season sun path narrowed to `≤ 5°`).

### 2. Public Shadow-Detection Benchmark (No Manual Yard Labels Required for Gate)
- **Dataset:** Use **SBU Shadow Dataset** (Stony Brook University, Vicente et al., ECCV 2016 — 638 manually annotated test images with binary shadow masks; academic/research non-commercial use) and/or **ISTD / ISTD+** (Wang et al., CVPR 2018 — 540 outdoor test triplets with ground-truth masks; academic/research non-commercial use).
- **Storage & hygiene:** Store downloaded datasets **outside `/src`** under gitignored `data/shadow-benchmark/`. **Never commit dataset images to git.** Record exact dataset source URL, version/split, and licence in `docs/shadow-benchmark-report.md`.
- **Automatic ground-truth point sampling:** Deterministically sample balanced lit and shaded interior points (eroding 2–3 px from mask edges so ground truth is unambiguous; fixed seed, ≥ 200 sampled points across ≥ 50 held-out test images) plus a separate edge/dappled subset to verify low-confidence abstention (`confidence < 0.5`).
- **Reporting:** Run both the **classical** classifier and (opt-in when `GEMINI_API_KEY` is provided) the **Gemini** classifier on the exact same sampled test set. Report **accuracy AND full confusion matrices** (TP, FP, TN, FN, precision, recall, F1, abstention rate) in `docs/shadow-benchmark-report.md`. Ship whichever performs best on-device (keeping classical default and Gemini opt-in).
- **Human yard photos:** Deferred to a later real-yard ground-truth validation pass — **not** a Phase 2 gate blocker.

### 3. Result Card & Season-First End-to-End UI (`/src/analysis/components/`)
- Build the React **Spot Tap** step and **Result Card** (SPEC §5):
  - **Default view is the growing season (May–Sep)**, with expandable single-day view & technical `Details` link.
  - Shows direct sun hours as a range when bins are uncertain (`"5.5–6.5 h"`), plain category (`FULL SUN ≥6 h` · `PART SUN 3–6 h` · `SHADE <3 h` · `UNCERTAIN`), local arrive/leave clock times with timezone, `kWh/m²` (clearly labeling **clear day** vs **typical day**), peak `W/m²` at local time, and `DLI` (`mol/m²/day`).
  - SVG graph (`W/m²` vs local clock time) using **Okabe–Ito** palette (`#E69F00` sun, `#0072B2` shade, `#56B4E9` sky, `#009E73` accent, `#D55E00` warning, `#000000` text), lines `≥ 2 px`, sunlit periods marked by a band + icon/label/hatch (readable in greyscale).
  - End-to-end flow (Add photos → Tap spot → Result Card) in **≤ 3 screens** and **≤ 60 s**, zero jargon on the main path, tap targets `≥ 44 px`, contrast `≥ 4.5:1`.

## Acceptance Criteria (Updated SPEC §8 Phase 2)

- **Tier A classifier accuracy:** **≥ 90% lit/shaded accuracy** on the automatically sampled public benchmark test set (SBU or ISTD, ≥ 200 balanced points from ≥ 50 test images), with full **confusion matrices** reported for classical and (opt-in) Gemini classifiers in `docs/shadow-benchmark-report.md`.
- **No dataset images committed:** All benchmark images live under gitignored `data/shadow-benchmark/`; source and licence documented.
- **Mask & engine integration:** `applyObservationsToMask` feeds `/src/engine` `evaluateDay` / `seasonSummary` cleanly; never re-implements solar math inside `/src/analysis`.
- **End-to-end UX:** Flow completes in **≤ 3 screens** and **≤ 60 s**, answers *"can I plant a full-sun plant here?"* without opening `Details`, passes `ux-reviewer` with **0 blocking findings** (including greyscale graph check).
- **Privacy:** Zero off-device image uploads by default; opt-in Gemini sends only a GPS/EXIF-stripped crop after explicit consent.
- **Verification:** Passes `npm run typecheck`, `npm test`, `npm run build`, and independent `verifier` checks before merge.

## Gate & Workflow

1. Submit an **Implementation Plan** artifact (including dataset choice/licence, sampling strategy, classifier design, and any proposed runtime dependency sizes/justifications) and wait for lead + human approval.
2. Implement in your `branch` worktree and paste exact test & benchmark commands + outputs in your walkthrough.
3. Lead runs `/gate` (`verifier` + browser walkthrough + `ux-reviewer`) before merging and stops at the Gate Summary.
