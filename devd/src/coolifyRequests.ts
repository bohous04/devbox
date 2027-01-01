// Changes in Coolify that an Orca project asks for and the owner approves. Every action is typed (ACTIONS); there is no
// "any method, any path". A request is planned twice by the same code: once to show it, once right before it runs. The
// two plans must be equal, so what runs is what the owner read, or nothing (coolify_plan_stale).
//
// The database gets only what the approval screen shows. The request itself, with new environment values, stays in
// memory until it is executed, rejected or expired; a restart of devd therefore fails the waiting requests.
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { CoolifyError, coolifyJson, rowsOf, type CoolifyInstance } from "./coolify";
import { AMOUNT, contents, copies, czechTime, days, keepsLocally, ofDatabases, place, RETENTION, sameSchedule, SETTINGS, tighter } from "./coolifyBackups";
import {
  BACKUP_FIELDS, BACKUP_SHAPE, NEW_BACKUP_FIELDS, CONFIG_FIELDS, CREATIONS, CREDENTIAL_FIELDS, ENV_KEY, ENV_SHAPE, SERVER_RESOURCE_SHAPE, SHAPES, STORAGE_FIELDS, STORAGE_SHAPE, UPDATE_FIELDS, UUID,
  checkField, checkFields, currentValue, describeField, encodeField, executes, invalid, RISK, riskyFirst, setsOrigin, isRow, quoted, rawValue, readable, readableList, safeText, shortList, type Kind, type Row,
} from "./coolifyCatalog";
import { getOperation, proposeOperation, type OpRow } from "./operationStore";

type Fetch = (req: Request) => Promise<Response>;
const PATHS = { application: "/applications", service: "/services", database: "/databases", project: "/projects", server: "/servers" } as const;
type Resource = keyof typeof PATHS;
const LISTS: Partial<Record<Kind, string>> = { ...PATHS, deployment: "/deployments", private_key: "/security/keys", github_app: "/github-apps" };
const RUNNING: Resource[] = ["application", "service", "database"];

const fail = (code: string, category: CoolifyError["category"], message: string) => new CoolifyError(code, category, message);

/** Coolify's error text can repeat what was sent, so only the names of refused fields that we sent get out. */
async function call(inst: CoolifyInstance, path: string, doFetch: Fetch, method = "GET", body?: Row): Promise<unknown> {
  // An address is normalized on the way: "/projects/x/environments/.." would be another resource.
  if (path.split("?")[0]!.split("/").slice(1).some((p) => !p || /^(?:\.|%2e){1,2}$/i.test(p))) throw invalid("the resource has no usable uuid or name");
  let refused: string[] = [], status = 0;
  const watch: Fetch = async (req) => {
    const res = await doFetch(req);
    status = res.status;
    if (status === 422) {
      const answer = await res.clone().json().catch(() => null) as { errors?: unknown } | null;
      const known = new Set(Object.keys(body ?? {}));
      if (isRow(answer?.errors)) refused = Object.keys(answer.errors).map((k) => k.split(".")[0]!).filter((k) => known.has(k));
    }
    return res;
  };
  try { return await coolifyJson(inst, path, watch, body ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { method }); }
  catch (e) {
    if (!(e instanceof CoolifyError)) throw e;
    if (status === 404) throw fail("coolify_not_found", "configuration", `Coolify ${inst.name} does not know this resource, or its version does not offer this.`);
    if (status === 422 && refused.length) throw fail("coolify_refused", "configuration", `Coolify ${inst.name} refused these fields: ${[...new Set(refused)].join(", ")}.`);
    throw e;
  }
}
async function readOne(inst: CoolifyInstance, kind: Resource, uuid: unknown, doFetch: Fetch): Promise<Row> {
  if (typeof uuid !== "string" || !UUID.test(uuid)) throw invalid("uuid: must be a uuid");
  const row = await call(inst, `${PATHS[kind]}/${uuid}`, doFetch);
  if (!isRow(row) || row.uuid !== uuid) throw fail("coolify_unverified", "connection", `Coolify did not confirm the ${kind}'s uuid.`);
  return row;
}
interface Storage { uuid?: string; id?: number; type: "persistent" | "file"; row: Row }
async function readStorages(inst: CoolifyInstance, kind: Resource, uuid: string, doFetch: Fetch): Promise<Storage[]> {
  const value = await call(inst, `${PATHS[kind]}/${uuid}/storages`, doFetch);
  if (!isRow(value)) throw fail("coolify_invalid_response", "connection", "Coolify: unexpected format of storages.");
  return (["persistent", "file"] as const).flatMap((type) => (value[`${type}_storages`] === undefined ? [] : rowsOf(value[`${type}_storages`], "storages"))
    .map((row) => ({ uuid: typeof row.uuid === "string" ? row.uuid : undefined, id: typeof row.id === "number" ? row.id : undefined, type, row })));
}

/** Coolify's API finds only standalone databases here, not those inside a service (queryDatabaseByUuidWithinTeam in its source, 4.7 and 4.8). */
async function readBackups(inst: CoolifyInstance, uuid: string, doFetch: Fetch): Promise<Row[]> {
  let rows: Row[];
  try { rows = rowsOf(await call(inst, `/databases/${uuid}/backups`, doFetch), "backup schedules"); }
  catch (e) { throw e instanceof CoolifyError && e.code === "coolify_not_found" ? noDatabase(uuid) : e; }
  if (rows.some((r) => typeof r.uuid !== "string" || !UUID.test(r.uuid) || !Array.isArray(r.executions))) throw fail("coolify_invalid_response", "connection", "Coolify: unexpected format of backup schedules.");
  return rows;
}
const noDatabase = (uuid: string) => fail("coolify_not_found", "configuration", `Coolify's API knows no standalone database ${uuid}. It cannot read or schedule backups of a database inside a service; the owner does that in Coolify, in the service under its database. An old version of Coolify may not offer backups here at all.`);
const SHOWN_RUNS = 10;

// --- Reading without approval ---------------------------------------------------------------------------------------

