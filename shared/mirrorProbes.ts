// The chat mirror's pane probes and the Codex rollout read: Python run where the pane and the rollout are (`python3
// -I -c`), in a VPS session's container by devd (transcriptMirror.ts, codexMirror.ts) and on the Mac by the listener.
// Stdlib only and Python 3.9 (macOS's /usr/bin/python3).

// ── Pane probes ──────────────────────────────────────────────────────────────
// Only metadata leaves the pane's host: the pane's pid, the process table (pid, ppid, comm), for each claude process
// whose session file verifies its session id and status, and each codex process's CODEX_HOME and the thread ids of the
// rollouts it has open.
const PY_ROLLOUT = String.raw`
ROLLOUT = re.compile(r"/rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$")

def main_rollout(path):
    """A rollout whose session_meta says it is not a subagent's (a spawned agent's thread has a rollout of its own,
    possibly written by the same process); one whose first line cannot be read is not trusted to be a main one."""
    # Non-blocking: the fd could be a FIFO the agent named like a rollout.
    with open(path, "rb", opener=lambda p, flags: os.open(p, flags | os.O_NONBLOCK)) as h:
        first = h.readline(4 << 20)
    try:
        meta = json.loads(first)
    except (ValueError, RecursionError):
        return False
    payload = meta.get("payload") if isinstance(meta, dict) else None
    if not isinstance(meta, dict) or meta.get("type") != "session_meta" or not isinstance(payload, dict):
        return False
    source = payload.get("source")
    return not (isinstance(source, dict) and "subagent" in source)
`;

const PY_LOCATE_LINUX = String.raw`
import json, os, re, subprocess, sys

TMUX = ["tmux"]
${PY_ROLLOUT}
def locate(session):
    out = {"pane": None, "procs": [], "claude": {}, "codex": {}}
    # The title last: whatever the agent set it to may hold a tab.
    r = subprocess.run(TMUX + ["display-message", "-p", "-t", "=" + session + ":", "#{pane_pid}\t#{pane_in_mode}\t#{pane_title}"],
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace")
    f = r.stdout.rstrip("\n").split("\t", 2)
    if r.returncode == 0 and len(f) == 3 and f[0].isdigit():
        out["pane"] = {"pid": int(f[0]), "inMode": f[1] == "1", "title": f[2]}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open("/proc/" + d + "/stat") as h:
                st = h.read()
        except OSError:
            continue
        i = st.rindex(")")
        rest = st[i + 2:].split()
        comm = st[st.index("(") + 1:i]
        out["procs"].append([int(d), int(rest[1]), comm, rest[19]])
        if comm == "codex":
            try:
                with open("/proc/" + d + "/environ", "rb") as h:
                    env = dict(e.split(b"=", 1) for e in h.read().split(b"\0") if b"=" in e)
                home = env.get(b"CODEX_HOME", b"").decode() or env[b"HOME"].decode() + "/.codex"
                opened = []
                for fd in os.listdir("/proc/" + d + "/fd"):
                    try:
                        m = ROLLOUT.search(os.readlink("/proc/" + d + "/fd/" + fd))
                        if m and m.group(1) not in opened and main_rollout("/proc/" + d + "/fd/" + fd):
                            opened.append(m.group(1))
                    except OSError:
                        continue
                out["codex"][d] = {"home": home, "open": sorted(opened)}
            except (OSError, KeyError, ValueError, UnicodeDecodeError):
                pass
            continue
        if comm != "claude":
            continue
        try:
            with open("/proc/" + d + "/environ", "rb") as h:
                env = dict(e.split(b"=", 1) for e in h.read().split(b"\0") if b"=" in e)
            # Claude's own default when CLAUDE_CONFIG_DIR is unset is ~/.claude.
            config = env.get(b"CLAUDE_CONFIG_DIR", b"").decode() or env[b"HOME"].decode() + "/.claude"
            with open(config + "/sessions/" + d + ".json") as h:
                s = json.load(h)
            if s.get("pid") != int(d) or str(s.get("procStart")) != rest[19]:
                continue
            out["claude"][d] = {"sid": s.get("sessionId"), "status": s.get("status")}
        except (OSError, KeyError, IndexError, ValueError, UnicodeDecodeError):
            continue
    return out
`;

const PY_LOCATE_TAIL = String.raw`
import signal
# Below the docker exec timeout (10 s).
signal.alarm(8)
print(json.dumps(locate(sys.argv[1])))
`;

export const MIRROR_LOCATE = `# MIRROR_LOCATE${PY_LOCATE_LINUX}${PY_LOCATE_TAIL}`;

// ── Mac probes ───────────────────────────────────────────────────────────────────────
// The same output for a Mac session's pane, run by the listener. macOS has no /proc and the probe gets no agent's
// environment, so the listener names everything in MAC_PROBE_ENV (argv stays the Linux scripts' own, which is what lets
// the send body be shared): its tmux socket, ps and lsof, and the session's Claude config dir or Codex home. A codex
// process reports the account id as its home, never a path: devd names no path on the Mac, it hands the id back.
// The listener runs them under devd's timeouts (locate 10 s, send 15 s), so the shared alarms hold.
export const MAC_PROBE_ENV = "DEVBOX_MIRROR";
export interface MacProbeConfig { tmux: string[]; ps: string; lsof: string; claudeConfig: string | null; codexHome: string | null; account: string }

