import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Circle, Copy, Loader2, Minus, TriangleAlert } from "lucide-react";
import { api, type ActiveShare, type CreatedShare, type RebuildProgress, type SessionLive, type ShareHistoryRow } from "../api";
import { agoLabel, durationLabel } from "../format";
import { EXTEND_PRESETS, HISTORY_STATUS_LABEL, REBUILD_LOST, REBUILD_NOTE, SHARE_PRESETS, clockLabel, rebuildRunning, rebuildView, rebuiltMessage, TAINT_ACTION, TAINT_MESSAGE, needsRebuild, shareExpiryLabel, shareWarning, taintedWithoutShare } from "../shareView";
import { useNow } from "../store";
import { FormDialog } from "./FormDialog";
import { ActionButton, ConfirmButton, EmptyState, Section } from "./primitives";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/** "Share terminal" dialog: validity choice, warning, after creation the link + Copy.
 *  devd returns the link with the token only once (POST) — after closing the dialog it cannot be shown. */
export function ShareTerminalDialog({ sessionId, title, open, onOpenChange, onCreated }: {
  sessionId: string; title: string; open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: () => void;
}) {
  const now = useNow(1000);
  const [minutes, setMinutes] = useState(SHARE_PRESETS[0].minutes);
  const [created, setCreated] = useState<CreatedShare | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [rebuild, setRebuild] = useState(false);
  const [rebuilt, setRebuilt] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  // Each opening starts clean — the old link is not shown again. A rebuild still running (started from an
  // earlier opening) is shown again.
  useEffect(() => {
    if (!open) return;
    setCreated(null); setErr(null); setCopied(false); setRebuild(false); setRebuilt(null); setRebuilding(false); setMinutes(SHARE_PRESETS[0].minutes);
    let live = true;
    api.rebuildProgress(sessionId).then((r) => { if (live && r.progress && !r.progress.outcome) setRebuilding(true); }).catch(() => { /* the panel is optional */ });
    return () => { live = false; };
  }, [open, sessionId]);

  async function create() {
    setBusy(true); setErr(null); setRebuild(false); setRebuilt(null);
    try {
      setCreated(await api.createShare(sessionId, minutes));
      onCreated?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setRebuild(needsRebuild(e));
    } finally {
      setBusy(false);
    }
  }

  // The rebuild runs in devd's background (it outlasts the tunnel's request limit); RebuildPanel follows it.
  async function rebuildSession() {
    try { await api.startRebuild(sessionId); }
    catch (e) { if (!rebuildRunning(e)) throw e; }   // one is already running: follow that one
    setErr(null); setRebuilt(null); setRebuilding(true);
  }

  function rebuildFinished(outcome: NonNullable<RebuildProgress["outcome"]>) {
    setRebuilding(false);
    if (outcome.ok) { setRebuild(false); setRebuilt(rebuiltMessage({ bare: outcome.bare })); }
    else setErr(`Rebuild failed: ${outcome.error ?? "unknown error"}`);
  }

  async function copy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setErr("Copy failed — select the link and copy it manually.");
    }
  }

  const expiresAt = created?.expiresAt ?? now + minutes * 60_000;

  return (
    <FormDialog open={open} onOpenChange={onOpenChange} busy={busy} title="Share terminal" description={`Give someone a temporary link to the terminal of ${title}.`}>
      <div className="flex flex-col gap-4">
        {!created && (
          <div role="radiogroup" aria-label="Link valid for" className="flex flex-wrap gap-2">
            {SHARE_PRESETS.map((p) => (
              <Button key={p.minutes} type="button" role="radio" aria-checked={minutes === p.minutes} variant={minutes === p.minutes ? "default" : "outline"} disabled={busy} onClick={() => setMinutes(p.minutes)}>
                {p.label}
              </Button>
            ))}
          </div>
        )}
        <p className="flex gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>{shareWarning(expiresAt, now)}</span>
        </p>
        {created ? (
          <>
            <div className="flex gap-2">
              <Input readOnly aria-label="Share link" value={created.url} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
              <Button type="button" variant="outline" onClick={copy}>{copied ? <Check className="size-4" /> : <Copy className="size-4" />}{copied ? "Copied" : "Copy"}</Button>
            </div>
            <p className="text-xs text-muted-foreground">This link is shown only now. Revoke it any time under Active shares.</p>
            <div className="flex justify-end"><Button type="button" onClick={() => onOpenChange(false)}>Done</Button></div>
          </>
        ) : (
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="button" disabled={busy || rebuilding} onClick={create}>{busy ? "Creating…" : "Create link"}</Button>
          </div>
        )}
        {err && <p role="alert" className="text-sm text-destructive">{err}</p>}
        {rebuilding ? <RebuildPanel sessionId={sessionId} onFinished={rebuildFinished} /> : rebuild && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">{REBUILD_NOTE}</p>
            <ConfirmButton variant="outline" confirmLabel={`${TAINT_ACTION}?`} disabled={busy} onConfirm={rebuildSession} onError={setErr}>
              {TAINT_ACTION}
            </ConfirmButton>
          </div>
        )}
        {rebuilt && <p role="status" className="text-sm text-muted-foreground">{rebuilt}</p>}
      </div>
    </FormDialog>
  );
}

