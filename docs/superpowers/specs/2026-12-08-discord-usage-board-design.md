# Discord usage board — design

> **Revised 2026-12-08 (owner):** the board is an embed, not a code-block table; accounts are
> named by e-mail; Codex accounts are included; the "switch to" line is gone; the title is
> configurable (`accountPool.discordBoardTitle`). The sections below describe the first version.

## Intent

The team wants one place in Discord to see which Claude account they can switch to right now,
and when each of the busy ones frees up. devd already measures every pooled account
(`accountPoller.ts` → `account_usage`); this feature only publishes that view to Discord.

## Goals

- One pinned Discord message that devd keeps editing in place (not a stream of new messages).
- For every account: 5h %, 5h reset, weekly %, weekly reset. Every account shows both resets.
- A "Switch to: X" line naming the least-loaded account that is not exhausted (pool ranking,
  ignoring solo mode, pins and the preferred account — those route devbox sessions, not people).
- Accounts are named by id; labels (e-mail + organization) never reach Discord.
- Selected accounts (the owner's personal account) never appear in the message.

## Non-goals

- No interactive bot (no slash commands, buttons, gateway connection). Can be added later.
- No Codex accounts — Claude pool only.
- No alerts/pings; the message is looked at, not pushed.

## Anti-goals

- Showing who is on an account. No session counts, no `project/repo` names — repo names must not
  leave the server.
- Any token or credential reaching Discord or the message.
- A Discord board that disagrees with the dashboard (different thresholds, different pick).

## Approaches

- **A — devd edits one message via a Discord webhook (chosen).** Webhooks can edit their own
  messages (`PATCH /webhooks/{id}/{token}/messages/{message_id}`). devd already has the data in
  memory; no bot token, no new process, no hosting.
- B — standalone discord.js bot with `/usage`. More capable, but a new service to deploy, monitor
  and authorise against devd. Too much for "look where to switch".
- C — timer script on the VPS reading `/api/accounts`. Same output as A plus its own deploy, devd
  API auth and one-cycle staleness; nothing gained.

## Message shape (decided)

Discord has no real tables. A monospace code block keeps columns aligned on mobile and desktop,
but Discord timestamps (`<t:…>`) don't render inside it, so times are absolute, Europe/Prague.

```
Claude účty · aktualizováno <t:…:R>        ← outside the code block, so it renders
➡️ Přepni na: team-b

Účet         5h    reset       týden  reset
team-b       18%   16:20        41%   čt 09:00
team-c       82%   14:05        63%   po 11:00
team-a      100%!  16:20        97%   so 08:00
backup        —    —             —    —        (chyba měření)
```

- Reset today → `HH:MM`; another day → `<weekday> HH:MM` (Czech short weekday).
- `!` marks an exhausted window (colours don't work in code blocks on mobile).
- Disabled / quarantined / unmeasured accounts get a short Czech note instead of numbers.
- Unknown values render as `—`, never `0`.
- Keep the table narrow enough for a phone (target ≤ 48 chars; truncate long labels).

## Constraints

- Thresholds and the "Switch to" pick come from the same code the pool uses (`accountPolicy`,
  `permanentlyUnmeasured`, the target logic in `switchAlerts` / `chooseAccount`) — extract and
  reuse, don't re-implement. If no account is usable, the line says so explicitly.
- The webhook URL is a secret → devd vault (`Secrets.discordUsageWebhook`), next to Pushover.
  Missing → feature off, logged once at startup.
- Excluded accounts: `accountPool.discordExcludeAccountIds: string[]` in config (account ids, not
  e-mails — the repo is public). The owner's id is filled in on the devbox at deploy time.
- The id of the message being edited is stored in the devd DB so a restart keeps editing the same
  message.
- Rendering is a pure function (views + settings + now → string), tested without network.

## Behaviour

- After each `pollAllDue` round (index.ts, next to `switchAlerts`), render; edit the message when
  the rendered content changed, at most once per 60 s.
- First run / no stored id → `POST ?wait=true`, store the returned message id.
- Edit returns 404 (message deleted in Discord) → post a new message, store its id, log it. This is
  recovery, not a silent fallback: the log says the old message was gone.
- Other Discord errors (429, 5xx, network) → log and retry on the next round; never affects polling
  or the account pool.

## Left to the builder

- Exact column widths, label truncation, the Czech wording of status notes.
- Where the message id lives (existing key/value-ish table vs. a new one-row table).
- Module/file names.

## Calls made by Claude (not explicitly decided by the owner)

- Czech labels in the message (only consumer is a Czech team), code and comments in English.
- 60 s minimum between edits; edit only on content change.
- Config key and secret names above.
