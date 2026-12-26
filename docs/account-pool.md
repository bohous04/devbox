# Anthropic account pool — runbook

Two Anthropic accounts that share the load, so that the limits of one do not stop
work. Runs on the devbox (devd) and on the mac (shim).

## How an account is chosen

The client (a container at session start, or the mac shim) asks for a **lease** at
`GET /api/accounts/lease`. The decision is made by the pure function `chooseAccount`
(`devd/src/accountPolicy.ts`) in this order:

0. **Pinning** (`projectAccounts`): a project listed in the map gets **only**
   its account; conversely, a project outside the map **may not** use any account that
   is the target of someone's pin. The filter runs before the exhaustion threshold and
   before hysteresis, so not even a manual `dev switch` (`force`) bypasses it. An exhausted
   pinned account **is not an error** — the session starts with `exhausted: true` and waits
   for the reset (the `all-exhausted` branch), the same as with an unpinned pool. Single-account
   mode (`soloAccountId`) overrides even pinning — the dashboard shows a banner for it.
1. Disabled, quarantined and **exhausted** accounts **drop out** (above `thresholdPct`,
   default 90 % on the 5h or 7d window).
2. When nobody is left, the one that frees up **as a whole** first is returned, and the
   session starts anyway — the limit may not bite yet, and blocking the start would be worse.
3. **Preferred account** (`preferredAccountId`): as long as neither of its windows
   has touched `spilloverPct` (default 60 %), it is used **exclusively**. The load of
   the others does not matter at that point.
4. Past the spillover threshold, the choice is made among all accounts by load (lowest % wins),
   with hysteresis and a cooldown against flip-flopping.

The spillover threshold is checked on **each window separately, and one is enough** — whichever
window touches it first decides. After the window resets, the spillover closes again.

`preferredAccountId: null` (default) disables the preference and the pool runs purely by
load. **A manual `dev switch` (`force`) skips the preferred-account gate.**

### Configuration

In `settings.accountPool` in the devd config (`/etc/devd/config/config.json`).
Missing fields are filled with defaults, so it is enough to list what changes:

```json
"accountPool": { "preferredAccountId": "max20", "spilloverPct": 60 }
```

| field | default | what it does |
|---|---|---|
| `preferredAccountId` | `null` | id of the preferred account; `null` = no preference |
| `projectAccounts` | `{}` | map project → account id; empty = no pinning |
| `soloAccountId` | `null` | manual single-account mode; overrides pinning and preference |
| `spilloverPct` | `60` | soft threshold: the preferred account stays on offer, it just gets company |
| `thresholdPct` | `90` | hard threshold: the account drops out of the offer entirely |
| `hysteresisPct` | `10` | how many percentage points better a candidate must be to switch |
| `cooldownMinutes` | `5` | minimum interval between switches |
| `activePollSec` / `idlePollSec` | `60` / `300` | quota measurement cadence |
| `autoSwitchChats` | `true` | chat sessions leave an exhausted account on their own, between turns (see below); must be `true` or `false` |

A config change takes effect **immediately**, without restarting devd — `settings()` is read on every
request.

The preferred account, the `spilloverPct`/`thresholdPct` thresholds, single-account mode and the pin
editor can also be controlled from the dashboard (Settings → "Account pool" section) — without
editing the config by hand. `hysteresisPct`, `cooldownMinutes` and the poll intervals are
not there, though; they remain config-only.

## Chat sessions switch accounts on their own

A chat session (runtime `chat`) is moved off an exhausted account automatically, so the pool works
as one budget (`devd/src/chatAutoSwitch.ts`). It uses the same switch as the composer's account
picker (`chatSwitch.ts`): the bridge applies it between turns and the DB follows its confirmation.
**A running or queued turn is never touched**, nor is background work that holds the session (a
wakeup/loop, a monitor, a background agent — the switch would close the CLI under it): the check
simply waits for the next trigger. Other background work the agent started (a dev server) holds the
threshold path too; a turn refused on the limit still moves the session, and the notice then says
those background processes may have stopped.

- **Triggers:** the end of every run, and every account-poller tick (30 s) for idle sessions.
- **When:** the session's account is over `thresholdPct` (Codex: it reported its limit), or the run
  that just ended failed on the usage limit (`run.failed` with `reason: "rate-limited"`).
