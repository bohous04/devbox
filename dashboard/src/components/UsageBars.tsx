import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, type AccountPoolView, type AccountView, type CodexAccountView } from "../api";
import { failureText } from "../inboxSettle";
import { useNow } from "../store";
import { paceFraction, pooledLabel, pooledUsage, usageBarRows, usageBarTitle, type UsageBarRow, type UsageProvider } from "../usageBars";
import { AgentLogo, type AgentLogoName } from "./agentLogos";

const MARK: Record<UsageProvider, AgentLogoName> = { claude: "claude", codex: "openai" };

/** 404/503: this devd has no such pool (an older build, or none configured), so it simply has no rows. Anything else
 *  is logged and the last known list stays, as the Subscriptions page keeps its last numbers through an error. */
function absent(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || e.status === 503);
}

function UsageRow({ row, now }: { row: UsageBarRow; now: number }) {
  const pct = row.weeklyPct;
  const pace = paceFraction(row.weeklyResetsAt, now);
  const title = usageBarTitle(row, now);
  return (
    <div title={title} className="flex min-h-6 items-center gap-2">
      <span className="sr-only">{title}</span>
      <AgentLogo name={MARK[row.provider]} size={13} className={pct === null ? "text-muted-foreground/50" : "text-muted-foreground"} />
      <div aria-hidden="true" className="relative h-1.5 min-w-0 flex-1 rounded-full bg-muted">
        {pct !== null && (
          <div className={`absolute inset-y-0 left-0 rounded-full ${pct >= 90 ? "bg-amber-500" : "bg-primary/80"}`}
            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
        )}
        {/* The week's elapsed share: a bar reaching past it burns faster than the week can sustain. Taller than the
            bar and ringed in the page's colour, so it reads over the fill as well as over the track. */}
        {pace !== null && (
          <div className="absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/70 ring-2 ring-background"
            style={{ left: `${pace * 100}%` }} />
        )}
      </div>
      <span aria-hidden="true" className={`w-9 flex-none text-right text-xs tabular-nums ${pct === null ? "text-muted-foreground/60" : "text-muted-foreground"}`}>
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
  const now = useNow(60_000);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const [a, c] = await Promise.allSettled([api.accounts(), api.codexAccounts()]);
      if (!live) return;
      if (a.status === "fulfilled") setAnthropic(a.value);
      else if (absent(a.reason)) setAnthropic(null);
      else console.error(`inbox: Anthropic accounts for the usage bars failed: ${failureText(a.reason)}`);
      if (c.status === "fulfilled") setCodex(c.value.accounts);
      else if (absent(c.reason)) setCodex(null);
      else console.error(`inbox: Codex accounts for the usage bars failed: ${failureText(c.reason)}`);
    };
    void load();
    const timer = setInterval(load, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, []);

  const rows = usageBarRows(anthropic?.accounts ?? null, codex, now, anthropic?.pool.thresholdPct);
  if (rows.length === 0) return null;
  const pooled = pooledUsage(rows);
  return (
    <div className="mt-1.5 border-t pt-1.5">
      <Link to="/subscriptions"
        className="flex flex-col gap-1.5 rounded-md px-3 py-2 outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/60">
        <span className="sr-only">Weekly AI limits, open AI limits and accounts.</span>
        {(["claude", "codex"] as const).map((provider) => {
          const mine = rows.filter((r) => r.provider === provider);
          if (mine.length === 0) return null;
          const pool = pooled.find((p) => p.provider === provider);
          return (
            <div key={provider} className="flex flex-col">
              {pool && <span className="mb-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">{pooledLabel(pool)}</span>}
              {mine.map((r) => <UsageRow key={r.id} row={r} now={now} />)}
            </div>
          );
        })}
      </Link>
    </div>
  );
}
