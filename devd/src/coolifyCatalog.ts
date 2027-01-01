// What an Orca project may see of Coolify and which settings it may ask to change. Coolify's own answers carry
// secrets (environment values, compose files, database passwords, webhook secrets), so everything that leaves devd
// goes through the lists below: a field that is not listed is left out, and the answer names what was left out.
// The lists follow Coolify's OpenAPI specification and also fit older v4 versions, which simply lack some fields.
import { CoolifyError } from "./coolify";

export type Row = Record<string, unknown>;
export type Kind = "application" | "service" | "database" | "project" | "environment" | "server" | "deployment" | "private_key" | "github_app";

const LIMITS = ["limits_memory", "limits_memory_swap", "limits_memory_swappiness", "limits_memory_reservation", "limits_cpus", "limits_cpuset", "limits_cpu_shares"];
const HEALTH = ["health_check_enabled", "health_check_interval", "health_check_timeout", "health_check_retries", "health_check_start_period"];
const TIMES = ["created_at", "updated_at"];

/** Readable fields. An object = a nested object or list of objects with its own fields. */
interface Shape { fields: string[]; nested?: Record<string, Shape> }
const PLACE: Record<string, Shape> = {
  environment: { fields: ["id", "uuid", "name"] },
  destination: { fields: ["uuid", "name", "network"], nested: { server: { fields: ["uuid", "name"] } } },
  server: { fields: ["uuid", "name"] },
};
const PART: Shape = { fields: ["uuid", "name", "human_name", "fqdn", "image", "status", "is_public", "public_port"] };

export const SHAPES: Record<Kind, Shape> = {
  application: {
    fields: ["uuid", "name", "status", "fqdn", "git_repository", "git_branch", "git_commit_sha", "build_pack", "static_image", "base_directory", "publish_directory",
      "ports_exposes", "ports_mappings", "docker_registry_image_name", "docker_registry_image_tag", "dockerfile_location", "dockerfile_target_build", "docker_compose_location",
      "docker_compose_domains", "watch_paths", "redirect", "preview_url_template", "max_restart_count", "is_http_basic_auth_enabled", "health_check_path", "health_check_port",
      "health_check_host", "health_check_method", "health_check_return_code", "health_check_scheme", "environment_id", "last_online_at", ...HEALTH, ...LIMITS, ...TIMES],
    nested: { ...PLACE, settings: { fields: ["is_static", "is_spa", "is_git_submodules_enabled", "is_git_lfs_enabled", "is_git_shallow_clone_enabled", "is_auto_deploy_enabled",
      "is_force_https_enabled", "is_preview_deployments_enabled", "is_pr_deployments_public_enabled", "is_build_server_enabled", "is_consistent_container_name_enabled",
      "is_gzip_enabled", "is_stripprefix_enabled", "is_raw_compose_deployment_enabled", "connect_to_docker_network", "disable_build_cache", "use_build_secrets",
      "include_source_commit_in_build", "inject_build_args_to_dockerfile", "docker_images_to_keep", "stop_grace_period"] } },
  },
  service: {
    fields: ["uuid", "name", "status", "service_type", "environment_id", "connect_to_docker_network", "is_container_label_escape_enabled", ...TIMES],
    nested: { ...PLACE, applications: PART, databases: PART },
  },
  database: {
    fields: ["uuid", "name", "status", "database_type", "type", "image", "is_public", "public_port", "public_port_timeout", "ports_mappings", "enable_ssl", "ssl_mode",
      "postgres_db", "mysql_database", "mariadb_database", "mongo_initdb_database", "clickhouse_db", "environment_id", "last_online_at", ...HEALTH, ...LIMITS, ...TIMES],
    nested: PLACE,
  },
  project: { fields: ["uuid", "name"], nested: { environments: { fields: ["id", "uuid", "name", ...TIMES] } } },
  environment: { fields: ["id", "uuid", "name", ...TIMES] },
  server: {
    fields: ["uuid", "name", "ip", "user", "port", "proxy_type", "unreachable_count"],
    nested: { settings: { fields: ["server_role", "is_build_server", "is_reachable", "is_usable", "is_cloudflare_tunnel", "is_metrics_enabled", "is_sentinel_enabled", "concurrent_builds",
      "deployment_queue_limit", "dynamic_timeout", "connection_timeout", "docker_cleanup_frequency", "docker_cleanup_threshold", "wildcard_domain", "public_ipv4", "public_ipv6",
      "docker_version", "compose_version"] } },
  },
  deployment: {
    fields: ["deployment_uuid", "status", "commit", "application_name", "server_name", "pull_request_id", "force_rebuild", "restart_only", "rollback", "is_webhook", "is_api",
      "finished_at", ...TIMES],
  },
  private_key: { fields: ["uuid", "name", "fingerprint", "is_git_related"] },
  github_app: { fields: ["uuid", "name", "organization", "html_url", "is_public"] },
};
/** What a list shows of each item; reading one item shows the whole shape. */
const SHORT: Partial<Record<Kind, string[]>> = {
  application: ["uuid", "name", "status", "fqdn", "git_repository", "git_branch", "environment_id"],
  service: ["uuid", "name", "status", "service_type", "environment_id"],
  database: ["uuid", "name", "status", "database_type", "image", "environment_id"],
  server: ["uuid", "name", "ip"],
};
export const ENV_SHAPE: Shape = { fields: ["uuid", "key", "is_preview", "is_buildtime", "is_runtime", "is_literal", "is_multiline", "is_shown_once", "is_shared", ...TIMES] };
export const STORAGE_SHAPE: Shape = { fields: ["uuid", "id", "name", "mount_path", "host_path", "fs_path", "is_directory", "is_readonly", "is_preview_suffix_enabled", "resource_uuid"] };
/** The output of a run is left out: it can repeat a command with a password. */
export const BACKUP_SHAPE: Shape = {
  fields: ["uuid", "enabled", "frequency", "databases_to_backup", "dump_all", "save_s3", "disable_local_backup", "s3_storage_uuid", "timeout", "missing_backup_notification_days", "last_execution_at",
    ...["amount", "days", "max_storage"].flatMap((x) => [`database_backup_retention_${x}_locally`, `database_backup_retention_${x}_s3`]), ...TIMES],
  nested: { executions: { fields: ["uuid", "status", "database_name", "size", "filename", "finished_at", "local_storage_deleted", "s3_uploaded", "s3_storage_deleted", ...TIMES] } },
};
export const SERVER_RESOURCE_SHAPE: Shape = { fields: ["uuid", "name", "type", "status", ...TIMES] };

