// After an approved deployment: waits for the build, asks the application's address for a while and puts the previous
// version back when it stops answering. The row is written BEFORE Coolify is asked to deploy, so that neither a lost
// answer nor a restart of devd can make an approved return disappear; what really happened is then read from Coolify.
import type { Database } from "bun:sqlite";
import { coolifyJson, type CoolifyInstance } from "./coolify";
import { sentDeployment, type SentDeployment } from "./operationExec";
import { lastDeployments, WATCH_MINUTES, type Deployment } from "./deployProof";

export type WatchState = "queueing" | "building" | "watching" | "returning" | "healthy" | "returned" | "return_failed" | "broken" | "build_failed" | "wrong_version" | "stopped";
/** Why, for screens in other languages; `note` says the same in English. */
export type WatchReason = "superseded" | "cancelled" | "slow" | "not_started" | "unchecked" | "late" | "silent_before" | "denied" | "wrong_version";
export interface Watch {
  operation_id: number; project: string; instance: string; application: string; app: string; commit_sha: string;
  /** Empty when there is no automatic return; then devd only reports. */
  previous_sha: string;
  address: string;
  /** The newest deployment before ours, to recognize ours when Coolify's answer got lost. */
  before: string | null;
  deployment: string | null; return_deployment: string | null; state: WatchState; reason: WatchReason | null; failures: number; since: number; until: number | null;
  /** The last good answer while watching. */
  seen: number | null; note: string | null; told: number;
}
const MIN = 60_000, BUILD_LIMIT = 45 * MIN, RETURN_LIMIT = 30 * MIN, APPEAR_LIMIT = 3 * MIN, FAILURES = 3;
/** Nobody expects a return hours after the approval, whatever kept devd from deciding earlier. */
const DEADLINE = 120 * MIN;
/** Longer without a good answer, whatever the reason, and nobody can say that the application kept answering. */
const GAP = 2 * MIN;
const TOLD_LOCKED = 1, TOLD_BROKEN = 2;

export interface DeployWatchDeps {
  db: Database;
  instances: () => Record<string, CoolifyInstance>;
  fetch?: (req: Request) => Promise<Response>;
  /** Whether the address answers as a working page does. */
  probe: (address: string) => Promise<boolean>;
  /** Whether the owner still allows returns of this application; asked right before one. */
  allowed: (w: Pick<Watch, "project" | "instance" | "application">) => boolean;
  /** Deploys `commit` in place of `replaced` and returns the id of that deployment. */
  redeploy: (p: { instance: string; application: string; commit: string; replaced: string }) => Promise<string>;
  notify: (title: string, message: string, o: { operation: number; urgent: boolean }) => void;
  now?: () => number;
}

