import { ApiError, type OpenResult, type SessionRuntime, type SwitchAgentResponse } from "./api";

// Agent switch returns failure as HTTP 200 too (same as switch-account) —
// ConfirmButton reports an error only via throw, so the response is translated into a sentence.
// null = full success, throw nothing. Partial success (some panes stayed on the
// old profile) is reported too — silence would look like "everything switched".
export function agentSwitchError(r: SwitchAgentResponse, label: string): string | null {
  const stragglers = r.panes.filter((p) => p.outcome !== "restarted");
  const detail = stragglers.map((p) => `${p.target} (${p.outcome})`).join(", ");
  switch (r.status) {
    case "unchanged": return null;
    case "no-agent": return "No running agent found in the session — nothing switched.";
    case "failed": return `Couldn't switch any panel onto ${label}${detail ? `: ${detail}` : " — check the container"}.`;
    case "switched": return detail ? `Switched to ${label}, but some panes stayed behind: ${detail}.` : null;
  }
}

/** What opening a session tells the user. A chat session opens on its thread, which is its status; only a pull
 *  conflict needs saying (devd sends the agent the conflict as the first message). */
export function openedNotice(pull: OpenResult["pull"], runtime: SessionRuntime): string | null {
  const conflict = pull?.status === "conflict";
  if (runtime === "chat") return conflict ? "The agent is resolving a pull conflict." : null;
  return conflict ? "Session started. The agent is resolving a pull conflict." : "Session is ready.";
}

/** A refused end of a Mac session: devd answers 409 code "uncommitted" with the files the worktree would lose. Null for
 *  any other failure, which the caller shows as it is. */
export function endFailure(e: unknown): { uncommitted: string[] } | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  const body = e.body as { code?: unknown; files?: unknown } | null;
  if (body?.code !== "uncommitted" || !Array.isArray(body.files) || !body.files.every((f) => typeof f === "string")) return null;
  return { uncommitted: body.files };
}
