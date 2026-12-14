export type Runner = (cmd: string[], o?: { cwd?: string; env?: Record<string, string> }) => Promise<{ code: number; stdout: string; stderr: string }>;

export const realRunner: Runner = async (cmd, o) => {
  const p = Bun.spawn(cmd, {
    cwd: o?.cwd,
    env: { ...process.env, ...o?.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
};

export class MacHostError extends Error {
  constructor(public status: number, public code: string, message: string, public files?: string[]) {
    super(message);
  }
}
