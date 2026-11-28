# Phase 2 Shadow-Detection Benchmark Report (Tier A)

## 1. Dataset Source, Split & Licence

- **Dataset:** **SBU Shadow Detection Dataset** (Stony Brook University Computer Vision Lab)
- **Official URL:** `https://www3.cs.stonybrook.edu/~cvl/content/datasets/shadow_db/SBU-shadow.zip`
  - Project page: `https://www3.cs.stonybrook.edu/~cvl/projects/shadow_noisy_label/index.html`
- **Citations:**
  - Vicente, T. F. Y., Hou, L., Yu, C.-P., Hoai, M., & Samaras, D. (2016). *Large-scale Training of Shadow Detectors with Noisily-Annotated Shadow Examples.* ECCV 2016.
  - Vicente, T. F. Y., Hoai, M., & Samaras, D. (2016). *Noisy Label Recovery for Shadow Detection in Unfamiliar Domains.* CVPR 2016.
- **Licence / Terms (verbatim from upstream `SBU-shadow/README`):**
  > *"Feel free to use this dataset for non-commercial purposes"*
- **Storage hygiene:** Downloaded outside `/src` into gitignored `data/shadow-benchmark/SBU-shadow/`. **Zero dataset images are committed to the repository.**
- **Calibration vs Evaluation split (zero test leakage):**
  - Calibration: `SBUTrain4KRecoveredSmall` (200-image sample, 197 valid pairs / 788 interior points).
  - Held-out evaluation: `SBU-Test` (638 manually annotated outdoor images + binary PNG shadow masks).

---

## 2. Automatic Point Sampling Protocol

- Deterministic Mulberry32 PRNG (`seed = 20261128`) over sorted `SBU-Test` filenames.
- **Interior lit/shaded sample set:** `100` held-out `SBU-Test` images × (`2` lit + `2` shaded) = **`400` balanced interior points**, with `3 px` morphological erosion from mask edges and `>= 10 px` border margin so ground truth is unambiguous.
- **Edge / dappled abstention subset:** `100` points sampled directly along shadow boundaries (`0–2 px` from mask transitions) to test the SPEC §3 dappled-light abstention rule (`confidence < 0.5`).
- **Node decoder:** Pure-TS PNG decoder (`src/analysis/pngDecode.ts` using `node:zlib`) + dev-only `jpeg-js` (`^0.4.4`, ~50 KB, zero native bindings, never bundled into runtime PWA).

---

## 3. Results & Confusion Matrices

### A. Classical Luminance/Chroma Classifier (`classifyPatchPixels`, On-Device, Zero Network)

Evaluated on `SBU-Test` (seed `20261128`, 100 images, 400 balanced interior points + 100 boundary points):

- **Accuracy (all 400 interior points):** **93.00%** *(target: ≥ 90%)*
- **Accuracy (326 non-abstained points, `confidence >= 0.5`):** **92.64%**
- **Balanced Accuracy:** **93.00%**
- **Abstention rate on interior points (`confidence < 0.5`):** `74 / 400` (`18.50%`)
- **Abstention rate on boundary/dappled subset (`confidence < 0.5`):** **`74 / 100` (`74.00%`)**

| Actual \ Predicted | Lit | Shaded |
|---|---:|---:|
| **Lit** | TP = **181** | FN = **19** |
| **Shaded** | FP = **9** | TN = **191** |

- **Lit:** Precision `95.26%` · Recall `90.50%` · F1 `92.82%`
- **Shaded:** Precision `90.95%` · Recall `95.50%` · F1 `93.17%`

### B. Opt-In Gemini Vision Classifier (`classifyPatchGemini` / `classifyPointGemini`)

- **Privacy & consent enforcement (verified in `src/analysis/geminiClassifier.test.ts`):**
  - Throws immediately unless `consent.consentGranted === true` and an API key is explicitly provided.
  - Sends **only** a freshly pixel-re-encoded `256×256` PNG crop (`extractExifFreeCrop`) with **0 bytes of EXIF/GPS/XMP**.
  - Makes **0 network calls** during default operation and CI tests.
- **Live SBU-Test run status:** Not executed live during this offline gate run because no `GEMINI_API_KEY` is configured in the local environment. The benchmark runner (`src/analysis/sbuBenchmarkRunner.ts`) supports running Gemini on the identical sampled SBU-Test set whenever `GEMINI_API_KEY` is supplied, outputting an identical `2×2` confusion matrix side-by-side with the classical classifier.

---

## 4. Shipping Decision & Later Yard Validation

- **Default shipped classifier:** **Classical luminance/chroma** (`93.00%` on held-out `SBU-Test`, `0` network calls, `0` runtime dependencies, fast on-device execution).
- **Opt-in second opinion:** **Gemini Vision** available behind an explicit consent prompt inside the Result Card's `Details` panel.
- **Human yard photos:** Deferred to a later real-yard validation step against logged ground-truth sun-on/sun-off times (SPEC §8 ground truth plan).
