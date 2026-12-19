import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert, Copy, Loader2, ShieldCheck, Sparkle, TriangleAlert } from "lucide-react";
import type { PendingRequest, RunRow, ThreadItem } from "../../../../shared/thread";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { changesAnchor } from "../../changesView";
import { attachmentUrl } from "../../imageView";
import { endedAttachmentUrl, openRequestLabel } from "../../endedView";
import { agentImages, agentImageUrl, mirrorAttachmentUrl, mirrorImages } from "../../mirrorView";
import { opensTurn, rowKey, runningTool, threadRows, toolsLabel, workLabel, workSummary, type ThreadRow, type ToolLabel } from "../../workGroups";
import { Collapse } from "../primitives";
import { Markdown } from "./Markdown";
import { RequestForm } from "./RequestForm";
import { ChangesCard } from "./ChangesCard";
import { ToolCall } from "./ToolCall";

/** An ended session's transcript (endedView.ts) shows its images from the archive, has no changes card, and its open
 *  requests will never be answered. */
const Transcript = createContext<string | null>(null);
/** A tmux session's thread, by its session id: a message names its images in its text (mirrorImages), and the agent's
 *  answers and SendUserFile calls name images devd reads where it runs (agentImages). null for any other thread. */
const Mirrored = createContext<string | null>(null);

/** The images a tmux session's agent names in an answer or sends with SendUserFile. */
function AgentImages({ item }: { item: ThreadItem }) {
  const sessionId = useContext(Mirrored);
  const text = item.kind === "assistant" ? item.text : "";
  const paths = useMemo(() => (sessionId === null ? [] : agentImages(text, item.tool, item.input)), [sessionId, text, item.tool, item.input]);
  // A path devd will not serve (gone, outside the session's folders, not an image) is no image: shown as nothing.
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const shown = paths.filter((p) => !failed.has(p));
  if (sessionId === null || shown.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {shown.map((p) => (
        <a key={p} href={agentImageUrl(sessionId, p)} target="_blank" rel="noreferrer" title={p}>
          <img src={agentImageUrl(sessionId, p)} alt={p} loading="lazy" onError={() => setFailed((f) => new Set(f).add(p))}
            className="max-h-40 max-w-full rounded-lg border border-border/60 object-cover" />
        </a>
      ))}
    </div>
  );
}

function RequestItem({ item, pending, onAnswer }: { item: ThreadItem; pending: PendingRequest | undefined; onAnswer: (requestId: string, answer: string) => Promise<void> }) {
  const inTranscript = useContext(Transcript) !== null;
  if (item.status === "open" && pending) return <RequestForm request={pending} onAnswer={(a) => onAnswer(pending.requestId, a)} />;
  return (
    <div className="rounded-xl border bg-card/40 px-4 py-3 text-sm">
      <div className="text-muted-foreground"><Markdown text={item.text} /></div>
      <p className="mt-2 text-xs text-muted-foreground">
        {item.status === "answered" ? <>answered: <span className="text-foreground">{item.output ?? "—"}</span></>
          : item.status === "expired" ? "expired without an answer"
            : openRequestLabel(inTranscript)}
      </p>
    </div>
  );
}

function Images({ sessionId, paths }: { sessionId: string; paths: string[] }) {
  const endedId = useContext(Transcript);
  const mirrored = useContext(Mirrored) !== null;
  const url = (p: string) => (endedId !== null ? endedAttachmentUrl(endedId, p) : mirrored ? mirrorAttachmentUrl(sessionId, p) : attachmentUrl(sessionId, p));
  return (
    <div className="mb-2 flex flex-wrap gap-1.5">
      {paths.map((p) => (
        <a key={p} href={url(p)} target="_blank" rel="noreferrer">
          <img src={url(p)} alt="Attached image" loading="lazy" className="max-h-40 max-w-full rounded-lg object-cover" />
        </a>
      ))}
    </div>
  );
}

/** The owner's message: a quiet bubble on the right of the reading column. */
function UserMessage({ sessionId, item, queued }: { sessionId: string; item: ThreadItem; queued: boolean }) {
  const mirrored = useContext(Mirrored) !== null;
  const shown = mirrored ? mirrorImages(item.text) : { text: item.text, paths: item.attachments ?? [] };
  return (
    <div className="flex justify-end">
      <div className={cn("max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md border border-border/70 bg-muted/70 px-3.5 py-2 text-[0.9375rem] leading-normal text-foreground sm:max-w-[80%] sm:px-4 sm:py-2.5 sm:leading-relaxed", queued && "opacity-60")}>
        {shown.paths.length > 0 && <Images sessionId={sessionId} paths={shown.paths} />}
        {shown.text !== "" && <ClampedText text={shown.text} />}
        {queued && <Badge variant="secondary" className="ml-2 align-middle">queued</Badge>}
      </div>
    </div>
  );
}

