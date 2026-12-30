// After an approved deployment with an automatic return: waits for the build, asks the application's address for a
// while and puts the previous version back when it stops answering. The state is in the database, because a restart of
// devd must neither forget a running watch nor repeat a return.
import type { Database } from "bun:sqlite";
import type { CoolifyInstance } from "./coolify";
import { coolifyJson } from "./coolify";
import { lastDeployments, WATCH_MINUTES } from "./deployProof";

export type WatchState = "building" | "watching" | "returning" | "healthy" | "returned" | "return_failed" | "broken" | "stopped";
export interface Watch {
  operation_id: number; instance: string; application: string; app: string; commit_sha: string;
  /** Empty when the owner was told that there is no automatic return; then devd only reports. */
  previous_sha: string; address: string;
  deployment: string; return_deployment: string | null; state: WatchState; failures: number; since: number; until: number | null; note: string | null; told: number;
}
const MIN = 60_000, BUILD_LIMIT = 45 * MIN, RETURN_LIMIT = 30 * MIN, LATE = 60 * MIN, FAILURES = 3;

export interface DeployWatchDeps {
  db: Database;
  instances: () => Record<string, CoolifyInstance>;
  fetch?: (req: Request) => Promise<Response>;
  /** Whether the address answers as a working page does. */
  probe: (address: string) => Promise<boolean>;
  /** Deploys `commit` in place of `replaced` and returns the id of that deployment. */
  redeploy: (p: { instance: string; application: string; commit: string; replaced: string }) => Promise<string>;
  notify: (title: string, message: string, o: { operation: number; urgent: boolean }) => void;
  now?: () => number;
}

/** A redirect is an answer; an error page or silence is not. */
export async function probeAddress(address: string): Promise<boolean> {
  try {
    const r = await fetch(address, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "user-agent": "devd-deploy-watch", "cache-control": "no-cache" } });
    void r.body?.cancel();
    return r.status >= 200 && r.status < 400;
  } catch { return false; }
}