/** A running rebuild: the step it is on, a bar, a ticking clock and every step with its time, from devd's
 *  GET …/rebuild-progress once a second until it reports how the rebuild ended. */
function RebuildPanel({ sessionId, onFinished }: { sessionId: string; onFinished: (outcome: NonNullable<RebuildProgress["outcome"]>) => void }) {
  const [seen, setSeen] = useState<{ progress: RebuildProgress; at: number } | null>(null);
  const [pollErr, setPollErr] = useState<string | null>(null);
  const tick = useNow(500);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let followed = false;
    let empty = 0;
    const poll = async () => {
      try {
        const { progress } = await api.rebuildProgress(sessionId);
        if (stop) return;
        setPollErr(null);
        if (progress) {
          followed = true; empty = 0;
          setSeen({ progress, at: Date.now() });
          if (progress.outcome) { finished.current(progress.outcome); return; }
        } else if (followed || ++empty >= 5) {
          // devd forgot it (restart, expired outcome) or never had it: say so instead of spinning forever.
          finished.current({ ok: false, error: REBUILD_LOST });
          return;
        }
      } catch (e) {
        // A dropped poll (VPN, a devd restart) is not the rebuild failing: say so and keep asking.
        if (!stop) setPollErr(e instanceof Error ? e.message : String(e));
      }
      if (!stop) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => { stop = true; clearTimeout(timer); };
  }, [sessionId]);

  const v = seen ? rebuildView(seen.progress, seen.progress.now + (tick - seen.at)) : null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="flex min-w-0 items-center gap-2 font-medium">
          <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
          {/* Only the step is announced: the clocks re-render twice a second. */}
          <span role="status" aria-live="polite" className="truncate">{v?.current ?? "Starting the rebuild"}…</span>
        </span>
        <span aria-hidden className="shrink-0 font-mono tabular-nums text-muted-foreground">{clockLabel(v?.totalMs ?? 0)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Rebuild progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((v?.fraction ?? 0) * 100)}>
        <div className="h-full rounded-full bg-primary transition-[width] duration-500 ease-linear" style={{ width: `${(v?.fraction ?? 0) * 100}%` }} />
      </div>
      {v && (
        <ol className="flex flex-col gap-1 text-xs">
          {v.rows.map((r) => (
            <li key={r.step} className={`flex items-center gap-2 ${r.state === "running" ? "text-foreground" : "text-muted-foreground"}`}>
              {r.state === "done" ? <Check aria-hidden className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                : r.state === "running" ? <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" />
                : r.state === "skipped" ? <Minus aria-hidden className="size-3.5 shrink-0" />
                : <Circle aria-hidden className="size-3.5 shrink-0" />}
              <span className="min-w-0 flex-1 truncate">{r.label}{r.state === "skipped" ? " — not needed" : <span className="sr-only"> — {r.state}</span>}</span>
              {r.ms !== undefined && <span aria-hidden className="shrink-0 font-mono tabular-nums">{clockLabel(r.ms)}</span>}
            </li>
          ))}
        </ol>
      )}
      {pollErr && <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">Lost contact with devd ({pollErr}) — retrying; the rebuild itself goes on.</p>}
      <p className="text-xs text-muted-foreground">You can close this dialog: the rebuild continues, and Share shows it again.</p>
    </div>
  );
}

/** List of active shares with Extend and Revoke and below it sessions whose sharing ended but
 *  whose container is still restricted (taint) — with a rebuild offer. Hidden until there is something to show,
 *  unless `alwaysShow` (the Sharing page) — then an empty state says there is nothing shared.
 *  `version` = reload (the page bumps it after creating a share); `onChanged` = refresh
 *  the session list after a rebuild, and the page's history after an extend or revoke. */
