# Real Phone Camera EXIF Corpus Report & Mobile Picker Impact Analysis

## 1. Corpus Source & Licence

- **Source repository:** `https://github.com/drewnoakes/metadata-extractor-images`
- **Pinned commit:** `7b56b649039c57903bcd5cbe9846ab81eb518ec4` (`main`)
- **Upstream licence / terms (verbatim from `README.md`):**
  > *"This is a collection of media (images and video) gathered during the development of the metadata-extractor project. It is used for research purposes and for regression testing. You are free to use these media files however you wish."*
  (Core `metadata-extractor` project is Apache-2.0.)
- **Storage hygiene:** Downloaded outside `/src` into gitignored `data/real-exif-corpus/` (never committed to the repository). Automated test harness: `tests/real-exif-corpus.test.ts` (skips cleanly if `data/real-exif-corpus/` is absent).
- **Selection:** **24 real phone-camera files only** (20 phone JPEGs + 4 Apple iPhone HEICs across Apple, Google, Samsung, OnePlus, LG, HTC, Motorola, and Nokia; non-phone cameras excluded).

---

## 2. Parser Bug Caught by Real Corpus (Fixed)

- **Bug found:** On the first run, `LG G3.jpg` (`135,561` trailing `0x00` bytes after JPEG EOI `0xFF 0xD9`) and `Motorola XT1068 (Moto G).jpg` (`44,758` trailing `0x00` bytes after EOI) were falsely rejected as `corrupt_file` because `src/intake/exifParser.ts` previously checked only the final 2 bytes of the file for `0xFF 0xD9`. That same assumption would also break modern Pixel/Samsung Motion Photos (which append MP4 video trailers after EOI).
- **Fix (commit `8163ec8`):** Updated `exifParser.ts` to scan backward for `0xFF 0xD9` anywhere after byte 20 (`hasJpegEoiMarker`), with regression tests in `src/intake/intake.test.ts`. Re-running all 24 real phone files yielded **24/24 valid EXIF parses** (`0` false `corrupt_file` rejections).

---

## 3. Per-File Results (24 Real Phone Camera Files)

Command: `npx vitest run tests/real-exif-corpus.test.ts` (`0` network calls, `71 ms` runtime)

- **Totals:** `accepted = 7`, `pending = 0`, `rejected = 17` (all 17 rejected strictly for `missing_location` because those upstream corpus files lack GPS tags)
- **Tag presence:** `GPS: 7/24`, `DateTimeOriginal: 24/24`, `OffsetTimeOriginal: 3/24`, `GPSImgDirection: 5/24`