// `start` is ps's lstart in UTC and the C locale: Claude's `procStart` is that string (verified on 2.1.325; a local
// zone shifts it by the offset). ps pads the day ("Dec  4") and the files may not, so both compare with runs of spaces
// collapsed. A ps that fails fails the probe: an empty table would read as "no agent in the pane". Which rollouts a
// codex process has open comes from lsof (it keeps them open on macOS too: verified on 0.154.0, after the first prompt).
const PY_LOCATE_MAC = String.raw`
import json, os, re, subprocess, sys

CFG = json.loads(os.environ["${MAC_PROBE_ENV}"])
TMUX = CFG["tmux"]
${PY_ROLLOUT}
def locate(session):
    out = {"pane": None, "procs": [], "claude": {}, "codex": {}}
    # The title last: whatever the agent set it to may hold a tab.
    r = subprocess.run(TMUX + ["display-message", "-p", "-t", "=" + session + ":", "#{pane_pid}\t#{pane_in_mode}\t#{pane_title}"],
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace")
    f = r.stdout.rstrip("\n").split("\t", 2)
    if r.returncode == 0 and len(f) == 3 and f[0].isdigit():
        out["pane"] = {"pid": int(f[0]), "inMode": f[1] == "1", "title": f[2]}
    ps = subprocess.run([CFG["ps"], "-axo", "pid=,ppid=,lstart=,ucomm="], env=dict(os.environ, TZ="UTC", LC_ALL="C"),
                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace", check=True)
    sessions = os.path.realpath(CFG["codexHome"]) + "/sessions/" if CFG["codexHome"] else None
    for line in ps.stdout.splitlines():
        # ucomm last: it may hold spaces, and ps pads it to its column width.
        f = line.split(None, 7)
        if len(f) < 8:
            continue  # a process with no name is no agent
        pid, ppid, start, comm = int(f[0]), int(f[1]), " ".join(f[2:7]), f[7].rstrip()
        out["procs"].append([pid, ppid, comm, start])
        if comm == "codex":
            if sessions is None:
                continue
            r = subprocess.run([CFG["lsof"], "-a", "-p", str(pid), "-Fn"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace")
            # A process that exited since ps has no entry, as on Linux.
            if r.returncode != 0:
                continue
            opened = []
            for n in r.stdout.splitlines():
                path = n[1:]
                m = ROLLOUT.search(path)
                if not n.startswith("n") or not path.startswith(sessions) or not m or m.group(1) in opened:
                    continue
                try:
                    if main_rollout(path):
                        opened.append(m.group(1))
                except OSError:
                    continue
            out["codex"][str(pid)] = {"home": CFG["account"], "open": sorted(opened)}
            continue
        if comm != "claude" or not CFG["claudeConfig"]:
            continue
        try:
            with open(CFG["claudeConfig"] + "/sessions/" + str(pid) + ".json") as h:
                s = json.load(h)
            if s.get("pid") != pid or " ".join(str(s.get("procStart")).split()) != start:
                continue
            out["claude"][str(pid)] = {"sid": s.get("sessionId"), "status": s.get("status")}
        except (OSError, ValueError, UnicodeDecodeError):
            continue
    return out
`;

export const MAC_MIRROR_LOCATE = `# MAC_MIRROR_LOCATE${PY_LOCATE_MAC}${PY_LOCATE_TAIL}`;

