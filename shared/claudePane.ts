// What Claude Code shows in its tmux pane, read from captured pane text: the resume dialog, the exit dialog and the
// exit banner. Pure text readers, shared by devd's nightly upkeep and account switch (ccUpkeep.ts) and the Mac
// listener's account switch (listener/src/macSwitch.ts).

// cc 2.1.234 added an interactive prompt after `--continue` on a large session ("This session
// is X old and Y tokens… 1. Resume from summary / 2. Resume full session as-is /
// 3. Don't ask me again"). Previously `--continue` attached to the conversation directly, so
// "claude is running in the pane's subtree" was enough proof of success — and that condition
// is also met by a cc stuck on the dialog. Live on 18 Aug 2026: the job reported restarted:1 for six
// panes that then hung for 16.7 h on an unanswered prompt, and it was not visible anywhere.
//
// The answer is "Resume full session as-is" — exactly what `--continue` did before.
// The job restarts to swap the binary, not to touch the user's conversation content;
// a summary would irreversibly compress the context.
export const RESUME_DIALOG_MARK = "Resuming the full session will consume";
export const RESUME_CONFIRM_MARK = "Enter to confirm";
// 2.1.353 writes dialog footers in lower case ("enter to confirm · esc to exit").
const confirms = (line: string): boolean => line.toLowerCase().includes("enter to confirm");
export const RESUME_FULL_LABEL = "Resume full session as-is";

export type ResumeDialogState =
  | { kind: "absent" }                 // no dialog in the pane
  | { kind: "unparsed" }               // there is one, but we do not understand the options → do not press blindly
  | { kind: "ready"; steps: number };  // how far to move the cursor (negative = up)

// Option line: "  ❯ 2. Resume full session as-is" / "    1. Resume from summary…".
const OPTION_LINE = /^\s*(❯\s*)?(\d+)\.\s+(.*\S)\s*$/;

// Options are searched only between the message and the "Enter to confirm" footer. Above it is
// the transcript, where a numbered list — or a quote of that sentence, possibly from debugging
// this very bug — would otherwise shift the indices. And without the footer it is not a live
// dialog, just text: in that case nothing may be pressed in the pane.
export function resumeDialogState(paneText: string): ResumeDialogState {
  const lines = paneText.split("\n");
  const mark = lines.findLastIndex((l) => l.includes(RESUME_DIALOG_MARK));
  if (mark < 0) return { kind: "absent" };
  const confirm = lines.findIndex((l, i) => i > mark && confirms(l));
  if (confirm < 0) return { kind: "absent" };

  const options = lines.slice(mark + 1, confirm)
    .map((l) => l.match(OPTION_LINE))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ cursor: Boolean(m[1]), full: m[3]!.includes(RESUME_FULL_LABEL) }));

  const cursor = options.findIndex((o) => o.cursor);
  const full = options.findIndex((o) => o.full);
  if (cursor < 0 || full < 0) return { kind: "unparsed" };
  return { kind: "ready", steps: full - cursor };
}

// cc 2.1.358 asks before it resumes a conversation started under another claude.ai account, in two steps:
//   This session belongs to another account          Copy this session to b@example.com?
//   Started as    another account                    Continuing this conversation in a new account shares its history, …
//   Logged in as  b@example.com                        Continue
//   ❯ Exit Claude Code                               ❯ Go Back
//     Change login                                   enter to confirm · esc to cancel
//     Copy to b@example.com and continue
//   enter to confirm · esc to exit
// The original stays with the account that started it. The options carry no numbers, so only these known labels count.
const ACCOUNT_DIALOGS = [
  { mark: /^\s*This session belongs to another account\s*$/, options: [/^Exit Claude Code$/, /^Change login$/, /^Copy to .+ and continue$/], pick: 2 },
  { mark: /^\s*Copy this session to .+\?\s*$/, options: [/^Continue$/, /^Go Back$/], pick: 0 },
];

