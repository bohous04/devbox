// Source address allowlist for human decisions in SSH approvals (see api.ts,
// `approvalGate`). Pure functions with no dependency on Hono/Bun — testable with a table of
// addresses without a real server (see network.test.ts). The source address itself is
// determined elsewhere (index.ts, via `hono/bun`'s getConnInfo) and arrives here as a string.

type Family = 4 | 6;

interface Address { family: Family; value: bigint; }
interface Cidr { family: Family; base: bigint; prefix: number; }

/** Loopback (both families) + the Tailscale CGNAT range (IPv4), which the whole
 *  tailnet falls into (see docs/mac.md — network facts verified on a live host), + the IPv6
 *  tailnet range `fd7a:115c:a1e0::/48` (Tailscale ULA). Today's Mac/iOS configuration
 *  sends the tailnet address as a literal IPv4 (`100.x.x.x`), so the IPv6 branch
 *  never actually runs — it is here preventively: a MagicDNS/`*.ts.net` name also returns an AAAA
 *  record and iOS strongly prefers IPv6, so switching to a name instead of an IPv4 literal
 *  would end in an unexplained 403 without this.
 *
 *  The dashboard and iOS app may add more addresses via `DEVD_APPROVAL_ALLOW` (escape
 *  hatch for cloudflared, see isApprovalAllowed below) — that list does NOT BELONG here, so
 *  this default base can be tested on its own. */
export const DEFAULT_APPROVAL_CIDRS: readonly string[] = [
  "127.0.0.0/8", "::1/128", "100.64.0.0/10", "fd7a:115c:a1e0::/48",
];

function parseIpv4(addr: string): bigint | null {
  const parts = addr.split(".");
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const p of parts) {
    // No leading-zero forms ("010") — different parsers interpret those as octal
    // and we do not want two readings of the same address.
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

// Expands the abbreviated `::` form to 8 groups (fills zeros after/before it). `null` when
// the input does not have a valid number of groups or contains more than one `::`.
function expandIpv6Groups(addr: string): string[] | null {
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 2) {
    const [h, t] = halves;
    const head = h === "" ? [] : h.split(":");
    const tail = t === "" ? [] : t.split(":");
    const missing = 8 - (head.length + tail.length);
    if (missing < 0) return null;
    return [...head, ...Array(missing).fill("0"), ...tail];
  }
  const groups = addr.split(":");
  return groups.length === 8 ? groups : null;
}

function parseIpv6(raw: string): bigint | null {
  let addr = raw;
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx); // the zone (fe80::1%eth0) does not interest us

  if (addr.includes(".")) {
    // IPv4-mapped/embedded form (`::ffff:127.0.0.1`) — the last group is a dotted address.
    const lastColon = addr.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4 = parseIpv4(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hex = v4.toString(16).padStart(8, "0");
    addr = `${addr.slice(0, lastColon + 1)}${hex.slice(0, 4)}:${hex.slice(4)}`;
  }

  const groups = expandIpv6Groups(addr);
  if (!groups) return null;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

const MAPPED_PREFIX = 0xffffn; // the upper 96 bits of `::ffff:0:0/96` have the value 0xffff

/** IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is unwrapped to plain IPv4 — a live smoke test
 *  through a real `Bun.serve` showed that Bun reports loopback as "127.0.0.1"/"::1"
 *  without mapping, but the spec explicitly wants the mapped form covered (another runtime/proxy
 *  in front of devd could send it) and without unwrapping the IPv4 CIDRs (127.0.0.0/8,
 *  100.64.0.0/10) would never catch a mapped address. */
function normalizeAddress(raw: string): Address | null {
  const addr = raw.trim().replace(/^\[|\]$/g, "");
  if (!addr) return null;
  const v4 = parseIpv4(addr);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = parseIpv6(addr);
  if (v6 === null) return null;
  if (v6 >> 32n === MAPPED_PREFIX) return { family: 4, value: v6 & 0xffffffffn };
  return { family: 6, value: v6 };
}

/** Parses a CIDR (`100.64.0.0/10`) or a single address (without a slash — taken
 *  as /32 or /128 respectively). `null` = invalid input; the caller (isAddressInCidr) should
 *  drop it silently, not crash — `DEVD_APPROVAL_ALLOW` is a manual env variable and
 *  a typo in it must not bring down devd. */
export function parseCidr(input: string): Cidr | null {
  const s = input.trim();
  if (!s) return null;
  const slash = s.indexOf("/");
  const addrPart = slash === -1 ? s : s.slice(0, slash);
  const norm = normalizeAddress(addrPart);
  if (!norm) return null;
  const maxBits = norm.family === 4 ? 32 : 128;
  if (slash === -1) return { family: norm.family, base: norm.value, prefix: maxBits };
  const prefixPart = s.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixPart)) return null;
  const prefix = Number(prefixPart);
  if (prefix > maxBits) return null;
  return { family: norm.family, base: norm.value, prefix };
}

/** Is `addr` inside `cidr`? Invalid address, invalid CIDR or mixed families (IPv4
 *  address against an IPv6 CIDR) → false, never throw — so isApprovalAllowed can
 *  run through the whole list without a try/catch around each entry. */
