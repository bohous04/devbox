// Proof attached to a deployment request of an Orca project: what the agent claims (`proof`) and what devd found out
// itself (`checks`). The two are stored and shown apart, because pictures and a verdict come from the same container
// as the change and nobody can verify who made them.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { CoolifyError, coolifyJson, rowsOf, type CoolifyInstance } from "./coolify";
import type { Build } from "./rules";

type Row = Record<string, any>;
type Fetch = (req: Request) => Promise<Response>;
export class ProofError extends Error {}
const bad = (message: string) => new ProofError(`proof: ${message}`);

export const PICTURES = ["beforePhone", "afterPhone", "beforeDesktop", "afterDesktop"] as const;
export type Picture = (typeof PICTURES)[number];
export interface Proof {
  change?: string; preview?: string; wayBack?: string; database?: true;
  verdict?: { commit: string; result: "ok" | "problems"; tried: string; found: string };
  pictures: Partial<Record<Picture, string>>;
  /** Counted here, so that the agent cannot leave a gap unmentioned. */
  missing: string[];
}

const SHA = /^[a-f0-9]{40}$/, PICTURE_ID = /^[a-f0-9]{64}$/;
const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
function line(name: string, v: unknown, max: number): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw bad(`${name} must be text`);
  // No control or text-direction characters: the owner decides by this text.
  const s = v.replace(/\s+/g, " ").trim();
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)) throw bad(`${name} contains invisible characters`);
  if (s.length > max) throw bad(`${name}: at most ${max} characters`);
  return s || undefined;
}
function previewLink(v: unknown): string | undefined {
  const s = line("preview", v, 300);
  if (!s) return undefined;
  let u: URL; try { u = new URL(s); } catch { throw bad("preview must be a web address"); }
  if (u.username || u.password) throw bad("preview must not contain a login");
  // Previews of the projects run on the private network, which has no certificates.
  const private_ = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && private_)) throw bad("preview must be an https address, or http on the private network");
  return u.href;
}
const only = (name: string, o: Row, keys: readonly string[]) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw bad(`${name}${k} is not a known field`);
};

export function parseProof(raw: unknown, commit: string | undefined, hasPicture: (id: string) => boolean): Proof {
  if (!isRow(raw)) throw bad("must be an object");
  if (!commit) throw bad("needs --commit, it belongs to one exact version");
  only("", raw, ["change", "preview", "wayBack", "database", "verdict", "pictures"]);
  if (raw.database !== undefined && typeof raw.database !== "boolean") throw bad("database must be true or false");
  const pictures: Proof["pictures"] = {};
  if (raw.pictures !== undefined) {
    if (!isRow(raw.pictures)) throw bad("pictures must be an object");
    only("pictures.", raw.pictures, PICTURES);
    for (const [k, id] of Object.entries(raw.pictures)) {
      if (typeof id !== "string" || !PICTURE_ID.test(id) || !hasPicture(id)) throw bad(`pictures.${k} was not uploaded by this project`);
      pictures[k as Picture] = id;
    }
  }
  let verdict: Proof["verdict"];
  if (raw.verdict !== undefined) {
    if (!isRow(raw.verdict)) throw bad("verdict must be an object");
    only("verdict.", raw.verdict, ["commit", "result", "tried", "found"]);
    const { commit: checked, result } = raw.verdict;
    if (typeof checked !== "string" || !SHA.test(checked)) throw bad("verdict.commit must be the full commit the reviewer checked");
    if (checked !== commit) throw bad(`the verdict is about ${checked.slice(0, 12)}, but ${commit.slice(0, 12)} would be deployed; let the reviewer check that one`);
    if (result !== "ok" && result !== "problems") throw bad('verdict.result must be "ok" or "problems"');
    const tried = line("verdict.tried", raw.verdict.tried, 1000), found = line("verdict.found", raw.verdict.found, 1000);
    if (!tried || !found) throw bad("verdict needs both tried and found");
    verdict = { commit: checked, result, tried, found };
  }
  const change = line("change", raw.change, 300), preview = previewLink(raw.preview), wayBack = line("wayBack", raw.wayBack, 500);
  return {
    ...(change ? { change } : {}), ...(preview ? { preview } : {}), ...(wayBack ? { wayBack } : {}), ...(raw.database === true ? { database: true as const } : {}),
    ...(verdict ? { verdict } : {}), pictures,
    missing: [...(change ? [] : ["change"]), ...PICTURES.filter((p) => !pictures[p]), ...(preview ? [] : ["preview"]), ...(verdict ? [] : ["verdict"])],
  };
}