/** `steps` leads to copying the conversation to the account Claude runs on now. */
export function accountDialogState(paneText: string): ResumeDialogState {
  const lines = paneText.split("\n");
  for (const d of ACCOUNT_DIALOGS) {
    const mark = lines.findLastIndex((l) => d.mark.test(l));
    if (mark < 0) continue;
    const confirm = lines.findIndex((l, i) => i > mark && confirms(l));
    // Below a live dialog's footer the screen is empty; anything there means the text is part of the conversation.
    if (confirm < 0 || lines.slice(confirm + 1).some((l) => l.trim() !== "")) continue;
    const shown = lines.slice(mark + 1, confirm).map((l) => ({ cursor: /^\s*❯/.test(l), label: l.replace(/^\s*❯?\s*/, "").trimEnd() }));
    const options = shown.filter((o) => d.options.some((re) => re.test(o.label)));
    const cursor = options.findIndex((o) => o.cursor);
    if (cursor < 0 || options.length !== d.options.length) return { kind: "unparsed" };
    return { kind: "ready", steps: d.pick - cursor };
  }
  return { kind: "absent" };
}

// cc 2.1.260 added a dialog when leaving a pane that has unfinished background work
// (a running Bash tool, a background agent): instead of exiting after `/exit`, it shows
//   ❯ 1. Exit and stop tasks
//     2. Move to background and exit
//     3. Stay
//   Enter to confirm · Esc to cancel
// The nightly upkeep and the account/agent switch may only update the pane, not stop the
// user's unfinished work or silently send it to the background — so Esc ("Stay") is always
// chosen: the pane stays usable on the old cc version.
//
// The same caution as in resumeDialogState: it is not enough that the option/footer words
// appear SOMEWHERE in the pane — they must be in the right order (footer AFTER the last
// option), otherwise an old mention in the transcript (e.g. a quote while debugging
// this very bug) would look like a live dialog.
const EXIT_DIALOG_OPTIONS = ["Exit and stop tasks", "Move to background and exit", "Stay"];
export const EXIT_DIALOG_CONFIRM_MARK = "Enter to confirm";

export function exitDialogShown(paneText: string): boolean {
  const lines = paneText.split("\n");
  const optionLines = EXIT_DIALOG_OPTIONS.map((mark) => lines.findLastIndex((l) => l.includes(mark)));
  if (optionLines.some((i) => i < 0)) return false;
  const lastOption = Math.max(...optionLines);
  return lines.some((l, i) => i > lastOption && confirms(l));
}

export const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Native exit banners include launch flags such as --remote-control before
// --resume. Stay on the command's line; never consume a later chat message.
export const CLAUDE_RESUME_COMMAND = `claude(?:[ \\t]+[^\\r\\n]*?)?[ \\t]+--resume[ \\t]+(${UUID})(?:\\s|$)`;

export function exactExitBannerId(before: string, after: string): string | null {
  if (before === after) return null;
  const pattern = `Resume this session with:[ \\t]*\\r?\\n[ \\t]*${CLAUDE_RESUME_COMMAND}`;
  // Capture contains only the viewport: scrolling can discard an old copy of
  // the same banner as the new one arrives. Prefer the appended tail when the
  // end of the old viewport still anchors the start of the new viewport.
  const oldLines = before.trimEnd().split("\n"), newLines = after.trimEnd().split("\n");
  for (let overlap = Math.min(oldLines.length, newLines.length); overlap > 0; overlap--) {
    if (!oldLines.slice(-overlap).every((line, i) => line === newLines[i])) continue;
    const appended = [...newLines.slice(overlap).join("\n").matchAll(new RegExp(pattern, "g"))];
    return appended.at(-1)?.[1] ?? null;
  }
  const matches = [...after.matchAll(new RegExp(pattern, "g"))];
  const id = matches.at(-1)?.[1] ?? null;
  if (id === null) return null;
  const previous = [...before.matchAll(new RegExp(pattern, "g"))].filter(m => m[1] === id).length;
  return matches.filter(m => m[1] === id).length > previous ? id : null;
}
