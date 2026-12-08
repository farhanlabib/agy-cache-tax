---
name: cache-tax
description: >-
  Inspect prompt cache warmth, cold rewrite cost, AGY quota usage, and configure
  the cold-send guard (warn, refuse, limits, test) or statusline integration.
---

# Cache Tax

Run the bundled Cache Tax CLI script from this skill directory (resolve `scripts/run.mjs` relative to the skill folder containing this `SKILL.md`, not the user's workspace CWD) to inspect the
current session's prompt cache status, cold-write tally, AGY quota windows, or
update guard settings.

## Instructions

1. Determine what the user asked for after `/cache-tax` (all `scripts/run.mjs` paths below are relative to this skill directory):
   - No arguments or `status`: run `node scripts/run.mjs status`
   - `guard ...` (for example `guard warn`, `guard refuse 5`, `guard limits 20% $30`, `guard default`, `guard test`):
     run `node scripts/run.mjs guard <args>`
   - `config ...` (for example `config show`, `config auto-warm on`, `config ping-floor 2`):
     run `node scripts/run.mjs config <args>`
   - `install-statusline` (or `--uninstall`):
     run `node scripts/run.mjs install-statusline`
2. Pass `--sid "$ANTIGRAVITY_CONVERSATION_ID"` when `$ANTIGRAVITY_CONVERSATION_ID` is available in the shell environment so the exact active session is inspected.
3. Present the command output concisely to the user without padding or redundant summaries.