// --- pictures -------------------------------------------------------------------------------------

const MAX_PICTURE = 3 * 1024 * 1024, MAX_PIXELS = 40_000_000, PROJECT_QUOTA = 150 * 1024 * 1024, KEEP_MS = 30 * 24 * 3600_000;
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** Type and size from the file itself; a small file can claim a picture that would exhaust the phone's memory. */
export function pictureInfo(b: Uint8Array): { type: "image/png" | "image/jpeg"; width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length > 24 && v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a) return { type: "image/png", width: v.getUint32(16), height: v.getUint32(20) };
  if (b.length < 4 || v.getUint16(0) !== 0xffd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: "image/jpeg", height: v.getUint16(i + 5), width: v.getUint16(i + 7) };
    const size = v.getUint16(i + 2);
    if (size < 2) return null;
    i += 2 + size;
  }
  return null;
}

/** `inUse` names the pictures of requests that nobody has decided yet; those stay however old they are. */
export function createPictureStore(root: string, inUse: (project: string) => Set<string> = () => new Set(), now: () => number = Date.now) {
  const dir = (project: string) => { if (!NAME.test(project)) throw bad("unknown project"); return join(root, project); };
  const files = (project: string) => existsSync(dir(project)) ? readdirSync(dir(project)).map((f) => ({ name: f, path: join(dir(project), f), stat: statSync(join(dir(project), f)) })) : [];
  return {
    save(project: string, bytes: Uint8Array): string {
      if (bytes.length > MAX_PICTURE) throw bad("a picture may have at most 3 MB");
      const info = pictureInfo(bytes);
      if (!info || !info.width || !info.height) throw bad("a picture must be PNG or JPEG");
      if (info.width * info.height > MAX_PIXELS) throw bad("the picture has too many pixels");
      const id = createHash("sha256").update(bytes).digest("hex"), path = join(dir(project), id);
      // Sent again for a new request: it counts from now, otherwise it could be deleted under that request.
      if (existsSync(path)) { utimesSync(path, now() / 1000, now() / 1000); return id; }
      const waiting = inUse(project);
      const kept = files(project).filter((f) => { if (f.stat.mtimeMs > now() - KEEP_MS || waiting.has(f.name)) return true; rmSync(f.path, { force: true }); return false; });
      if (kept.reduce((n, f) => n + f.stat.size, bytes.length) > PROJECT_QUOTA) throw bad("this project has too many pictures stored; older ones are deleted after 30 days");
      mkdirSync(dir(project), { recursive: true, mode: 0o700 });
      writeFileSync(`${path}.new`, bytes, { mode: 0o600 });
      renameSync(`${path}.new`, path);
      return id;
    },
    /** Pictures of a removed project go with it; a later one of the same name must not find them. */
    keepOnly(projects: Set<string>): void {
      for (const p of existsSync(root) ? readdirSync(root) : []) if (!projects.has(p)) rmSync(join(root, p), { recursive: true, force: true });
    },
    has: (project: string, id: string): boolean => PICTURE_ID.test(id) && existsSync(join(dir(project), id)),
    read(project: string, id: string): { bytes: Uint8Array<ArrayBuffer>; type: string } | null {
      if (!NAME.test(project) || !this.has(project, id)) return null;
      const bytes = new Uint8Array(readFileSync(join(dir(project), id))), info = pictureInfo(bytes);
      return info && { bytes, type: info.type };
    },
  };
}
export type PictureStore = ReturnType<typeof createPictureStore>;

// --- facts ----------------------------------------------------------------------------------------