/** Messages typed into the terminal's agent while it worked, not in its conversation yet (MirrorInfo.queued). */
export function QueuedMessages({ sessionId, texts }: { sessionId: string; texts: string[] }) {
  if (texts.length === 0) return null;
  return (
    // devd's copy carries the image lines it typed: shown as the images, as in the thread.
    <Mirrored.Provider value={sessionId}>
    <div className="mt-4 space-y-3 sm:mt-5">
      {texts.map((text, i) => (
        <UserMessage key={`${i}:${text}`} sessionId={sessionId} item={{ seq: 0, runId: null, itemId: null, kind: "user", text, ts: 0 }} queued />
      ))}
    </div>
    </Mirrored.Provider>
  );
}

/** A long prompt folds to six lines so it doesn't outweigh the answer; "Show more" opens it in place. The toggle
 *  appears only when the text really overflows (measured, and again when the column's width changes). */
function ClampedText({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, open]);
  return (
    <>
      <span ref={ref} className={cn("block", !open && "line-clamp-6")}>{text}</span>
      {(overflows || open) && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
          className="mt-1 min-h-0! text-sm font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

/** A follow-up devd's critic sent as a user message: a reviewer's note in the column, not the owner's bubble. */
function CriticNote({ sessionId, item, queued }: { sessionId: string; item: ThreadItem; queued: boolean }) {
  return (
    <aside aria-label="Critic review" className={cn("rounded-xl border border-amber-600/20 bg-amber-500/[0.05] px-4 py-3 text-sm dark:border-amber-400/15 dark:bg-amber-400/[0.04]", queued && "opacity-60")}>
      <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
        <ShieldCheck className="size-3.5" aria-hidden="true" />
        From the critic
        {queued && <Badge variant="secondary" className="ml-1">queued</Badge>}
      </p>
      {item.attachments && <Images sessionId={sessionId} paths={item.attachments} />}
      <div className="text-muted-foreground"><Markdown text={item.text} /></div>
    </aside>
  );
}

function Prose({ item, quiet }: { item: ThreadItem; quiet?: boolean }) {
  return (
    <div className={cn(quiet ? "py-1 text-[0.8125rem] leading-normal text-muted-foreground/85" : "text-[0.9375rem] leading-[1.55] text-foreground/90")}>
      <Markdown text={item.text} />
      <AgentImages item={item} />
      {item.status === "streaming" && <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-muted-foreground/60 align-text-bottom" role="img" aria-label="writing" />}
    </div>
  );
}

type WorkRow = Extract<ThreadRow, { type: "work" }>;

/** The fold's text: "Worked for 28s · 3 commands", failures in red. */
function WorkText({ row }: { row: WorkRow }) {
  const summary = workSummary(row.items);
  const failed = row.items.filter((i) => i.kind === "tool" && i.isError).length;
  return (
    <>
      <span className="flex-none">{workLabel(row.status, row.durationMs)}</span>
      {(summary || failed > 0) && (
        <span className="min-w-0 truncate">
          {/* Margins, not spaces: a flex item drops its leading space. */}
          <span aria-hidden="true" className="mr-1.5 opacity-50">·</span>
          {summary}
          {failed > 0 && <span className="text-red-600 dark:text-red-400">{summary && " · "}{failed} failed</span>}
        </span>
      )}
    </>
  );
}

/** Copies a finished run's answer (its markdown source). A failed copy says so; nothing is retried. */
function CopyAnswer({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  // One pending reset at a time (a second click restarts it), none left running after unmount.
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  const copy = () => {
    clearTimeout(reset.current);
    navigator.clipboard.writeText(text).then(() => setState("copied"), () => setState("failed"));
    reset.current = setTimeout(() => setState("idle"), 1800);
  };
  return (
    // Wide screens: no height at all, in the column's right margin by the answer's last line, shown on hover or focus
    // (always where there is no hover). Narrower screens have no margin, so it sits at the start under the answer, away
    // from the next (right-aligned) user bubble, and hangs into the gap before it (adds ~12px, not a full line).
    <div className="-mb-3 -ml-1.5 flex h-7 items-center gap-1 text-xs text-muted-foreground lg:absolute lg:bottom-0 lg:left-full lg:mb-0 lg:ml-2">
      <button type="button" onClick={copy} aria-label={state === "copied" ? "Copied" : "Copy answer"} title="Copy answer"
        className="grid size-7 min-h-0! place-items-center rounded-md text-muted-foreground/70 transition-[opacity,color,background-color] hover:bg-muted/60 hover:text-foreground focus-visible:opacity-100 lg:opacity-0 lg:group-hover/answer:opacity-100 lg:group-focus-within/answer:opacity-100 [@media(hover:none)]:opacity-100">
        {state === "copied" ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
      </button>
      {state !== "idle" && <span role="status" className={cn("whitespace-nowrap", state === "failed" && "text-destructive")}>{state === "copied" ? "Copied" : "Could not copy"}</span>}
    </div>
  );
}

/** A finished run's work, folded to one line: "Worked for 2m 14s · 3 commands". Open, it lists every tool call
 *  and the prose between them. */
function WorkGroup({ row }: { row: WorkRow }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b border-border/70 pb-2">
      {/* Same shape open or closed: text and chevron on the prose's left edge, no fill; hover only brightens it. */}
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className="group flex min-h-8 max-w-full min-w-0 items-center gap-1.5 py-1 text-left text-sm text-muted-foreground transition-colors hover:text-foreground aria-expanded:text-foreground">
        <WorkText row={row} />
        <ChevronRight className={cn("size-4 flex-none opacity-70 transition-transform group-hover:opacity-100", open && "rotate-90")} aria-hidden="true" />
      </button>
      <Collapse open={open}>
        <ol className="mt-1 space-y-0.5">
          {row.items.map((it, i) => (
            <li key={`${it.seq}:${it.itemId}:${i}`}>{it.kind === "tool" ? <><ToolCall item={it} /><AgentImages item={it} /></> : <Prose item={it} quiet />}</li>
          ))}
        </ol>
      </Collapse>
    </div>
  );
}

type ToolsRow = Extract<ThreadRow, { type: "tools" }>;

/** What a working fold is doing now, beside its count: "· Running `bun test`" (cut to fit, never wrapped). */
function RunningTool({ label }: { label: ToolLabel }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className="opacity-50">·</span>
      {/* An MCP tool's "verb" is its whole name, so it may shrink too, but the target gives way first (shrink-5; a
          fraction on the verb would leave overflow, as flex hands out only that share of the shortfall). */}
      <span title={label.verb} className="min-w-0 truncate">{label.verb}</span>
      {label.target && (label.code
        ? <code title={label.target} className="min-w-0 shrink-5 truncate rounded-[5px] bg-muted/70 px-1.5 py-px font-mono text-[0.78rem] text-foreground/85">{label.target}</code>
        : <span title={label.target} className="min-w-0 shrink-5 truncate text-foreground/85">{label.target}</span>)}
    </span>
  );
}

/** Tool calls in a row while the run still works, folded to "Used 15 tools" (a spinner while one runs, failures in
 *  red). Open, it lists every call. */
function ToolsGroup({ row }: { row: ToolsRow }) {
  const [open, setOpen] = useState(false);
  const now = runningTool(row.items);
  const failed = row.items.filter((i) => i.isError).length;
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className="group flex min-h-8 max-w-full min-w-0 items-center gap-1.5 py-1 text-left text-sm text-muted-foreground transition-colors hover:text-foreground aria-expanded:text-foreground">
        {now !== null && <Loader2 role="img" className="size-3.5 flex-none animate-spin" aria-label="running" />}
        <span className="flex-none">{toolsLabel(row.items.length)}</span>
        {failed > 0 && (
          <span className="flex-none text-red-600 dark:text-red-400">
            <span aria-hidden="true" className="mr-1.5 text-muted-foreground opacity-50">·</span>{failed} failed
          </span>
        )}
        {now !== null && !open && <RunningTool label={now} />}
        <ChevronRight className={cn("size-4 flex-none opacity-70 transition-transform group-hover:opacity-100", open && "rotate-90")} aria-hidden="true" />
      </button>
      <Collapse open={open}>
        <ol className="mt-1 space-y-0.5">
          {row.items.map((it, i) => <li key={`${it.seq}:${it.itemId}:${i}`}><><ToolCall item={it} /><AgentImages item={it} /></></li>)}
        </ol>
      </Collapse>
    </div>
  );
}

/** The thread: user and assistant messages, tool calls (folded: a finished run's under one line, a working run's by
 *  stretch), requests (open ones as a form) and notices. */

export function MessageList({ sessionId, endedId = null, mirrored = false, items, partialRun = null, runs, pending, queued, critic, onAnswer, onLayout }: {
  /** For the user's images (attachmentUrl). */
  sessionId: string;
  /** A tmux session's thread (the terminal's transcript): its messages name their images in the text. */
  mirrored?: boolean;
  /** The thread is this ended session's read-only transcript: images from its archive, no changes card (the session
   *  id may belong to a later session by now). */
  endedId?: string | null;
  items: ThreadItem[];
  /** A run only partly loaded (threadView tailView): it does not fold. */
  partialRun?: string | null;
  /** Which runs ended and when: their work folds. */
  runs: RunRow[];
  pending: PendingRequest[];
  /** Runs still waiting behind the active one: their user message shows as queued. */
  queued: Set<string>;
  /** Runs the critic started: their "user" message is the critic's review, labelled as such. */
  critic: Set<string>;
  onAnswer: (requestId: string, answer: string) => Promise<void>;
  /** Content that loads on its own (the changes card) grew: the page re-pins its end if the user is there. */
  onLayout?: () => void;
}) {
  const rows = threadRows(items, runs, partialRun);
  const anchor = endedId === null ? changesAnchor(items, runs) : null;
  // A notice is a run's failure only when that run failed (run.failed); "event for unknown run" also carries a runId.
  const failed = new Set(runs.filter((r) => r.status === "failed").map((r) => r.runId));
  return (
    <Transcript.Provider value={endedId}>
    <Mirrored.Provider value={mirrored ? sessionId : null}>
    <ol className="flex flex-col gap-4 sm:gap-5" aria-label="Conversation">
      {rows.map((row, i) => {
        // data-row-key: what OlderItems keeps in place while older items go in above.
        if (row.type === "work") return <li key={`work:${row.runId}`} data-row-key={`work:${row.runId}`} className="min-w-0"><WorkGroup row={row} /></li>;
        if (row.type === "tools") {
          // data-row-members: OlderItems finds the fold again when older calls went in front of it (a new first call).
          return (
            <li key={row.key} data-row-key={row.key} data-row-members={row.items.map(rowKey).join("\n")}
              data-row-run={row.items[0]!.runId ?? undefined} className="min-w-0">
              <ToolsGroup row={row} />
            </li>
          );
        }
        const it = row.item;
        const isQueued = it.runId !== null && queued.has(it.runId);
        return (
          // A prompt opens a turn: a little more room above it, so prompt, work and answer read as one group.
          <li key={`${it.seq}:${it.runId}:${it.itemId}:${i}`} data-row-key={rowKey(it)} data-row-run={it.runId ?? undefined} className={cn("min-w-0", opensTurn(rows, i) && "sm:mt-3")}>
            {it.kind === "user" ? (
              it.runId !== null && critic.has(it.runId)
                ? <CriticNote sessionId={sessionId} item={it} queued={isQueued} />
                : <UserMessage sessionId={sessionId} item={it} queued={isQueued} />
            ) : it.kind === "assistant" ? (
              <>
                <div className="group/answer relative">
                  <Prose item={it} />
                  {row.answer && <CopyAnswer text={it.text} />}
                </div>
                {anchor?.item === it && <ChangesCard sessionId={sessionId} refreshKey={anchor.endedSeq} onLayout={onLayout} />}
              </>
            ) : it.kind === "tool" ? (
              <><ToolCall item={it} /><AgentImages item={it} /></>
            ) : it.kind === "request" ? (
              <RequestItem item={it} pending={pending.find((p) => p.requestId === it.itemId)} onAnswer={onAnswer} />
            ) : (
              // A failed run's notice stays prominent, and so does one the user has to act on (tone "warn"); every other
              // notice (devd's, the bridge's) is a faint centred divider.
              it.runId !== null && failed.has(it.runId) ? (
                <p className="flex items-start gap-2 text-xs text-red-700 dark:text-red-400">
                  <CircleAlert className="mt-px size-3.5 flex-none" aria-hidden="true" />
                  <span className="min-w-0 break-words">{it.text}</span>
                </p>
              ) : it.tone === "recap" ? (
                // The agent's recap of the session (Claude Code's away summary): a block of its own, as the terminal shows it.
                <aside aria-label="Recap" className="flex items-start gap-2 text-[0.8125rem] leading-normal text-muted-foreground">
                  <Sparkle className="mt-[3px] size-3.5 flex-none opacity-80" aria-hidden="true" />
                  <p className="min-w-0 break-words"><span className="font-medium text-foreground/85">Recap: </span><span className="italic">{it.text}</span></p>
                </aside>
              ) : it.tone === "warn" ? (
                <p className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-300">
                  <TriangleAlert className="mt-px size-3.5 flex-none" aria-hidden="true" />
                  <span className="min-w-0 break-words">{it.text}</span>
                </p>
              ) : (
                <p className="flex items-center gap-3 text-[0.6875rem] text-muted-foreground/70">
                  <span className="h-px flex-1 bg-border/60" aria-hidden="true" />
                  <span className="min-w-0 max-w-[80%] break-words text-center">{it.text}</span>
                  <span className="h-px flex-1 bg-border/60" aria-hidden="true" />
                </p>
              )
            )}
          </li>
        );
      })}
    </ol>
    </Mirrored.Provider>
    </Transcript.Provider>
  );
}