- **Where to:** what a lease would get (`chooseAccount`, preference and spillover included) with the
  current account left out; Codex uses its own launch choice (`chooseCodexAccount`).
  **Pins and single-account mode hold:** a pinned/solo session never leaves its account. For Codex
  the preferred Codex account holds a session the same way.
- **No flip-flop:** only an account over the threshold is left, and only for one under it. The
  threshold path also waits `cooldownMinutes` after the session's last move; a rate-limited run does
  not wait (its account just refused a turn).
- **Accounts that refused a turn are remembered** (in devd's memory, for all sessions): they count as
  exhausted until their measured limit resets, or, when the numbers lag behind, until 30 minutes have
  passed **and** a successful measurement taken after the refusal shows them under the threshold. So
  a session does not bounce A → B → A, and the "nowhere to go" notice stays one per episode. A devd
  restart forgets them (the next refusal records them again).
- **The user's choice wins:** an account the user picks in the composer is no longer held out, and the
  session is left on it while it stays exhausted (also over the threshold, also after the cooldown).
  Only when that account refuses a turn again, or recovers and later runs out anew, does the
  automation act again. A manual pick clears that account's limit hold for all sessions; the manual
  choice and the holds live in devd's memory only and are forgotten on a devd restart.
- **The poller does not wait** for a switch: the sweep runs alongside. One session is never checked
  twice at once. With `autoSwitchChats` on, chat sessions get no "switch it" notification at all (the
  automation owns them); tmux sessions keep it.
- **Visible:** one thread notice per switch, e.g. `Account switched automatically: max20 → pro2
  (max20 at 93% of the weekly limit) · resumed`, plus a `chat-auto-switch` devd event. When the switch
  follows the user's own message failing on the limit, the notice says it was **not** resent — the
  user sends it again (not for a wakeup's or critic's run).
- **Nowhere to go** (every allowed account exhausted, or a pin): no switch, one notice per
  exhaustion episode with the next reset time.
- **A failed switch** (bridge refused, profile missing) leaves the session where it is, says so once in
  the thread (and one `failed` event per episode) and is tried again only after `cooldownMinutes`. A
  link that is down or a switch the user started meanwhile is no failure: the next trigger tries
  again. A Codex account the container does not mount is no target: the choice is made again without
  it.
- **Older bridges:** Claude's and Codex's `rate-limited` reason comes from bridge 1.12.0; a container
  on an older image gets only the threshold path until it is recreated.
- Off switch: `"autoSwitchChats": false`. tmux sessions are not switched automatically (see below).

## The account id is not just a label

The `id` is also:

- the docker volume name — `claude-acct-<id>`
- the profile path in the container — `CLAUDE_CONFIG_DIR` at `<PROFILE_ROOT>/<id>`
- the profile directory on the mac — `~/.claude-pool/accounts/<id>`

On top of that, `accountMountList` mounts **all** profiles into **every** session
container. A rename is therefore not an `UPDATE` but a data move, and it forces a recreate of
running containers.

The plan cannot be told from the id — it is in the **label**, where the poller appends it from `rateLimitTier`
as `(Max Nx)`. The dashboard shows it from the label as a badge next to the name.

## Adding an account

Dashboard → **Anthropic accounts → Add Anthropic account → Sign in with Claude**.
Open the sign-in link, choose the new account (use a private browser window if needed),
and paste the authorization code into the dialog. The account ID is optional.

Devd runs `claude auth login --claudeai` in an isolated temporary container, reads the
credentials server-side, provisions an account-pool profile, and removes the login container.
Credentials never pass through the dashboard. A server-side timer finishes the operation
even after the page closes; an unfinished container expires after 15 minutes. Cancel removes it.
Existing account-selection settings still apply. This adds an account to the pool; it does not
force running agents to switch accounts.

An account whose sign-in expired (or that turned out to be the wrong identity) is signed in
again the same way: **Replace credentials → Sign in with Claude** on its card. The profile is
rewritten in place, so running sessions keep their mounts.

Manual JSON import is available under **Import credentials manually**. For a separate local
Mac profile, use a separate login grant:

An account is set up by **logging in twice with the same account** — once into the profile on the mac,
once into a temporary directory whose blob is uploaded to the devbox. The separate grants
are intentional, so that the mac and the VPS do not rotate each other's refresh token.

```bash
# 1) profile on the mac
CLAUDE_CONFIG_DIR=~/.claude-pool/accounts/<id> claude auth login

# 2) separate grant for the devbox
tmp=$(mktemp -d)
CLAUDE_CONFIG_DIR="$tmp" claude auth login
curl -X POST http://<vps-tailnet-ip>:4300/api/accounts \
  -H 'content-type: application/json' \
  -d "$(python3 -c 'import json,sys;print(json.dumps({"id":"<id>","label":"<mail>","credentials":open(sys.argv[1]).read()}))' "$tmp/.credentials.json")"
rm -rf "$tmp"
```

Instead of a file, the blob may live in the Keychain — see below.

## Removing an account

Dashboard → account card → **Remove**, or `DELETE /api/accounts/<id>`.

Running sessions on the account are switched to another one first (the pool chooses it, as for `dev switch`); the
response lists them in `moved`. A session that is working, has text typed into its prompt or waits in a dialog is not
interrupted: the answer is then `409`, names it, and the account stays as it was. The same happens when no other
account is available to a session. Sessions on the Mac keep the Mac's own copy of the profile and are not touched.

`docker volume rm` **refuses** the account's volume while a single session is running — each one
mounts all profiles (`accountMountList`). That is the normal state, not an error, so
removal does not stop there: instead of being deleted, the profile is **emptied**
(`find /profile -mindepth 1 -delete`), the DB row disappears and the response returns
`{"removal":"purged","leftoverVolume":"claude-acct-<id>"}`.

So a live refresh token does not survive on disk in any case — only an empty
volume shell remains. After all sessions have been recreated, delete it:

```bash
docker volume rm claude-acct-<id>
```

When nobody holds the volume, it is deleted right away and `removal` is `removed`. Any other
docker failure (daemon unavailable) is a `502` and the account **stays** in the DB — at that point we know
nothing about the state of the profile.

## Renaming an account

The `tools/rename-account.ts` script, **run on the VPS**. The default mode is a dry-run.

```bash
ssh <devbox-host>
cd /opt/vps-dev-infra
bun tools/rename-account.ts primary max5              # dry-run
bun tools/rename-account.ts primary max5 --commit     # real run
```

The script copies the contents into a new volume and deletes the old one only after verifying that the
credentials in the target are in place. It is idempotent.

When running containers hold the volume, it refuses to continue by default. With `--allow-busy`
it finishes the migration and only **leaves the old volume on disk**:

- nothing changes under the feet of running agents — their `CLAUDE_CONFIG_DIR` still points
  to the mounted old path,
- every **new** Claude session in such a container gets a lease on the new id, whose
  mount it does not have; `account-lease` stays silent in that case and falls back to the shared `claude-home`
  (fail-open, not a logged-out agent),
- those sessions therefore **do not go through the pool** until recreated,
- after all sessions have been recreated, `docker volume rm claude-acct-<old-id>` remains — a live
  refresh token sits there.

On the mac it is then just:

```bash
mv ~/.claude-pool/accounts/primary ~/.claude-pool/accounts/max5
```

Nothing more — the symlinks in the profile point into `~/.claude` and none of them contains the id.

After the rename, do not forget `preferredAccountId` in the config if it pointed to the old
id, and the **recreate of session containers** (they have the old paths in `CLAUDE_CONFIG_DIR`).

## macOS: Keychain vs. file

`claude auth login` on the mac **does not store `.credentials.json`**, but a Keychain
item. The service name is `Claude Code-credentials-` + **the first 8 hex characters of the
sha256 of the config dir's absolute path** (the default profile has no suffix):

```bash
printf '%s' "$HOME/.claude-pool/accounts/max5" | shasum -a 256 | cut -c1-8
security find-generic-password -w -s "Claude Code-credentials-<hash>"
```

**But the file is enough.** Verified for real: `claude auth status` from a path whose hash
is not in the Keychain reports `loggedIn: true` if `.credentials.json` lies in that directory.
That is why renaming a profile is a plain `mv` and there is no need to re-key the
Keychain.

## Discord usage board

devd keeps two Discord messages up to date so the team can see which account has room: the
title, a legend (the percentages are the used part of the limit) and the Claude section, then a
separate Codex message — two messages because embeds inside one cannot be spaced apart. Each
account is one card (embed; Claude named by e-mail) with a traffic light, a colour bar, a usage
bar and a reset time per window. If the first message is deleted, both are posted again so
Codex stays below.
Reset times are Discord timestamps, so every viewer sees them in their own timezone and the
countdown runs by itself. Sessions and repo names are never shown. Code:
`devd/src/discordBoard.ts` (cards), `devd/src/discordWebhook.ts` (posting). It is re-rendered
after every Claude poll round and edited at most once a minute, only when it changed. The title
comes from `settings.accountPool.discordBoardTitle` (default "AI Accounts").

**Order** (same in the dashboard, `shared/accountOrder.ts`): accounts whose weekly window
still has room first, soonest weekly reset on top — that quota is the one about to be lost;
then weekly-exhausted accounts, the one coming back first on top; disabled/quarantined last.

**Subscription (dashboard only):** devd reads `/api/oauth/profile` once a day per account and
the card shows the plan and the *estimated* renewal ("renews ~19 Dec"): the API only reports
when the subscription started, so a plan change or annual billing moves the real date. A
non-active subscription is shown in red.

- **Hide an account** (e.g. a personal one): add its id — Claude or Codex — to
  `settings.accountPool.discordExcludeAccountIds`. It then appears nowhere in the message and
  is never recommended. Applies from the next poll round.
- **Set the webhook** (Discord: channel settings → Integrations → Webhooks). Lock the vault in
  the dashboard first, otherwise devd's in-memory copy can overwrite the change; then:

  ```bash
  { read -rs FRAZE; read -rs URL; printf '%s\n%s\n' "$FRAZE" "$URL"; } | bun tools/vault-set-discord-webhook.ts
  ```

  and unlock the vault in the dashboard — unlocking re-reads the file, no restart needed.
  `--clear` (passphrase only) removes the webhook; devd keeps using the old one until it is
  **restarted** (unlocking merges vault keys into memory, it never drops one).
- **Start over**: delete the message in Discord. The next edit gets a 404 and devd posts a
  new message (log: `discord board: message … is gone`). Pin the new one.
- Without a webhook devd logs `discord board: no webhook configured` once and does nothing.

## Deploy

Restarting devd **does not take down** running session containers.

```bash
ssh <devbox-host>
cd /opt/vps-dev-infra && git pull --ff-only
bun run build:dashboard
systemctl restart devd
curl -s http://<vps-tailnet-ip>:4300/api/health
```

## Pins currently in effect

```json
"projectAccounts": { "acme/agent-system": "max5", "acme/solo-1": "max20" }
```

The key is looked up from the more specific one: `project/repo`, then `project`. The ACME review queue
(which runs on `agent-system`) therefore stays on the small account and the interactive
`solo-1` on the large one; the other acme repos are not pinned and follow the normal
policy (preference + spillover).

**A repo-level pin DOES NOT RESERVE THE ACCOUNT** — only project pins (a key without a
slash) reserve. If it did reserve, `acme/solo-1 → max20` would take max20 away from all
other projects and they would be left without a candidate, i.e. in a silent fail-open.

**Until 2026-08-23 there was a project pin `acme → max5` here — and it was precisely its reservation
that brought the pool down.** On a two-account pool, the rest of the world had a single candidate
(max20); as soon as max20 crossed `thresholdPct` (7d window at 98 %), every non-acme
lease ended up in the `all-exhausted` branch on the exhausted max20, while max5 sat at
48 % and the spillover had nowhere to flow. From the outside it looked like "account switching
does not work"; in reality the policy was just obediently enforcing the reservation. That is why the
pin is narrowed to repo-level, which does not reserve.

## Scheduled ACME review queue

The "ACME review queue" run (daily at **6:00**) reviews the three oldest items in the
Review state of the ACME project. It runs on `acme/agent-system`, so thanks to the
repo pin it lands on **max5**. The procedure is versioned in the acme repo as
`.claude/commands/review-queue.md`.

**Why 6:00:** `ccUpkeep` runs in the 3:00–5:00 window and restarts claude panes to update `cc`
— a run scheduled into that window would risk a restart in the middle of a review.

The run does not touch production code and stages **only** its own `review.md` (the acme
repo workspace is often shared with in-progress interactive work). The result comes as a PR, so
nothing lands in `main` without your merge.

**Watch out for a collision with a running session.** The scheduler skips the run (`schedule_skip`)
when the session `dev-acme-agent-system` is currently running — protecting in-progress
work. In normal operation this is fine: the 6:00 run works for ~15 minutes and auto-stop
(`autoStopHours`, default 4 h) closes it around 10:00, so by the next morning the
session has long been stopped. **It bites after a manual run at night:** a run started
at 2:00 is closed by auto-stop at 6:14 — fourteen minutes AFTER the cron, and the morning run is
skipped. This happened on 2026-08-07. After a manual run outside the usual time, better stop the session
right away.

## Things to watch out for

- **The mac shim does not install itself.** It sits in front of every `claude` launch
  (`~/.claude-pool/bin/claude` in PATH), so it is enabled deliberately.
- **There is no automatic switching of a running tmux session** (chat sessions do switch, see
  "Chat sessions switch accounts on their own"). It stays manual via
  `dev switch`, because a restart in the middle of a turn destroys that turn. In the dashboard a
  session has a "Switch account" button with the same effect (it also shows the account it
  runs on) — but only for a session that is in the pool at all; without an `accountId` there is
  nothing to switch to.
- **Adding a pin does not move a running session.** `CLAUDE_CONFIG_DIR` is set
  at agent START (agent-launch.sh), not on every request, so writing a
  new pin into the config does not affect a running session at all — the acme session keeps
  running on the old account until someone manually switches it (`dev switch` / the
  "Switch account" button) or restarts it. The new pin applies only to the NEXT lease.
- **Accounts added after session creation can be switched into existing local sessions.**
  Before stopping Claude, `dev switch` attaches the target's original account volume
  to the running container and verifies access to the shared conversation history.
  Credentials are not copied: refresh and removal still affect the canonical volume.
  This needs root on the local Linux Docker host and the `open_tree`/`move_mount`
  syscalls (Linux 5.2+, x86-64 or arm64). A missing remote mount or unavailable host
  capability returns an error before sending `/exit`; the current Claude stays alive.
  The extra mount belongs to that running container namespace. It survives a devd
  restart, but not a Docker container restart; another switch reattaches it, and
  reopening a stopped container rebuilds stale account mounts through the normal
  session lifecycle. `docker inspect` lists only the original Docker mounts.
- **A project pin on a small pool disables spillover for everyone else.** It reserves
  the whole account, so unpinned projects share the rest — on two accounts that is
  a SINGLE candidate, and once it is exhausted everyone runs on the exhausted account
  (`all-exhausted`), even though the reserved one has room. This happened on 2026-08-23 (see
  "Pins currently in effect"). As long as the pool has two accounts, use repo-level
  pins, which do not reserve.
- **Watch out for fail-open with pinning.** When the pinned account does not exist, is
  disabled or quarantined, the session gets no account and falls back to the shared
  `claude-home` — but that one is logged in with a specific identity, so the work flows
  to an account **outside the pool's records**. Devd warns about this with a notification (`pinAlerts`,
  devd/src/accountAlerts.ts); in addition, the dashboard shows `unknown account` for a pin on a nonexistent id
  (a disabled/quarantined but existing account does not get this label —
  it can only be recognized from the notification or from the account state in the "Anthropic
  accounts" section, not in the "Accounts" section — that one is only the Claude/Codex CLI login and
  has nothing to do with the pool). Three shapes of fail-open that `pinAlerts` reports:
  1. a specific pin points to a missing/disabled/quarantined account;
  2. `soloAccountId` points to a missing/disabled/quarantined account — a WORSE state,
     it hits **every** session, not just one, and the dashboard banner turns
     red for it;
  3. exclusivity: no account is left for unpinned projects, because
     the only/all unreserved accounts are disabled or quarantined — the pin itself
     may be fine, the trouble is on the other side of the map. With solo
     mode enabled, pins are skipped entirely (solo overrides pinning), so they are
     not reported — only a broken `soloAccountId` is reported (item 2).
- **The dashboard is not type-checked by the root `tsc`** — `tsconfig.json` has
  `exclude: ["dashboard"]`. The real gate is
  `bunx tsc -p dashboard/tsconfig.json --noEmit`.
- The remaining open items are in [account-pool-followups.md](account-pool-followups.md).