/** Everything here passes the lists in coolifyCatalog.ts. */
export async function readCoolify(inst: CoolifyInstance, kind: string, uuid: string | undefined, part: string | undefined, doFetch: Fetch = (r) => fetch(r)): Promise<Row> {
  if (uuid === undefined) {
    const path = Object.hasOwn(LISTS, kind) ? LISTS[kind as Kind] : undefined;
    if (!path) throw invalid(`kind: must be one of ${Object.keys(LISTS).join(", ")}`);
    return { ...shortList(kind as Kind, rowsOf(await call(inst, path, doFetch), kind)) };
  }
  if (!UUID.test(uuid)) throw invalid("uuid: must be a uuid");
  if (kind === "deployment" && !part) {
    const row = await call(inst, `/deployments/${uuid}`, doFetch);
    if (!isRow(row)) throw fail("coolify_invalid_response", "connection", "Coolify: unexpected format of a deployment.");
    return { ...readable(row, SHAPES.deployment) };
  }
  if (!Object.hasOwn(PATHS, kind)) throw invalid(`kind: must be one of ${[...Object.keys(PATHS), "deployment"].join(", ")}`);
  const resource = kind as Resource, base = `${PATHS[resource]}/${uuid}`;
  if (!part) return { ...readable(await readOne(inst, resource, uuid, doFetch), SHAPES[resource]) };
  if (part === "envs" && RUNNING.includes(resource)) return { ...readableList(rowsOf(await call(inst, `${base}/envs`, doFetch), "environment variables"), ENV_SHAPE) };
  if (part === "storages" && RUNNING.includes(resource)) {
    const storages = await readStorages(inst, resource, uuid, doFetch), { items, left_out } = readableList(storages.map((s) => s.row), STORAGE_SHAPE);
    return { items: items.map((item, i) => ({ type: storages[i]!.type, ...item })), left_out };
  }
  if (part === "backups" && resource === "database") {
    const rows = await readBackups(inst, uuid, doFetch), { items, left_out } = readableList(rows, BACKUP_SHAPE);
    return {
      items: items.map((item, i) => {
        const runs = ((item.executions ?? []) as Row[]).sort((a, b) => text(b.created_at).localeCompare(text(a.created_at))), storages = rows[i]!.s3_storage_uuids;
        return { ...item, ...(Array.isArray(storages) ? { s3_storage_uuids: storages.filter((x) => typeof x === "string" && UUID.test(x)) } : {}), executions_total: runs.length, executions: runs.slice(0, SHOWN_RUNS).map((r) => ({ ...r, status: r.status ?? "unknown" })) };
      }),
      left_out: left_out.filter((f) => f !== "s3_storage_uuids"), note: items.length ? `The newest ${SHOWN_RUNS} runs of each schedule. Times of \`frequency\` are in the server's time zone; a retention of 0 means no limit.` : "Coolify has no backup schedule for this database. Backups made outside Coolify are not visible here.",
    };
  }
  if (part === "deployments" && resource === "application") {
    const value = await call(inst, `/deployments/applications/${uuid}?skip=0&take=10`, doFetch);
    return { ...readableList(rowsOf(isRow(value) ? value.deployments : value, "deployments"), SHAPES.deployment) };
  }
  if (part === "resources" && resource === "server") return { ...readableList(rowsOf(await call(inst, `${base}/resources`, doFetch), "resources"), SERVER_RESOURCE_SHAPE) };
  if (part === "domains" && resource === "server") {
    const rows = rowsOf(await call(inst, `${base}/domains`, doFetch), "domains");
    return { items: rows.map((r) => ({ ip: typeof r.ip === "string" ? r.ip : "", domains: Array.isArray(r.domains) ? r.domains.filter((x) => typeof x === "string").map(safeText) : [] })), left_out: [] };
  }
  throw invalid(`part: a ${kind} does not have it. Applications, services and databases have envs and storages, databases also backups, applications also deployments, servers resources and domains`);
}

// --- Planning a change ----------------------------------------------------------------------------------------------

interface Step { method: "POST" | "PATCH" | "DELETE"; path: string; body?: Row }
interface Plan {
  title: string; resource?: string; changes: string[]; steps: Step[];
  /** What must still hold when the request runs; only its digest is kept. */
  guard?: unknown;
  reveal?: Reveal;
  /** Instead of steps: changes that do not depend on each other. All are tried and each has its own result. */
  parts?: Part[];
  /** The action under whose name the request is stored and shown. The Hub app refuses to approve an action it does not know. */
  shownAs?: "create" | "update" | "start";
  /** Destroys something; apps can ask for a second confirmation. */
  irreversible?: boolean;
}
/** `check`: the settings that must be there afterwards, in the schedule `uuid` or, when it is new, in any. */
interface Part { name: string; database: string; step: Step; check?: { uuid?: string; settings: Row } }
type Reveal = { kind: Resource; uuid: string; envs: { uuid: string; name: string }[] } | { kind: Resource; uuid: string; fields: string[] };
interface Ctx { inst: CoolifyInstance; fetch: Fetch; input: Row }
type Action = (c: Ctx) => Promise<Plan>;

/** A name is not an address: cutting a "login" out of it would show the owner the name of something else. */
function nameOf(row: Row): string {
  const name = typeof row.name === "string" && row.name.trim() ? row.name.slice(0, 200) : "(no name)";
  return quoted(name) + (safeText(name) === name ? "" : " (careful: this name looks like it contains a login or a token)");
}
const withUuid = (uuid: unknown): string => text(uuid) ? ` (uuid ${text(uuid)})` : "";
const text = (v: unknown): string => typeof v === "string" ? v : "";
const digest = (v: unknown): string => createHash("sha256").update(JSON.stringify(v) ?? "").digest("hex");
function only(input: Row, names: string[]): void {
  const extra = Object.keys(input).find((k) => !names.includes(k));
  if (extra) throw invalid(`unknown parameter${/^[A-Za-z0-9_]{1,64}$/.test(extra) ? ` ${extra}` : ""}; this action takes ${names.join(", ")}`);
}
function kindOf<K extends string>(v: unknown, kinds: readonly K[]): K {
  if (!kinds.includes(v as K)) throw invalid(`kind: must be one of ${kinds.join(", ")}`);
  return v as K;
}
function flag(input: Row, name: string): boolean | undefined {
  if (input[name] !== undefined && typeof input[name] !== "boolean") throw invalid(`${name}: must be true or false`);
  return input[name] as boolean | undefined;
}

const FLAGS = ["is_literal", "is_multiline", "is_shown_once"], APP_FLAGS = [...FLAGS, "is_buildtime", "is_runtime"];
const FLAG_LABEL: Record<string, string> = { is_literal: "literal", is_multiline: "multiline", is_shown_once: "locked", is_buildtime: "at build time", is_runtime: "at run time" };
/** Which code a deployment of an application runs. Coolify deploys on start and restart too. */
function source(row: Row): { lines: string[]; guard: unknown } {
  const lines = (fields: string[]) => fields.filter((f) => text(row[f])).map((f) => `${f}: ${quoted(safeText(text(row[f])))}`);
  const image = row.build_pack === "dockerimage" || !text(row.git_repository) && !!text(row.docker_registry_image_name);
  const pinned = /sha256[:-]/.test(text(row.docker_registry_image_name) + text(row.docker_registry_image_tag));
  const inline = !!text(row.dockerfile), fixed = /^[a-f0-9]{7,64}$/i.test(text(row.git_commit_sha));
  return {
    lines: [...inline ? ["Built from the Dockerfile saved in Coolify."] : [],
      ...image ? [...lines(["docker_registry_image_name", "docker_registry_image_tag"]),  ...pinned ? [] : ["Whatever image has this name and tag at that moment will be deployed."]]
        : text(row.git_repository) ? [...lines(["git_repository", "git_branch", ...fixed ? ["git_commit_sha"] : []]), ...fixed ? [] : ["No commit is fixed: whatever is newest on the branch at that moment will be deployed."]] : []],
    guard: digest([...["git_repository", "git_branch", "git_commit_sha", "docker_registry_image_name", "docker_registry_image_tag", "build_pack", "base_directory", "dockerfile", "docker_compose_raw"],
      ...CONFIG_FIELDS, "dockerfile_location", "dockerfile_target_build", "docker_compose_location"].map((f) => row[f])),
  };
}
const envName = (key: string, preview: boolean) => preview ? `${key} (preview deployments)` : key;