| File | Make / Model | Format | GPS | DTO | Offset | Heading | Status | Resolved UTC | Method / Reason |
|---|---|---|---|---|---|---|---|---|---|
| `Apple iPhone 4.jpg` | Apple iPhone 4 | jpeg | ✓ | ✓ | ✗ | ✓ | accepted | `2011-01-13T13:33:39.000Z` | `gpsTimezoneLookup` (0.85, `Europe/Rome`) |
| `Apple iPhone 4S.jpg` | Apple iPhone 4S | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Apple iPhone 5.jpg` | Apple iPhone 5 | jpeg | ✓ | ✓ | ✗ | ✓ | accepted | `2012-09-29T23:11:25.000Z` | `gpsTimezoneLookup` (0.85, `America/Los_Angeles`) |
| `Apple iPhone 6 plus.jpg` | Apple iPhone 6 Plus | jpeg | ✓ | ✓ | ✗ | ✓ | accepted | `2014-10-31T13:32:37.000Z` | `gpsTimestamp` (0.95, `Europe/London`) |
| `Apple iPhone 6.jpg` | Apple iPhone 6 | jpeg | ✓ | ✓ | ✗ | ✓ | accepted | `2014-09-16T13:05:12.133Z` | `gpsTimezoneLookup` (0.85, `Europe/London`) |
| `Google Pixel 2.jpg` | Google Pixel 2 | jpeg | ✓ | ✓ | ✗ | ✗ | accepted | `2019-01-19T19:12:51.000Z` | `gpsTimestamp` (0.95, `America/Chicago`) |
| `HTC One M8.jpg` | HTC HTC One_M8 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `HTC One.jpg` | HTC HTC One | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `IMG_1034.heic` | Apple iPhone (HEIC) | heic | ✓ | ✓ | ✗ | ✓ | accepted | `2018-02-05T07:11:43.070Z` | `gpsTimestamp` (0.95, `Asia/Shanghai`) |
| `IMG_2927.HEIC` | Apple iPhone (HEIC) | heic | ✗ | ✓ | ✓ | ✗ | rejected | — | `missing_location` |
| `IMG_2928.HEIC` | Apple iPhone (HEIC) | heic | ✗ | ✓ | ✓ | ✗ | rejected | — | `missing_location` |
| `IMG_2929.HEIC` | Apple iPhone (HEIC) | heic | ✗ | ✓ | ✓ | ✗ | rejected | — | `missing_location` |
| `LG G3.jpg` | LG Electronics LG-D855 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Motorola XT1068 (Moto G).jpg` | Motorola XT1068 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Nokia Lumia 1520.jpg` | Nokia Lumia 1520 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `OnePlus8.jpg` | OnePlus IN2023 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung GT-I9000 (Galaxy S).jpg` | SAMSUNG GT-I9000 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung GT-I9100 (Galaxy SII).jpg` | SAMSUNG GT-I9100 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung GT-I9300 (Galaxy SIII).jpg` | SAMSUNG GT-I9300 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung GT-I9505 (Galaxy S4).jpg` | SAMSUNG GT-I9505 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung SM-C101 (Galaxy S4 Zoom).jpg` | SAMSUNG SM-C101 | jpeg | ✓ | ✓ | ✗ | ✗ | accepted | `2013-09-26T14:23:02.000Z` | `gpsTimestamp` (0.95, `Europe/London`) |
| `Samsung SM-C115 (Galaxy K Zoom).jpg` | SAMSUNG SM-C115 | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung SM-G850F (Galaxy S5 Alpha).jpg` | SAMSUNG SM-G850F | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |
| `Samsung SM-G900F (Galaxy S5).jpg` | SAMSUNG SM-G900F | jpeg | ✗ | ✓ | ✗ | ✗ | rejected | — | `missing_location` |

---

## 4. Confirmed Field Test: Mobile Browser Picker Strips GPS (Galaxy S23 Ultra / Chrome)

- **Observed on-device result (2026-11-28):** On a Samsung Galaxy S23 Ultra running Chrome, selecting gallery photo `20261124_105012.jpg` (verified to have GPS coordinates in the Gallery app) delivered the file to the web app as anonymized `1000039883.jpg` with GPS stripped, causing a `missing_location` rejection.
- **Decision adopted (Option 1 — Spot-first / Map-tap location):** Never reject a photo for missing GPS when a spot location is set; reject only for a missing or unusable timestamp (or corrupt/unsupported file). When EXIF GPS is absent and a spot location is active, resolve local timestamps using the active spot's timezone and attach the photo directly to that spot.

### Impact on SPEC & Architectural Options Recorded
- **Android 13+ Photo Picker (`ACTION_PICK_IMAGES`)** strips GPS tags by default for web apps (Chrome cannot hold `ACCESS_MEDIA_LOCATION` for arbitrary sites), while **iOS Safari** may strip GPS when the user's photo-picker "Options → Location" toggle is off (and often transcodes HEIC → JPEG on upload, sometimes dropping `GPSImgDirection`).
- **Impact on SPEC §2 & §8:**
  1. Photos with valid `DateTimeOriginal` + `OffsetTimeOriginal` (like `IMG_2927–2929.HEIC` above) are currently rejected as `missing_location`, breaking the album-picker MVP path.
  2. `gpsTimezoneLookup` cannot resolve timezone when `OffsetTimeOriginal` is also absent.
  3. Automatic 15 m `spotGrouper` cannot cluster GPS-less album photos by coordinates.

### Architectural options if confirmed
1. **Option A — Spot-first / Map-tap location (Recommended for PWA MVP):**
   - SPEC §2 already notes raw GPS (±5 m) is too inaccurate for close obstacles (33.7° vs 20.0° for a 4 m hedge) and recommends confirming the spot by tapping an aerial image / pin.
   - Flip intake so **location comes from the spot** (one-time map tap or device `navigator.geolocation` at the spot) rather than per-photo EXIF GPS. Picker photos only require a usable **timestamp** (`OffsetTimeOriginal` or `DateTimeOriginal` + spot's `tz`!), and batch-uploaded photos attach directly to the active spot.
   - *Pros:* Works on every mobile browser immediately, solves ±5 m GPS error at the same time, zero native app overhead.
   - *Cons:* No automatic multi-spot clustering from a mixed camera-roll dump (user picks photos for one spot at a time).
2. **Option B — In-app camera first (`getUserMedia` + `navigator.geolocation`):**
   - Already works over HTTPS (`https://192.168.0.27:5173/`) with `deviceCapture` UTC + browser geolocation + ghost overlay.
   - *Cons:* Only helps new shots, not historical album photos from other seasons (SPEC §3 notes multi-month album photos are uniquely valuable).
3. **Option C — Move Capacitor native wrapper earlier (Phase 2/3 instead of Phase 4):**
   - Wrap the existing Vite + React PWA with Capacitor + PhotoKit (iOS) / MediaStore with `ACCESS_MEDIA_LOCATION` (Android) to read original GPS/EXIF directly and unlock auto-album scanning early.
   - *Pros:* Full EXIF + GPS + auto-scan of yard photos across seasons.
   - *Cons:* Adds native iOS/Android build/signing workflow earlier than planned.
4. **Recommended combination:** Adopt **Option A** now for the PWA (accept GPS-less timestamped photos by attaching them to a map-tapped or geolocated spot) while keeping **Option C (Capacitor)** for Phase 4 auto-scan if needed.
