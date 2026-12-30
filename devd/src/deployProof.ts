// Proof attached to a deployment request of an Orca project: what the agent claims (`proof`) and what devd found out
// itself (`checks`). The two are stored and shown apart, because pictures and a verdict come from the same container
// as the change and nobody can verify who made them.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coolifyJson, rowsOf, type CoolifyInstance } from "./coolify";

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

export function createPictureStore(root: string, now: () => number = Date.now) {
  const dir = (project: string) => { if (!NAME.test(project)) throw bad("unknown project"); return join(root, project); };
  const files = (project: string) => existsSync(dir(project)) ? readdirSync(dir(project)).map((f) => ({ path: join(dir(project), f), stat: statSync(join(dir(project), f)) })) : [];
  return {
    save(project: string, bytes: Uint8Array): string {
      if (bytes.length > MAX_PICTURE) throw bad("a picture may have at most 3 MB");
      const info = pictureInfo(bytes);
      if (!info || !info.width || !info.height) throw bad("a picture must be PNG or JPEG");
      if (info.width * info.height > MAX_PIXELS) throw bad("the picture has too many pixels");
      const id = createHash("sha256").update(bytes).digest("hex"), path = join(dir(project), id);
      if (existsSync(path)) return id;
      const kept = files(project).filter((f) => { if (f.stat.mtimeMs > now() - KEEP_MS) return true; rmSync(f.path, { force: true }); return false; });
      if (kept.reduce((n, f) => n + f.stat.size, bytes.length) > PROJECT_QUOTA) throw bad("this project has too many pictures stored; older ones are deleted after 30 days");
      mkdirSync(dir(project), { recursive: true, mode: 0o700 });
      writeFileSync(`${path}.new`, bytes, { mode: 0o600 });
      renameSync(`${path}.new`, path);
      return id;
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

export type NoReturn = "not_enabled" | "database" | "database_unknown" | "no_previous" | "no_address" | "not_newer" | "same_version";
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

const DB_PATH = /(^|\/)(migrations?|migrate|drizzle|prisma|alembic|supabase|flyway|liquibase|db|database|databases|schemas?|models?)(\/|\.[a-z]+$)|\.(sql|prisma|dbml)$/i;
const DB_CODE = /\b(create|alter|drop|rename|truncate)\s+(unique\s+|temporary\s+|or\s+replace\s+)*(table|index|type|schema|view|column|database|trigger|sequence)\b|\b(add|drop|rename)\s+column\b|\b(insert\s+into|delete\s+from)\b|\bmigrat|\bdb[: ]push\b|\b(create|alter|drop|rename)(Table|Index)\b|\b(add|drop|remove|rename)Column\b/i;
const PLAIN = /\.(png|jpe?g|gif|webp|avif|ico|svg|woff2?|ttf|otf|mp4|webm|pdf|css|md|txt)$/i;

/** Which changed files touch a database. Anything that cannot be read counts as unknown, never as none. */
export function databaseChange(files: unknown): Pick<Checks, "database" | "databaseFiles"> {
  if (!Array.isArray(files)) return { database: "unknown" };
  const found: string[] = [];
  let unread = files.length >= 300; // GitHub lists no more
  for (const f of files) {
    if (!isRow(f) || typeof f.filename !== "string") { unread = true; continue; }
    if (DB_PATH.test(f.filename) || typeof f.previous_filename === "string" && DB_PATH.test(f.previous_filename)) { found.push(f.filename); continue; }
    if (typeof f.patch === "string") {
      // Removed lines count too: a table that code no longer creates or a dropped migration call.
      if (!PLAIN.test(f.filename) && f.patch.split("\n").some((l) => /^[+-]/.test(l) && DB_CODE.test(l))) found.push(f.filename);
    } else if (!PLAIN.test(f.filename) && !(f.status === "renamed" && f.changes === 0)) unread = true; // too big for a patch, or a submodule
  }
  if (found.length) return { database: "found", databaseFiles: found.slice(0, 5).map((f) => f.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 120)) };
  return { database: unread ? "unknown" : "none" };
}

/** Only an address of its own on the web; devd must not be led to ask something inside its network. */
export function firstAddress(fqdn: unknown): string | undefined {
  for (const s of typeof fqdn === "string" ? fqdn.split(",") : []) {
    try {
      const u = new URL(s.trim());
      if (/^https?:$/.test(u.protocol) && !u.port && !u.username && /^(?!.*\.(local|internal|localhost)$)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/i.test(u.hostname)) return u.href;
    } catch { /* not an address */ }
  }
  return undefined;
}

export interface Deployment { id: string; status: string; commit?: string }
export async function lastDeployments(inst: CoolifyInstance, application: string, doFetch?: Fetch): Promise<Deployment[]> {
  const list = await coolifyJson(inst, `/deployments/applications/${encodeURIComponent(application)}?skip=0&take=20`, doFetch) as Row | null;
  return rowsOf(list?.deployments, "deployments").map((r) => ({
    id: String(r.deployment_uuid ?? ""), status: String(r.status ?? ""), ...(typeof r.commit === "string" && SHA.test(r.commit) ? { commit: r.commit } : {}),
  }));
}
export const inProgress = (d: Deployment): boolean => d.status === "queued" || d.status === "in_progress";

export interface ChecksDeps {
  instances: () => Record<string, CoolifyInstance>;
  fetch?: Fetch;
  /** `gh api PATH`; throws when GitHub refuses or does not answer. */
  github: (path: string) => Promise<unknown>;
}
/** Facts for the owner. `settled` is false while a deployment is in progress: then nobody can say what runs. */
export async function inspectDeployment(d: ChecksDeps, p: { instance: string; application: string; commit: string }, o: { returns: boolean; database?: boolean }): Promise<{ checks: Checks; settled: boolean }> {
  const inst = Object.hasOwn(d.instances(), p.instance) ? d.instances()[p.instance] : undefined;
  if (!inst) throw bad("this Coolify instance is not in devd's configuration");
  const app = await coolifyJson(inst, `/applications/${encodeURIComponent(p.application)}`, d.fetch) as Row;
  const history = await lastDeployments(inst, p.application, d.fetch);
  const running = history.find((x) => x.status === "finished")?.commit;
  const repo = typeof app?.git_repository === "string" ? app.git_repository.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "") : "";
  const github = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(repo);
  const ask = async (path: string): Promise<unknown> => { if (!github) return undefined; try { return await d.github(`repos/${repo}/${path}`); } catch { return undefined; } };
  const [diff, heads] = await Promise.all([running ? ask(`compare/${running}...${p.commit}`) : undefined, ask(`commits/${p.commit}/branches-where-head`)]);
  const status = isRow(diff) && ["ahead", "behind", "diverged", "identical"].includes(diff.status) ? diff.status as Checks["relation"] : "unknown";
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
  let db: Pick<Checks, "database" | "databaseFiles"> = status === "identical" ? { database: "none" } : status === "ahead" ? databaseChange((diff as Row).files) : { database: "unknown" };
  if (o.database && db.database !== "found") db = { database: "found" };
  const address = firstAddress(app?.fqdn), auto = app?.settings?.is_auto_deploy_enabled;
  const no: NoReturn | undefined = !o.returns ? "not_enabled" : !running ? "no_previous" : status === "identical" ? "same_version" : db.database === "found" ? "database"
    : status === "behind" || status === "diverged" ? "not_newer" : db.database === "unknown" ? "database_unknown" : !address ? "no_address" : undefined;
  return {
    settled: !history.some(inProgress),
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
    not_enabled: "it is not turned on for this application", database: "the change touches the database", database_unknown: "devd could not rule out a change of the database",
    no_previous: "devd does not know which version runs now", no_address: "the application has no public address to check", not_newer: "the new version does not contain everything that runs now",
    same_version: "this version already runs",
  }[c.returns.no]}.`;
}
