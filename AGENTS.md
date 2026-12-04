# SunSpot: agent team

Read `SPEC.md` before doing anything. `/contracts` is the interface between agents. Only the **lead** edits it.

## Team

| Agent | File | Model | Owns (writes only here) | Role |
|---|---|---|---|---|
| **lead** (you talk to this one) | `.agents/agents/lead.md` | pro | `/contracts`, `/docs`, merges | Plans, delegates, integrates, enforces gates |
| solar-engine | `.agents/agents/solar-engine.md` | pro | `/src/engine` | Sun position, irradiance, mask → DayResult |
| photo-intake | `.agents/agents/photo-intake.md` | flash | `/src/intake` | Camera, picker, EXIF, timezones, grouping |
| shadow-analyst | `.agents/agents/shadow-analyst.md` | inherit¹ | `/src/analysis` | Photos → Observations (Tier A, then B) |
| geodata | `.agents/agents/geodata.md` | pro | `/src/geodata`, `/tools/geo` | Lidar/DSM → mask prior; coverage checks |
| ux-reviewer | `.agents/agents/ux-reviewer.md` | inherit¹ | `/docs/ux-reviews` (read-only elsewhere) | Clicks through the app at each gate and files findings |
| verifier | `.agents/agents/verifier.md` | inherit¹ | `/tests/independent` (read-only elsewhere) | Independently checks math and claims; never the builder's own tests |

¹ Repinned from `pro`/`flash` to `inherit` on 2026-11-29 (Phase 3B gate): the Gemini individual quota was
exhausted (429, ~140 h reset), so these agents run on the lead's current model (the `model:` line is removed
from their `.agents/agents/*.md` frontmatter; `model: inherit` did not take effect). solar-engine, geodata and
photo-intake stay on Gemini unless needed.

## How work flows

1. **The human is the final coordinator.** The lead proposes and the human approves at gates. The lead never starts
   the next phase without explicit approval.
2. Builders run as subagents in **`branch` workspace mode** (an isolated git worktree each), so parallel agents can't overwrite each other.
   The lead merges after the verifier passes.
3. **Each phase follows this sequence:** lead writes a task brief → builder plans (Implementation Plan artifact) → lead reviews the plan
   against SPEC → builder implements → **verifier** checks → **ux-reviewer** checks (any user-facing phase)
   → lead posts a gate summary to the human.
4. Run **at most 2 builders in parallel**, and only when their directories and contracts don't overlap.
   Phase 1: solar-engine ∥ photo-intake. Everything else runs sequentially.
5. When a builder thinks a contract must change, it stops and writes `docs/contract-requests/<date>-<agent>.md`.
   The lead decides. Builders never edit `/contracts`.

## Gate summary format (lead → human)
- What was built (≤ 5 lines)
- Verifier result: pass/fail per acceptance criterion, with measured numbers
- UX findings: blocking / non-blocking
- Open questions needing a human decision (≤ 3)
- Proposed next step
