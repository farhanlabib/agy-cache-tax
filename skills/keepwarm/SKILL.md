---
name: keepwarm
description: >-
  Arm, inspect, or disarm Cache Tax keepwarm pings to keep an Antigravity
  conversation's prompt cache warm during breaks. Supports windows like 90m,
  always mode, custom ping periods, status, and off.
---

# Keepwarm

Manage the background Cache Tax keepwarm daemon for the active Antigravity
session. Keepwarm pings send a minimal `"Reply with the single word: warm"` turn
before the prompt cache TTL expires, verify `cache_read_tokens` on each ping,
and stop automatically if the cache goes cold or reaches the idle spend budget.

## Instructions

1. Forward the user's arguments directly to `node scripts/run.mjs keepwarm <args>` (where `scripts/run.mjs` is relative to this skill directory containing this `SKILL.md`, not the user's workspace CWD):
   - `/keepwarm` -> `node scripts/run.mjs keepwarm` (arms 6h window, 50m ping period)
   - `/keepwarm 90m` -> `node scripts/run.mjs keepwarm 90m`
   - `/keepwarm 6h every 10m` -> `node scripts/run.mjs keepwarm 6h every 10m`
   - `/keepwarm always [24h]` -> `node scripts/run.mjs keepwarm always [24h]`
   - `/keepwarm status` -> `node scripts/run.mjs keepwarm status`
   - `/keepwarm off` -> `node scripts/run.mjs keepwarm off`
2. Pass `--sid "$ANTIGRAVITY_CONVERSATION_ID"` automatically (handled by `scripts/run.mjs`).
3. Present the exact status/confirmation returned by the script.