export function createDeployWatch(d: DeployWatchDeps) {
  const now = d.now ?? Date.now;
  d.db.run(`CREATE TABLE IF NOT EXISTS deploy_watches (
    operation_id INTEGER PRIMARY KEY, project TEXT NOT NULL, instance TEXT NOT NULL, application TEXT NOT NULL, app TEXT NOT NULL, commit_sha TEXT NOT NULL,
    previous_sha TEXT NOT NULL, address TEXT NOT NULL, before TEXT, deployment TEXT, return_deployment TEXT, state TEXT NOT NULL, reason TEXT,
    failures INTEGER NOT NULL DEFAULT 0, since INTEGER NOT NULL, until INTEGER, seen INTEGER, note TEXT, told INTEGER NOT NULL DEFAULT 0)`);
  /** Being sent to Coolify by this process right now. After a restart it is empty and the rows are looked up instead. */
  const sending = new Set<number>();
  const set = (w: Watch, x: Partial<Watch>): void => {
    Object.assign(w, x);
    d.db.query("UPDATE deploy_watches SET state=?, reason=?, failures=?, until=?, seen=?, note=?, told=?, deployment=?, return_deployment=?, previous_sha=? WHERE operation_id=?")
      .run(w.state, w.reason, w.failures, w.until, w.seen, w.note, w.told, w.deployment, w.return_deployment, w.previous_sha, w.operation_id);
  };
  const say = (w: Pick<Watch, "app" | "operation_id">, title: string, message: string, urgent = false) => d.notify(title, `${w.app}: ${message}`, { operation: w.operation_id, urgent });
  const end = (w: Watch, state: WatchState, note: string, o: { title?: string; urgent?: boolean; reason?: WatchReason } = {}): void => {
    set(w, { state, note, reason: o.reason ?? null });
    if (o.title) say(w, o.title, note, o.urgent);
  };
  const row = (id: number) => d.db.query("SELECT * FROM deploy_watches WHERE operation_id=?").get(id) as Watch | null;
  /** Coolify deployed something else than the owner approved. Nobody knows what runs, so nothing is returned over it. */
  const wrong = (w: Watch) => w.state === "returning"
    ? end(w, "return_failed", "Coolify deployed another version than the previous one, so devd does not know what runs. Look at it now.", { title: "Automatic return failed", urgent: true, reason: "wrong_version" })
    : end(w, "wrong_version", "Coolify deployed another version than the approved one, so devd does not know what runs. Look at it now.", { title: "Another version was deployed", urgent: true, reason: "wrong_version" });
  const superseded = (w: Watch) => end(w, "stopped", "Something else was deployed in the meantime, so devd stopped watching.", { title: "Deployment no longer watched", reason: "superseded" });
  /** Deployments newer than `id`; undefined when it is not in the list any more, so nobody can say. */
  const newerThan = (history: Deployment[], id: string | null): Deployment[] | undefined => {
    if (!id) return history;
    const i = history.findIndex((x) => x.id === id);
    return i < 0 ? undefined : history.slice(0, i);
  };

  async function putBack(w: Watch, inst: CoolifyInstance, why: string): Promise<void> {
    if (w.reason === "silent_before") return end(w, "broken", "The application did not answer before the deployment and does not answer after it either.", { title: "Application still does not answer", urgent: true, reason: "silent_before" });
    if (!w.previous_sha) return end(w, "broken", `${why} There is no automatic return for this deployment.`, { title: "Application stopped answering", urgent: true });
    if (!d.allowed(w)) return end(w, "broken", `${why} The automatic return was turned off in the meantime.`, { title: "Application stopped answering", urgent: true, reason: "denied" });
    // Read again right before: the checks above took a while and somebody may have deployed a fix.
    const newer = newerThan(await lastDeployments(inst, w.application, d.fetch), w.deployment);
    if (!newer) throw new Error("the watched deployment is not in Coolify's list");
    if (newer.length) return superseded(w);
    // Written before the call: its answer can get lost, and it must not be sent twice.
    set(w, { state: "returning", note: why, until: now() + APPEAR_LIMIT });
    sending.add(w.operation_id);
    try { const id = await d.redeploy({ instance: w.instance, application: w.application, commit: w.previous_sha, replaced: w.commit_sha }); set(w, { return_deployment: id, until: now() + RETURN_LIMIT }); }
    catch (e) {
      const sent = sentDeployment(e);
      if (sent === "nothing") return end(w, "return_failed", `${why} Coolify refused to deploy the previous version. Look at it now.`, { title: "Automatic return failed", urgent: true });
      if (sent === "unknown") set(w, { until: now() + APPEAR_LIMIT }); // the next pass looks for it
      else if ("wrong" in sent) { set(w, { return_deployment: sent.wrong }); return wrong(w); }
      else set(w, { return_deployment: sent.deployment, until: now() + RETURN_LIMIT });
    }
    finally { sending.delete(w.operation_id); }
    say(w, "Returning the previous version", why);
  }

  /** Our deployment whose id we never learned. */
  async function find(w: Watch, inst: CoolifyInstance): Promise<void> {
    if (!w.until) set(w, { until: now() + APPEAR_LIMIT });
    const back = w.state === "returning";
    const newer = newerThan(await lastDeployments(inst, w.application, d.fetch), back ? w.deployment : w.before);
    const taken = new Set((d.db.query("SELECT deployment, return_deployment FROM deploy_watches WHERE instance=? AND application=? AND operation_id<>?").all(w.instance, w.application, w.operation_id) as Pick<Watch, "deployment" | "return_deployment">[])
      .flatMap((x) => [x.deployment, x.return_deployment]));
    const ours = newer?.filter((x) => !taken.has(x.id)).at(-1); // the first one after what we knew
    if (ours && ours.commit === (back ? w.previous_sha : w.commit_sha)) return set(w, back ? { return_deployment: ours.id, until: now() + RETURN_LIMIT } : { deployment: ours.id, state: "building", until: null });
    if (now() <= w.until!) return;
    if (back) return end(w, "return_failed", "The previous version could not be deployed. Look at it now.", { title: "Automatic return failed", urgent: true });
    end(w, "stopped", "Coolify did not start the approved deployment. Check it before asking again.", { title: "Deployment did not start", reason: "not_started" });
  }

  async function answers(w: Watch): Promise<boolean> {
    const ok = await d.probe(w.address);
    set(w, { failures: ok ? 0 : w.failures + 1 });
    return ok;
  }
  /** The same while watching. The 15 minutes start again after every gap: devd did not run, Coolify was down, the page was. */
  async function keeps(w: Watch): Promise<boolean> {
    const down = w.failures >= FAILURES;
    if (!await answers(w)) return false;
    const at = now(), whole = !down && w.seen !== null && at - w.seen <= GAP;
    set(w, { seen: at, ...(whole ? {} : { until: at + WATCH_MINUTES * MIN }) });
    return true;
  }
  const healthy = (w: Watch) => end(w, "healthy", `Answered for ${WATCH_MINUTES} minutes after the deployment.`);

  async function late(w: Watch): Promise<void> {
    const ok = await d.probe(w.address);
    if (ok) return end(w, "stopped", "devd could not follow the deployment to its end; the application answers now.", { title: "Deployment not verified", reason: "unchecked" });
    end(w, w.previous_sha ? "return_failed" : "broken", "The application does not answer, and it is too late for an automatic return. Look at it now.", { title: "Application does not answer", urgent: true, reason: "late" });
  }

  async function step(w: Watch): Promise<void> {
    if (sending.has(w.operation_id)) return;
    if (w.state !== "returning" && now() > w.since + DEADLINE) return late(w);
    if (w.state === "returning" && now() > w.until! + (w.return_deployment ? 0 : RETURN_LIMIT)) return end(w, "return_failed", "devd could not confirm that the previous version works. Look at it now.", { title: "Automatic return failed", urgent: true });
    const inst = d.instances()[w.instance];
    if (!inst) {
      // The vault is locked: the address can be asked, Coolify cannot.
      if (w.state !== "watching") {
        if (!(w.told & TOLD_LOCKED)) { set(w, { told: w.told | TOLD_LOCKED }); say(w, "Unlock the vault to follow the deployment", "devd cannot see how it goes, and cannot return it."); }
        return;
      }
      if (await keeps(w)) {
        // Somebody may have deployed over it, so the end waits for Coolify.
        if (now() >= w.until! && !(w.told & TOLD_LOCKED)) { set(w, { told: w.told | TOLD_LOCKED }); say(w, "Unlock the vault to finish the check", "it keeps answering, but devd cannot see whether this version still runs."); }
        return;
      }
      if (w.failures >= FAILURES && !(w.told & TOLD_BROKEN)) {
        set(w, { told: w.told | TOLD_BROKEN });
        if (w.reason === "silent_before") say(w, "Application still does not answer", "it did not answer before the deployment either.", true);
        else say(w, w.previous_sha ? "Unlock the vault to return the previous version" : "Application stopped answering", "it stopped answering after the deployment.", true);
      }
      return;
    }
    if (w.state === "queueing" || w.state === "returning" && !w.return_deployment) return find(w, inst);
    const ours = w.return_deployment ?? w.deployment!;
    const history = await lastDeployments(inst, w.application, d.fetch), newer = newerThan(history, ours); // throws when Coolify is down: then nothing counts
    if (!newer) throw new Error("the watched deployment is not in Coolify's list");
    if (newer.length) return superseded(w);
    // The id can come from an attempt that failed before the commit was confirmed.
    const { commit } = history[newer.length]!;
    if (!commit) throw new Error("Coolify does not say which commit the watched deployment has");
    if (commit.toLowerCase() !== (w.return_deployment ? w.previous_sha : w.commit_sha).toLowerCase()) return wrong(w);
    if (w.state === "watching") {
      if (await keeps(w)) { if (now() >= w.until!) healthy(w); return; }
      if (w.failures >= FAILURES) await putBack(w, inst, "The application stopped answering after the deployment.");
      return;
    }
    const status = String((await coolifyJson(inst, `/deployments/${encodeURIComponent(ours)}`, d.fetch) as { status?: unknown } | null)?.status ?? "");
    if (w.state === "returning") {
      if (status === "finished" && await d.probe(w.address)) return end(w, "returned", `The previous version ${w.previous_sha.slice(0, 7)} runs again. ${w.note ?? ""}`.trim(), { title: "Previous version returned" });
      if (status === "failed" || status.startsWith("cancelled")) end(w, "return_failed", "The previous version could not be deployed again. Look at it now.", { title: "Automatic return failed", urgent: true });
      return;
    }
    if (status === "finished") return set(w, { state: "watching", failures: 0, until: now() + WATCH_MINUTES * MIN });
    if (status.startsWith("cancelled")) return end(w, "stopped", "The deployment was cancelled.", { title: "Deployment cancelled", reason: "cancelled" });
    if (status === "failed") {
      if (await answers(w)) return end(w, "build_failed", "The build failed, the previous version still runs.", { title: "Deployment failed" });
      if (w.failures >= FAILURES) await putBack(w, inst, "The deployment failed and the application does not answer.");
      return;
    }
    if (now() > w.since + BUILD_LIMIT) end(w, "stopped", "The deployment did not finish in 45 minutes, so devd stopped watching.", { title: "Deployment takes too long", reason: "slow" });
  }

  let running: Promise<void> | null = null;
  async function pass(): Promise<void> {
    for (const w of d.db.query("SELECT * FROM deploy_watches WHERE state IN ('queueing','building','watching','returning')").all() as Watch[]) {
      try { await step(w); } catch (e) { console.error(`deploy watch #${w.operation_id}: ${(e as Error).message}`); }
    }
  }
  return {
    /** Before Coolify is asked. `answered`: whether the address answered; without that a failure later says nothing about the change. */
    prepare(p: Pick<Watch, "operation_id" | "project" | "instance" | "application" | "app" | "commit_sha" | "previous_sha" | "address" | "before">, answered: boolean): void {
      sending.add(p.operation_id);
      const lost = !answered && !!p.previous_sha, note = "It did not answer even before the deployment, so there is no automatic return.";
      d.db.query("INSERT INTO deploy_watches (operation_id, project, instance, application, app, commit_sha, previous_sha, address, before, state, reason, since, note) VALUES (?,?,?,?,?,?,?,?,?,'queueing',?,?,?)")
        .run(p.operation_id, p.project, p.instance, p.application, p.app, p.commit_sha, answered ? p.previous_sha : "", p.address, p.before, answered ? null : "silent_before", now(), lost ? note : null);
      if (lost) say(p, "Deploying without an automatic return", note);
    },
    /** After the attempt. */
    settle(id: number, result: SentDeployment): void {
      sending.delete(id);
      if (result === "nothing") { d.db.query("DELETE FROM deploy_watches WHERE operation_id=?").run(id); return; }
      const w = row(id);
      if (!w) return;
      if (typeof result === "object" && "wrong" in result) { set(w, { deployment: result.wrong }); return wrong(w); }
      set(w, result === "unknown" ? { until: now() + APPEAR_LIMIT } : { deployment: result.deployment, state: "building" });
    },
    get: (id: number): Pick<Watch, "state" | "reason" | "note" | "until" | "since"> | undefined => {
      const w = row(id);
      return w ? { state: w.state, reason: w.reason, note: w.note, until: w.until, since: w.since } : undefined;
    },
    /** One pass at a time: a slow one must not overlap with the next and return twice. */
    tick: (): Promise<void> => (running ??= pass().finally(() => { running = null; })),
  };
}
export type DeployWatch = ReturnType<typeof createDeployWatch>;