const changeEnv: Action = async ({ inst, fetch, input }) => {
  only(input, ["kind", "uuid", "set", "remove"]);
  const kind = kindOf(input.kind, ["application", "service", "database"] as const), flags = kind === "application" ? APP_FLAGS : FLAGS;
  const set = input.set ?? [], remove = input.remove ?? [];
  if (!Array.isArray(set) || !Array.isArray(remove) || !set.length && !remove.length || set.length + remove.length > 100) throw invalid("set, remove: together 1 to 100 variables");
  const seen = new Set<string>();
  const entry = (v: unknown, fields: string[]) => {
    if (!isRow(v) || typeof v.key !== "string" || !ENV_KEY.test(v.key)) throw invalid("set, remove: every variable needs a key of letters, digits and underscores");
    const key = v.key, extra = Object.keys(v).find((k) => k !== "key" && !fields.includes(k));
    if (extra) throw invalid(`${key}: takes only ${["key", ...fields].join(", ")} for a ${kind}`);
    const preview = kind === "application" && flag(v, "is_preview") === true, name = envName(key, preview);
    if (seen.has(name)) throw invalid(`${name} is in the request twice`);
    seen.add(name);
    return { row: v, key, preview, name };
  };
  const where = kind === "application" ? ["is_preview"] : [];
  const sets = set.map((v) => entry(v, ["value", ...where, ...flags])), removes = remove.map((v) => entry(v, where));
  for (const { row, name } of sets) {
    for (const f of flags) flag(row, f);
    if (typeof row.value !== "string" || row.value.length > 65536 || row.value.includes("\0")) throw invalid(`${name}: the value must be text of at most 64 KB`);
    if (row.value.includes("\n") && row.is_multiline !== true) throw invalid(`${name}: a value with line breaks needs is_multiline`);
  }
  const resource = await readOne(inst, kind, input.uuid, fetch), path = `${PATHS[kind]}/${resource.uuid}/envs`;
  const rows = rowsOf(await call(inst, path, fetch), "environment variables");
  const existing = (key: string, preview: boolean) => rows.find((r) => r.key === key && (r.is_preview === true) === preview);
  const changes: string[][] = [], guard: unknown[] = [], steps: Step[] = [];
  let overwrites = false;
  const data = sets.map(({ row, key, preview, name }) => {
    const old = existing(key, preview);
    // Coolify resets a flag that is not sent, so the current ones go along.
    const sent = Object.fromEntries(flags.flatMap((f) => { const v = row[f] ?? old?.[f]; return typeof v === "boolean" ? [[f, v]] : []; }));
    const shown = flags.filter((f) => typeof row[f] === "boolean" && row[f] !== old?.[f]).map((f) => `${FLAG_LABEL[f]}: ${row[f] ? "yes" : "no"}`);
    const head = `${old ? "Change" : "Add"} ${name}${shown.length ? `, ${shown.join(", ")}` : ""}.`;
    // Said even when the value is the same: the agent sees this too and could guess a secret by it.
    const lost = old ? " Its old value is lost." : "";
    if (old) overwrites = true;
    if (executes(key)) {
      const [first, ...lines] = describeField(name, { type: "text", danger: "commands" }, checkField(name, { type: "text" }, row.value));
      changes.push([first!, ...lines, head + lost]);
    } else changes.push([`${setsOrigin(key) ? RISK.origin : ""}${head} The value is not shown and devd did not check it.${lost}`]);
    guard.push([name, old?.uuid, digest(old?.value)]);
    return { key, value: row.value, ...(kind === "application" ? { is_preview: preview } : {}), ...sent };
  });
  if (data.length) steps.push({ method: "PATCH", path: `${path}/bulk`, body: { data } });
  for (const { key, preview, name } of removes) {
    const old = existing(key, preview);
    if (!old || typeof old.uuid !== "string" || !UUID.test(old.uuid)) throw invalid(`${name} is not set, so it cannot be removed`);
    changes.push([`${setsOrigin(key) ? RISK.origin : ""}Remove ${name}. Its value is lost.`]);
    guard.push([name, old.uuid, digest(old.value)]);
    steps.push({ method: "DELETE", path: `${path}/${old.uuid}` });
  }
  return {
    title: `Change environment variables of ${kind} ${nameOf(resource)}`, resource: resource.uuid as string, steps, guard, irreversible: overwrites || removes.length > 0,
    changes: [...riskyFirst(changes), "The change takes effect with the next deployment or restart."],
  };
};

const updateSettings: Action = async ({ inst, fetch, input }) => {
  const kind = kindOf(input.kind, ["application", "service", "database", "project", "environment", "server"] as const);
  only(input, ["kind", "uuid", "fields", ...(kind === "environment" ? ["project_uuid"] : [])]);
  const defs = UPDATE_FIELDS[kind], fields = checkFields(input.fields, defs, kind);
  const { row, path, title } = await target({ inst, fetch, input }, kind);
  const blocks: string[][] = [];
  for (const [name, value] of Object.entries(fields)) {
    blocks.push(describeField(name, defs[name]!, value, currentValue(kind, row, name)));
    if (name === "private_key_uuid") blocks.at(-1)!.push(await namedKey(inst, fetch, "/security/keys", value, "SSH key"));
  }
  const changes = riskyFirst(blocks), deploys = fields.instant_deploy === true;
  if (deploys) changes.push(`Queue a deployment of the ${kind} at once.`, ...(kind === "application" ? source({ ...row, ...fields }).lines : []));
  return {
    title: `Change settings of ${title}`, resource: text(row.uuid) || undefined, changes,
    steps: [{ method: "PATCH", path, body: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, encodeField(defs[k]!, v)])) }],
    guard: [Object.keys(fields).map((k) => [k, digest(rawValue(row, k))]), deploys ? source(row).guard : null],
  };
};

/** An environment is addressed inside its project, the rest by uuid. */
async function target({ inst, fetch, input }: Ctx, kind: Resource | "environment"): Promise<{ row: Row; path: string; title: string }> {
  if (kind !== "environment") {
    const row = await readOne(inst, kind, input.uuid, fetch);
    return { row, path: `${PATHS[kind]}/${row.uuid}`, title: `${kind} ${nameOf(row)}` };
  }
  const project = await readOne(inst, "project", input.project_uuid, fetch), env = environmentOf(project, input.uuid);
  return { row: env, path: `/projects/${project.uuid}/environments/${encodeURIComponent(text(env.uuid) || text(env.name))}`, title: `environment ${nameOf(env)} of project ${nameOf(project)}` };
}
function environmentOf(project: Row, wanted: unknown): Row {
  const rows = rowsOf(project.environments, "environments");
  const env = typeof wanted === "string" && wanted && !/^\.{1,2}$/.test(wanted) ? rows.find((r) => r.uuid === wanted) ?? rows.find((r) => r.name === wanted) : undefined;
  if (!env) throw invalid(`environment: project ${nameOf(project)} has no such environment`);
  return env;
}
async function namedKey(inst: CoolifyInstance, fetch: Fetch, path: string, uuid: unknown, label: string): Promise<string> {
  const row = rowsOf(await call(inst, path, fetch), label).find((r) => r.uuid === uuid);
  if (!row) throw invalid(`Coolify has no ${label} with this uuid`);
  return `The ${label} is ${nameOf(row)}.`;
}

