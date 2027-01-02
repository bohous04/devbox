// Scheduled database backups of Coolify in words and in comparison; the requests themselves are in coolifyRequests.ts.
// What the owner approves here is in Czech, their language: they have to understand it on the phone, and the Hub app
// shows these lines as they come.
import { checkCron, EVERY_MINUTE, namedCron, quoted, type Row } from "./coolifyCatalog";

const DAYS = ["každou neděli", "každé pondělí", "každé úterý", "každou středu", "každý čtvrtek", "každý pátek", "každou sobotu", "každou neděli"];
/** Only what can be said without doubt; anything else is shown as it is. */
export function czechTime(value: unknown): string {
  const cron = typeof value === "string" ? namedCron(value) : "", [minute = "", hour = "", day = "", month = "", weekday = ""] = cron.split(" ");
  const other = `podle cronu ${quoted(String(value))}`, number = (v: string) => /^\d{1,2}$/.test(v);
  if (checkCron(cron) === undefined || month !== "*") return other;
  if (cron === EVERY_MINUTE) return "každou minutu";
  if (!number(minute)) return other;
  if (`${hour} ${day} ${weekday}` === "* * *") return Number(minute) ? `každou hodinu v ${Number(minute)}. minutě` : "každou celou hodinu";
  if (!number(hour)) return other;
  const h = Number(hour), at = `${[2, 3, 4, 12, 13, 14, 20, 21, 22, 23].includes(h) ? "ve" : "v"} ${h}:${minute.padStart(2, "0")}`;
  if (day === "*" && weekday === "*") return `každý den ${at}`;
  if (day === "*" && number(weekday)) return `${DAYS[Number(weekday)]} ${at}`;
  return number(day) && weekday === "*" ? `každý měsíc ${Number(day)}. den ${at}` : other;
}

export const AMOUNT = "database_backup_retention_amount_locally", DAYS_KEPT = "database_backup_retention_days_locally", STORAGE = "database_backup_retention_max_storage_locally";
export const RETENTION = [AMOUNT, DAYS_KEPT, STORAGE];
export const ofDatabases = (n: number): string => `${n} ${n === 1 ? "databáze" : "databází"}`;
export const days = (n: unknown): string => `${n} ${n === 1 ? "den" : (n as number) < 5 ? "dny" : "dní"}`;
/** Whether copies stay on the server at all. With this set, Coolify deletes each one as soon as it is in S3, whatever the local limits say. */
export const keepsLocally = (row: Row): boolean => !(row.save_s3 === true && row.disable_local_backup === true);
/** In Coolify 0 means no limit. */
function limits(values: unknown[]): string {
  const [amount, age, storage] = values;
  if (values.some((v) => typeof v !== "number")) return "kolik kopií nechá, Coolify neuvedlo";
  const parts = [
    ...amount ? [amount === 1 ? "nechá jen poslední kopii" : `nechá ${amount} ${(amount as number) < 5 ? "poslední kopie" : "posledních kopií"}`] : [],
    ...age ? [`smaže kopie starší než ${days(age)}`] : [], ...storage ? [`smaže starší kopie, když jsou dohromady větší než ${storage} GB`] : [],
  ];
  return parts.join(", ") || "žádné kopie nemaže";
}
/** Coolify has separate limits for the server and for S3. */
export function copies(row: Row): string {
  const here = limits(RETENTION.map((f) => row[f]));
  if (row.save_s3 !== true) return here;
  const s3 = `v S3 ${limits(RETENTION.map((f) => row[f.replace(/_locally$/, "_s3")]))}`;
  return keepsLocally(row) ? `na serveru ${here}, ${s3}` : s3;
}
/** Whether copies kept until now can be deleted. An unknown limit counts as none. */
export const tighter = (before: Row, after: Row): boolean => keepsLocally(after) && RETENTION.some((f) => (Number(after[f]) || Infinity) < (Number(before[f]) || Infinity));
export const contents = (row: Row): string => row.dump_all === true ? "všechny databáze v ní"
  : typeof row.databases_to_backup !== "string" || !row.databases_to_backup ? "to, co má Coolify jako výchozí"
  : row.databases_to_backup.includes(",") ? `databáze ${quoted(row.databases_to_backup)}, počet a stáří kopií platí pro každou zvlášť` : `databázi ${quoted(row.databases_to_backup)}`;
export const place = (row: Row): string => row.save_s3 !== true ? "Ukládá na server."
  : keepsLocally(row) ? "Ukládá na server a do úložiště S3, které má nastavené." : "Ukládá jen do úložiště S3, které má nastavené.";

/** What makes two schedules different; not when they ran. */
export const SETTINGS = ["enabled", "frequency", "databases_to_backup", "dump_all", "save_s3", "disable_local_backup", "s3_storage_uuid", ...RETENTION,
  "database_backup_retention_amount_s3", "database_backup_retention_days_s3", "database_backup_retention_max_storage_s3", "timeout", "missing_backup_notification_days"];
/** Whether the schedule has every one of the wanted settings. */
export const sameSchedule = (row: Row, wanted: Row): boolean => Object.entries(wanted).every(([k, v]) => k === "frequency" ? typeof row[k] === "string" && namedCron(row[k]) === v : (row[k] ?? null) === v);