// Checks right before typing, where the pane is (container or Mac) so the window to the paste is as short as it gets: the same claude
// process is still the pane's nearest agent, it is not waiting for an answer, the pane is not scrolled back, and the
// screen shows Claude's empty prompt (no dialog, nothing typed). The text goes in through a tmux buffer from stdin
// (never through a shell) as a bracketed paste, so its newlines do not submit; Enter (Codex: Tab, below) submits it
// unless a dialog opened meanwhile. Then the prompt has to empty: one that still holds the text after SUBMIT_WAIT
// means something else took the key (an @-file suggestion, a popup), reported as not-submitted. A busy agent queues
// the message and empties its prompt too. Any other screen after the key (a dialog the new turn opened) is taken as
// submitted; devd's pending check then warns if the message never shows up in the conversation (SEEN_TIMEOUT_MS).
//
// Multi-line text relies on Claude enabling bracketed paste (verified on 2.1.325: a pasted multi-line text stays one
// draft). tmux exposes no way to check that per pane, so without it each line would be submitted on its own; that is
// why send() refuses a command at the start of any line but the first, where one is meant (a `/` command's further
// lines are its arguments).
//
// A Claude command with arguments goes in two pastes, its name ("/goal ") and then the arguments: Claude folds a
// paste that is long or has several lines into "[Pasted text #1 +2 lines]", and a prompt starting with a fold is a
// message, not a command. Typed after the name the fold is the command's argument and Claude expands it (verified on
// 2.1.325 with a 950-character, three-line /goal).
//
// The screen: Claude's selection dialogs (trust, question, permission) end with a "Enter to confirm/select … Esc to
// cancel" footer; its prompt box is a `❯` line right below a rule (which ends with the conversation's name once it
// has one, "──── name ─"), running to the next rule, and the placeholder in an empty prompt is dim (`\e[2m` up to a
// reset). Verified on Claude Code 2.1.325. 2.1.353 writes the footer in lower case ("enter to select · esc to cancel").
//
// Codex (verified on 0.172.0 in tmux): its composer line starts with a bold `›` (`\e[1m›\e[0m `), followed by the dim
// placeholder when empty or the typed text. Past prompts in the history start with a dim bold `›` on a background and
// a popup's selected row with a reverse one, so neither passes for the composer. A popup ends with a hint: "enter
// select · esc back" (a picker over the composer), "to confirm", "to cancel" (approvals), "to submit answer"
// (questions); these replace the composer. While the composer holds an `@…` or `$…`, a mention or skill popup opens
// right above it, its last line "enter/tab insert · esc close · ↑/↓ select · ←/→ filter": Enter there inserts instead
// of submitting. Next to the composer a hint counts only with its key in bold (`\e[1menter`, `\e[0;1mesc`), as Codex
// draws hints: the status line below the composer names the thread after its first prompt ("… · write a form to
// submit orders") and chat text can read like a hint, neither is a dialog. With no composer on screen the last lines
// count as they read. A composer line without its placeholder could be the first, empty line of a longer draft: not
// ready.
//
// Codex submits with Tab, not Enter: idle, Tab sends like Enter; during a turn, Enter steers the running turn (the
// response in flight is dropped and the message joins that turn) while Tab queues the message as the next turn, as
// Claude does (verified on 0.172). Codex also takes a
// bracketed paste as one draft. Its title names the thread it is on (codexTitleThread), checked with the process.
const PY_PANE_CHECK = String.raw`
import re, signal, time, uuid

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")
DIM = re.compile(r"\x1b\[2m.*?(?:\x1b\[0?m|\x1b\[22m|$)")
RULE = re.compile(r"^\s*─{8,}\s*$")
# The rule above the prompt carries the conversation's name once it has one (/rename): "──── name ─".
NAMED_RULE = re.compile(r"^\s*─{8,} .+ ─+\s*$")
PROMPT = re.compile(r"^\s*❯")
DIALOG = re.compile(r"enter to (confirm|select)|esc to cancel", re.I)
CODEX_PROMPT = "\x1b[1m\u203a\x1b[0m"
CODEX_DIALOG = re.compile(r"\benter\b.{0,12}\b(select|confirm|submit|insert)|\btab\b.{0,6}\binsert\b|\besc\b.{0,12}\b(back|cancel|close)|\bto (confirm|cancel|submit)\b", re.I)
# Seconds the prompt has to empty after Enter.
SUBMIT_WAIT = 3
HINT_KEY = re.compile(r"\x1b\[(?:0;)?1m(?:enter|esc|tab)\b", re.I)
TITLE_THREAD = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{0,12}")

def capture(target):
    r = subprocess.run(TMUX + ["capture-pane", "-e", "-p", "-t", target], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if r.returncode != 0:
        return None
    raw = r.stdout.decode("utf-8", "replace").split("\n")
    return raw, [ANSI.sub("", l) for l in raw]

def codex_screen(target):
    got = capture(target)
    if got is None:
        return "unknown"
    raw, plain = got
    at = next((i for i in range(len(raw) - 1, -1, -1) if raw[i].lstrip(" ").startswith(CODEX_PROMPT)), None)
    if at is None:
        hints = [l for l in plain if l.strip()][-4:]
    else:
        near = raw[at + 1:] + [next((l for l in reversed(raw[:at]) if ANSI.sub("", l).strip()), "")]
        hints = [ANSI.sub("", l) for l in near if HINT_KEY.search(l)]
    if any(CODEX_DIALOG.search(l) for l in hints):
        return "dialog"
    if at is None:
        return "unknown"
    rest = raw[at].lstrip(" ")[len(CODEX_PROMPT):]
    if ANSI.sub("", DIM.sub("", rest)).replace("\u00a0", " ").strip():
        return "draft"
    return "ready" if DIM.search(rest) and ANSI.sub("", rest).strip() else "unknown"

def screen(target):
    if kind == "codex":
        return codex_screen(target)
    got = capture(target)
    if got is None:
        return "unknown"
    raw, plain = got
    if any(DIALOG.search(l) for l in plain[-25:]):
        return "dialog"
    for i in range(len(plain) - 1, 0, -1):
        if not PROMPT.match(plain[i]) or not (RULE.match(plain[i - 1]) or NAMED_RULE.match(plain[i - 1])):
            continue
        end = i + 1
        while end < len(plain) and not RULE.match(plain[end]):
            end += 1
        if end == len(plain):
            return "unknown"
        typed = [ANSI.sub("", DIM.sub("", l)).replace("\u00a0", " ") for l in raw[i:end]]
        typed[0] = PROMPT.sub("", typed[0])
        return "draft" if any(t.strip() for t in typed) else "ready"
    return "unknown"

def fail(code, why=None):
    # why: what the script saw, for devd's log (never the message text).
    if why:
        sys.stderr.write(why + "\n")
    print(json.dumps({"error": code}))
    sys.exit(0)

def check(session, expected, agents, waiting=False):
    """None when the pane still runs the expected agent process (pid and start), not scrolled back, and waiting for an
    answer exactly when waiting says so (a Claude pane); else the refusal."""
    now = locate(session)
    pane = now["pane"]
    if pane is None:
        return "pane-changed"
    children, comm, starts = {}, {}, {}
    for pid, ppid, c, start in now["procs"]:
        children.setdefault(ppid, []).append(pid)
        comm[pid] = c
        starts[pid] = start
    nearest, queue, seen = None, [pane["pid"]], set()
    while queue:
        p = queue.pop(0)
        if p in seen:
            continue
        seen.add(p)
        if comm.get(p) in agents:
            nearest = p
            break
        queue.extend(sorted(children.get(p, [])))
    if nearest != expected or starts.get(nearest) != expected_start:
        return "pane-changed"
    if kind == "codex":
        ids = TITLE_THREAD.findall(pane.get("title") or "")
        if len(ids) != 1 or len(ids[0]) < 24 or not thread.startswith(ids[0]):
            return "conversation-unknown"
    elif ((now["claude"].get(str(expected)) or {}).get("status") == "waiting") != waiting:
        return "question-not-shown" if waiting else "agent-waiting-in-terminal"
    if pane["inMode"]:
        return "terminal-scrolled"
    return None

def ready(session, expected, agents):
    """None when check() passes and the screen shows the agent's empty prompt; else the refusal."""
    refused = check(session, expected, agents)
    if refused:
        return refused
    state = screen("=" + session + ":")
    if state != "ready":
        return {"dialog": "agent-waiting-in-terminal", "draft": "terminal-has-draft"}.get(state, "terminal-not-ready")
    return None

session, expected, agents, expected_start = sys.argv[1], int(sys.argv[2]), set(sys.argv[3].split(",")), sys.argv[4]
# "claude", or "codex" with the thread its title must name.
kind, thread = sys.argv[5], sys.argv[6]
`;