const create: Action = async ({ inst, fetch, input }) => {
  only(input, ["kind", "fields"]);
  const kind = kindOf(input.kind, Object.keys(CREATIONS)), { path, label, fields: defs, required } = CREATIONS[kind]!;
  const fields = checkFields(input.fields, defs, label), missing = required.filter((r) => fields[r] === undefined || fields[r] === "");
  if (missing.length) throw invalid(`fields: a new ${label} also needs ${missing.join(", ")}`);
  if (kind === "service" && (fields.type === undefined) === (fields.docker_compose_raw === undefined)) throw invalid("fields: a service needs either type (one of Coolify's templates) or docker_compose_raw");
  const { project_uuid, server_uuid, environment, ...rest } = fields, body: Row = {}, places: string[] = [];
  let where = path;
  if (project_uuid !== undefined) {
    const project = await readOne(inst, "project", project_uuid, fetch);
    if (kind === "environment") where = `/projects/${project.uuid}/environments`;
    else {
      const env = environmentOf(project, environment);
      Object.assign(body, { project_uuid: project.uuid, environment_name: env.name }, typeof env.uuid === "string" ? { environment_uuid: env.uuid } : {});
      places.push(`environment ${nameOf(env)}`);
    }
    places.push(`project ${nameOf(project)}`);
  }
  if (server_uuid !== undefined) {
    const server = await readOne(inst, "server", server_uuid, fetch);
    body.server_uuid = server.uuid;
    places.push(`server ${nameOf(server)}`);
  }
  const blocks: string[][] = [];
  for (const [name, value] of Object.entries(rest)) {
    body[name] = encodeField(defs[name]!, value);
    blocks.push(describeField(name, defs[name]!, value));
    if (name === "private_key_uuid") blocks.at(-1)!.push(await namedKey(inst, fetch, "/security/keys", value, "SSH key"));
    if (name === "github_app_uuid") blocks.at(-1)!.push(await namedKey(inst, fetch, "/github-apps", value, "GitHub app"));
  }
  const changes = [`Create a new ${label}${places.length ? ` in ${places.join(", ")}` : ""}.`, ...riskyFirst(blocks)];
  if (fields.instant_deploy === true) changes.push(...(kind.startsWith("application/") ? ["Queue a deployment of the application at once.", ...source(fields).lines] : ["Coolify starts it at once."]));
  return { title: `Create ${label}${typeof fields.name === "string" && fields.name ? ` ${quoted(fields.name)}` : ""}`, changes, steps: [{ method: "POST", path: where, body }] };
};

const lifecycle = (action: "start" | "stop" | "restart" | "deploy"): Action => async ({ inst, fetch, input }) => {
  only(input, ["kind", "uuid", ...(action === "deploy" ? ["force"] : [])]);
  const kind = kindOf(input.kind, action === "deploy" ? ["application", "service"] as const : RUNNING), row = await readOne(inst, kind, input.uuid, fetch);
  const force = action === "deploy" && flag(input, "force") === true;
  const deploys = kind === "application" && action !== "stop", from = source(row);
  const what = deploys ? `Queue a deployment of the application${action === "deploy" ? "" : `; that is how Coolify ${action}s one`}${force ? ", built again without the cache" : ""}.` : {
    start: `Start the ${kind}.`, stop: `Stop the ${kind}. It is unavailable until somebody starts it again.`, restart: `Restart the ${kind}. It can be unavailable for a moment.`,
    deploy: `Queue a deployment of the ${kind}${force ? ", built again without the cache" : ""}.`,
  }[action];
  return {
    title: `${action[0]!.toUpperCase()}${action.slice(1)} ${kind} ${nameOf(row)}`, resource: row.uuid as string,
    changes: [what, ...(deploys ? from.lines : [])],
    steps: [action === "deploy" ? { method: "POST", path: "/deploy", body: { uuid: row.uuid, ...(force ? { force: true } : {}) } } : { method: "POST", path: `${PATHS[kind]}/${row.uuid}/${action}` }],
    guard: action === "stop" ? undefined : from.guard,
  };
};

const cancelDeployment: Action = async ({ inst, fetch, input }) => {
  only(input, ["uuid"]);
  if (typeof input.uuid !== "string" || !UUID.test(input.uuid)) throw invalid("uuid: must be the uuid of a deployment");
  const row = await call(inst, `/deployments/${input.uuid}`, fetch);
  if (!isRow(row) || row.deployment_uuid !== input.uuid) throw fail("coolify_unverified", "connection", "Coolify did not confirm the deployment's uuid.");
  if (!["queued", "in_progress"].includes(text(row.status))) throw fail("coolify_deployment_finished", "decision", "This deployment is not queued or running any more.");
  return {
    title: `Cancel a deployment of ${nameOf({ name: row.application_name })}`, resource: input.uuid,
    changes: [`Cancel the deployment${text(row.commit) ? ` of commit ${quoted(text(row.commit))}` : ""}. The version that runs now stays.`],
    steps: [{ method: "POST", path: `/deployments/${input.uuid}/cancel` }],
  };
};

const describeStorage = (s: Storage): string =>
  `${s.type === "file" ? (s.row.is_directory === true ? "folder" : "file") : "volume"} ${s.type === "file" ? quoted(safeText(text(s.row.fs_path))) : nameOf(s.row)}${text(s.row.host_path) ? ` (server folder ${quoted(text(s.row.host_path))})` : ""} mounted at ${quoted(text(s.row.mount_path))}`;

const changeStorage: Action = async ({ inst, fetch, input }) => {
  only(input, ["kind", "uuid", "change", "storage_uuid", "fields"]);
  const kind = kindOf(input.kind, ["application", "service", "database"] as const), resource = await readOne(inst, kind, input.uuid, fetch);
  const path = `${PATHS[kind]}/${resource.uuid}/storages`, title = `storage of ${kind} ${nameOf(resource)}`;
  const describe = (fields: Row) => riskyFirst(Object.entries(fields).map(([k, v]) => describeField(k, STORAGE_FIELDS[k]!, v)));
  if (input.change === "add") {
    if (input.storage_uuid !== undefined) throw invalid("storage_uuid: a new storage has none yet");
    const fields = checkFields(input.fields, STORAGE_FIELDS, "storage");
    if (!fields.type || !fields.mount_path) throw invalid("fields: a storage needs type and mount_path");
    return { title: `Add ${title}`, resource: resource.uuid as string, changes: describe(fields), steps: [{ method: "POST", path, body: fields }] };
  }
  if (input.change !== "update" && input.change !== "remove") throw invalid("change: must be one of add, update, remove");
  const storage = (await readStorages(inst, kind, resource.uuid as string, fetch)).find((s) => s.uuid !== undefined && s.uuid === input.storage_uuid);
  if (!storage?.uuid || !UUID.test(storage.uuid)) throw invalid(`storage_uuid: the ${kind} has no such storage`);
  if (input.change === "remove") {
    if (input.fields !== undefined) throw invalid("fields: not used when a storage is removed");
    return {
      title: `Remove ${title}`, resource: resource.uuid as string, steps: [{ method: "DELETE", path: `${path}/${storage.uuid}` }], guard: digest(storage.row), irreversible: true,
      changes: [`Remove the ${describeStorage(storage)}${withUuid(storage.uuid)}.`, storage.type === "file" ? "Coolify also deletes it on the server. This cannot be undone." : `The ${kind} loses access to this data. This cannot be undone.`],
    };
  }
  const { type, resource_uuid, fs_path, is_directory, ...editable } = STORAGE_FIELDS, fields = checkFields(input.fields, editable, "storage");
  return {
    title: `Change ${title}`, resource: resource.uuid as string, irreversible: fields.content !== undefined,
    changes: [`Change the ${describeStorage(storage)}.`, ...(fields.content !== undefined ? ["The current content is lost."] : []), ...describe(fields)],
    steps: [{ method: "PATCH", path, body: { uuid: storage.uuid, type: storage.type, ...fields } }], guard: digest(storage.row),
  };
};