export function isAddressInCidr(addr: string, cidr: string): boolean {
  const a = normalizeAddress(addr);
  const c = parseCidr(cidr);
  if (!a || !c || a.family !== c.family) return false;
  const bits = c.family === 4 ? 32 : 128;
  const shift = BigInt(bits - c.prefix);
  const mask = shift === 0n ? (1n << BigInt(bits)) - 1n : ((1n << BigInt(c.prefix)) - 1n) << shift;
  return (a.value & mask) === (c.base & mask);
}

/** Allowlist for the decision and cross-session SSH-approval routes (approve/deny,
 *  DELETE grants, GET lists — see the comment at `approvalGate` in api.ts). Loopback
 *  and tailnet are always in the allowlist; `extra` is the content of `DEVD_APPROVAL_ALLOW` (escape
 *  hatch for the dashboard's cloudflared tunnel, see docs/mac.md — its source
 *  address could not be verified on a live host in advance).
 *
 *  Empty/missing/unrecognizable address → false (fail-closed). The caller
 *  (`approvalGate`) answers false with 403 and writes to the log either this address or
 *  that it was determined as "unknown" — from the allowlist's point of view it is the same denial, but
 *  the log should say which case it was, so a configuration error (`DEVD_HOST`,
 *  missing `getConnInfo`) can be told apart from an outside attack. */
export function isApprovalAllowed(addr: string | undefined | null, extra: readonly string[] = []): boolean {
  if (!addr) return false;
  const cidrs = [...DEFAULT_APPROVAL_CIDRS, ...extra];
  return cidrs.some((cidr) => isAddressInCidr(addr, cidr));
}

/** From a device on the tailnet: neither this host itself nor a tunnel or a container let in by an exception. */
export const isTailnet = (addr: string | undefined | null): boolean => !!addr && DEFAULT_APPROVAL_CIDRS.some((c) => !c.startsWith("127.") && c !== "::1/128" && isAddressInCidr(addr, c));

/** Threshold for `isWideCidr` below: a prefix SMALLER than this (= a wider address range) is
 *  "suspiciously large". `/8` for IPv4 is 16M addresses — more than a single tunnel/endpoint
 *  should ever cover. `/32` for IPv6 sounds strict (128-bit space), but it is
 *  deliberately at the same level as IPv4 `/8`: a typical allocation of a whole ISP, not
 *  of one machine — anything wider in `DEVD_APPROVAL_ALLOW` is almost certainly not
 *  what the operator meant when pasting a single address from the log. */
const WIDE_THRESHOLD: Record<Family, number> = { 4: 8, 6: 32 };

/** Is `cidr` wider than `WIDE_THRESHOLD` for its family? Invalid input → false —
 *  `isAddressInCidr`/`isApprovalAllowed` already drop it silently themselves; this function
 *  only judges the width of a valid range. It is not used for rejection — only for a loud
 *  warning at startup (see index.ts): an operator who means `DEVD_APPROVAL_ALLOW`
 *  seriously (e.g. `0.0.0.0/0` in an emergency) must still be able to set it. */
export function isWideCidr(cidr: string): boolean {
  const c = parseCidr(cidr);
  return c !== null && c.prefix < WIDE_THRESHOLD[c.family];
}

export type MacAddresses = { ok: true; addrs: string[] } | { ok: false; reason: string };

/** The Mac's own tailnet addresses: the host of DEVD_LISTENER_URL when it is an IP literal, plus DEVD_MAC_ADDRS
 *  (comma-separated single IPs, e.g. the Mac's tailnet IPv6). An agent in a Mac session calls devd from these,
 *  so a Mac session's requests must never be approvable from them (see `macSelfApproval` in api.ts). Not ok =
 *  the guard cannot tell the Mac apart, and refuses those approvals with the reason (fail closed). */
export function macAddresses(listenerUrl: string | undefined, extra: string | undefined): MacAddresses {
  if (!listenerUrl) return { ok: false, reason: "Mac sessions are not configured: DEVD_LISTENER_URL is not set" };
  let host: string;
  try { host = new URL(listenerUrl).hostname.replace(/^\[|\]$/g, ""); }
  catch { return { ok: false, reason: `DEVD_LISTENER_URL is not a URL: ${listenerUrl}` }; }
  // A range would also cover the phone, whose approvals must keep working; only single addresses name the Mac.
  const isSingleIp = (s: string) => !s.includes("/") && parseCidr(s) !== null;
  const listed = (extra ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = listed.find((s) => !isSingleIp(s));
  if (bad !== undefined) return { ok: false, reason: `DEVD_MAC_ADDRS has an entry that is not an IP address: ${bad}` };
  const addrs = [...new Set([...(isSingleIp(host) ? [host] : []), ...listed])];
  if (addrs.length === 0) {
    return { ok: false, reason: "the Mac's own address is unknown: DEVD_LISTENER_URL names a host, not an IP; list the Mac's tailnet addresses in DEVD_MAC_ADDRS" };
  }
  return { ok: true, addrs };
}

/** Is `addr` one of the Mac's own addresses? Compared after normalisation, so the IPv4-mapped form
 *  (`::ffff:a.b.c.d`) and an expanded IPv6 match too. A missing address is never the Mac. */
export function isMacAddress(addr: string | undefined | null, addrs: readonly string[]): boolean {
  return !!addr && addrs.some((a) => isAddressInCidr(addr, a));
}
