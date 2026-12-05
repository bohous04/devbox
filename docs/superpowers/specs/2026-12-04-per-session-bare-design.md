# Per-session bare clone (DEVBOX-182)

## Problem

Every worktree session of a repo is a worktree of ONE bare clone (`<root>/<folder>/[<project>/]<repo>.git`),
and that bare clone is bind-mounted read-write into every one of those containers (`worktreeMounts`).

1. **A shared session blocks the whole repo.** Sharing a terminal taints the container; safeGit then refuses
   all host git on the session's roots, which include the shared bare. New sessions of the repo cannot be
   created (`fetchBare`/`addWorktree` refused) until the shared container is rebuilt — on 2026-12-04 that
   was a 23-minute Borg backup of the biggest repo's 35 GB bare clone.
2. **Sessions can attack each other through the bare.** Anything with a shell in one container (a share
   guest, a prompt-injected agent) can write `hooks/*` or `config` (`core.fsmonitor`, `core.hooksPath`, …)
   into the shared bare; git in every sibling container then runs it — with that sibling's devd API
   access, dind and secrets. The taint protects the host, not the siblings.

## Decision

Every NEW worktree session gets its own bare clone; the repo's bare clone ("main bare") is no longer
writable from any container.

- **Path:** `<root>/_sessions/<id>.git`, next to the worktree `<root>/_sessions/<id>`. `_sessions` is
  already an agent root for safeGit (host git runs there as uid 1000).
- **DB:** new nullable column `sessions.bare`. NULL = the old shape (the session uses the main bare);
  set = this session's own bare. Carried by the row like `worktree`, never re-derived from disk.
- **Created** by host git (as the agent uid) from the main bare, after the usual `fetchBare(main)`:
  `git init --bare`, `objects/info/alternates` → `<main>/objects`, `remote.origin.url` copied from the
  main bare, the standard fetch refspec, then a LOCAL fetch from the main bare of
  `refs/remotes/origin/*` (no objects move: they are reachable through the alternate), `HEAD` →
  `refs/heads/<default>`. The main bare's local default branch is copied (with its upstream set) only for
  the session that sits on it, or when there is no `origin/<default>`; other sessions start from
  `origin/<default>`. `devbox-sparse-checkout` is copied if present.
  Nothing else from the main bare's config is copied (it is agent-written today).
- **Mounts** for such a session: `<own bare>` rw, the worktree rw (as today), `<main>/objects` **ro**, and
  `<main>/devbox-checkout-slots` rw onto `<own bare>/devbox-checkout-slots` so the per-repo checkout limit
  (storage guard client) still spans all sessions of the repo. The slot dir holds only lock files; the
  client opens them with `O_NOFOLLOW`.
- **Worktree:** `ensureWorktree(<own bare>, worktree, branch, default, siblings = [])` — no siblings share
  it. Branch naming (`session/<repo>-<n>`, default branch for the base-id session) is unchanged, so the
  fetch-back below lands where today's branches live.
- **End:** after the container is removed (nothing can write the own bare any more), every branch of the
  own bare is brought back into the main bare — all git runs from the main bare's side (`ls-remote` +
  `fetch` of the own bare as a local remote), so safeGit never parses the own bare's agent-written config
  and a restricted (shared) session's branches come back too. A branch some main-bare branch already
  contains needs nothing; otherwise fast-forward (or new) under the same name, else (diverged, or checked
  out by an old-shape session) under `ended/<branch>-<stamp>`. Nothing is overwritten; any failure throws
  and keeps the own bare. The own bare's `alternates` must still point at the main bare's objects, or the
  fetch-back is refused (it would copy another repo's objects in). Then, unless the worktree is kept, the
  worktree and the own bare are deleted without git (the registration lives in the own bare). A kept
  worktree (autoEnd with uncommitted work, retained Remote workspace) keeps its own bare too.
- **Readers** use the row's bare: changes/diff/file-picker API (`expected.commonDir`), restricted git
  roots (now only the session's own bare + worktree, never the main bare for new sessions), stats.
  The work-in-progress (unpushed) report also lists the own bares of live sessions, so session commits
  stay visible and pushable before the end.
- **Sharing an old-shape session is refused** (409, "start a new session to share"): it would block the
  repo again. Old-shape sessions otherwise keep working unchanged until they end.
- **Storage guard:** `_sessions/<id>.git` belongs to session `<id>` (orphan sweep and discovery compare
  the name without `.git`). End backups already follow `objects/info/alternates` into the main bare.

## Adopting older sessions

Every older (shared-bare) worktree session moves onto its own bare clone when its container is rebuilt
(`recreate`, including automatic rebuilds and the share dialog's "Rebuild session" offer on the 409):

- **What moves:** the session's registration and those of the worktrees its agent made inside it
  (`.worktrees/<x>`, matched by a `.git` pointing back, walked without following links), copied as they
  are (HEAD, index, reflog, `config.worktree`), so the checked-out branch and uncommitted work stay. The own
  bare gets every branch and tag of the main bare, upstreams (only refname-shaped names/values — the
  main bare's config is agent-written), `user.*` and the sparse-checkout keys.
- **What stays in the main bare:** each moved registration, locked, detached at its HEAD and with `gitdir`
  pointing to a never-existing `<own>/devbox-adopted-from-main/<name>/.git`. It pins objects the session
  still borrows (staged blobs, a detached HEAD) against the main bare's gc, no longer holds the branch,
  and cannot be switched back by `git worktree repair`. Removed when the session ends.
- **Failure:** before the switch, nothing changes and the session is rebuilt in its old shape
  (`session-bare-failed` event, the dialog says so). After the switch nothing throws. Interrupted
  adoptions are finished by the next rebuild or recorded by the next open.
- **Not moved:** `refs/stash` (it was one stash shared by every worktree of the main bare). A worktree kept
  at end keeps its pins. Branches deleted from the main bare after adoption come back when the session ends.

## Accepted risks

- **Main-bare gc.** The own bare borrows objects from the main bare. If the main bare ever pruned an
  object the own bare still references, git in that session would break. Host git runs with `gc.auto=0`,
  and no new-shape container can write the main bare; old-shape containers still can until they end.
- **Fetch-back reads an agent-written repo.** `git fetch <own bare>` runs `upload-pack` there. safeGit's
  `-c` hardening reaches the subprocess (`GIT_CONFIG_PARAMETERS`) and repo-level `uploadpack.packObjectsHook`
  is ignored by git; it runs as the agent uid, after the container is gone.
- **Transition.** Until the old-shape sessions of a repo end, their containers still mount the main bare
  rw — the sibling-attack surface shrinks as they end, it is not gone on deploy day. Such a container
  could also swap `<main>/objects` or `<main>/devbox-checkout-slots` for a symlink between devd's
  `realpath` check and `docker run`, binding another host path into a new session; the check stops the
  non-racing case and `lchown` keeps devd from chowning through a swapped path.
- **Shared slot directory.** `devbox-checkout-slots` is writable by every session of the repo (lock files
  only). The client opens locks with `O_NOFOLLOW | O_NONBLOCK` and only as regular files, so a planted
  link or FIFO costs the limit, not a hang or a write elsewhere.

## Out of scope (phase 2)

- Codex Remote restore (`infra/codex-remote`) hard-codes `bare == <workspace>.git`; it is disabled on the
  devbox (no route registry) and refuses such sessions loudly (route validation fails) until it learns
  the new shape. With a registry that routes a new-shape session, its end would stop on that refusal.
- Old-workspace sessions (`worktree = NULL`, one shared checkout) have the same sharing problem; they are
  not migrated here.