const remove: Action = async ({ inst, fetch, input }) => {
  const kind = kindOf(input.kind, ["application", "service", "database", "project", "environment", "server"] as const);
  const { row, path, title } = await target({ inst, fetch, input }, kind);
  const changes = [`Delete the ${title}${withUuid(row.uuid)}. This cannot be undone.`], resource = text(row.uuid) || undefined;
  if (kind === "project" || kind === "environment" || kind === "server") {
    only(input, ["kind", "uuid", ...(kind === "environment" ? ["project_uuid"] : [])]);
    if (kind === "server") {
      const inside = rowsOf(await call(inst, `${path}/resources`, fetch), "resources");
      if (inside.length) throw fail("coolify_not_empty", "decision", `The server still has ${inside.length} resources; delete or move them first.`);
      changes.push(`Its address is ${quoted(text(row.ip))}. The machine itself stays as it is, Coolify only stops managing it.`);
      return { title: `Delete ${title}`, resource, changes, irreversible: true, steps: [{ method: "DELETE", path: `${path}?remove_resources_from_server=false` }] };
    }
    if (kind === "project") changes.push(...rowsOf(row.environments ?? [], "environments").map((e) => `Goes with it: environment ${nameOf(e)}.`));
    changes.push(`Coolify refuses this while the ${kind} still has applications, services or databases.`);
    return { title: `Delete ${title}`, resource, changes, irreversible: true, steps: [{ method: "DELETE", path }] };
  }
  only(input, ["kind", "uuid", "delete_volumes"]);
  // Coolify deletes volumes unless told otherwise; here it has to be asked for.
  const volumes = flag(input, "delete_volumes") === true;
  const running = text(row.status).startsWith("running");
  if (running) changes.push(`It is running now.`);
  const domains = [row, ...(kind === "service" && Array.isArray(row.applications) ? row.applications.filter(isRow) : [])].flatMap((r) => text(r.fqdn).split(",")).map((x) => x.trim()).filter(Boolean);
  const composeDomains = text(row.docker_compose_domains);
  for (const x of domains) changes.push(`Stops answering at ${quoted(safeText(x))}.`);
  if (composeDomains && !domains.length) changes.push(`Stops answering at ${quoted(safeText(composeDomains))}.`);
  if (kind === "service") for (const part of ["applications", "databases"] as const) {
    if (Array.isArray(row[part])) changes.push(...row[part].filter(isRow).map((r) => `Goes with it: ${part.slice(0, -1)} ${nameOf(r)}.`));
  }
  if (kind === "database") changes.push("All its databases and backup schedules go with it.");
  let storages: Storage[] | null;
  try { storages = await readStorages(inst, kind, row.uuid as string, fetch); }
  catch (e) { if (!(e instanceof CoolifyError) || e.code !== "coolify_not_found") throw e; storages = null; }
  const fate = volumes ? "Deletes with all its data" : "Stays on the server but no longer belongs to anything";
  if (storages === null) changes.push(`devd could not read the list of volumes from this version of Coolify. ${volumes ? "All volumes are deleted with their data." : "The volumes stay on the server."}`);
  else if (!storages.length) changes.push("Coolify lists no volumes for it.");
  else {
    const lost = storages.filter((s) => s.type === "persistent").map((s) => `${fate}: ${describeStorage(s)}.`);
    if (volumes) changes.splice(1, 0, ...lost); else changes.push(...lost);
    changes.push(...storages.filter((s) => s.type === "file").map((s) => `Its configuration folder on the server is deleted; Coolify forgets the ${describeStorage(s)}.`));
  }
  return {
    title: `Delete ${title}`, resource, changes, irreversible: true,
    steps: [{ method: "DELETE", path: `${path}?delete_volumes=${volumes}&delete_configurations=true&delete_connected_networks=true&docker_cleanup=false` }],
  };
};