export function createDeployWatch(d: DeployWatchDeps) {
  const now = d.now ?? Date.now;
  d.db.run(`CREATE TABLE IF NOT EXISTS deploy_watches (
    operation_id INTEGER PRIMARY KEY, instance TEXT NOT NULL, application TEXT NOT NULL, app TEXT NOT NULL, commit_sha TEXT NOT NULL, previous_sha TEXT NOT NULL,
    address TEXT NOT NULL, deployment TEXT NOT NULL, return_deployment TEXT, state TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
    since INTEGER NOT NULL, until INTEGER, note TEXT, told INTEGER NOT NULL DEFAULT 0)`);
  const set = (w: Watch, x: Partial<Watch>): void => {
    Object.assign(w, x);
    d.db.query("UPDATE deploy_watches SET state=?, failures=?, until=?, note=?, told=?, return_deployment=? WHERE operation_id=?")
      .run(w.state, w.failures, w.until, w.note, w.told, w.return_deployment, w.operation_id);
  };
  const say = (w: Watch, title: string, message: string, urgent = false) => d.notify(title, `${w.app}: ${message}`, { operation: w.operation_id, urgent });
  const end = (w: Watch, state: WatchState, note: string, title?: string, urgent = false): void => { set(w, { state, note }); if (title) say(w, title, note, urgent); };

  async function putBack(w: Watch, why: string): Promise<void> {
    if (!w.previous_sha) return end(w, "broken", `${why} There is no automatic return for this deployment.`, "Application stopped answering", true);
    // Written before the call: after a crash nobody knows whether Coolify got it, so it must not be sent again.
    set(w, { state: "returning", note: why, until: now() + RETURN_LIMIT });
    try { set(w, { return_deployment: await d.redeploy({ instance: w.instance, application: w.application, commit: w.previous_sha, replaced: w.commit_sha }) }); }
    catch { return end(w, "return_failed", `${why} The previous version could not be deployed. Look at it now.`, "Automatic return failed", true); }
    say(w, "Returning the previous version", why);
  }

  async function step(w: Watch): Promise<void> {
    const inst = d.instances()[w.instance];
    if (w.state === "returning" && !w.return_deployment) return end(w, "return_failed", "devd restarted while it was returning the previous version. Check what runs now.", "Automatic return is uncertain", true);
    if (!inst) {
      // The vault is locked. The address can be checked, nothing can be done about it.
      if (w.state !== "watching") return;
      const ok = await d.probe(w.address);
      set(w, { failures: ok ? 0 : w.failures + 1 });
      if (ok && now() >= w.until!) return end(w, "healthy", `Answered for ${WATCH_MINUTES} minutes after the deployment.`);
      if (!ok && now() > w.until! + LATE) return end(w, "return_failed", "The application does not answer and the vault was locked for too long to return the previous version.", "Automatic return failed", true);
      if (w.failures >= FAILURES && !w.previous_sha) return putBack(w, "The application stopped answering after the deployment.");
      if (w.failures >= FAILURES && !w.told) { set(w, { told: 1 }); say(w, "Unlock the vault to return the previous version", "it stopped answering after the deployment.", true); }
      return;
    }
    const history = await lastDeployments(inst, w.application, d.fetch); // throws when Coolify is down: then nothing counts
    const ours = w.return_deployment ?? w.deployment;
    if (history[0] && history[0].id !== ours) return end(w, "stopped", "Something else was deployed in the meantime, so devd stopped watching.");
    if (w.state === "building" || w.state === "returning") {
      const row = await coolifyJson(inst, `/deployments/${encodeURIComponent(ours)}`, d.fetch) as { status?: unknown } | null;
      const status = String(row?.status ?? "");
      if (w.state === "returning") {
        if (status === "finished" && await d.probe(w.address)) return end(w, "returned", `The previous version ${w.previous_sha.slice(0, 7)} runs again. ${w.note ?? ""}`.trim(), "Previous version returned");
        if (status === "failed" || status.startsWith("cancelled") || now() > w.until!) return end(w, "return_failed", "The previous version was deployed again, but the application still does not answer. Look at it now.", "Automatic return failed", true);
        return;
      }
      if (status === "finished") return set(w, { state: "watching", failures: 0, until: now() + WATCH_MINUTES * MIN });
      if (status.startsWith("cancelled")) return end(w, "stopped", "The deployment was cancelled.");
      if (status === "failed") {
        if (await d.probe(w.address)) return end(w, "stopped", "The build failed, the previous version still runs.", "Deployment failed");
        return putBack(w, "The deployment failed and the application does not answer.");
      }
      if (now() > w.since + BUILD_LIMIT) return end(w, "stopped", "The deployment did not finish in 45 minutes, so devd stopped watching.", "Deployment takes too long");
      return;
    }
    if (await d.probe(w.address)) {
      set(w, { failures: 0 });
      if (now() >= w.until!) end(w, "healthy", `Answered for ${WATCH_MINUTES} minutes after the deployment.`);
      return;
    }
    set(w, { failures: w.failures + 1 });
    if (w.failures >= FAILURES) await putBack(w, "The application stopped answering after the deployment.");
  }

  let running: Promise<void> | null = null;
  async function pass(): Promise<void> {
    for (const w of d.db.query("SELECT * FROM deploy_watches WHERE state IN ('building','watching','returning')").all() as Watch[]) {
      try { await step(w); } catch (e) { console.error(`deploy watch #${w.operation_id}: ${(e as Error).message}`); }
    }
  }
  return {
    start(p: Pick<Watch, "operation_id" | "instance" | "application" | "app" | "commit_sha" | "previous_sha" | "address" | "deployment">, answered: boolean): void {
      d.db.query("INSERT INTO deploy_watches (operation_id, instance, application, app, commit_sha, previous_sha, address, deployment, state, since, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(p.operation_id, p.instance, p.application, p.app, p.commit_sha, p.previous_sha, p.address, p.deployment, answered ? "building" : "stopped", now(),
          answered ? null : "The application did not answer even before the deployment, so there was nothing to compare with and no automatic return.");
    },
    get: (id: number): Pick<Watch, "state" | "note" | "until" | "since"> | undefined =>
      (d.db.query("SELECT state, note, until, since FROM deploy_watches WHERE operation_id=?").get(id) as Watch | null) ?? undefined,
    /** One pass at a time: a slow one must not overlap with the next and return twice. */
    tick: (): Promise<void> => (running ??= pass().finally(() => { running = null; })),
  };
}
export type DeployWatch = ReturnType<typeof createDeployWatch>;