const PY_SEND_TAIL = String.raw`
# The alarm raises instead of killing the script, so the buffer below is still deleted. A BaseException: the probes'
# own except clauses (OSError, ValueError) must not take it for a file they could not read.
class AlarmFired(BaseException):
    pass

def alarm_fired(signum, frame):
    raise AlarmFired("the send ran past its alarm")

signal.signal(signal.SIGALRM, alarm_fired)
# With the buffer's cleanup after it (2 s at most, below), below the docker exec timeout (15 s), so a hung tmux never
# leaves this running to type later.
signal.alarm(12)
text = sys.stdin.buffer.read()
target = "=" + session + ":"
refused = ready(session, expected, agents)
if refused:
    fail(refused)
# Claude folds a long or multi-line paste into "[Pasted text #1]", and a prompt that starts with one is no command. So
# a command's name goes in a paste of its own, which stays typed text; the fold after it is then its argument.
parts = [text]
named = re.match(rb"(/[\w:-]+ )(.+)$", text, re.S) if kind == "claude" else None
if named:
    parts = [named.group(1), named.group(2)]
for n, part in enumerate(parts):
    buf = "devd-mirror-" + uuid.uuid4().hex
    # A named buffer outlives this script and holds the message text: every way out before the paste deletes it
    # (paste-buffer -d deletes it once it pasted).
    pasted = False
    try:
        subprocess.run(TMUX + ["load-buffer", "-b", buf, "-"], input=part, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # The last check before the paste: the agent may have exited while the buffer loaded. A command's arguments go
        # only into the prompt that still holds its name: a dialog that opened meanwhile would take them.
        refused = check(session, expected, agents)
        if not refused and n and screen(target) != "draft":
            refused = "not-submitted"
        if refused:
            fail(refused)
        subprocess.run(TMUX + ["paste-buffer", "-p", "-d", "-b", buf, "-t", target], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pasted = True
    finally:
        if not pasted:
            signal.alarm(0)
            # A hung cleanup must not replace the result already on its way out (a refusal, or the error that got here).
            try:
                subprocess.run(TMUX + ["delete-buffer", "-b", buf], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
            except subprocess.TimeoutExpired:
                sys.stderr.write("tmux delete-buffer " + buf + " timed out; the buffer may be left in tmux\n")
    # The agent takes the paste asynchronously: the next paste, or an Enter, right behind it can land before the text.
    time.sleep(0.3)
# Enter only into the same agent whose prompt now holds the paste. Otherwise
# nothing more is typed: the pasted text is not cleared either, since a key sent to whatever now has the pane (a shell,
# a dialog) is exactly what this avoids.
refused = check(session, expected, agents)
state = None if refused else screen(target)
if state != "draft":
    fail("not-submitted", "no Enter after the paste: " + (refused or "the screen reads " + state))
subprocess.run(TMUX + ["send-keys", "-t", target, "Tab" if kind == "codex" else "Enter"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
deadline = time.time() + SUBMIT_WAIT
while screen(target) == "draft":
    if time.time() >= deadline:
        fail("not-submitted", "the prompt still held the text %d s after Enter" % SUBMIT_WAIT)
    time.sleep(0.1)
print(json.dumps({"ok": True}))
`;