// Two requests per database to plan and again to run, one to change and one to check it: with more, one approval could
// reach Coolify's limit of 200 requests a minute.
const MAX_DATABASES = 30;
const DEFAULT_CONTENTS: Record<string, string | null> = { "standalone-postgresql": "postgres_db", "standalone-mysql": "mysql_database", "standalone-mariadb": "mariadb_database", "standalone-clickhouse": "clickhouse_db", "standalone-mongodb": null };
async function inGroups<T, R>(list: T[], work: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += 5) out.push(...await Promise.all(list.slice(i, i + 5).map(work)));
  return out;
}
const backups: Action = async ({ inst, fetch, input }) => {
  only(input, ["change", "databases", "fields"]);
  const change = input.change, defs = change === "create" ? NEW_BACKUP_FIELDS : BACKUP_FIELDS;
  if (change !== "create" && change !== "update" && change !== "run") throw invalid("change: must be one of create, update, run");
  if (!Array.isArray(input.databases) || !input.databases.length || input.databases.length > MAX_DATABASES) throw invalid(`databases: 1 to ${MAX_DATABASES} databases in one request`);
  if (input.fields !== undefined && !isRow(input.fields)) throw invalid("fields: must be an object");
  const seen = new Set<string>();
  const asked = input.databases.map((d) => {
    if (!isRow(d) || typeof d.uuid !== "string" || !UUID.test(d.uuid)) throw invalid("databases: every one needs its uuid");
    only(d, ["uuid", ...(change === "create" ? [] : ["backup_uuid"]), ...(change === "run" ? [] : ["fields"])]);
    if (d.backup_uuid !== undefined && (typeof d.backup_uuid !== "string" || !UUID.test(d.backup_uuid))) throw invalid("backup_uuid: must be a uuid");
    if (d.fields !== undefined && !isRow(d.fields)) throw invalid("fields: must be an object");
    if (seen.has(d.uuid)) throw invalid(`databases: ${d.uuid} is there twice`);
    seen.add(d.uuid);
    if (change === "run") { if (input.fields !== undefined) throw invalid("fields: not used when a backup is only run"); return { uuid: d.uuid, backup: d.backup_uuid as string | undefined, fields: {} as Row }; }
    const fields = checkFields({ ...input.fields as Row | undefined, ...d.fields }, defs, "backup schedule");
    if (change === "create") {
      if (!fields.frequency) throw invalid("fields: a new backup schedule needs a frequency");
      if (!RETENTION.some((f) => fields[f])) throw invalid(`fields: say how many copies to keep, for example ${AMOUNT}; without a limit they would fill the server`);
      if (fields.dump_all === true && fields.databases_to_backup !== undefined) throw invalid("fields: dump_all already means all databases, leave out databases_to_backup");
    }
    return { uuid: d.uuid, backup: d.backup_uuid as string | undefined, fields };
  });
  const found = await inGroups(asked, async (a) => {
    let row: Row;
    try { row = await readOne(inst, "database", a.uuid, fetch); }
    catch (e) { throw e instanceof CoolifyError && e.code === "coolify_not_found" ? noDatabase(a.uuid) : e; }
    return { ...a, row, name: nameOf(row), schedules: await readBackups(inst, a.uuid, fetch) };
  });
  const parts: Part[] = [], lines: string[] = [], untouched: string[] = [], conflicts: string[] = [];
  let irreversible = false;
  for (const { uuid, backup, fields, row, name, schedules } of found) {
    const path = `/databases/${uuid}/backups`;
    if (change === "create") {
      const type = text(row.database_type);
      if (!Object.hasOwn(DEFAULT_CONTENTS, type)) throw invalid(`${name}: backups of ${type ? type.replace("standalone-", "") : "an unknown type of database"} cannot be scheduled here`);
      if (type === "standalone-mongodb" && (fields.dump_all !== undefined || fields.databases_to_backup !== undefined) || type === "standalone-clickhouse" && fields.dump_all) throw invalid(`${name}: dump_all and databases_to_backup do not fit this type of database; MongoDB is always backed up whole, ClickHouse by names`);
      // Sent in full, so that what runs does not depend on a default of Coolify that the owner has not read.
      const body: Row = { ...Object.fromEntries(RETENTION.map((f) => [f, 0])), enabled: true, dump_all: false, save_s3: false, ...fields }, field = DEFAULT_CONTENTS[type];
      if (body.dump_all !== true && body.databases_to_backup === undefined && field) {
        if (!text(row[field])) throw invalid(`${name}: Coolify does not say the name of its database; name it in databases_to_backup`);
        body.databases_to_backup = row[field];
      }
      // A schedule of some MongoDB databases is not the whole one that was asked for.
      const whole = (s: Row) => type !== "standalone-mongodb" || !s.databases_to_backup || s.databases_to_backup === "*";
      if (schedules.some((s) => sameSchedule(s, body) && whole(s))) { untouched.push(`${name}: takovou zálohu už má, nic se nezmění.`); continue; }
      if (schedules.length) { conflicts.push(name); continue; }
      parts.push({ name, database: uuid, step: { method: "POST", path, body }, check: { settings: body } });
      const what = type === "standalone-mongodb" ? contents({ dump_all: true }) : contents(body);
      lines.push(`${name}: ${czechTime(body.frequency)}, ${copies(body)}. Zálohuje ${what}.${body.enabled === false ? " Zatím zůstane vypnutá." : ""}${extras(body)}`);
      continue;
    }
    const schedule = backup ? schedules.find((s) => s.uuid === backup) : schedules.length === 1 ? schedules[0] : undefined;
    if (!schedule) throw invalid(`${name}: ${!schedules.length ? "has no backup schedule; create one first" : backup ? "has no backup schedule with this backup_uuid" : `has ${schedules.length} backup schedules; say which one in backup_uuid`}`);
    const where = `${path}/${schedule.uuid}`;
    if (change === "run") {
      if (!text(row.status).startsWith("running")) throw invalid(`${name} is not running; Coolify would skip the backup without saying so`);
      parts.push({ name, database: uuid, step: { method: "PATCH", path: where, body: { backup_now: true } } });
      lines.push(`${name}: zálohuje ${contents(schedule)}, ${copies(schedule)}. ${place(schedule)}`);
      continue;
    }
    const changed = Object.fromEntries(Object.entries(fields).filter(([k, v]) => !sameSchedule(schedule, { [k]: v })));
    if (!Object.keys(changed).length) { untouched.push(`${name}: takhle už nastavená je, nic se nezmění.`); continue; }
    const after = { ...schedule, ...changed }, loses = tighter(schedule, after);
    if (loses) irreversible = true;
    const says = [
      ...changed.enabled === undefined ? [] : [changed.enabled ? `zapnout, bude zálohovat ${czechTime(after.frequency)}, ${copies(after)}` : "vypnout, dál se zálohovat nebude"],
      ...changed.frequency === undefined ? [] : [`čas ${czechTime(changed.frequency)} (teď ${czechTime(schedule.frequency)})`],
      ...RETENTION.some((f) => changed[f] !== undefined) ? [keepsLocally(after) ? `${copies(after)} (teď ${copies(schedule)})${loses ? ", starší při příští záloze smaže" : ""}` : "jiný limit kopií na serveru, který se neprojeví, protože kopie jsou jen v S3"] : [],
      ...changed.timeout === undefined ? [] : [`smí trvat nejvýš ${changed.timeout} s (teď ${schedule.timeout ?? "neuvedeno"})`],
      ...changed.missing_backup_notification_days === undefined ? [] : [`${missing(changed.missing_backup_notification_days)} (teď ${missing(schedule.missing_backup_notification_days)})`],
    ];
    parts.push({ name, database: uuid, step: { method: "PATCH", path: where, body: changed }, check: { uuid: schedule.uuid as string, settings: changed } });
    lines.push(`${name}: ${says.join("; ")}. ${place(schedule)}${after.enabled === false && changed.enabled === undefined ? " Je vypnutá a vypnutá zůstane." : ""}`);
  }
  if (conflicts.length) throw fail("coolify_backup_exists", "decision", `These databases already have a backup schedule with other settings: ${conflicts.join(", ")}. Read it and change it with "update", or leave them out.`);
  if (!parts.length) throw fail("coolify_nothing_to_do", "decision", "All of these databases already have exactly this schedule. Nothing was asked.");
  const zones = parts.some((p) => p.step.body!.frequency !== undefined || p.step.body!.enabled === true) ? await timeZones(inst, found.map((f) => f.row), fetch) : [], n = ofDatabases(parts.length);
  return {
    title: { create: `Pravidelná záloha ${n}`, update: `Změna záloh ${n}`, run: `Záloha ${n} hned teď` }[change], shownAs: ({ create: "create", update: "update", run: "start" } as const)[change],
    ...(found.length === 1 ? { resource: found[0]!.uuid } : {}), steps: [], parts, irreversible,
    changes: [{ create: `Založí pravidelnou zálohu u ${n}. Kopie zůstanou na serveru, kde databáze běží. Jinam se neposílají.`, update: `Změní nastavení záloh u ${n}.`, run: `Spustí jednu zálohu hned teď u ${n}. Pravidelné časy se nemění. Když se povede, Coolify smaže starší kopie nad uvedený limit.` }[change], ...lines, ...untouched, ...zones],
    guard: found.map((f) => [f.uuid, f.schedules.map((s) => [s.uuid, SETTINGS.map((k) => s[k] ?? null)])]),
  };
};
const missing = (n: unknown): string => n ? `upozorní, když ${days(n)} žádná neproběhne` : n === 0 ? "na chybějící neupozorní" : "neuvedeno";
const extras = (fields: Row): string => `${fields.timeout === undefined ? "" : ` Smí trvat nejvýš ${fields.timeout} s.`}${fields.missing_backup_notification_days === undefined ? "" : ` Coolify ${missing(fields.missing_backup_notification_days)}.`}`;
/** Coolify runs a schedule by the clock of the database's server. */
async function timeZones(inst: CoolifyInstance, databases: Row[], fetch: Fetch): Promise<string[]> {
  const servers = new Set(databases.map((d) => isRow(d.destination) && isRow(d.destination.server) ? text(d.destination.server.uuid) : ""));
  return Promise.all([...servers].map(async (uuid) => {
    const unknown = "Pozor, v jakém časovém pásmu ty časy platí, se zjistit nepodařilo";
    if (!uuid) return `${unknown}, protože Coolify u některé databáze neuvedlo server.`;
    const server = await readOne(inst, "server", uuid, fetch), zone = isRow(server.settings) ? text(server.settings.server_timezone) : "";
    return zone ? `Časy platí v časovém pásmu ${quoted(zone)} (server ${nameOf(server)}).` : `${unknown} (server ${nameOf(server)}).`;
  }));
}
/** Every part is tried and then looked up in Coolify. Only when Coolify stops answering, the rest is left alone. */
async function runParts(inst: CoolifyInstance, parts: Part[], fetch: Fetch): Promise<string> {
  const good: string[] = [], bad: string[] = [];
  let silent = false, unsure = false;
  for (const { name, database, step, check } of parts) {
    if (silent) { bad.push(`${name}: nezkoušelo se, Coolify přestalo odpovídat.`); continue; }
    let error: { code: string; category: string; message: string } | undefined;
    try { await call(inst, step.path, fetch, step.method, step.body); }
    catch (e) { error = e instanceof CoolifyError ? e : { code: "", category: "connection", message: "Neznámá chyba." }; }
    // Without a clear refusal it may have been done, or still be on its way.
    const lost = error?.category === "connection";
    if (!check) {
      if (!error) good.push(`${name}: Coolify zálohu zařadilo. Jak dopadla, ukáže až čtení záloh. Kdyby už jedna běžela, tuhle přeskočí.`);
      else { bad.push(`${name}: ${lost ? "není jisté, jestli se záloha spustila." : "záloha se nespustila."} ${error.message}`); silent = error.code === "coolify_connection"; unsure ||= lost; }
      continue;
    }
    let there: boolean | undefined;
    try { there = (await readBackups(inst, database, fetch)).some((s) => (check.uuid === undefined || s.uuid === check.uuid) && sameSchedule(s, check.settings)); }
    catch { silent = error?.code === "coolify_connection"; }
    unsure ||= there === undefined || !there && lost;
    if (there) good.push(`${name}: záloha je nastavená.`);
    else if (there === undefined) bad.push(`${name}: ${error ? `není jisté, jestli se změna provedla, a ověřit to nejde. ${error.message}` : "Coolify změnu potvrdilo, ale ověřit to nejde."}`);
    else if (!error) bad.push(`${name}: Coolify změnu potvrdilo, ale při kontrole tam není.`);
    else bad.push(`${name}: ${lost ? "zatím to tam není, ale jestli se změna ještě neprovede, není jisté." : check.uuid ? "nepovedlo se, nastavení zůstalo." : "nepovedlo se, záloha nastavená není."} ${error.message}`);
  }
  if (!bad.length) return [parts.length === 1 ? "Hotovo." : `Hotovo u všech ${ofDatabases(parts.length)}.`, ...good].join("\n");
  const rest = unsure ? "Než o to někdo požádá znovu, musí si stav záloh přečíst v Coolify, jinak by mohly vzniknout dvakrát."
    : parts[0]!.check ? "Zbytek dokončí stejná žádost, hotové databáze přeskočí." : "Znovu stačí žádat jen o ty, které se nespustily.";
  throw fail("coolify_partial", "decision", [good.length ? `Hotovo jen u ${ofDatabases(good.length)}, celkem jich mělo být ${parts.length}.` : "Nepovedlo se u žádné databáze.", ...bad, ...good, rest].join("\n"));
}

