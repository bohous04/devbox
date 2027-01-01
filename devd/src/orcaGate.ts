// Production access for Orca projects (infra/orca). Their containers cannot reach this host over the
// network. Each project gets its own unix sockets instead, mounted only into that project's container:
// the socket a request arrives on IS the caller's identity, nothing in the request can change it.
//
// The project acts as session `orca-<name>`, which has no row in `sessions`. Everything it may call is in
// ROUTES; whatever reaches production waits for the owner's approval, also where devbox sessions are
// approved automatically (read access to a database, deployments).
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { Context, MiddlewareHandler } from "hono";
import type { DbTargets } from "./dbTargets";
import { dropAccess, type Access } from "./prodDb";
import { getProposal } from "./prodWrites";
import { createRateLimiter } from "./rateLimit";
import { forgetRules } from "./rules";
import { getApproval, revokeGrant } from "./sshApprovals";
import type { SshServer } from "./sshServers";

export interface OrcaProject {
  /** Names of servers from the devd config (`sshServers`) the project may ask an SSH key for. */
  servers: string[];
  /** Coolify applications the project may ask to deploy, as `<instance>/<application uuid>`. */
  apps: string[];
  /** Applications whose logs the project may read, in the same form. Reading needs no approval, so it is a list of its own. */
  logs?: string[];
  /** Names of Coolify instances the project may read, and ask to change (coolifyRequests.ts). */
  coolify?: string[];
  /** Applications where devd may put the previous version back by itself after a deployment (deployWatch.ts). */
  returns?: string[];
  /** Projects whose agents it may ask to do work, each time with the owner's approval of the exact text (assistant.ts). */
  handoff?: string[];
}

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const SESSION = /^orca-/;
export const isOrcaSession = (session: string | null | undefined): boolean => SESSION.test(session ?? "");
export const orcaSession = (project: string): string => `orca-${project}`;
/** Key of the project's database access. Devbox keys are `<project>-<repo>`; the colon cannot occur there. */
export const orcaAccessKey = (session: string): string => session.replace(SESSION, "orca:");

/** The project whose socket the request came through; null for every other listener. */
export const orcaCaller = (c: Context): string | null =>
  (c.env as { orcaProject?: string } | undefined)?.orcaProject ?? null;