/** Whether a Claude pane can be typed into, printed as one word (argv as for MIRROR_SEND: the tmux target, Claude's pid;
 *  the rest is not read). "busy" is Claude's own status, a background shell included: its prompt is empty while it works. */
export type PaneScreen = "ready" | "draft" | "dialog" | "busy" | "scrolled" | "unknown";
export const PANE_SCREEN = `# PANE_SCREEN${PY_LOCATE_LINUX}${PY_PANE_CHECK}
def pane_screen():
    mode = subprocess.run(TMUX + ["display-message", "-p", "-t", session, "#{pane_in_mode}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    if mode.returncode != 0:
        return "unknown"
    if mode.stdout.strip() != "0":
        return "scrolled"
    status = (locate(session)["claude"].get(str(expected)) or {}).get("status")
    if status == "waiting":
        return "dialog"
    if status is None:
        return "unknown"
    return screen(session) if status == "idle" else "busy"
print(pane_screen())
`;

export const MIRROR_SEND = `# MIRROR_SEND${PY_LOCATE_LINUX}${PY_PANE_CHECK}${PY_SEND_TAIL}`;
export const MAC_MIRROR_SEND = `# MAC_MIRROR_SEND${PY_LOCATE_MAC}${PY_PANE_CHECK}${PY_SEND_TAIL}`;

// The send's own checks without the send, for a Mac session's pane (argv as the send's, no stdin): before the
// listener types a command into the pane itself (the account switch's /exit), so a half-written message never
// becomes part of it. Prints {"ok": true} or {"error": <the send's refusal>}.
const PY_READY_TAIL = String.raw`
# Below the listener's timeout (10 s).
signal.alarm(8)
refused = ready(session, expected, agents)
print(json.dumps({"error": refused} if refused else {"ok": True}))
`;
export const MAC_MIRROR_READY = `# MAC_MIRROR_READY${PY_LOCATE_MAC}${PY_PANE_CHECK}${PY_READY_TAIL}`;