const REVEAL_WARNING = "The values go into the agent's conversation. It can read them once, within 10 minutes of the approval.";
const revealSecrets: Action = async ({ inst, fetch, input }) => {
  only(input, ["kind", "uuid", "what"]);
  const kind = kindOf(input.kind, ["application", "service", "database"] as const), row = await readOne(inst, kind, input.uuid, fetch), uuid = row.uuid as string;
  if (input.what === "env") {
    const rows = rowsOf(await call(inst, `${PATHS[kind]}/${uuid}/envs`, fetch), "environment variables").filter((r) => typeof r.value === "string" || typeof r.real_value === "string");
    const envs = rows.flatMap((r) => typeof r.uuid === "string" && typeof r.key === "string" && ENV_KEY.test(r.key) ? [{ uuid: r.uuid, name: envName(r.key, r.is_preview === true) }] : []);
    if (!envs.length) throw fail("coolify_nothing_readable", "permission", "There are no readable values: none are set, or devd's Coolify token may not read them.");
    return { title: `Show environment values of ${kind} ${nameOf(row)}`, resource: uuid, steps: [], reveal: { kind, uuid, envs },
      changes: [`Give the agent the values of ${envs.length} environment variables: ${envs.map((e) => e.name).join(", ")}.`, REVEAL_WARNING] };
  }
  const known = input.what === "credentials" && kind === "database" ? CREDENTIAL_FIELDS : input.what === "config" ? CONFIG_FIELDS : null;
  if (!known) throw invalid("what: must be env, config, or credentials (only for a database)");
  const fields = known.filter((f) => typeof row[f] === "string" && row[f]);
  if (!fields.length) throw fail("coolify_nothing_readable", "permission", "There is nothing to read: the fields are empty, or devd's Coolify token may not read them.");
  return { title: `Show ${input.what === "credentials" ? "credentials" : "commands and configuration"} of ${kind} ${nameOf(row)}`, resource: uuid, steps: [], reveal: { kind, uuid, fields },
    changes: [`Give the agent the values of: ${fields.join(", ")}.`, REVEAL_WARNING] };
};

/** The catalogue. A name becomes the operation `coolify-<name>`. */
export const ACTIONS: Record<string, Action> = {
  env: changeEnv, update: updateSettings, create, storage: changeStorage, delete: remove, secrets: revealSecrets, backups,
  start: lifecycle("start"), stop: lifecycle("stop"), restart: lifecycle("restart"), deploy: lifecycle("deploy"), "cancel-deployment": cancelDeployment,
};
const PREFIX = "coolify-";
export const isCoolifyOp = (op: string): boolean => op.startsWith(PREFIX);

// --- Life of a request ----------------------------------------------------------------------------------------------

export const REQUEST_TTL_MS = 24 * 60 * 60_000;
export const REVEAL_TTL_MS = 10 * 60_000;
/** Per project: each one keeps its values in memory and fills the owner's screen. */
const MAX_WAITING = 20;
const RESTARTED = "devd restarted while this request waited. Its content was only in memory, so nothing was changed; ask again.";