export const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const TOKEN = /(?<![A-Za-z0-9])(?:gh[a-z]_|github_pat_|glpat-|xox[a-z]-|sk-|AKIA|eyJ)[A-Za-z0-9_.-]{10,}/g;
/** Long and mixed like a generated key, unlike words joined by dashes. */
const looksSecret = (part: string): boolean => part.length >= 20 && /^[\w.~%+=-]+$/.test(part)
  && (/[a-z]/.test(part) && /[A-Z]/.test(part) && /[0-9]/.test(part) || (part.match(/[A-Za-z](?=[0-9])|[0-9](?=[A-Za-z])/g)?.length ?? 0) >= 4);
/** Credentials hide in addresses too: `https://user:token@host`, `user:token@host/path`, `?token=…`, `/hooks/<token>`. */
export function safeText(v: string): string {
  return v.replace(/(:\/\/)\S*@/g, "$1").replace(/(^|[\s"',;=(])[^\s\/@:"']+:[^\s@]*@(?!sha256:)/g, "$1")
    .replace(/(:\/\/[^\s?#]*)[?#]\S*/g, "$1").replace(/^(\/[^\s?#]*)[?#].*$/s, "$1").replace(TOKEN, "…")
    .replace(/(:\/\/[^\s\/]+|(?:^|[\s"',;=(])[\w-]+(?:\.[\w-]+)+(?::\d+)?)(\/[^\s"',;]+)/g, (_, host: string, path: string) => host + path.split("/").map((p) => looksSecret(p) ? "…" : p).join("/"))
    .slice(0, 2000);
}
const scalar = (v: unknown): string | number | boolean | undefined =>
  typeof v === "string" ? safeText(v) : typeof v === "number" || typeof v === "boolean" ? v : undefined;
const empty = (v: unknown): boolean => v === null || v === undefined || v === "" || Array.isArray(v) && !v.length;

/** Copies the listed fields of `row`. `leftOut` collects the names of filled fields that were not copied, never their values. */
export function project(row: Row, shape: Shape, leftOut: Set<string>, prefix = ""): Row {
  const out: Row = {};
  for (const [name, value] of Object.entries(row)) {
    if (empty(value)) continue;
    const nested = shape.nested?.[name];
    if (nested && isRow(value)) { out[name] = project(value, nested, leftOut, `${prefix}${name}.`); continue; }
    if (nested && Array.isArray(value)) { out[name] = value.filter(isRow).map((v) => project(v, nested, leftOut, `${prefix}${name}.`)); continue; }
    const v = shape.fields.includes(name) ? scalar(value) : undefined;
    if (v !== undefined) out[name] = v;
    else if (/^[A-Za-z0-9_]{1,64}$/.test(name)) leftOut.add(prefix + name);
    else leftOut.add(`${prefix}(another field)`);
  }
  return out;
}
export function readable(row: Row, shape: Shape): { item: Row; left_out: string[] } {
  const left = new Set<string>(), item = project(row, shape, left);
  return { item, left_out: [...left].sort() };
}
export function readableList(rows: Row[], shape: Shape): { items: Row[]; left_out: string[] } {
  const left = new Set<string>(), items = rows.map((r) => project(r, shape, left));
  return { items, left_out: [...left].sort() };
}
export function shortList(kind: Kind, rows: Row[]): { items: Row[]; left_out: string[]; note?: string } {
  const fields = SHORT[kind];
  if (!fields) return readableList(rows, SHAPES[kind]);
  return { items: rows.map((r) => project(r, { fields }, new Set())), left_out: ["everything else"], note: "Short form. Read one item by its uuid for its settings." };
}

/** The value a change replaces, only when the shape above lets it be read. */
export function currentValue(kind: Kind, row: Row, field: string): unknown {
  const name = ALIAS[field] ?? field, shape = SHAPES[kind];
  if (shape.fields.includes(name)) return row[name];
  return shape.nested?.settings?.fields.includes(name) && isRow(row.settings) ? row.settings[name] : undefined;
}
/** The same for any field, to notice a change since the request. Never shown. */
export function rawValue(row: Row, field: string): unknown {
  const name = ALIAS[field] ?? field;
  return name in row ? row[name] : isRow(row.settings) ? row.settings[name] : undefined;
}
const ALIAS: Record<string, string> = { domains: "fqdn", use_build_server: "is_build_server_enabled" };

// --- Settings that can be asked for -------------------------------------------------------------------------------

export interface FieldDef {
  type: "bool" | "int" | "line" | "text" | "secret" | "uuid" | "choice" | "name" | "urls" | "cron" | "databases";
  choices?: string[]; min?: number; max?: number;
  /** Coolify wants the text encoded. */
  base64?: boolean;
  /** The approval screen says so and shows it first. Like every setting it is shown in full. */
  danger?: Danger;
  /** Key of the address in `urls`: Coolify calls it differently for applications and services. */
  url?: "domain" | "url";
}
type Danger = "commands" | "reach" | "origin";
export const RISK: Record<Danger, string> = { origin: "Changes where code is downloaded from or whom it trusts: ", commands: "Can run commands or widen access: ", reach: "Changes which code runs or who can reach it: " };
/** Everything with such a prefix comes first on the approval screen. */
export const riskyFirst = (blocks: string[][]): string[] => {
  const risky = (b: string[]) => Object.values(RISK).some((r) => b[0]!.startsWith(r));
  return [...blocks.filter(risky), ...blocks.filter((b) => !risky(b))].flat();
};
type Fields = Record<string, FieldDef>;
const bool: FieldDef = { type: "bool" }, line: FieldDef = { type: "line" }, id: FieldDef = { type: "uuid" }, secret: FieldDef = { type: "secret" };
const risky: FieldDef = { type: "line", danger: "commands" }, riskyBool: FieldDef = { type: "bool", danger: "commands" };
const reach: FieldDef = { type: "line", danger: "reach" }, reachBool: FieldDef = { type: "bool", danger: "reach" };
const encoded: FieldDef = { type: "text", base64: true, danger: "commands" };
const int = (min: number, max: number): FieldDef => ({ type: "int", min, max });
const choice = (...choices: string[]): FieldDef => ({ type: "choice", choices });
const all = (names: string[], def: FieldDef): Fields => Object.fromEntries(names.map((n) => [n, def]));

const NAMED: Fields = { name: line, description: line };
const LIMIT_FIELDS: Fields = { ...all(["limits_memory", "limits_memory_swap", "limits_memory_reservation", "limits_cpus", "limits_cpuset"], line), limits_memory_swappiness: int(0, 100), limits_cpu_shares: int(0, 262144) };
const marked = (fields: Fields): Fields => Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, { ...f, danger: "reach" }]));
const HEALTH_FIELDS = marked({ health_check_enabled: bool, health_check_interval: int(1, 86400), health_check_timeout: int(1, 86400), health_check_retries: int(1, 1000), health_check_start_period: int(0, 86400) });
const APPLICATION: Fields = {
  ...NAMED, ...LIMIT_FIELDS, ...HEALTH_FIELDS,
  ports_exposes: line,
  ...all(["git_repository", "git_branch", "git_commit_sha", "domains", "docker_registry_image_name", "docker_registry_image_tag", "base_directory", "publish_directory",
    "health_check_path", "health_check_port", "health_check_host", "dockerfile_location", "dockerfile_target_build", "docker_compose_location", "preview_url_template"], reach),
  redirect: choice("www", "non-www", "both"), watch_paths: { type: "text" },
  ...marked({ build_pack: choice("nixpacks", "railpack", "static", "dockerfile", "dockercompose"), docker_compose_domains: { type: "urls", url: "domain" }, connect_to_docker_network: bool,
    health_check_method: choice("GET", "HEAD", "POST", "OPTIONS"), health_check_scheme: choice("http", "https"), health_check_return_code: int(100, 599) }),
  ...all(["is_static", "is_spa", "is_auto_deploy_enabled", "is_force_https_enabled", "is_git_submodules_enabled", "is_git_lfs_enabled", "is_git_shallow_clone_enabled",
    "use_build_server", "disable_build_cache", "use_build_secrets", "is_gzip_enabled", "is_stripprefix_enabled", "is_consistent_container_name_enabled", "instant_deploy"], bool),
  max_restart_count: int(0, 1000), docker_images_to_keep: int(0, 100), stop_grace_period: int(1, 3600),
  ...all(["install_command", "build_command", "start_command", "pre_deployment_command", "pre_deployment_command_container", "post_deployment_command", "post_deployment_command_container",
    "docker_compose_custom_start_command", "docker_compose_custom_build_command", "custom_docker_run_options", "ports_mappings"], risky),
  ...all(["force_domain_override", "is_preview_deployments_enabled", "is_pr_deployments_public_enabled", "is_raw_compose_deployment_enabled", "is_container_label_escape_enabled"], riskyBool),
  custom_labels: encoded, dockerfile: encoded,
  ...all(["manual_webhook_secret_github", "manual_webhook_secret_gitlab", "manual_webhook_secret_bitbucket", "manual_webhook_secret_gitea"], secret),
};
const SERVICE: Fields = {
  ...NAMED, connect_to_docker_network: reachBool, instant_deploy: bool, urls: { type: "urls", url: "url", danger: "reach" }, force_domain_override: riskyBool, is_container_label_escape_enabled: riskyBool,
  docker_compose_raw: encoded,
};
const ENGINE_FIELDS: Record<string, Fields> = {
  postgresql: { postgres_db: line, postgres_user: line, postgres_password: secret, postgres_initdb_args: risky, postgres_host_auth_method: risky, postgres_conf: encoded },
  mysql: { mysql_database: line, mysql_user: line, mysql_password: secret, mysql_root_password: secret, mysql_conf: encoded },
  mariadb: { mariadb_database: line, mariadb_user: line, mariadb_password: secret, mariadb_root_password: secret, mariadb_conf: encoded },
  mongodb: { mongo_initdb_database: line, mongo_initdb_root_username: line, mongo_initdb_root_password: secret, mongo_conf: encoded },
  redis: { redis_password: secret, redis_conf: encoded },
  keydb: { keydb_password: secret, keydb_conf: encoded },
  dragonfly: { dragonfly_password: secret },
  clickhouse: { clickhouse_admin_user: line, clickhouse_admin_password: secret },
};
const DATABASE: Fields = { ...NAMED, ...LIMIT_FIELDS, image: reach, is_public: riskyBool, public_port: { type: "int", min: 1, max: 65535, danger: "commands" }, public_port_timeout: int(0, 86400), instant_deploy: bool };
const SERVER: Fields = {
  ...NAMED, ip: risky, port: { type: "int", min: 1, max: 65535, danger: "commands" }, user: risky, private_key_uuid: { type: "uuid", danger: "commands" }, is_build_server: bool, instant_validate: bool,
  proxy_type: choice("traefik", "caddy", "none"),
};
const SERVER_LIMITS: Fields = { concurrent_builds: int(1, 100), dynamic_timeout: int(1, 86400), deployment_queue_limit: int(1, 1000), connection_timeout: int(1, 300), wildcard_domain: line };

export const UPDATE_FIELDS: Record<"application" | "service" | "database" | "project" | "environment" | "server", Fields> = {
  application: APPLICATION, service: SERVICE,
  database: { ...DATABASE, ...HEALTH_FIELDS, ...Object.assign({}, ...Object.values(ENGINE_FIELDS)) as Fields },
  project: NAMED, environment: { ...NAMED, name: { type: "name" } }, server: { ...SERVER, ...SERVER_LIMITS },
};

/** Where a new resource goes. devd resolves these to names for the approval screen. */
const PLACEMENT: Fields = { project_uuid: id, server_uuid: id, environment: { type: "name" }, destination_uuid: id };
const PLACED = ["project_uuid", "server_uuid", "environment"];
export interface Creation { path: string; label: string; fields: Fields; required: string[] }
const git = ["git_repository", "git_branch", "build_pack", "ports_exposes"];
const { manual_webhook_secret_github: _1, manual_webhook_secret_gitlab: _2, manual_webhook_secret_bitbucket: _3, manual_webhook_secret_gitea: _4, ...NEW_APPLICATION } = APPLICATION;
export const CREATIONS: Record<string, Creation> = {
  "application/public": { path: "/applications/public", label: "application from a public repository", fields: { ...PLACEMENT, ...NEW_APPLICATION }, required: [...PLACED, ...git] },
  "application/github-app": { path: "/applications/private-github-app", label: "application from a private repository (GitHub app)", fields: { ...PLACEMENT, ...NEW_APPLICATION, github_app_uuid: id }, required: [...PLACED, ...git, "github_app_uuid"] },
  "application/deploy-key": { path: "/applications/private-deploy-key", label: "application from a private repository (deploy key)", fields: { ...PLACEMENT, ...NEW_APPLICATION, private_key_uuid: id }, required: [...PLACED, ...git, "private_key_uuid"] },
  "application/dockerfile": { path: "/applications/dockerfile", label: "application from a Dockerfile", fields: { ...PLACEMENT, ...NEW_APPLICATION }, required: [...PLACED, "dockerfile"] },
  "application/docker-image": { path: "/applications/dockerimage", label: "application from a Docker image", fields: { ...PLACEMENT, ...NEW_APPLICATION }, required: [...PLACED, "docker_registry_image_name", "ports_exposes"] },
  service: { path: "/services", label: "service", fields: { ...PLACEMENT, ...SERVICE, type: { type: "name", danger: "reach" } }, required: PLACED },
  ...Object.fromEntries(Object.entries(ENGINE_FIELDS).map(([engine, fields]) =>
    [`database/${engine}`, { path: `/databases/${engine}`, label: `${engine} database`, fields: { ...PLACEMENT, ...DATABASE, ...fields }, required: PLACED }])),
  project: { path: "/projects", label: "project", fields: NAMED, required: ["name"] },
  environment: { path: "", label: "environment", fields: { project_uuid: id, name: { type: "name" } }, required: ["project_uuid", "name"] },
  server: { path: "/servers", label: "server", fields: SERVER, required: ["name", "ip", "private_key_uuid"] },
};
/** `type` decides which fields fit; Coolify checks the combination. */
export const STORAGE_FIELDS: Fields = {
  // A volume's name with a slash would be a folder of the host.
  type: choice("persistent", "file"), resource_uuid: id, name: { type: "name" }, mount_path: risky, fs_path: risky, is_directory: bool, content: { type: "text", danger: "commands" }, is_preview_suffix_enabled: bool,
};

/** Where else a schedule saves (S3) is not among them: devd could not show the owner whose storage it is. */
export const BACKUP_FIELDS: Fields = {
  frequency: { type: "cron" }, enabled: bool, database_backup_retention_amount_locally: int(0, 1000), database_backup_retention_days_locally: int(0, 3650),
  database_backup_retention_max_storage_locally: int(0, 10_000), timeout: int(60, 36_000), missing_backup_notification_days: int(0, 365),
};
/** Only for a new schedule: taking a database out of one would let Coolify delete its copies bit by bit. */
export const NEW_BACKUP_FIELDS: Fields = { ...BACKUP_FIELDS, databases_to_backup: { type: "databases" }, dump_all: bool };

/** Read only after the owner approved it for this resource. */
export const CREDENTIAL_FIELDS = ["postgres_user", "postgres_password", "mysql_user", "mysql_password", "mysql_root_password", "mariadb_user", "mariadb_password", "mariadb_root_password",
  "mongo_initdb_root_username", "mongo_initdb_root_password", "redis_username", "redis_password", "keydb_password", "dragonfly_password", "clickhouse_admin_user", "clickhouse_admin_password", "internal_db_url", "external_db_url"];
/** Texts that can hold a secret, so ordinary reading leaves them out. */
export const CONFIG_FIELDS = ["description", "install_command", "build_command", "start_command", "pre_deployment_command", "post_deployment_command", "custom_docker_run_options", "custom_labels",
  "dockerfile", "docker_compose_raw", "docker_compose_custom_start_command", "docker_compose_custom_build_command", "custom_nginx_configuration", "health_check_command",
  "postgres_conf", "postgres_initdb_args", "mysql_conf", "mariadb_conf", "mongo_conf", "redis_conf", "keydb_conf"];

export const UUID = /^[A-Za-z0-9-]{1,64}$/;
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,254}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
// The reason a value is one line: nothing in it may look like devd's own text on the approval screen.
const LINE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{0,2000}$/u;
const TEXT = /^(?:[\n\t]|[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}])*$/u;
const SECRET = /^[^\p{Cc}]{1,4096}$/u;
/** The owner has to read it before approving. */
const TEXT_LINES = 600, TEXT_CHARS = 40_000;

export const invalid = (message: string): CoolifyError => new CoolifyError("coolify_request_invalid", "configuration", message);

export const EVERY_MINUTE = "* * * * *";
/** Coolify's own words for a frequency. */
const CRON_NAMES: Record<string, string> = {
  every_minute: EVERY_MINUTE, hourly: "0 * * * *", daily: "0 0 * * *", weekly: "0 0 * * 0", monthly: "0 0 1 * *", yearly: "0 0 1 1 *",
};
export const namedCron = (v: string): string => { const name = v.replace(/^@/, ""); return Object.hasOwn(CRON_NAMES, name) ? CRON_NAMES[name]! : v; };
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

/** The expression with five numeric fields, or undefined. Coolify checks it too, but only after the owner's approval. */
export function checkCron(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cron = namedCron(value), parts = cron.split(" ");
  const ok = parts.length === 5 && parts.every((part, i) => part.split(",").every((x) => {
    const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(x), [min, max] = RANGES[i]!;
    if (!m) return false;
    const from = m[1] === undefined ? min : Number(m[1]), to = m[2] === undefined ? from : Number(m[2]);
    return from >= min && to <= max && from <= to && (m[3] === undefined || Number(m[3]) > 0);
  }));
  return ok ? cron : undefined;
}

/** The checked value. Errors name the field, never the value. */
export function checkField(name: string, def: FieldDef, value: unknown): unknown {
  const bad = (what: string) => invalid(`${name}: ${what}`);
  switch (def.type) {
    case "bool": if (typeof value !== "boolean") throw bad("must be true or false"); return value;
    case "int": if (!Number.isInteger(value) || (value as number) < def.min! || (value as number) > def.max!) throw bad(`must be a whole number from ${def.min} to ${def.max}`); return value;
    case "choice": if (!def.choices!.includes(value as string)) throw bad(`must be one of ${def.choices!.join(", ")}`); return value;
    case "uuid": if (typeof value !== "string" || !UUID.test(value)) throw bad("must be a uuid"); return value;
    case "name": if (typeof value !== "string" || !NAME.test(value)) throw bad("must be a short name of letters, digits, spaces, dots, dashes and underscores"); return value;
    case "secret": if (typeof value !== "string" || !SECRET.test(value)) throw bad("must be 1 to 4096 characters on one line"); return value;
    case "line":
      if (typeof value !== "string" || !LINE.test(value)) throw bad("must be one line of plain text, at most 2000 characters; empty clears it");
      if (name === "git_repository" && /:\/\/[^\s/]*@|^[^\s/@]+:[^\s@]*@/.test(value)) throw bad("must not contain a login");
      return value;
    case "text": {
      const text = typeof value === "string" ? value.replace(/\r\n/g, "\n") : value;
      if (typeof text !== "string" || !TEXT.test(text)) throw bad("must be plain text without control or invisible characters");
      if (text.length > TEXT_CHARS || text.split("\n").length > TEXT_LINES) throw bad(`is too long for the owner to check (at most ${TEXT_LINES} lines and ${TEXT_CHARS} characters)`);
      return text;
    }
    case "cron": {
      const cron = checkCron(value);
      if (!cron) throw bad("must be a cron expression of five fields with numbers, such as \"5 2 * * *\", or hourly, daily, weekly, monthly, yearly");
      return cron;
    }
    case "databases": if (typeof value !== "string" || !/^[\w.-]{1,63}(?:,[\w.-]{1,63}){0,49}$/.test(value)) throw bad("must be names of databases separated by commas, without spaces"); return value;
    case "urls":
      if (!Array.isArray(value) || !value.length || value.length > 50) throw bad("must be a list of {name, url}");
      return value.map((v) => {
        if (!isRow(v) || Object.keys(v).some((k) => k !== "name" && k !== "url") || typeof v.name !== "string" || !NAME.test(v.name) || typeof v.url !== "string" || !LINE.test(v.url)) throw bad("must be a list of {name, url}");
        return { name: v.name, [def.url!]: v.url };
      });
  }
}
export function checkFields(input: unknown, defs: Fields, what: string): Row {
  if (!isRow(input) || !Object.keys(input).length) throw invalid(`fields: name at least one setting of the ${what}`);
  return Object.fromEntries(Object.entries(input).map(([name, value]) => {
    if (!Object.hasOwn(defs, name)) throw invalid(`fields: ${/^[A-Za-z0-9_]{1,64}$/.test(name) ? name : "a name"} is not a setting of the ${what} that can be changed here. Known: ${Object.keys(defs).join(", ")}`);
    return [name, checkField(name, defs[name]!, value)];
  }));
}

const LOOKALIKE_LETTERS = "[авекмнорстухѕіјӏԁԛԝһүαβεικνορτυχζημ]";
/** A word that passes for a Latin one: letters of two alphabets, only look-alikes of another one, or Latin variants
 *  such as full-width. Accents (Czech and others) are plain Latin and do not count. */
function deceptive(value: string): boolean {
  return (value.match(/[\p{L}\p{M}\p{Nl}]+/gu) ?? []).some((word) =>
    /[\p{L}--[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]]/v.test(word) && /\p{Script=Latin}/u.test(word)
    || new RegExp(`^${LOOKALIKE_LETTERS}+$`, "iu").test(word)
    || /[ıɐ-ʯᴀ-ᶿ]/u.test(word) || [...word].some((ch) => /[A-Za-z]/.test(ch.normalize("NFKC")) && !/[A-Za-z]/.test(ch)));
}
/** Text that is not devd's own, on the approval screen: always in quotes, with everything visible that a screen would
 *  hide or merge (line breaks, tabs, repeated or unusual spaces, invisible and direction-changing characters). */
export function quoted(value: string): string {
  const warning = deceptive(value) ? " (careful: it has letters of another alphabet that look like Latin ones)" : "";
  return JSON.stringify(value)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}·]|(?! )\p{Zs}/gu, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`)
    .replace(/(?<=^") +| {2,}| +(?="$)/g, (spaces) => "·".repeat(spaces.length)) + warning;
}
/** Names of variables that make a build, a shell, an interpreter or a loader execute something. Their values are shown
 *  and stored, so a name that commonly holds a credential (GIT_TOKEN, DOCKER_PASSWORD, LD_SDK_KEY) must not match. */
const EXECUTES = new RegExp(`^(?:${[
  "(?:NIXPACKS|RAILPACK|BASH_FUNC)_.*", "(?:.*_)?(?:COMMAND|CMD)", "PATH|ENV|BASH_ENV|SHELL|SHELLOPTS|BASHOPTS|IFS|PS4|ZDOTDIR|EDITOR|VISUAL|PAGER|BROWSER",
  "LD_(?:PRELOAD|LIBRARY_PATH|AUDIT)|DYLD_.*|GCONV_PATH|OPENSSL_(?:CONF|MODULES|ENGINES)", "GIT_(?:SSH|SSH_VARIANT|EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|ASKPASS|EXEC_PATH|TEMPLATE_DIR|CONFIG.*)|SSH_ASKPASS",
  "(?:NODE|BUN|JAVA_TOOL|_JAVA|JDK_JAVA|ELIXIR_ERL)_OPTIONS|NODE_PATH", "PYTHON(?:STARTUP|PATH|HOME|USERBASE|WARNINGS|BREAKPOINT|EXECUTABLE|PLATLIBDIR)", "PERL5(?:OPT|LIB|DB)|PERLLIB",
  "RUBY(?:OPT|LIB|SHELL)|BUNDLE_GEMFILE|GEM_(?:HOME|PATH)", "(?:JAVA|MAVEN|GRADLE|SBT|CATALINA|JRE|JVM)_(?:OPTS|ARGS)|CLASSPATH", "PHPRC|PHP_INI_SCAN_DIR", "DOTNET_(?:STARTUP_HOOKS|ADDITIONAL_DEPS)|(?:COR|CORECLR)_.*PROFILER.*",
  "ERL_.*FLAGS|GOFLAGS|GOTOOLCHAIN|RUSTFLAGS|RUSTC|RUSTC_.*WRAPPER|CARGO_.*(?:RUNNER|LINKER|RUSTC|WRAPPER)|MAKEFLAGS|MAKEFILES|CC|CXX", "LUA_(?:INIT|PATH|CPATH).*|R_(?:PROFILE|ENVIRON)(?:_USER)?",
  "NPM_CONFIG_(?:SCRIPT_SHELL|SHELL|GIT|USERCONFIG|GLOBALCONFIG|PREFIX|NODE_OPTIONS|IGNORE_SCRIPTS)", "COMPOSE_FILE|DOCKER_HOST",
].join("|")})$`, "i");
export const executes = (key: string): boolean => EXECUTES.test(key);
/** Where packages come from and whom downloads trust. An index address often holds a login, so the value stays hidden. */
const ORIGIN = /^(?:NPM_CONFIG_REGISTRY|PIP_(?:EXTRA_)?INDEX_URL|UV_INDEX_URL|UV_DEFAULT_INDEX|YARN_RC_FILENAME|YARN_REGISTRY|NODE_EXTRA_CA_CERTS)$/i;
export const setsOrigin = (key: string): boolean => ORIGIN.test(key);
/** What a setting becomes, in full, as lines of the approval screen. */
export function describeField(name: string, def: FieldDef, value: unknown, before?: unknown): string[] {
  const risk = def.danger ? RISK[def.danger] : "";
  if (def.type === "secret") return [`${risk}Set ${name} to a new secret value (not shown).`];
  if (def.type === "text") {
    const lines = (value as string).split("\n");
    if (value === "") return [`${risk}Clear ${name}.`];
    return [`${risk}Replace ${name} with this text (${lines.length} ${lines.length === 1 ? "line" : "lines"}; repeated spaces are shown as dots):`, ...lines.map((l, i) => `${name}, line ${i + 1}: ${quoted(l)}`)];
  }
  const show = (v: unknown): string => typeof v === "boolean" ? (v ? "on" : "off") : typeof v === "number" ? String(v)
    : Array.isArray(v) ? v.map((x: Row) => `${quoted(String(x.name))} at ${quoted(String(x.url ?? x.domain))}`).join(", ") : quoted(String(v));
  const was = before === undefined ? "" : empty(before) ? " (now not set)" : typeof before === "object" ? "" : ` (now ${show(typeof before === "string" ? safeText(before) : before)})`;
  return [value === "" ? `${risk}Clear ${name}${was}.` : `${risk}Set ${name} to ${show(value)}${was}.`];
}
/** The value as Coolify wants it. */
export const encodeField = (def: FieldDef, value: unknown): unknown => def.base64 && value !== "" ? Buffer.from(value as string).toString("base64") : value === "" ? null : value;
