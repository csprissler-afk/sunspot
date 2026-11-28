---
description: Run the end-of-phase gate — verify, UX review (if user-facing), merge on pass, report to the human.
---

1. List the branches/worktrees from builders in this phase and their walkthrough artifacts.
2. Invoke `verifier` with the phase's acceptance criteria from SPEC §8. Wait for its table.
3. If the phase is user-facing, start the dev server (outside sandbox so localhost is reachable), run the built-in `browser` subagent to exercise the user flow and capture screenshots (including greyscale), then invoke `ux-reviewer` with the host-verified screenshot paths and walkthrough log. Wait for its review file.
4. If the verifier failed or any UX finding is blocking: send the findings to the builder (wake it with a message) and stop. Do not merge.
5. Otherwise merge the branches into main and run the full test suite. Paste the output.
6. Post the Gate Summary (format in AGENTS.md) and wait for the human's approval before starting the next phase.
