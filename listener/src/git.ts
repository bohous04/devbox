export type Runner = (cmd: string[], o?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; stdin?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

export const realRunner: Runner = async (cmd, o) => {
  const p = Bun.spawn(cmd, {
    cwd: o?.cwd,
    env: { ...process.env, ...o?.env },
    stdin: o?.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
    stdout: "pipe",
    stderr: "pipe",
    timeout: o?.timeoutMs,
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  // A killed process has no stderr of its own explaining why; say it, so the refusal names the cause.
  const timedOut = o?.timeoutMs !== undefined && p.killed;
  return { code, stdout, stderr: timedOut ? `${stderr}timed out after ${o!.timeoutMs! / 1000} s` : stderr };
};

export class MacHostError extends Error {
  /** A switch-account error: the account the session's session.json records when the error is answered. */
  accountId?: string;
  constructor(public status: number, public code: string, message: string, public files?: string[]) {
    super(message);
  }
}