export function ActiveShares({ sessions, version, onChanged, alwaysShow = false }: { sessions: SessionLive[]; version: number; onChanged?: () => void | Promise<void>; alwaysShow?: boolean }) {
  const now = useNow(1000);
  const [shares, setShares] = useState<ActiveShare[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState<Set<string>>(new Set());
  const rebuildDone = (id: string) => setRebuilding((cur) => { const next = new Set(cur); next.delete(id); return next; });

  const load = () => api.shares().then((r) => { setShares(r); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    void load();
    const h = setInterval(load, 15_000);
    return () => clearInterval(h);
  }, [version]);

  const visible = shares.filter((s) => s.expires_at > now);
  const tainted = taintedWithoutShare(sessions, shares, now);
  if (visible.length === 0 && tainted.length === 0 && !err) {
    return alwaysShow ? <Section label="Active shares"><EmptyState title="Nothing is shared" hint="Share a running session's terminal from the Sessions page." /></Section> : null;
  }
  const extend = async (id: string, minutes: number) => {
    try { await api.extendShare(id, minutes); await load(); await onChanged?.(); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  const label = (s: ActiveShare) => s.name?.trim() || sessions.find((x) => x.id === s.session_id)?.repo || s.session_id;

  return (
    <Section label="Active shares" meta={<span className="text-xs text-muted-foreground">{visible.length}</span>}>
      <Card><CardContent className="flex flex-col divide-y p-0">
        {visible.map((s) => (
          <div key={s.id} className="flex items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{label(s)}</p>
              <p className="text-xs text-muted-foreground">Valid until {shareExpiryLabel(s.expires_at, now)}</p>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" className="gap-1.5" aria-label={`Extend the share of ${label(s)}`}>Extend<ChevronDown aria-hidden="true" className="size-3.5 opacity-50" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {EXTEND_PRESETS.map((p) => <DropdownMenuItem key={p.minutes} onSelect={() => void extend(s.id, p.minutes)}>{p.label}</DropdownMenuItem>)}
              </DropdownMenuContent>
            </DropdownMenu>
            <ConfirmButton variant="outline" confirmLabel="Revoke?" onConfirm={async () => { await api.revokeShare(s.id); await load(); await onChanged?.(); }} onError={setErr}>
              Revoke
            </ConfirmButton>
          </div>
        ))}
        {tainted.map((s) => (
          <div key={`taint-${s.id}`} className="flex items-center gap-3 px-4 py-3">
            <TriangleAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{s.name?.trim() || s.repo}</p>
              <p className="text-xs text-muted-foreground">{TAINT_MESSAGE}</p>
            </div>
            {rebuilding.has(s.id) ? (
              <div className="w-80 max-w-[50%]"><RebuildPanel sessionId={s.id} onFinished={(o) => { rebuildDone(s.id); if (!o.ok) setErr(`Rebuild failed: ${o.error ?? "unknown error"}`); void onChanged?.(); }} /></div>
            ) : (
              <ConfirmButton variant="outline" confirmLabel={`${TAINT_ACTION}?`} onConfirm={async () => {
                try { await api.startRebuild(s.id); } catch (e) { if (!rebuildRunning(e)) throw e; }
                setRebuilding((cur) => new Set(cur).add(s.id));
              }} onError={setErr}>
                {TAINT_ACTION}
              </ConfirmButton>
            )}
          </div>
        ))}
        {err && <p role="alert" className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-destructive">{err}<ActionButton size="sm" variant="ghost" onAction={load}>Retry</ActionButton></p>}
      </CardContent></Card>
    </Section>
  );
}

/** Every share, ended ones too: when, for which session, how long and how it ended. `version` = reload. */
export function ShareHistory({ version }: { version: number }) {
  const now = useNow(30_000);
  const [rows, setRows] = useState<ShareHistoryRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => api.shareHistory().then((r) => { setRows(r); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  // Polled like the active list, so a live row that expires does not keep saying "Live".
  useEffect(() => {
    void load();
    const h = setInterval(load, 30_000);
    return () => clearInterval(h);
  }, [version]);

  return (
    <Section label="History" meta={rows ? <span className="text-xs text-muted-foreground">{rows.length}</span> : undefined}>
      {err ? (
        <p role="alert" className="flex items-center justify-between gap-3 text-sm text-destructive">{err}<ActionButton size="sm" variant="ghost" onAction={load}>Retry</ActionButton></p>
      ) : rows === null ? null : rows.length === 0 ? (
        <EmptyState title="No shares yet" />
      ) : (
        <Card><CardContent className="flex flex-col divide-y p-0">
          {rows.map((r) => (
            <div key={r.id} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{r.name?.trim() || r.repo || r.session_id}</p>
                <p className="text-xs text-muted-foreground">
                  Shared {agoLabel(now - r.created_at)} · {r.status === "live" ? `until ${shareExpiryLabel(r.expires_at, now)}` : `for ${durationLabel(r.ended_at - r.created_at)}`}
                </p>
              </div>
              <span className={r.status === "live" ? "text-xs font-medium text-emerald-600 dark:text-emerald-400" : "text-xs text-muted-foreground"}>{HISTORY_STATUS_LABEL[r.status]}</span>
            </div>
          ))}
        </CardContent></Card>
      )}
    </Section>
  );
}
