<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
    <img alt="Cache Tax for Antigravity (AGY)" src="assets/logo-dark.svg" width="600">
  </picture>

  <p>
    <strong>Keep Google Antigravity's prompt cache warm, block accidental cold rewrites before they fire, and watch your cache TTL + 5h &amp; weekly quota live in one clean status line.</strong>
  </p>

  <p>
    <a href="#install"><img alt="AGY Plugin" src="https://img.shields.io/badge/Antigravity%20(AGY)-Plugin-10B981?style=flat-square"></a>
    <a href="#features"><img alt="Zero Runtime Dependencies" src="https://img.shields.io/badge/Dependencies-Zero%20Runtime-38BDF8?style=flat-square"></a>
    <a href="#development--testing"><img alt="Node 20+" src="https://img.shields.io/badge/Node-%3E%3D20-64748B?style=flat-square"></a>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-FB923C?style=flat-square"></a>
  </p>
</div>

---

## Live Status Line Preview

Automatically wired below AGY CLI's default status bar (`stack_with_default: true`) the moment you install the plugin — **always visible when AGY opens, zero manual setup required**:

```text
# Fresh AGY launch (before turn 1)
⚡ cache ready │ 5h ██████░░ 74% (2h54m) │ wk █████░░░ 63% (4d 21h)

# Active warm session (TTL countdown bar · context · cold rewrite cost · live 5h & weekly bars)
🔥 warm 48m ██████ · 210k · ~$1.05 │ 5h ██████░░ 74% (2h54m) │ wk █████░░░ 63% (4d 21h)

# Expiring soon (<= 10m remaining)
⏳ 7m █░░░░░ · 210k · ~$1.05 │ 5h ██████░░ 74% (2h54m) │ wk █████░░░ 63% (4d 21h)

# Cold cache (expired)
🧊 cold 14m ago · 210k · rewrite ~$1.05 │ 5h ██████░░ 74% (2h54m) │ wk █████░░░ 63% (4d 21h)

# With Keepwarm armed (/keepwarm 90m)
🔥 warm 48m ██████ · 210k · ~$1.05 │ 🟢 kw 1h25m · ping 38m │ 5h ██████░░ 74% (2h54m) │ wk █████░░░ 63% (4d 21h)
```

Quota bars automatically shift color as headroom drops: **green** (`> 35%`), **yellow** (`16%–35%`), and **red** (`<= 15%`). Respects `NO_COLOR` and adapts automatically to `terminal_width`.

---

## Why Cache Tax for AGY?

In long Antigravity sessions (`150k–300k+` tokens), prompt caching makes warm turns fast and cheap — `99%–100%` of your conversation prefix is served as `cache_read_tokens`.

Step away for a break past the prompt cache TTL (~1 hour) and send even a two-word message like `"any updates?"`: your entire `200k+` token history misses the cache (`cache_read_tokens: 0`) and gets rewritten from scratch, burning 10x–40x more cost/quota than a warm turn.

**Cache Tax for AGY** solves this natively on Antigravity's plugin platform:

1. **Shows live cache warmth & quota** on every turn and on launch.
2. **Intercepts cold sends before the model is called** via AGY's `PreInvocation` hook so you can `/compact` or start fresh instead of paying the cache tax blindly.
3. **Optionally keeps your session warm during breaks** via a background keepwarm daemon (`/keepwarm 90m`).

---

## Install

### One-command install from GitHub (Recommended)

```bash
agy plugin install https://github.com/farhanlabib/agy-cache-tax
```

Restart `agy` (or open a new session). The plugin's `SessionStart` hook automatically configures `statusLine` (`stack_with_default: true`) in `~/.gemini/antigravity-cli/settings.json` without overwriting any third-party custom status line you already use.

### Install from a local clone

```bash
git clone https://github.com/farhanlabib/agy-cache-tax.git
cd agy-cache-tax
npm install && npm run build
agy plugin validate --strict .
agy plugin install .
```

> **Note:** Pre-compiled ESM scripts live in `scripts/`, so installing directly from GitHub via `agy plugin install https://github.com/farhanlabib/agy-cache-tax` works immediately with Node 20+ and **zero `npm install` required**.

