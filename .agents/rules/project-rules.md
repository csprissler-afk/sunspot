# SunSpot workspace rules (always on)

## Correctness
- Units are explicit in every name: `elDeg`, `azDeg` (0 = north, clockwise), `wM2`, `kWhM2`, `utc` (ISO 8601 Z).
  Never compute energy in "watts".
- Internal time is always UTC. Convert to local time (IANA tz, DST-aware) only for display.
- Any number shown to the user carries an uncertainty or range when the underlying mask bins are not narrowed to ≤ 5°.
- Never claim a test passes without pasting the command and its output. "Should work" is not a result.
- Reference values live in `contracts/fixtures/`. Do not edit fixtures to make tests pass.

## Scope
- Write only inside your owned directory (see AGENTS.md). Read anything.
- Do not change `/contracts`. File a contract request instead.
- No new runtime dependency without stating its size and why a 50-line implementation won't do.

## Simplicity (product)
- A first-time user reaches a result in ≤ 3 screens and ≤ 60 s once they have photos.
- No jargon in the UI: say "direct sun", not "beam irradiance"; say "how much sky the spot can see", not "SVF".
  Technical detail goes behind a "details" link.
- Each screen asks for one thing.

## Accessibility & charts
- Colour-vision-safe palette only (Okabe–Ito): sun `#E69F00`, shade `#0072B2`, sky `#56B4E9`,
  accent `#009E73`, warning `#D55E00`, text `#000000`.
- Never encode meaning by colour alone. Add labels, patterns or icons (☀ / shade hatch).
- Contrast ≥ 4.5:1 for text. Graph lines ≥ 2 px.

## Privacy
- Photos stay on device by default. Ask before any upload (e.g. a Gemini vision call) and say what is sent.
- Strip GPS from any image sent off-device. Send only the crop needed.
