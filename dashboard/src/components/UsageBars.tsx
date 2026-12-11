import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, type AccountPoolView, type AccountView, type CodexAccountView } from "../api";
import { failureText } from "../inboxSettle";
import { useNow } from "../store";
import {
  nearLimit, paceFraction, pooledLabel, pooledUsage, shortLabel, usageBarRows, usageBarTitle, type UsageBarRow, type UsageProvider,
} from "../usageBars";
import { AgentLogo, type AgentLogoName } from "./agentLogos";

const MARK: Record<UsageProvider, AgentLogoName> = { claude: "claude", codex: "openai" };
/** Failed polls in a row (a minute apart) before the block says its numbers are stale: one failure is a blip. */
const STALE_AFTER_FAILURES = 3;

/** 404/503: this devd has no such pool (an older build, or none configured), so it simply has no rows. Anything else
 *  is logged and the last known list stays, as the Subscriptions page keeps its last numbers through an error. */
function absent(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || e.status === 503);
}

function UsageRow({ row, now, thresholdPct }: { row: UsageBarRow; now: number; thresholdPct: number | undefined }) {
  const pct = row.weeklyPct;
  const pace = paceFraction(row.weeklyResetsAt, now);
  const title = usageBarTitle(row, now);
  const dim = pct === null || row.off !== null || row.issue !== null;
  return (
    <div title={title} className={`flex min-h-6 items-center gap-2 ${dim ? "opacity-60" : ""}`}>
      <span className="sr-only">{title}</span>
      <AgentLogo name={MARK[row.provider]} size={13} className="flex-none text-muted-foreground" />
      <span aria-hidden="true" className="w-16 flex-none truncate text-[11px] text-muted-foreground">{shortLabel(row.label)}</span>
      <div aria-hidden="true" className="relative h-1.5 min-w-0 flex-1 rounded-full bg-muted">
        {pct !== null && (
          <div className={`absolute inset-y-0 left-0 rounded-full ${nearLimit(row, thresholdPct) ? "bg-amber-500" : "bg-primary/80"}`}
            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
        )}
        {/* The week's elapsed share: a bar reaching past it burns faster than the week can sustain. Twice the
            track's height and in a colour of its own, so it stands out above and below the fill. */}
        {pace !== null && (
          <div className="absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-chart-2"
            style={{ left: `${pace * 100}%` }} />
        )}
      </div>
      <span aria-hidden="true" className="w-9 flex-none text-right text-xs tabular-nums text-muted-foreground">
        {pct === null ? "–" : `${Math.round(pct)}%`}
      </span>
    </div>
  );
}

/** Each account's weekly usage under the inbox's shelves, at a glance; the whole block opens AI limits. Polled every
 *  minute like the Subscriptions page's cards. Not shown while no account is known. */
export function UsageBars() {
  const [anthropic, setAnthropic] = useState<{ accounts: AccountView[]; pool: AccountPoolView } | null>(null);
  const [codex, setCodex] = useState<CodexAccountView[] | null>(null);
  const [failures, setFailures] = useState({ anthropic: 0, codex: 0 });
  // The newest poll wins: a slow answer to an older one must not overwrite it (CodexAccounts' request guard).
  const request = useRef(0);
  const now = useNow(60_000);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const mine = ++request.current;
      const [a, c] = await Promise.allSettled([api.accounts(), api.codexAccounts()]);
      if (!live || mine !== request.current) return;
      if (a.status === "fulfilled") setAnthropic(a.value);
      else if (absent(a.reason)) setAnthropic(null);
      else console.error(`inbox: Anthropic accounts for the usage bars failed: ${failureText(a.reason)}`);
      if (c.status === "fulfilled") setCodex(c.value.accounts);
      else if (absent(c.reason)) setCodex(null);
      else console.error(`inbox: Codex accounts for the usage bars failed: ${failureText(c.reason)}`);
      const failed = (r: PromiseSettledResult<unknown>) => r.status === "rejected" && !absent(r.reason);
      setFailures((f) => ({ anthropic: failed(a) ? f.anthropic + 1 : 0, codex: failed(c) ? f.codex + 1 : 0 }));
    };
    void load();
    const timer = setInterval(load, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, []);

  const thresholdPct = anthropic?.pool.thresholdPct;
  const rows = usageBarRows(anthropic?.accounts ?? null, codex, now, thresholdPct);
  if (rows.length === 0) return null;
  const pooled = pooledUsage(rows);
  const stale = Math.max(failures.anthropic, failures.codex) >= STALE_AFTER_FAILURES;
  return (
    <div className="mt-1.5 border-t pt-1.5">
      <Link to="/subscriptions"
        className={`flex flex-col gap-1.5 rounded-md px-3 py-2 outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/60 ${stale ? "opacity-60" : ""}`}>
        <span className="sr-only">Weekly AI limits, open AI limits and accounts.</span>
        {stale && <span className="text-[11px] text-muted-foreground">Weekly usage (stale) — devd has not answered for a few minutes</span>}
        {(["claude", "codex"] as const).map((provider) => {
          const mine = rows.filter((r) => r.provider === provider);
          if (mine.length === 0) return null;
          const pool = pooled.find((p) => p.provider === provider);
          return (
            <div key={provider} className="flex flex-col">
              {pool && <span className="mb-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">{pooledLabel(pool)}</span>}
              {mine.map((r) => <UsageRow key={r.id} row={r} now={now} thresholdPct={thresholdPct} />)}
            </div>
          );
        })}
      </Link>
    </div>
  );
}