export type NoReturn = "not_enabled" | "database" | "database_claimed" | "sql" | "database_unknown" | "no_previous" | "no_address" | "not_newer" | "same_version";
export interface Checks {
  /** The commit of the last finished deployment. */
  running?: string;
  relation: "ahead" | "behind" | "diverged" | "identical" | "unknown";
  commits?: number; lost?: number; files?: number;
  /** Branches that end with this commit. */
  branches: string[];
  database: "none" | "found" | "unknown"; databaseFiles?: string[];
  /** Pushing to the deployed branch deploys by itself, past any approval. */
  autoDeploy?: boolean;
  address?: string;
  /** Minutes the application is watched before devd stops being ready to return it. */
  returns: { minutes: number } | { no: NoReturn };
}
export const WATCH_MINUTES = 15;

const DB_PATH = /(^|\/)(migrations?|migrate|drizzle|prisma|alembic|supabase|flyway|liquibase|db|database|databases|schemas?|models?|entit(y|ies))(\/|\.[a-z]+$)|\.(schema|entity|model|migration)\.[a-z]+$|\.(sql|prisma|dbml)$/i;
const DB_CODE = /\b(create|alter|drop|rename|truncate)\s+(unique\s+|temporary\s+|or\s+replace\s+)*(table|index|type|schema|view|column|database|trigger|sequence)\b|\b(add|drop|rename)\s+column\b|\b(insert\s+into|delete\s+from)\b|\bupdate\s+\S+\s+set\b|\bmigrat|\bdb[: ]push\b|\.sync\(|@(\w*Column|Entity)\b|\b(create|alter|drop|rename)(Table|Index)\b|\b(add|drop|remove|rename)Column\b/i;
/** Files that no server runs or reads to build itself. Scripts, configuration, dependencies and images of a runtime are never here. */
const STATIC = /\.(png|jpe?g|gif|webp|avif|ico|svg|woff2?|ttf|otf|eot|mp4|webm|pdf|css|md|html?|webmanifest)$|(^|\/)(robots\.txt|humans\.txt|sitemap\.xml|\.gitkeep|\.gitignore)$/i;
/** A server fills these in before anybody sees them. */
const TEMPLATE_PATH = /(^|\/)(templates?|views?)\//i;
const TEMPLATE_CODE = /\{\{|\{%|<%|<\?(?!xml\s)/;
const TEXT = /\.(svg|css|md|html?|webmanifest|xml|txt)$/i;

/** Whether the change can touch a database. Code can do it in too many ways to be recognized, so `none` is said only
 *  when every changed file is plainly static; `found` is a sure sign, and everything between is `unknown`. */
export function databaseChange(files: unknown): Pick<Checks, "database" | "databaseFiles"> {
  if (!Array.isArray(files)) return { database: "unknown" };
  const found: string[] = [];
  let unknown = files.length >= 300; // GitHub lists no more
  for (const f of files) {
    if (!isRow(f) || typeof f.filename !== "string") { unknown = true; continue; }
    const names = [f.filename, ...(typeof f.previous_filename === "string" ? [f.previous_filename] : [])], patch = typeof f.patch === "string" ? f.patch : "";
    if (names.some((n) => DB_PATH.test(n))) { found.push(f.filename); continue; }
    // GitHub leaves out a patch that is too long; a file only moved has none and no changes.
    const unseen = TEXT.test(f.filename) && !patch && f.changes !== 0;
    if (names.every((n) => STATIC.test(n) && !TEMPLATE_PATH.test(n)) && !unseen && !TEMPLATE_CODE.test(patch) && !/^[+-]Subproject commit/m.test(patch)) continue;
    unknown = true;
    if (patch.split("\n").some((l) => /^[+-]/.test(l) && DB_CODE.test(l))) found.push(f.filename);
  }
  if (found.length) return { database: "found", databaseFiles: found.slice(0, 5).map((f) => f.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 120)) };
  return { database: unknown ? "unknown" : "none" };
}

const PICTURE_PATH = /\.(png|jpe?g|gif|webp|avif|ico)$/i, PLAIN_PATH = /^[\w./ -]+$/;
const CSS_RULES = /^(media|supports|container|layer|font-face|page|(-webkit-)?keyframes)$/i;
/** A picture from the same site. Everything else in `url()` could lead elsewhere. */
const CSS_URL = /url\(\s*(["']?)(?!\/\/)[\w./-]+\.(png|jpe?g|gif|webp|avif)\1\s*\)/gi;
/** Text that could bring anything from outside, run something, or hide such a thing from this check. An address needs `//` or
 *  its scheme, an escape a backslash, and browsers drop tabs inside an address. */
const CSS_FOREIGN = /\\|\/\/|https?:|url\(|src\(|expression\(|javascript|data:|composes|</i;
/** Whether the change only alters how pages look: style sheets without anything from outside and pictures of the site. Decided from
 *  the difference itself and only by what is known to be harmless; a rule approves without anybody looking (rules.ts). */
export function looksOnly(files: unknown): boolean {
  return Array.isArray(files) && files.length > 0 && files.length < 300 && files.every((f) => {
    if (!isRow(f) || typeof f.filename !== "string" || !PLAIN_PATH.test(f.filename) || TEMPLATE_PATH.test(f.filename) || !["added", "modified"].includes(f.status)) return false;
    // A picture has no text. One that has some is something else, for example a link to a file of the server.
    if (PICTURE_PATH.test(f.filename)) return !f.patch && f.changes === 0;
    if (!/\.css$/i.test(f.filename) || typeof f.patch !== "string" || !f.patch) return false;
    const added = f.patch.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)), text = added.join("\n");
    // A file of one line can also be a link to another file, which looks the same here.
    if (/^@@ \S+ \+1 @@/m.test(f.patch)) return false;
    return !CSS_FOREIGN.test(text.replace(CSS_URL, "")) && !TEMPLATE_CODE.test(text) && !added.some((l) => /\S.*\t/.test(l)) && !/[^\P{C}\n\t]/u.test(text)
      && [...text.matchAll(/@([\w-]*)/g)].every(([, name]) => CSS_RULES.test(name!));
  });
}

const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
const PUBLIC6 = new BlockList(); PUBLIC6.addSubnet("2000::", 3, "ipv6");
/** Transition ranges carry an IPv4 address inside, which could be a private one. */
const TUNNEL6 = new BlockList(); TUNNEL6.addSubnet("2002::", 16, "ipv6"); TUNNEL6.addSubnet("2001::", 32, "ipv6");
export function publicIp(ip: string): boolean {
  const v = isIP(ip);
  return v === 4 ? !PRIVATE.check(ip, "ipv4") : v === 6 && PUBLIC6.check(ip, "ipv6") && !TUNNEL6.check(ip, "ipv6");
}
/** An address devd may ask: a name on the web, on the usual port, without a login. */
export function webAddress(s: string, base?: string): URL | undefined {
  try {
    const u = new URL(s, base);
    return /^https?:$/.test(u.protocol) && !u.port && !u.username && !u.password && /^(?!.*\.(local|internal|localhost)$)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/i.test(u.hostname) ? u : undefined;
  } catch { return undefined; }
}
export function firstAddress(fqdn: unknown): string | undefined {
  for (const s of typeof fqdn === "string" ? fqdn.split(",") : []) { const u = webAddress(s.trim()); if (u) return u.href; }
  return undefined;
}
export interface ProbeDeps { resolve: (host: string) => Promise<string[]>; get: (url: string, ips: string[]) => Promise<{ status: number; location: string | null }> }
/** Asks one of exactly these addresses, so that the name cannot lead elsewhere after they were checked. The host name is
 *  still sent and the certificate must belong to it. */
export async function getFrom(url: string, ips: string[], tls: { ca?: string } = {}): Promise<{ status: number; location: string | null }> {
  const u = new URL(url), signal = AbortSignal.timeout(10_000);
  let failed: unknown = new Error("no address");
  for (const ip of [...ips].sort((a, b) => isIP(a) - isIP(b))) {
    const at = new URL(u); at.hostname = isIP(ip) === 6 ? `[${ip}]` : ip;
    try {
      const r = await fetch(at, { redirect: "manual", signal, headers: { host: u.host, "user-agent": "devd-deploy-watch", "cache-control": "no-cache" }, tls: { ...tls, serverName: u.hostname } });
      void r.body?.cancel();
      return { status: r.status, location: r.headers.get("location") };
    } catch (e) { failed = e; }
  }
  throw failed;
}
const PROBE: ProbeDeps = {
  resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  get: (url, ips) => getFrom(url, ips),
};
/** Whether the page really comes: redirects are followed, each only to a public host, and the last answer must be 2xx. */
export async function probeAddress(address: string, d: ProbeDeps = PROBE): Promise<boolean> {
  try {
    let next = webAddress(address);
    for (let i = 0; next && i <= 5; i++) {
      const ips = await d.resolve(next.hostname);
      if (!ips.length || !ips.every(publicIp)) return false;
      const { status, location } = await d.get(next.href, ips);
      if (status >= 200 && status < 300) return true;
      if (status < 300 || status >= 400 || !location) return false;
      next = webAddress(location, next.href);
    }
  } catch { /* no answer */ }
  return false;
}

export interface Deployment { id: string; status: string; commit?: string }
/** Deployments of the application itself, the newest first. Coolify mixes in previews of pull requests; when it does not
 *  say which is which, nobody can tell what runs. */
export async function lastDeployments(inst: CoolifyInstance, application: string, doFetch?: Fetch): Promise<Deployment[]> {
  const list = await coolifyJson(inst, `/deployments/applications/${encodeURIComponent(application)}?skip=0&take=50`, doFetch) as Row | null;
  return rowsOf(list?.deployments, "deployments").filter((r) => {
    if (!Number.isSafeInteger(r.pull_request_id)) throw new CoolifyError("coolify_invalid_response", "connection", "Coolify does not say which deployments are previews.");
    return r.pull_request_id <= 0;
  }).map((r) => ({
    id: String(r.deployment_uuid ?? ""), status: String(r.status ?? ""), ...(typeof r.commit === "string" && SHA.test(r.commit) ? { commit: r.commit } : {}),
  }));
}
/** Whether a restart or a start brings up the version that ran last. Coolify deploys on both, so without a pin on that
 *  version it would bring whatever is newest on the branch, past any proof. */
export async function sameCode(d: Pick<ChecksDeps, "instances" | "fetch">, p: { instance: string; application: string }): Promise<boolean> {
  const inst = Object.hasOwn(d.instances(), p.instance) ? d.instances()[p.instance] : undefined;
  if (!inst) return false;
  const app = await coolifyJson(inst, `/applications/${encodeURIComponent(p.application)}`, d.fetch) as Row | null, history = await lastDeployments(inst, p.application, d.fetch);
  const pin = String(app?.git_commit_sha ?? "").toLowerCase();
  // An image or a Dockerfile kept in Coolify can change without any commit.
  return !!app?.git_repository && app.build_pack !== "dockerimage" && !app.dockerfile && SHA.test(pin) && !history.some(inProgress) && history.find((x) => x.status === "finished")?.commit?.toLowerCase() === pin;
}
/** How the build that a restart started ended, read from what the restart returned. */
export async function buildOf(d: Pick<ChecksDeps, "instances" | "fetch">, p: { instance: string; result: string | null }): Promise<Build> {
  const inst = Object.hasOwn(d.instances(), p.instance) ? d.instances()[p.instance] : undefined, id = /; deployment_uuid=([A-Za-z0-9_-]+)/.exec(p.result ?? "")?.[1];
  if (!inst) throw bad("this Coolify instance is not in devd's configuration");
  if (!id) return "unknown";
  let status: string;
  try { status = String((await coolifyJson(inst, `/deployments/${encodeURIComponent(id)}`, d.fetch) as Row | null)?.status ?? ""); }
  catch (e) { if (e instanceof CoolifyError && / 404\.$/.test(e.message)) return "unknown"; throw e; }
  return status === "finished" ? "finished" : status === "queued" || status === "in_progress" ? "running" : status ? "failed" : "unknown";
}
export const inProgress = (d: Deployment): boolean => d.status === "queued" || d.status === "in_progress";

export interface ChecksDeps {
  instances: () => Record<string, CoolifyInstance>;
  fetch?: Fetch;
  /** `gh api PATH`; throws when GitHub refuses or does not answer. */
  github: (path: string) => Promise<unknown>;
}
/** Facts for the owner. `settled` is false while a deployment is in progress: then nobody can say what runs. */
export async function inspectDeployment(d: ChecksDeps, p: { instance: string; application: string; commit: string }, o: { returns: boolean; claimed?: boolean; sql?: boolean }): Promise<{ checks: Checks; settled: boolean; newest?: string; looks: boolean }> {
  const inst = Object.hasOwn(d.instances(), p.instance) ? d.instances()[p.instance] : undefined;
  if (!inst) throw bad("this Coolify instance is not in devd's configuration");
  const app = await coolifyJson(inst, `/applications/${encodeURIComponent(p.application)}`, d.fetch) as Row;
  let history: Deployment[] = [], known = true;
  // Without the history the request still goes through, but nothing is promised.
  try { history = await lastDeployments(inst, p.application, d.fetch); } catch (e) { if (!(e instanceof CoolifyError) || e.code !== "coolify_invalid_response") throw e; known = false; }
  const running = history.find((x) => x.status === "finished")?.commit;
  const repo = typeof app?.git_repository === "string" ? app.git_repository.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "") : "";
  const github = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(repo);
  const ask = async (path: string): Promise<unknown> => { if (!github) return undefined; try { return await d.github(`repos/${repo}/${path}`); } catch { return undefined; } };
  const [diff, heads] = await Promise.all([running ? ask(`compare/${running}...${p.commit}`) : undefined, ask(`commits/${p.commit}/branches-where-head`)]);
  const status = isRow(diff) && ["ahead", "behind", "diverged", "identical"].includes(diff.status) ? diff.status as Checks["relation"] : "unknown";
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
  const db: Pick<Checks, "database" | "databaseFiles"> = status === "identical" ? { database: "none" } : status === "ahead" ? databaseChange((diff as Row).files) : { database: "unknown" };
  const address = firstAddress(app?.fqdn), auto = app?.settings?.is_auto_deploy_enabled;
  const no: NoReturn | undefined = !o.returns ? "not_enabled" : o.sql ? "sql" : o.claimed ? "database_claimed" : !running ? "no_previous" : status === "identical" ? "same_version" : db.database === "found" ? "database"
    : status === "behind" || status === "diverged" ? "not_newer" : db.database === "unknown" ? "database_unknown" : !address ? "no_address" : undefined;
  return {
    looks: status === "ahead" && looksOnly((diff as Row).files), settled: !history.some(inProgress), ...(known && history[0] ? { newest: history[0].id } : {}),
    checks: {
      ...(running ? { running } : {}), relation: status,
      ...(isRow(diff) ? { commits: count(diff.ahead_by), lost: count(diff.behind_by), files: Array.isArray(diff.files) ? diff.files.length : undefined } : {}),
      branches: (Array.isArray(heads) ? heads : []).flatMap((h) => isRow(h) && typeof h.name === "string" && /^[\w./-]{1,100}$/.test(h.name) ? [h.name] : []).slice(0, 3),
      ...db, ...(typeof auto === "boolean" ? { autoDeploy: auto } : {}), ...(address ? { address } : {}),
      returns: no ? { no } : { minutes: WATCH_MINUTES },
    },
  };
}

/** The same in words, for every screen that shows only the plan. */
export function describeChecks(c: Checks): string {
  if ("minutes" in c.returns) return `Approving includes an automatic return: if ${c.address} stops answering within ${c.returns.minutes} minutes after the deployment, devd deploys the previous version ${c.running} again, once and without asking.`;
  return `There is no automatic return: ${{
    not_enabled: "it is not turned on for this application", database: "the change touches the database", database_claimed: "the agent says that the change alters the database", sql: "it waits for an approved SQL, and the previous version may not fit the database after it", database_unknown: "devd could not rule out a change of the database",
    no_previous: "devd does not know which version runs now", no_address: "the application has no public address to check", not_newer: "the new version does not contain everything that runs now",
    same_version: "this version already runs",
  }[c.returns.no]}.`;
}