// Answers the question Claude's AskUserQuestion dialog shows, for one question of the call (stdin: {question,
// labels, multi, picks, text, review} from devd's answerPlan). Types only into the expected Claude process while it
// waits and its dialog asks exactly that question with those options, none ticked, and checks the screen again before
// every further key. Verified on Claude Code 2.1.325:
// - a digit picks a single-select option and moves on (the next question, or with one question, submits);
// - in a multi-select question a digit ticks (the cursor stays), → moves on;
// - "Type something." is the option after the last: its digit puts the cursor there, the typed text replaces it, Enter
//   moves on (not in a multi-select question: there the digit only ticks it and the text goes nowhere); digits in the
//   text are text there;
// - more than one question, or a multi-select one, ends on "Review your answers" (no footer: the heading below the
//   tab bar, "❯ 1. Submit answers" and "2. Cancel" last), confirmed with 1 once it lists this answer.
// Then the dialog has to move off the question (or off the review after its 1): else not-submitted. The text goes in
// after `--`, so one starting with "-" is not read as send-keys flags.
//
// Claude Code 2.1.353 draws the dialog anew (verified there), the keys above still hold:
// - one rule above it, then an "Ask" header ("Ask · header", or the tab bar "Ask  A ✔   B   Submit"), the question
//   (each line behind "│ " when it is long), the options ("Type something else" last), a blank row and the footer;
//   no rule and no "Chat about this" below;
// - an answered single-select option carries a "✔" after its label;
// - a multi-select question asked alone has a "Submit" row: → puts the cursor there, Enter submits, no review follows;
// - the review of several questions has no heading: "header:  answer" rows (a long answer wraps under its start),
//   then "❯ 1. Submit answers", "2. Cancel" and the footer. It names a question by its header, which the plan does
//   not carry: the rows follow the questions' order and the review follows the last question, so the last row is
//   the one that has to hold this answer.
const PY_ANSWER_TAIL = String.raw`
OPTION = re.compile(r"^\s*(?:❯\s*)?(\d)\.\s+(?:\[(.)\]\s+)?(.*?)\s*$")
SPACES = re.compile(r"\s+")
# 2.1.353: the dialog's first line, the bar before a long question's lines, the cursor on a lone multi-select
# question's "Submit" row, and a review row.
ASK = re.compile(r"^\s*Ask(\s|$)")
BAR = re.compile(r"^\s*│ ?")
ON_SUBMIT = re.compile(r"^\s*❯\s+Submit\s*$")
ANSWER_ROW = re.compile(r"^.*?:\s{2,}(.*)$")
flat = lambda s: SPACES.sub(" ", s).strip()

def shown(plain):
    """The screen without the blank rows a pane taller than its content ends in."""
    end = len(plain)
    while end > 0 and not plain[end - 1].strip():
        end -= 1
    return plain[:end]

def dialog(plain):
    """The question dialog's lines: from the rule above it to the rule over "Chat about this", or (2.1.353) from below
    its "Ask" header to the footer. None when no selection dialog is the last thing on screen."""
    plain = shown(plain)
    foot = next((i for i in range(len(plain) - 1, max(-1, len(plain) - 6), -1) if DIALOG.search(plain[i])), None)
    if foot is None:
        return None
    rules = [i for i in range(foot) if RULE.match(plain[i])]
    if not rules:
        return None
    below = plain[rules[-1] + 1:foot]
    head = next((i for i, l in enumerate(below) if l.strip()), None)
    if head is not None and ASK.match(below[head]):
        return below[head + 1:]
    if len(rules) < 2:
        return None
    return plain[rules[-2] + 1:rules[-1]]

def question(lines):
    """The question the dialog's lines ask: what stands between its tab bar (several questions: "← ☐ A ☐ B ✔ Submit →",
    one: "☐ A"; 2.1.353 has its header there, which dialog() leaves out) and its first option, flattened, without the
    bar 2.1.353 puts before a long question's lines."""
    asked = []
    for l in lines:
        if OPTION.match(l):
            break
        if l.strip() and not (not asked and l.strip()[:1] in ("←", "☐", "☒")):
            asked.append(BAR.sub("", l))
    return flat(" ".join(asked))

def shows(plain, plan):
    """None when the dialog asks plan's question with plan's options, none of them ticked; else the refusal."""
    lines = dialog(plain)
    if lines is None or question(lines) != flat(plan["question"]):
        return "question-not-shown"
    found = {}
    for l in lines:
        m = OPTION.match(l)
        if m and m.group(1) not in found:
            found[m.group(1)] = (m.group(2), m.group(3), l.lstrip().startswith("❯"))
    labels = plan["labels"]
    for n, label in enumerate(labels, 1):
        box, text, _ = found.get(str(n), (None, "", False))
        # A long label wraps: its first line starts it.
        if not text or not label.startswith(text) or (plan["multi"] and box != " "):
            return "question-not-shown"
    _, other, cursor = found.get(str(len(labels) + 1), (None, "", False))
    # With the cursor on it a digit would be typed into it as text.
    if not other.startswith("Type something") or cursor:
        return "question-not-shown"
    return None

def capture_plain():
    got = capture("=" + session + ":")
    return None if got is None else got[1]

def wait_for(test, seconds):
    """What test makes of the screen once that is truthy; False when it never is in time."""
    deadline = time.time() + seconds
    while True:
        plain = capture_plain()
        got = plain is not None and test(plain)
        if got:
            return got
        if time.time() >= deadline:
            return False
        time.sleep(0.1)

def key(*args):
    subprocess.run(TMUX + ["send-keys", "-t", "=" + session + ":"] + list(args), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def asks(plain):
    d = dialog(plain)
    return d is not None and question(d) == flat(plan["question"])

def options(plain):
    """The dialog's option rows as {number: (box, text, has the cursor)}; {} when it does not ask plan's question."""
    if not asks(plain):
        return {}
    found = {}
    for l in dialog(plain):
        m = OPTION.match(l)
        if m and m.group(1) not in found:
            found[m.group(1)] = (m.group(2), m.group(3), l.lstrip().startswith("❯"))
    return found

def on_other(plain):
    """The cursor is on "Type something" (its digit was taken), nothing typed into it yet."""
    row = options(plain).get(str(len(plan["labels"]) + 1))
    return row is not None and row[2] and row[1].startswith("Type something")

def holds_text(plain):
    """The "Type something" row under the cursor shows the typed text (its first line, when it wraps)."""
    row = options(plain).get(str(len(plan["labels"]) + 1))
    if row is None or not row[2]:
        return False
    want, got = flat(plan["text"]), flat(row[1])
    return bool(got) and want.startswith(got) and len(got) >= min(len(want), 10)

def ticked(plain):
    """Exactly the planned options are ticked, still on the question."""
    rows = options(plain)
    return bool(rows) and {int(n) for n, r in rows.items() if r[0] not in (None, " ")} == set(plan["picks"])

def review(plain):
    """The answer Claude's review screen lists for plan's question, as a list ([] when it lists none); None when the
    screen is not the review. Below the last rule: the tab bar, "Review your answers", each question with "→ answer"
    under it, and the two choices last. 2.1.353: the "Ask" tab bar, one "header:  answer" row per question in their
    order (a long answer wraps under its start), the two choices and the footer; the review follows the last question,
    so the last row is plan's."""
    plain = shown(plain)
    rules = [i for i in range(len(plain)) if RULE.match(plain[i])]
    if not rules:
        return None
    rest = [l.rstrip() for l in plain[rules[-1] + 1:] if l.strip()]
    redrawn = len(rest) > 3 and ASK.match(rest[0]) and DIALOG.search(rest[-1])
    if redrawn:
        rest = rest[:-1]
    elif len(rest) < 4 or not rest[0].strip().startswith("←") or "Review your answers" not in [l.strip() for l in rest[1:3]]:
        return None
    if not re.match(r"^\s*❯\s*1\.\s+Submit answers$", rest[-2]) or not re.match(r"^\s*2\.\s+Cancel$", rest[-1]):
        return None
    rows = rest[1:-2]
    if not redrawn:
        for i, l in enumerate(rows[:-1]):
            if flat(l.strip().lstrip("●")) == flat(plan["question"]) and rows[i + 1].strip().startswith("→"):
                return [rows[i + 1].strip()[1:]]
        return []
    answers, base = [], None
    for l in rows:
        indent = len(l) - len(l.lstrip())
        row = ANSWER_ROW.match(l.strip())
        if answers and indent > base:
            answers[-1] += " " + l.strip()
        elif row:
            base = indent
            answers.append(row.group(1))
    return answers[-1:]

def reviewed(plain):
    """The review lists this answer for plan's question (a typed one by its start, however the screen wraps it)."""
    got = flat(" ".join(review(plain) or []))
    if not got:
        return False
    if plan["text"] is not None:
        return SPACES.sub("", plan["text"]).startswith(SPACES.sub("", got))
    return all(plan["labels"][n - 1] in got for n in plan["picks"])

def on_submit(plain):
    """The cursor sits on the question's own "Submit" row, exactly the planned options still ticked (2.1.353, a
    multi-select question asked alone: Enter there submits with no review)."""
    return ticked(plain) and any(ON_SUBMIT.match(l) for l in dialog(plain))

class AlarmFired(BaseException):
    pass

def alarm_fired(signum, frame):
    raise AlarmFired("the answer ran past its alarm")

signal.signal(signal.SIGALRM, alarm_fired)
# Below the docker exec timeout (15 s).
signal.alarm(12)
plan = json.loads(sys.stdin.read())
refused = check(session, expected, agents, waiting=True)
if refused:
    fail(refused)
plain = capture_plain()
refused = "question-not-shown" if plain is None else shows(plain, plan)
if refused:
    fail(refused)
# Each key waits for the screen it is meant for: one that lands after the dialog closed (answered in the terminal
# meanwhile) would type into Claude's prompt instead.
# A multi-select question asked alone was submitted from its own row: no review follows (2.1.353).
alone = False
if plan["text"] is not None:
    key(str(len(plan["labels"]) + 1))
    if not wait_for(on_other, 2):
        fail("not-submitted")
    key("-l", "--", plan["text"])
    if not wait_for(holds_text, 2):
        fail("not-submitted")
    key("Enter")
elif plan["multi"]:
    for n in plan["picks"]:
        key(str(n))
        time.sleep(0.2)
    if not wait_for(ticked, 2):
        fail("not-submitted")
    key("Right")
    if wait_for(lambda p: "submit" if on_submit(p) else not asks(p), 2) == "submit":
        key("Enter")
        alone = True
else:
    key(str(plan["picks"][0]))
if plan["review"] and not alone:
    # More than one question, or a multi-select one: Claude shows the answers for a last confirmation.
    if not wait_for(reviewed, 3):
        fail("not-submitted")
    key("1")
    if not wait_for(lambda p: review(p) is None, 3):
        fail("not-submitted")
elif not wait_for(lambda p: not asks(p), 3):
    fail("not-submitted")
print(json.dumps({"ok": True}))
`;

