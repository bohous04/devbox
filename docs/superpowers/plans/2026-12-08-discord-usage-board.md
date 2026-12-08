# Discord Usage Board Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** devd keeps one Discord message up to date with every pooled Claude account's 5h/weekly usage and resets, plus the account to switch to.

**Architecture:** A pure renderer turns `AccountView[]` + pool settings into the message text. A small publisher posts it once through a Discord webhook and afterwards edits that same message (id stored in SQLite). Both are called right after the existing account poll round in `index.ts`.

**Tech Stack:** Bun + TypeScript (devd), `bun:test`, `bun:sqlite`, Discord webhook REST API (`POST ?wait=true`, `PATCH /messages/{id}`).

**Spec:** `docs/superpowers/specs/2026-12-08-discord-usage-board-design.md`

## Global Constraints

- Code, comments, commit messages in English; message text in Czech.
- Times in the message are absolute, in devd's timezone (`DEVD_TZ`, on the devbox Europe/Prague); Discord `<t:…>` only outside the code block.
- Unknown value renders `—`, never `0`.
- Never show leases / sessions / `project/repo` in the message.
- Excluded accounts (`accountPool.discordExcludeAccountIds`) appear nowhere in the message, including the pick line.
- The webhook URL is a secret: it must not appear in any log line, thrown error message, or the DB.
- Thresholds and the pick come from `accountPolicy.ts` (`chooseAccount`, `isExhausted`), never re-implemented.
- Edit at most once per 60 s and only when the content changed.
- No new npm dependencies.

## Review Focus