/** A missing file = no Orca projects. Anything unreadable or misshapen throws; callers treat it as no access. */
export function readOrcaProjects(path: string): Map<string, OrcaProject> {
  if (!existsSync(path)) return new Map();
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path}: expected an object of projects`);
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
  return new Map(Object.entries(raw).map(([name, p]) => {
    if (!NAME.test(name)) throw new Error(`${path}: bad project name`);
    const { servers, apps, logs = [], coolify = [], returns = [], handoff = [] } = (p ?? {}) as Partial<OrcaProject>;
    if (!strings(servers) || !strings(apps) || !strings(logs) || !strings(coolify) || !strings(returns) || !strings(handoff)) throw new Error(`${path}: ${name} needs the lists "servers" and "apps", and "logs", "coolify", "returns" and "handoff" must be lists too`);
    return [name, { servers, apps, logs, coolify, returns, handoff }];
  }));
}

/** The ssh-agent holds a key, not a target, so an approved key opens every server that uses it.
 *  A project may therefore have a key only when ALL configured servers with that key are its own. */
export function orcaKeyAllowed(project: OrcaProject, servers: SshServer[], key: string): boolean {
  const using = servers.filter((s) => s.key === key);
  return using.length > 0 && using.every((s) => project.servers.includes(s.name));
}

/** Whether a night shift runs in the project (infra/orca/night-shift.ts). Both files hold the time of its end in ms and only root
 *  can write them: NAME/night in /run, and NAME.until in `kept`, which outlives a restart of the server. One is enough, and one that
 *  cannot be understood counts as running. A night has nine hours: a time far ahead comes from a wrong clock and locks nobody out. */
export function orcaNight(root: string, kept: string, name: string, now = Date.now()): boolean {
  return [join(root, name, "night"), join(kept, `${name}.until`)].some((file) => {
    let text: string;
    try { text = readFileSync(file, "utf8").trim(); } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
    return !/^\d{13}$/.test(text) || Number(text) > now && Number(text) < now + 12 * 3_600_000;
  });
}

const ROUTES: { method: string; re: RegExp }[] = [
  { method: "GET", re: /^\/api\/health$/ },
  { method: "GET", re: /^\/api\/op\/ssh-keys$/ },
  { method: "POST", re: /^\/api\/ssh-approvals$/ },
  { method: "GET", re: /^\/api\/ssh-approvals\/[A-Za-z0-9-]+$/ },
  { method: "POST", re: /^\/api\/ssh-approvals\/[A-Za-z0-9-]+\/activate$/ },
  { method: "GET", re: /^\/api\/prod-db\/catalog$/ },
  { method: "GET", re: /^\/api\/prod-db\/[a-z_][a-z0-9_]{0,62}\/url$/ },
  { method: "POST", re: /^\/api\/prod-db\/[a-z_][a-z0-9_]{0,62}\/write$/ },
  { method: "GET", re: /^\/api\/prod-db\/writes\/[1-9][0-9]*$/ },
  { method: "POST", re: /^\/api\/prod-db\/requests$/ },
  { method: "GET", re: /^\/api\/prod-db\/requests\/[1-9][0-9]*$/ },
  { method: "POST", re: /^\/api\/prod-db\/requests\/[1-9][0-9]*\/(prepare|resume)$/ },
  { method: "POST", re: /^\/api\/operations$/ },
  { method: "GET", re: /^\/api\/operations\/[1-9][0-9]*$/ },
  { method: "GET", re: /^\/api\/coolify\/[A-Za-z0-9._-]+\/applications\/[A-Za-z0-9]+\/logs$/ },
  { method: "POST", re: /^\/api\/deploy-proofs\/pictures$/ },
  { method: "GET", re: /^\/api\/coolify\/instances$/ },
  { method: "GET", re: /^\/api\/coolify\/[A-Za-z0-9._-]+\/resources\/[a-z_]+(\/[A-Za-z0-9-]+(\/[a-z]+)?)?$/ },
  { method: "POST", re: /^\/api\/coolify\/[A-Za-z0-9._-]+\/requests$/ },
  { method: "POST", re: /^\/api\/coolify\/requests\/[1-9][0-9]*\/secrets$/ },
  { method: "POST", re: /^\/api\/handoffs$/ },
  { method: "GET", re: /^\/api\/handoffs\/[1-9][0-9]*$/ },
];
const APPROVAL = /^\/api\/ssh-approvals\/([A-Za-z0-9-]+)/;
const WRITE = /^\/api\/prod-db\/writes\/([0-9]+)$/;

/** Before every route. A request from an Orca socket passes only to ROUTES and only as its own project;
 *  a request from anywhere else may not claim to be one. */
export function orcaGuard(d: { db: Database; project: (name: string) => OrcaProject | undefined; night?: (name: string) => boolean }): MiddlewareHandler {
  // Every POST can end in a prompt on the owner's phone.
  const posts = createRateLimiter(40, 10 * 60_000), coolifyReads = createRateLimiter(300, 10 * 60_000);
  return async (c, next) => {
    const caller = orcaCaller(c), claimed = c.req.header("x-devbox-session")?.trim();
    if (caller === null) {
      return isOrcaSession(claimed) ? c.json({ error: "an Orca project is reachable only through its own socket" }, 403) : next();
    }
    if (claimed !== orcaSession(caller) || !d.project(caller)) return c.json({ error: "this Orca project has no production access" }, 403);
    if (!ROUTES.some((r) => r.method === c.req.method && r.re.test(c.req.path))) {
      return c.json({ error: "not available to Orca projects" }, 403);
    }
    // Before anything is stored, so that a request made at night does not ring in the morning by itself either.
    if (c.req.method !== "GET" && d.night?.(caller)) return c.json({ error: "the night shift only reads; keep the request and send it after the shift ends in the morning", code: "night_shift" }, 403);
    // The handlers below these paths compare the session too, except reading an SSH request by its id.
    const approval = APPROVAL.exec(c.req.path), write = WRITE.exec(c.req.path);
    if (approval && getApproval(d.db, approval[1]!)?.session_id !== claimed) return c.json({ error: "unknown request" }, 404);
    if (write && getProposal(d.db, Number(write[1]))?.session_id !== claimed) return c.json({ error: "unknown write" }, 404);
    const limiter = c.req.method === "POST" ? posts : c.req.path.startsWith("/api/coolify/") ? coolifyReads : null;
    if (limiter) {
      const limit = limiter.take(caller);
      if (!limit.ok) return c.json({ error: `too many requests, try again in ${limit.retryAfterSec} s` }, 429, { "retry-after": String(limit.retryAfterSec) });
    }
    return next();
  };
}

/** Where the database proxies are inside a project's container: socat forwards these to db.sock and mysql.sock. */
export const ORCA_PG_HOST = "127.0.0.1:15433";
export const ORCA_MYSQL_HOST = "127.0.0.1:15434";

const CONTAINER_UID = 1000;
const isRoot = () => process.getuid?.() === 0;
/** Where the project's ssh-agent has its socket. */
export const orcaAgentDir = (root: string, session: string): string => join(root, session.replace(SESSION, ""), "agent");
/** The project's directory stays root's: devd changes owners of paths in it, and whoever could swap a socket for a
 *  symlink would get any file that way. Only `agent` belongs to the container user, because the ssh-agent runs as
 *  that user. Modes are set separately, mkdir's are subject to umask and skipped for a directory that exists. */
function prepareDirs(root: string, name: string): void {
  const dir = join(root, name), agent = join(dir, "agent");
  mkdirSync(agent, { recursive: true });
  chmodSync(root, 0o755);
  if (isRoot()) { chownSync(dir, 0, CONTAINER_UID); chownSync(agent, CONTAINER_UID, CONTAINER_UID); }
  chmodSync(dir, 0o750);
  chmodSync(agent, 0o700);
}
function openSocket(path: string): void {
  if (isRoot()) chownSync(path, CONTAINER_UID, CONTAINER_UID);
  chmodSync(path, 0o600);
}

/** A project that is gone must not leave access behind for a later one with the same name. */
export function forgetOtherProjects(
  d: { db: Database; access?: Record<string, Access>; accessPath?: string; targets?: Pick<DbTargets, "revoke"> }, projects: Set<string>,
): void {
  const gone = (session: string) => isOrcaSession(session) && !projects.has(session.replace(SESSION, ""));
  const granted = d.db.query(`SELECT id, session_id FROM ssh_approvals WHERE session_id LIKE 'orca-%' AND status IN ('approved','activated')
    AND (grant_permanent = 1 OR grant_until IS NOT NULL)`).all() as { id: string; session_id: string }[];
  for (const g of granted) if (gone(g.session_id)) revokeGrant(d.db, g.id);
  // A setup approved for the old project but not finished must not be resumed by the new one. Running ones end first.
  const open = d.db.query(`SELECT r.id, r.session_id, o.operation_id FROM db_requests r LEFT JOIN db_onboarding o ON o.request_id = r.id
    WHERE r.session_id LIKE 'orca-%' AND r.status = 'pending' AND COALESCE(o.state, '') NOT IN ('executing','verifying')`)
    .all() as { id: number; session_id: string; operation_id: number | null }[];
  for (const r of open) {
    if (!gone(r.session_id)) continue;
    d.db.transaction(() => {
      d.db.query("UPDATE db_requests SET status='rejected', decided_at=0 WHERE id=?").run(r.id); // 0: may be asked again at once
      d.db.query("UPDATE db_onboarding SET state='rejected' WHERE request_id=?").run(r.id);
      d.db.query("UPDATE operations SET status='rejected' WHERE id=?").run(r.operation_id);
    })();
  }
  const writes = d.db.query("SELECT id, session_id FROM prod_writes WHERE session_id LIKE 'orca-%' AND status IN ('blocked','pending')").all() as { id: number; session_id: string }[];
  for (const w of writes) if (gone(w.session_id)) d.db.query("UPDATE prod_writes SET status='rejected', decided_at=? WHERE id=? AND status IN ('blocked','pending')").run(Date.now(), w.id);
  // The same for a change in Coolify that still waits; devd then drops its content from memory.
  const changes = d.db.query("SELECT id, session_id FROM operations WHERE session_id LIKE 'orca-%' AND op LIKE 'coolify-%' AND status='pending'").all() as { id: number; session_id: string }[];
  for (const o of changes) if (gone(o.session_id)) d.db.query("UPDATE operations SET status='rejected' WHERE id=?").run(o.id);
  forgetRules(d.db, gone);
  for (const h of d.db.query("SELECT DISTINCT session_id FROM handoffs WHERE status='pending'").all() as { session_id: string }[]) {
    if (gone(h.session_id)) d.db.query("UPDATE handoffs SET status='rejected', text=NULL, decided_at=? WHERE session_id=? AND status='pending'").run(Date.now(), h.session_id);
  }
  const keys = Object.keys(d.access ?? {}).filter((k) => k.startsWith("orca:") && !projects.has(k.slice("orca:".length)));
  if (!keys.length || !d.accessPath) return;
  dropAccess(d.accessPath, keys);
  for (const k of keys) { delete d.access![k]; d.targets?.revoke(k.replace("orca:", "orca-")); }
}

interface Stoppable { stop(force?: boolean): unknown }
export interface OrcaGateDeps {
  root: string;
  projects: () => Map<string, OrcaProject>;
  fetch: (req: Request, env: { orcaProject: string }) => Response | Promise<Response>;
  /** The database proxies on a unix socket, limited to placeholders issued to `session`. */
  database: (kind: "db" | "mysql", unix: string, session: string) => Promise<Stoppable> | undefined;
  sshServers: () => SshServer[];
  killAgent: (session: string) => Promise<void>;
  /** Called with the projects that exist, to take back what the others were ever granted. */
  forgetOthers: (projects: Set<string>) => void;
  log?: (message: string) => void;
}

/** Keeps one set of sockets per project in step with the projects file; `sync` runs on a timer. */
export function createOrcaGate(d: OrcaGateDeps) {
  const log = d.log ?? ((m) => console.error(m));
  const open = new Map<string, { sockets: Stoppable[]; keys: string }>();
  const keysOf = (p: OrcaProject): string => {
    const servers = d.sshServers();
    return JSON.stringify([...new Set(servers.map((s) => s.key))].filter((k) => orcaKeyAllowed(p, servers, k)).sort());
  };
  let lastError = "", running: Promise<void> | null = null;

  async function start(name: string, project: OrcaProject): Promise<void> {
    const dir = join(d.root, name), session = orcaSession(name), started: Stoppable[] = [];
    prepareDirs(d.root, name);
    // Left by a devd that did not shut down cleanly; the agent behind it may still hold a key.
    rmSync(join(dir, "agent", "ssh-agent.sock"), { force: true });
    try {
      for (const kind of ["db", "mysql"] as const) {
        const path = join(dir, `${kind}.sock`);
        rmSync(path, { force: true });
        const proxy = await d.database(kind, path, session);
        if (proxy) { started.push(proxy); openSocket(path); }
      }
      const path = join(dir, "api.sock");
      rmSync(path, { force: true });
      const options = {
        unix: path, maxRequestBodySize: 4 * 1024 * 1024,
        // 1Password and Coolify can take longer than the default 10 s. Bun's types do not allow this option next
        // to `unix` and server.timeout() has no effect on such a server, but the option itself works.
        idleTimeout: 255,
        fetch: (req: Request) => {
          const headers = new Headers(req.headers);
          headers.set("x-devbox-session", session);
          return d.fetch(new Request(req, { headers }), { orcaProject: name });
        },
      };
      started.push(Bun.serve(options as unknown as Parameters<typeof Bun.serve>[0]));
      openSocket(path);
      open.set(name, { sockets: started, keys: keysOf(project) });
    } catch (e) {
      for (const s of started) s.stop(true);
      throw e;
    }
  }
  async function close(name: string): Promise<void> {
    for (const s of open.get(name)?.sockets ?? []) s.stop(true);
    open.delete(name);
    await d.killAgent(orcaSession(name));
  }
  async function pass(): Promise<void> {
    const errors: string[] = [];
    let wanted = new Map<string, OrcaProject>();
    // An unreadable file closes every project: nobody can tell any more what is allowed.
    try { wanted = d.projects(); d.forgetOthers(new Set(wanted.keys())); } catch (e) { errors.push((e as Error).message); }
    for (const name of [...open.keys()]) {
      if (!wanted.has(name)) await close(name).catch((e) => errors.push(`${name}: ${(e as Error).message}`));
    }
    for (const [name, project] of wanted) {
      const failed = (e: unknown) => { errors.push(`${name}: ${(e as Error).message}`); };
      const current = open.get(name);
      if (!current) { await start(name, project).catch(failed); continue; }
      // A key the project may no longer have must not stay loaded; one it still has loads again on the next `srv`.
      const keys = keysOf(project);
      if (keys !== current.keys) await d.killAgent(orcaSession(name)).then(() => { current.keys = keys; }).catch(failed);
    }
    const error = errors.join("; ");
    if (error && error !== lastError) log(`orca gate: ${error}`);
    lastError = error;
  }
  return {
    sync: (): Promise<void> => (running ??= pass().finally(() => { running = null; })),
    stop: async (): Promise<void> => { for (const name of [...open.keys()]) await close(name); },
  };
}