export const MIRROR_ANSWER = `# MIRROR_ANSWER${PY_LOCATE_LINUX}${PY_PANE_CHECK}${PY_ANSWER_TAIL}`;
export const MAC_MIRROR_ANSWER = `# MAC_MIRROR_ANSWER${PY_LOCATE_MAC}${PY_PANE_CHECK}${PY_ANSWER_TAIL}`;

// Finds the thread's rollout and reads complete lines from the cursor (from 0 for another thread, or when the file is
// not the one the cursor read: shorter, a changed head, or another inode in the same home; a thread moved to another
// account's home keeps its head, so it reads on). Prints one JSON object (`{"id": null}`: no single rollout of it);
// `lines` are the rollout's own lines, so this is the only output that carries conversation content.
//
// The walk opens every directory, from / down, relative to its parent with O_NOFOLLOW: the agent owns the volume and
// could plant a symlink anywhere on the way (`sessions/2026 -> /`). A thread with more than one rollout is no thread.
export const MIRROR_CODEX_READ = String.raw`# MIRROR_CODEX_READ
import hashlib, json, os, re, signal, stat, sys
# Below the docker exec timeout (10 s).
signal.alarm(8)
home, thread, cur, budget, cap = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
HEAD = 256
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
NAME = re.compile(r"rollout-[^/]*-" + re.escape(thread) + r"\.jsonl")
# The line's own item: its payload type comes first (serde writes an enum's tag first), so nested items never match.
KIND = re.compile(rb'^\{(?:"timestamp":"[^"]*",)?"type":"response_item","payload":\{"type":"(function_call_output|custom_tool_call_output|function_call|custom_tool_call)"')
FIELD = lambda key: re.compile(rb'"' + key + rb'":\s*"([^"\\]{1,200})"')
CALL_ID, TOOL = FIELD(b"call_id"), FIELD(b"name")

def emit(o):
    # Not ASCII-escaped: escaping would multiply the size of non-Latin text going through docker exec.
    sys.stdout.buffer.write(json.dumps(o, ensure_ascii=False).encode("utf-8"))

def opendir(parent, name):
    try:
        return os.open(name, DIR, dir_fd=parent)
    except OSError:
        return None

def opened(parts, start):
    """The directory parts below start, every level opened with O_NOFOLLOW; None when one is not a real one."""
    fd = start
    for part in parts:
        nxt = opendir(fd, part)
        if fd != start:
            os.close(fd)
        if nxt is None:
            return None
        fd = nxt
    return fd

DIGITS = re.compile(r"\d{2,4}")
root = opened([p for p in home.split("/") if p], os.open("/", DIR))
if root is None:
    raise OSError("the home is not a real directory")

def listing(parts, pattern):
    """Entries of the directory parts below the home matching pattern; [] when it is not a real directory."""
    fd = opened(parts, root)
    if fd is None:
        return []
    try:
        return sorted(n for n in os.listdir(fd) if pattern.fullmatch(n))
    finally:
        os.close(fd)

hits = [(y, m, d, n) for y in listing(["sessions"], DIGITS) for m in listing(["sessions", y], DIGITS)
        for d in listing(["sessions", y, m], DIGITS) for n in listing(["sessions", y, m, d], NAME)]
if len(hits) != 1:
    emit({"id": None})
    sys.exit(0)
dfd = opened(["sessions", *hits[0][:3]], root)
try:
    if dfd is None:
        raise FileNotFoundError()
    fd = os.open(hits[0][3], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
except FileNotFoundError:
    emit({"id": None})
    sys.exit(0)
os.close(dfd)
os.close(root)
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode):
    emit({"error": "not-a-file"})
    sys.exit(0)
head = lambda n: hashlib.sha256(os.pread(fd, n, 0)).hexdigest()
offset, rewritten = 0, False
if cur.get("sid") == thread:
    offset = cur.get("offset", 0)
    moved = st.st_ino != cur.get("ino") and cur.get("home") == home
    if offset > 0 and (moved or st.st_size < offset or head(cur.get("headLen", 0)) != cur.get("headHash")):
        offset, rewritten = 0, True
f = os.fdopen(fd, "rb")
f.seek(offset)
lines, pos, skipped = [], offset, 0
while pos - offset < budget:
    line = f.readline(cap + 1)
    if not line.endswith(b"\n"):
        if len(line) <= cap:
            break  # still being written
        # Over the cap: skip it unread, once its end is written.
        end, ended, tail = pos + len(line), False, line[-65536:]
        while not ended:
            rest = f.readline(1 << 20)
            if not rest:
                break
            end += len(rest)
            tail = (tail + rest)[-65536:]
            ended = rest.endswith(b"\n")
        if not ended:
            break
        pos, skipped = end, skipped + 1
        # A tool call or output too large to read still starts or ends its tool: a stub in its place, from the line's
        # start. Anything else leaves a placeholder, which keeps the line count that entry ids are built from.
        prefix = line[:65536]
        kind, tool = KIND.search(prefix), TOOL.search(prefix)
        # A function_call writes its call_id after the arguments, the others before their payload.
        call = (list(CALL_ID.finditer(tail)) or [None])[-1] if kind and kind.group(1) == b"function_call" else CALL_ID.search(prefix)
        if kind and call and kind.group(1).endswith(b"_output"):
            lines.append(json.dumps({"type": "response_item", "payload": {"type": "function_call_output", "call_id": call.group(1).decode("utf-8", "replace"),
                                                                         "output": "(output too large to show)"}}))
        elif kind and call:
            lines.append(json.dumps({"type": "response_item", "payload": {"type": "function_call", "call_id": call.group(1).decode("utf-8", "replace"),
                                                                         "name": tool.group(1).decode("utf-8", "replace") if tool else "tool",
                                                                         "arguments": json.dumps("(input too large to show)")}}))
        else:
            lines.append("{}")
        continue
    pos += len(line)
    lines.append(line[:-1].decode("utf-8", "replace") if line.strip() else "{}")
n = min(HEAD, st.st_size)
emit({"id": thread, "ino": st.st_ino, "size": st.st_size, "headLen": n, "headHash": head(n), "next": pos,
      "skipped": skipped, "rewritten": rewritten, "lines": lines})
`;