1. A label containing backticks or markdown (e.g. ``a`b``) must not break out of the code block → backticks stripped from labels (Task 1 test).
2. A label like `@everyone` must not ping anyone → every request sends `allowed_mentions: { parse: [] }` (Task 2 test).
3. A window whose reset already passed but wasn't re-measured must show `0%` and `—`, not the stale `95%!` (Task 1 test).
4. The webhook URL leaking through an error (fetch rejects with the URL, Discord 4xx) → errors carry only the HTTP status (Task 2 test).
5. Many accounts must stay under Discord's 2000-char `content` limit → 25 accounts render < 2000 chars (Task 1 test).

---

### Task 1: Pure renderer

**Files:**
- Modify: `devd/src/accountPolicy.ts` — add `export` to `windowOver` and `effPct` (no behaviour change).
- Modify: `devd/src/config.ts` — `AccountPoolSettings.discordExcludeAccountIds: string[]`, default `[]` in `ACCOUNT_POOL_DEFAULTS`.
- Create: `devd/src/discordBoard.ts`
- Test: `devd/test/discordBoard.test.ts`

**Interfaces:**
- Consumes: `AccountView`, `permanentlyUnmeasured` (accounts.ts); `chooseAccount`, `windowOver`, `effPct`, `PolicyDecision` (accountPolicy.ts); `AccountPoolSettings` (config.ts).
- Produces:
  - `boardPick(views: AccountView[], s: AccountPoolSettings, now: number): PolicyDecision`
  - `renderBoard(views: AccountView[], s: AccountPoolSettings, now: number, tz: string): string`

Rules the implementation follows:
- Both functions first drop views whose id is in `s.discordExcludeAccountIds`.
- `boardPick`: candidates = remaining views that are not `permanentlyUnmeasured`, mapped to `AccountCandidate`; then `chooseAccount({ candidates, current: null, lastSwitchAt: null, now, force: true, project: null, repo: null, settings: s })`.
- Shown label = part before `@` if the label contains `@`, backticks removed, cut to 12 chars.
- Per window: percent = `Math.round(effPct(pct, resetsAt, now))` with `%`, followed by `!` when `windowOver(pct, resetsAt, now, s.thresholdPct)`; `pct === null` → `—`. Reset: `resetsAt` null or `<= now` → `—`; same calendar day in `tz` → `HH:MM`; otherwise within 6 days → `<cs short weekday> HH:MM` (`Intl.DateTimeFormat("cs-CZ", { weekday: "short", timeZone: tz })`); else `D.M. HH:MM`.
- Row note instead of numbers: disabled → `vypnutý`; quarantined → `karanténa`; `permanentlyUnmeasured` → `chyba měření`; `fetchedAt === null` → `zatím neměřeno`.
- Message layout:

```
**Claude účty** · měřeno <t:{max fetchedAt of shown accounts, in s}:R>
{pick line}
```(code block)
Účet          5h  reset      týden  reset
{rows, aligned with padEnd/padStart}
```(end)
```

  Pick line: reason `current|preferred|best|cooldown|hysteresis` → `➡️ Přepni na: **{label}**`; `all-exhausted` → `⛔ Všechny účty jsou vyčerpané – nejdřív se uvolní **{label}**`; `none` → `⛔ Žádný účet k dispozici`. With no shown account measured yet, the header omits the `· měřeno …` part.

- [ ] **Step 1: Write the failing tests** in `devd/test/discordBoard.test.ts` (reuse the `acc()` helper shape from `devd/test/accountAlerts.test.ts`, `tz = "Europe/Prague"`, fixed `NOW` at a known Prague wall-clock time):
  - `"excluded account appears nowhere, even when it is preferred"`: views `me@example.com` (5%) + `team@x.cz` (40%), settings `{ ...S, preferredAccountId: "me", discordExcludeAccountIds: ["me"] }` → output does not contain `"me"` row label and pick line names `team`.
  - `"pick is the policy's pick"`: `a` 95% (exhausted), `b` 30%, `c` 10% → `**c**`.
  - `"all exhausted names the soonest-clearing account"`: both ≥ 90% with different resets → line starts `⛔ Všechny účty jsou vyčerpané` and names the earlier one.
  - `"exhausted window is marked with !"`: 5h 95% → row contains `95%!`.
  - `"passed reset shows 0% and —"`: 5h 95%, `fiveHourResetsAt: NOW - 1000` → row contains `0%` and not `95%`.
  - `"reset today is HH:MM, later this week is weekday HH:MM"`: assert exact strings for two fixed timestamps (compute expected values by hand in Prague time).
  - `"unknown values are —, never 0"`: `sevenDayPct: null` → row has `—` in the weekly column and no `0%`.
  - `"status notes"`: disabled → `vypnutý`; quarantined → `karanténa`; `error: "HTTP 401", fiveHourPct: null, sevenDayPct: null` → `chyba měření`; `fetchedAt: null` → `zatím neměřeno`.
  - `"labels lose backticks and the domain"`: label ``we`ird@x.cz`` → `weird`, and the output has exactly 6 backticks (one opening and one closing fence).
  - `"no leases in the output"`: account with a lease labelled `secret/repo` → output does not contain `secret`.
  - `"25 accounts fit Discord's 2000-char limit"`: `renderBoard(...).length < 2000`.
  - `"no shown account measured → no timestamp"`: output has no `<t:`.

- [ ] **Step 2: Run** `bun test devd/test/discordBoard.test.ts` — expected FAIL (module not found).

- [ ] **Step 3: Implement** the config field, the two exports in `accountPolicy.ts`, and `devd/src/discordBoard.ts` per the rules above.

- [ ] **Step 4: Run** `bun test devd/test/discordBoard.test.ts devd/test/accountPolicy.test.ts devd/test/accountAlerts.test.ts` and `bun run typecheck` — expected PASS, no type errors.

- [ ] **Step 5: Commit** `feat(devd): render the Claude account usage board for Discord`

### Task 2: Webhook publisher + wiring

**Files:**
- Modify: `devd/src/db.ts` — table `discord_board (id INTEGER PRIMARY KEY CHECK (id = 1), message_id TEXT NOT NULL, updated_at INTEGER NOT NULL)` next to the other account tables; `getDiscordBoardMessageId(db: Database): string | null`, `setDiscordBoardMessageId(db: Database, messageId: string, now: number): void` (upsert).
- Modify: `devd/src/config.ts` — `Secrets.discordUsageWebhook?: string`.
- Create: `devd/src/discordWebhook.ts`
- Modify: `devd/src/index.ts` — in the account poll `.then` (~line 1478), after alerts.
- Test: `devd/test/discordWebhook.test.ts`

**Interfaces:**
- Consumes: `renderBoard` (Task 1); the DB helpers above.
- Produces:
  - `interface BoardPublisherDeps { db: Database; fetch: typeof fetch; webhookUrl: () => string | undefined; log: (msg: string) => void }`
  - `createBoardPublisher(d: BoardPublisherDeps): { publish(content: string, now: number): Promise<void> }`

Behaviour:
- `webhookUrl()` undefined → no-op; logs `discord board: no webhook configured` once per process. URL not starting with `https://discord.com/api/webhooks/` → no-op, logs `discord board: webhook URL is invalid` once (never the URL).
- Skip when `content` equals the last successfully sent content, or less than 60 000 ms since the last attempt.
- No stored id → `POST {url}?wait=true`, JSON body `{ content, allowed_mentions: { parse: [] } }`; store `json.id`.
- Stored id → `PATCH {url}/messages/{id}` with the same body. 404 → log `discord board: message {id} is gone, posting a new one`, then POST as above.
- Any other non-2xx → throw `new Error(\`Discord HTTP ${status}\`)`. A rejected `fetch` is rethrown as `new Error("Discord request failed")` (its original message may contain the URL).
- `webhookUrl` is a function so a vault unlock after start is picked up (index.ts mutates `secrets` in place).
- index.ts: create the publisher once with `webhookUrl: () => secrets.discordUsageWebhook`; in the poll `.then`, after the alerts loop: `boardPublisher.publish(renderBoard(views, poolCfg, Date.now(), <devd tz>), Date.now()).catch((e) => console.error("discord board:", (e as Error).message))`. Use the tz value devd already resolves from `DEVD_TZ` (index.ts ~line 591); hoist it to a const if it is not reachable.

- [ ] **Step 1: Write the failing tests** in `devd/test/discordWebhook.test.ts` (in-memory DB via the same setup other db tests use; a fake `fetch` recording calls):
  - `"first publish posts with wait=true and stores the id"`: fake returns `{ id: "111" }` → one call, method POST, URL ends `?wait=true`, `getDiscordBoardMessageId(db) === "111"`.
  - `"next publish edits the stored message"`: second publish 61 s later with different content → PATCH to `…/messages/111`.
  - `"same content is not sent again"` and `"two publishes within 60 s send once"`.
  - `"deleted message → posts a new one and stores its id"`: PATCH 404, POST `{ id: "222" }` → stored `222`, log line mentions `111`.
  - `"mentions are disabled"`: every request body has `allowed_mentions: { parse: [] }`.
  - `"errors never carry the URL"`: fake returns 500 → rejects with `Discord HTTP 500`; fake rejects with `Error(url)` → rejection message does not contain `"discord.com"`; no `log` call contains the token part of the URL.
  - `"no or invalid webhook does nothing"`: zero fetch calls, one log line each, logged once across two publishes.

- [ ] **Step 2: Run** `bun test devd/test/discordWebhook.test.ts` — expected FAIL.

- [ ] **Step 3: Implement** DB table + helpers, `Secrets` field, `devd/src/discordWebhook.ts`, and the index.ts wiring.

- [ ] **Step 4: Run** `bun run ci` — expected PASS (typecheck + all tests).

- [ ] **Step 5: Commit** `feat(devd): publish the usage board to a Discord webhook`

### Task 3: Vault setter + docs

**Files:**
- Create: `tools/vault-set-discord-webhook.ts` — mirrors `tools/vault-set-mcp.ts`: stdin line 1 = passphrase, line 2 = webhook URL; validates the `https://discord.com/api/webhooks/` prefix; writes `discordUsageWebhook` into the vault, leaving every other secret untouched; `--clear` removes it; prints only "set"/"cleared", never the URL.
- Modify: `docs/account-pool.md` — short "Discord usage board" section: what it shows, `discordExcludeAccountIds`, how to set the webhook (`{ printf '%s\n' "$FRAZE"; printf '%s\n' "$URL"; } | bun tools/vault-set-discord-webhook.ts`), that devd needs a restart + vault unlock to pick it up, and how to reset (delete the message in Discord → devd posts a new one).

- [ ] **Step 1:** Implement the tool; run it against a throwaway vault (`DEVD_VAULT=<scratch path>`, created the way `tools/vault-migrate.ts` does) and check `secrets().discordUsageWebhook` round-trips and other keys survive.
- [ ] **Step 2:** Write the docs section.
- [ ] **Step 3: Commit** `feat(tools): vault setter for the Discord usage board webhook` and `docs: Discord usage board`

### Task 4: Ship and verify (main session, not a subagent)

- [ ] Independent review of the branch, address findings, `bun run ci` green.
- [ ] Push the branch, merge to `main` locally per project rules, push; wait for CI; deploy via `devbox-update` (or the 14:00 timer).
- [ ] On the devbox: look up the owner's account id in `GET /api/accounts`, add it to `accountPool.discordExcludeAccountIds`; set the webhook with the vault tool (owner supplies the passphrase); restart devd, owner unlocks the vault.
- [ ] Acceptance: the message appears in the Discord channel, the owner's account is absent, the numbers match the dashboard, and after the next poll round the same message is edited (no second message).