export interface CoolifyRequestsDeps {
  db: Database;
  instances: () => Record<string, CoolifyInstance>;
  /** Whether the project may use the instance now; asked again when the request runs. */
  allowed: (session: string, instance: string) => boolean;
  fetch?: Fetch;
  now?: () => number;
}
export function createCoolifyRequests(d: CoolifyRequestsDeps) {
  const doFetch: Fetch = d.fetch ?? ((r) => fetch(r)), now = d.now ?? Date.now;
  const waiting = new Map<number, { session: string; instance: string; action: string; input: Row; plan: string; key: string; expires: number }>();
  const revealed = new Map<number, { session: string; instance: string; reveal: Reveal; until: number }>();
  let chain: Promise<unknown> = Promise.resolve();

  d.db.query(`UPDATE operations SET status='failed', decided_at=?, error=? WHERE op LIKE '${PREFIX}%' AND status IN ('pending','approved')`).run(now(), RESTARTED);

  const instance = (name: string): CoolifyInstance => {
    const inst = Object.hasOwn(d.instances(), name) ? d.instances()[name] : undefined;
    if (!inst) throw fail("coolify_instance_missing", "configuration", "This Coolify instance is not in devd's configuration.");
    return inst;
  };
  const planned = async (inst: CoolifyInstance, action: string, input: Row): Promise<{ plan: Plan; hash: string }> => {
    const plan = await ACTIONS[action]!({ inst, fetch: doFetch, input });
    return { plan, hash: digest(plan) };
  };

  /** Drops what is decided or too old. Runs on devd's operations timer and before each use. */
  function sweep(): void {
    for (const [id, w] of waiting) {
      const status = getOperation(d.db, id)?.status;
      if (status === "running") continue;
      if (status !== "pending" && status !== "approved") { waiting.delete(id); continue; }
      if (w.expires > now()) continue;
      waiting.delete(id);
      d.db.query("UPDATE operations SET status='failed', decided_at=?, error=? WHERE id=? AND status IN ('pending','approved')").run(now(), "Expired after 24 hours without a decision. Nothing was changed.", id);
    }
    for (const [id, r] of revealed) if (r.until <= now() || !d.allowed(r.session, r.instance)) revealed.delete(id);
  }

  async function propose(session: string, name: string, body: unknown): Promise<{ row: OpRow; created: boolean }> {
    if (!isRow(body)) throw invalid("the request must be an object");
    const { action, why, ...input } = body;
    if (typeof action !== "string" || !Object.hasOwn(ACTIONS, action)) throw invalid(`action: must be one of ${Object.keys(ACTIONS).join(", ")}`);
    if (typeof why !== "string" || !why.trim()) throw invalid("why: say in one sentence what this is for; the owner reads it before approving");
    const reason = (checkField("why", { type: "line" }, why) as string).replace(/\s+/g, " ").trim();
    if (reason.length > 500) throw invalid("why: at most 500 characters");
    const { plan, hash } = await planned(instance(name), action, input);
    sweep();
    const mine = [...waiting].filter(([, w]) => w.session === session), key = digest([name, action, input, reason, hash]);
    // The same request sent again, for example after a lost answer, must not ask the owner twice.
    const same = mine.find(([, w]) => w.key === key);
    if (same) return { row: getOperation(d.db, same[0])!, created: false };
    if (mine.length >= MAX_WAITING) throw fail("coolify_too_many_waiting", "decision", `${MAX_WAITING} requests of this project already wait for the owner.`);
    const id = proposeOperation(d.db, { session, op: PREFIX + (plan.shownAs ?? action), params: {
      app: plan.title, instance: name, ...(plan.resource ? { resource: plan.resource } : {}), ...(typeof input.kind === "string" ? { kind: quoted(input.kind) } : {}), why: quoted(reason), ...(plan.irreversible ? { irreversible: "1" } : {}),
      changes: JSON.stringify([`Requested by Orca project ${session}, on Coolify ${quoted(name)}.`, ...plan.changes]), idempotencyKey: randomUUID(),
    } });
    waiting.set(id, { session, instance: name, action, input, plan: hash, key, expires: now() + REQUEST_TTL_MS });
    return { row: getOperation(d.db, id)!, created: true };
  }

  async function run(row: OpRow, begin?: () => void): Promise<string> {
    const w = waiting.get(row.id);
    waiting.delete(row.id);
    if (!w) throw fail("coolify_request_lost", "decision", RESTARTED);
    if (w.expires <= now()) throw fail("coolify_request_expired", "decision", "The request expired. Nothing was changed.");
    if (!d.allowed(w.session, w.instance)) throw fail("coolify_not_allowed", "permission", "The project may no longer use this Coolify instance. Nothing was changed.");
    const inst = instance(w.instance), { plan, hash } = await planned(inst, w.action, w.input);
    if (hash !== w.plan) throw fail("coolify_plan_stale", "decision", "Something the owner was shown has changed in Coolify since the request. Nothing was changed; ask again.");
    if (plan.reveal) {
      const until = now() + REVEAL_TTL_MS;
      revealed.set(row.id, { session: w.session, instance: w.instance, reveal: plan.reveal, until });
      return `Approved. The project can read the values once until ${new Date(until).toISOString()}.`;
    }
    begin?.();
    if (plan.parts) return runParts(inst, plan.parts, doFetch);
    let answer: unknown;
    for (const [i, step] of plan.steps.entries()) {
      try { answer = await call(inst, step.path, doFetch, step.method, step.body); }
      catch (e) {
        if (!(e instanceof CoolifyError)) throw e;
        const unknown = e.category === "connection" ? " It is not known whether Coolify made this change." : "";
        const done = i ? ` ${i} of ${plan.steps.length} parts were done before.` : "";
        throw fail(e.code, e.category, `${e.message}${done}${unknown}${done || unknown ? " Read the current state before asking again." : ""}`);
      }
    }
    // Only identifiers: Coolify's answer to a creation also holds passwords and connection addresses.
    const first = isRow(answer) && Array.isArray(answer.deployments) && isRow(answer.deployments[0]) ? answer.deployments[0] : answer;
    const ids = ["uuid", "deployment_uuid"].flatMap((k) => isRow(first) && typeof first[k] === "string" && UUID.test(first[k]) ? [`${k}=${first[k]}`] : []);
    return `Done${ids.length ? `; ${ids.join("; ")}` : ""}.${["start", "restart", "deploy", "stop", "delete"].includes(w.action) ? " Coolify works on it in the background; check the result." : ""}`;
  }
  /** One at a time, so that no other request changes the resource between the check and the change. */
  function execute(row: OpRow, begin?: () => void): Promise<string> {
    // With `begin`, called right before the first change, whatever fails before it leaves the request waiting as it was.
    const w = waiting.get(row.id); let begun = !begin;
    const next = chain.catch(() => {}).then(() => run(row, begin && (() => { begin(); begun = true; }))).catch((e) => { if (!begun && w) waiting.set(row.id, w); throw e; });
    chain = next.catch(() => {});
    return next;
  }

  /** The approved values, once. They are read from Coolify now, so devd never stores them. */
  async function collect(session: string, id: number): Promise<{ values: Row; count: number } | null> {
    sweep();
    const r = revealed.get(id);
    if (!r || r.session !== session) return null;
    revealed.delete(id);
    const target = r.reveal, values: Row = {};
    try {
      const inst = instance(r.instance);
      if ("envs" in target) {
        const rows = rowsOf(await call(inst, `${PATHS[target.kind]}/${target.uuid}/envs`, doFetch), "environment variables");
        for (const { uuid, name } of target.envs) { const row = rows.find((x) => x.uuid === uuid); if (row) values[name] = row.value ?? row.real_value; }
      } else {
        const row = await readOne(inst, target.kind, target.uuid, doFetch);
        for (const f of target.fields) if (typeof row[f] === "string") values[f] = row[f];
      }
    } catch (e) { revealed.set(id, r); throw e; } // nothing was handed out, so it may be tried again until the time is up
    return { values, count: Object.keys(values).length };
  }

  return {
    propose, execute, collect, sweep,
    /** Called when the owner rejects. */
    forget: (id: number): void => { waiting.delete(id); },
    /** For tests: what is still in memory. */
    held: () => ({ waiting: waiting.size, revealed: revealed.size }),
  };
}
