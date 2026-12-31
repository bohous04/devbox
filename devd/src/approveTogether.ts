// One approval of several changes. The phone signs, with the key behind Face ID, the list of what was on its screen: each
// request's number, action, project and the digest of all its parameters (plan, commit, proof, checks). devd compares that with
// what it has now, so whatever was added, changed or decided since is not approved. Each request then runs and ends on its own.
import { createHash } from "node:crypto";
import { isCoolifyOp } from "./coolifyRequests";
import type { OpRow } from "./operationStore";
import { isOrcaSession } from "./orcaGate";

export interface TogetherItem { id: number; op: string; session: string; digest: string }
/** `alone`: it needs an approval of its own. `same_application`: another request of the list changes the same application. */
export type NotApproved = "unknown" | "changed" | "decided" | "alone" | "same_application";
const MAX = 20;
export const paramsDigest = (params: string): string => createHash("sha256").update(params).digest("hex");

/** Undefined for anything but a plain list: an unknown field could be something the phone meant and devd would not do. */
export function parseItems(body: Record<string, unknown>): TogetherItem[] | undefined {
  const { items, ...rest } = body;
  if (Object.keys(rest).length || !Array.isArray(items) || !items.length || items.length > MAX) return undefined;
  const ok = items.every((x) => x && typeof x === "object" && Object.keys(x).sort().join() === "digest,id,op,session" && Number.isSafeInteger(x.id) && x.id > 0
    && typeof x.op === "string" && typeof x.session === "string" && typeof x.digest === "string" && /^[a-f0-9]{64}$/.test(x.digest));
  return ok && new Set(items.map((x) => x.id)).size === items.length ? items as TogetherItem[] : undefined;
}

/** What cannot be put back, and secrets given to an agent, are read one by one. */
export function togetherAllowed(row: Pick<OpRow, "op" | "session_id" | "params">): boolean {
  return isOrcaSession(row.session_id) && (row.op === "deploy" || isCoolifyOp(row.op) && row.op !== "coolify-secrets" && !(JSON.parse(row.params) as { irreversible?: string }).irreversible);
}

/** Sorts the list into what is approved and what is not, each with its reason. Changes nothing. */
export function compare(items: TogetherItem[], get: (id: number) => OpRow | undefined): { item: TogetherItem; row?: OpRow; no?: NotApproved }[] {
  const places = new Set<string>();
  return items.map((item) => {
    const row = get(item.id);
    if (!row) return { item, no: "unknown" };
    if (row.op !== item.op || row.session_id !== item.session || paramsDigest(row.params) !== item.digest) return { item, row, no: "changed" };
    if (row.status !== "pending") return { item, row, no: "decided" };
    if (!togetherAllowed(row)) return { item, row, no: "alone" };
    const p = JSON.parse(row.params) as Record<string, string>, resource = p.application ?? p.resource, place = resource && `${p.instance}/${resource}`;
    // The second one was prepared for the application as it is before the first one.
    if (place && places.has(place)) return { item, row, no: "same_application" };
    if (place) places.add(place);
    return { item, row };
  });
}
