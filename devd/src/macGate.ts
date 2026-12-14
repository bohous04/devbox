import type { SessionRow } from "./db";

export const MAC_UNAVAILABLE = "not available for Mac sessions";

type HostRow = Pick<SessionRow, "host">;

export function isMacSession(s: HostRow | null | undefined): boolean {
  return s?.host === "mac";
}

/** The refusal text for a container-only action on a Mac row, or null when the row may take it. */
export function macRefusal(s: HostRow | null | undefined, what: string): string | null {
  return isMacSession(s) ? `${what} is ${MAC_UNAVAILABLE}` : null;
}

export class MacSessionError extends Error {
  readonly code = "mac-session";
  constructor(what: string) {
    super(`${what} is ${MAC_UNAVAILABLE}`);
    this.name = "MacSessionError";
  }
}

export function assertNotMac(s: HostRow | null | undefined, what: string): void {
  if (isMacSession(s)) throw new MacSessionError(what);
}

/** Loops that talk to docker must skip Mac rows: they have no container. */
export function vpsOnly<T extends HostRow>(rows: T[]): T[] {
  return rows.filter((r) => !isMacSession(r));
}