---

## Features

### 1. Pre-Send Cold Guard (`PreInvocation` Hook)
Runs strictly on the start of a user turn (`invocationNum === 0`) — never interferes with mid-turn tool calls or internal keepwarm pings.

- **Refuse once (default):** When the cache is cold and context is `>= 50k` tokens, blocks the first send with a breakdown of how long ago the cache expired, tokens to be rewritten, estimated cost vs warm read, and remaining AGY quota. Resend your message to proceed anyway, or run `/compact`.
- **Quota-aware limits (`/cache-tax guard limits`):** Uses AGY's native `gemini-weekly`, `gemini-5h`, `3p-weekly`, and `3p-5h` quota windows. Only blocks when an active quota window has `<= 15%` remaining (configurable) or the estimated rewrite hits your dollar ceiling (`$20` default).
- **Dollar floor (`/cache-tax guard refuse 5`):** Blocks only when estimated rewrite cost reaches `$5+`; logs a warning below that.
- **Warn only (`/cache-tax guard warn`):** Injects a cost notice without blocking.
- **Zero-token cold slash bypass:** Running `/cache-tax` or `/keepwarm` on an already-cold session is answered locally by the hook in 0 tokens so checking status never triggers a cold rewrite.

### 2. Live Single-Line Status Bar (`stack_with_default: true`)
- Stacks cleanly below AGY CLI's built-in status line.
- Always visible immediately when AGY starts (`⚡ cache ready`).
- Displays live TTL countdown bar, context tokens, estimated cold rewrite cost, optional keepwarm badge, and **5h & weekly quota progress bars with reset timers**.
- Passively caches live quota snapshots from AGY's status line payload to `~/.gemini/cache-tax/quota.json` so hooks read quota with **0ms latency**.
- Falls back cleanly from `transcript_path` -> `conversation_id` lookup -> live `context_window.current_usage`.

### 3. Opt-in Keepwarm Daemon (`/keepwarm`)
- **Off by default (`autoWarm: off`)** so no unsolicited turns or tokens are ever spent unless you arm it.
- Run `/keepwarm 90m` (or `/keepwarm 6h`, `/keepwarm always 24h`) before stepping away.
- Spawns a lightweight detached Node daemon (`scripts/daemon.js`) that wakes up before the cache expires (default every `50m`) and sends a minimal `"Reply with the single word: warm"` ping via `agy --conversation <id> --output-format json -p`.
- **Safety rails:**
  - Verifies real `cache_read_tokens` after every ping; stops automatically if the cache already went cold.
  - Enforces the `pingFloor` idle spending budget (default `2`: stops before cumulative break pings reach half of a cold rewrite).
  - Backs off (`1m -> 2m -> 4m`, up to 3 retries) on transient `429`/`5xx` API errors, and never retries inside the final minute before expiry.
  - *AGY note:* Unlike Claude Code's private in-process `$.model.fork()`, AGY does not expose a hidden fork API, so each keepwarm ping appends a tiny `"warm"` turn to the conversation transcript.

### 4. Compaction-Aware Transcript Scanner
Parses AGY's `transcript.jsonl` (`PLANNER_RESPONSE` + `SYSTEM: CHECKPOINT`) directly:
- Tracks total cached reads, uncached/written tokens, and real cold rewrites across the session.
- Detects `SYSTEM: CHECKPOINT` compaction boundaries so compaction summaries never falsely count as cold rewrites.

---

## Commands

Invoke directly inside AGY chat via `/cache-tax` and `/keepwarm` (or `/cache-tax:cache-tax`, `/cache-tax:keepwarm`), or from any terminal via the bundled CLI:

| Command | Description |
| --- | --- |
| `/cache-tax` | Full status card: cache warmth, rewrite vs warm cost, break-even pings, AGY quota, guard mode, keepwarm status, and session cold-write tally |
| `/cache-tax guard warn` | Warn on cold sends without blocking |
| `/cache-tax guard refuse [usd]` | Refuse once on cold sends `>= 50k` tokens (optional dollar floor, e.g. `refuse 5`) |
| `/cache-tax guard limits [pct%] [$usd]` | Block only when AGY 5h/weekly quota `<= pct%` left or rewrite `>= $usd` (default `15% $20`) |
| `/cache-tax guard default` | Restore default refuse-once guard |
| `/cache-tax guard test` | Force one simulated cold-send refusal on your next prompt (no charge) |
| `/keepwarm` | Arm 6h keepwarm window (pings every 50m while idle) |
| `/keepwarm 90m` | Arm a custom window (`1m` to `168h`, e.g. `2h30m`, `6h`) |
| `/keepwarm 6h every 10m` | Arm with a custom ping interval (`1m` to `59m`) |
| `/keepwarm always [24h]` | Auto-renew a rolling keepwarm window across turns (`1h` to `168h`) |
| `/keepwarm status` | Show active keepwarm window, daemon PID, next ping, and last receipt |
| `/keepwarm off` | Stop keepwarm daemon and disable `always` mode |

### Standalone CLI & Configuration

```bash
CLI="$HOME/.gemini/config/plugins/cache-tax/scripts/cli.js"

node "$CLI" status                        # Inspect active session (0 tokens)
node "$CLI" config show                   # Show all global settings
node "$CLI" config auto-warm on|off       # Toggle 3h auto-warm after a paid cold write
node "$CLI" config auto-statusline on|off # Toggle automatic AGY CLI statusLine setup
node "$CLI" config ping-floor 2           # Set idle ping budget divisor (0 disables)
node "$CLI" config big-tokens 50000       # Minimum context tokens before guard triggers
node "$CLI" config ttl 60m                # Default prompt cache TTL
node "$CLI" install-statusline            # Re-install AGY CLI statusLine manually
node "$CLI" install-statusline --uninstall # Remove statusLine & disable auto-install
```

---

## Pricing & Overrides

API-equivalent list prices and default TTLs live in [`prices.json`](prices.json), covering:
- **Gemini 4 family** (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator`) with `<= 200k` and `> 200k` context tiers
- **Claude 4 / 5 family on AGY** (`opus-5-5`, `sonnet-5-5`, `haiku-5-5`, `opus-4-5..4-8`, `sonnet-4..4-6`, `fable-5..5-2`)

Unlisted newer models never borrow older price rows — dollar figures display `n/a` while token counts, TTL, and quota limits keep working normally.

Override prices without editing plugin files:

```bash
export CACHE_TAX_PRICES='{"gemini-4-neon":[0.25,2.5,2.5,15]}'
# or point to a custom table:
export CACHE_TAX_PRICES_FILE=/path/to/custom-prices.json
```

---

## Architecture

```text
agy-cache-tax/
├── plugin.json                 # Antigravity plugin manifest (strictly validated)
├── hooks.json                  # SessionStart, PreInvocation, PostInvocation, Stop hooks
├── prices.json                 # Editable Gemini + Claude pricing & TTL table
├── assets/
│   ├── logo.svg                # 1:1 AGY plugin icon
│   ├── logo-dark.svg           # Dark-mode README banner
│   └── logo-light.svg          # Light-mode README banner
├── skills/
│   ├── cache-tax/              # /cache-tax skill + helper runner
│   └── keepwarm/               # /keepwarm skill + helper runner
├── src/                        # Strict TypeScript source (ESM, Node 20+, zero deps)
├── scripts/                    # Pre-built executable ESM runtime scripts
└── tests/                      # Built-in node:test unit & integration test suite
```

All components (hooks, status line, skills, CLI, and keepwarm daemon) share a single atomic JSON state store at `~/.gemini/cache-tax/` (overridable via `CACHE_TAX_STATE_DIR`).

---

## Development & Testing

```bash
npm install
npm run typecheck
npm test
agy plugin validate --strict .
```

---

## Credits & License

- Built for **Google Antigravity (AGY)** by [Md. Farhan Labib](https://github.com/farhanlabib).
- Inspired by [karanb192/cache-tax](https://github.com/karanb192/cache-tax) for Claude Code by Karan Bansal.
- Released under the [MIT License](LICENSE).
