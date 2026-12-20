import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Loader2, MessageSquare, SquareTerminal, X } from "lucide-react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { MirrorInfo } from "../../../shared/mirror";
import { isHousekeepingNotice, type ThreadSnapshot } from "../../../shared/thread";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, ApiError } from "../api";
import { Composer } from "../components/chat/Composer";
import { MessageList, QueuedMessages } from "../components/chat/MessageList";
import { OlderItems } from "../components/chat/OlderItems";
import { Switchers } from "../components/chat/Switchers";
import { EmptyState, RowsSkeleton } from "../components/primitives";
import { SettleProblem } from "../components/SettleProblem";
import { threadHeading } from "../inboxView";
import { useStore } from "../store";
import { activeRun, applyCommands, applyEffort, applyNotice, applyLive, criticRunIds, emptyHeld, hasOlderThan, type Held, mergeLive, olderBeforeSeq, olderUpdate, queuedRunIds, seenToPost, tailView, THREAD_PAGE } from "../threadView";
import { FOCUS_LOOK_GAP_MS } from "../inboxSettle";
import { useEventStream } from "../useEventStream";
import { useTmuxSeen } from "../useSettler";
import { autoOpen, browserStorage, tabKey, type TabState, type TmuxTab, UNSETTLED, userChoose } from "../tmuxTab";
import { GoalLine } from "../components/chat/GoalLine";
import { mirrorComposerProps, mirrorMacOffline, mirrorMessageText, mirrorNotice, mirrorUnsupported, sendToMirror, type MirrorLock } from "../mirrorView";

// Same lazy import as TerminalPage: xterm stays in its own chunk.
const Terminal = lazy(() => import("../components/Terminal").then((m) => ({ default: m.Terminal })));

/** The newest seq at which a run ended: reaching it while the page is open counts as seen. */
const lastEndedSeq = (t: ThreadSnapshot) => Math.max(0, ...t.runs.map((r) => r.endedSeq ?? 0));

function ChatPage({ id }: { id: string }) {
  const { live } = useStore();
  const session = live?.sessions.find((s) => s.id === id);
  const [thread, setThread] = useState<ThreadSnapshot | null>(null);
  // Only the newest THREAD_PAGE items are loaded at first; true while older ones may be left (OlderItems).
  const [more, setMore] = useState(false);
  const moreRef = useRef(more);
  moreRef.current = more;
  // Live updates of items older than the loaded window (threadView Held), until their page loads. A ref: the state
  // updaters below set it, and their result does not depend on it being rendered.
  const held = useRef<Held>(emptyHeld());
  const [loadErr, setLoadErr] = useState<{ status: number; message: string } | null>(null);
  const [seenErr, setSeenErr] = useState<string | null>(null);
  const [{ tab }, setTabState] = useState<TabState>(UNSETTLED);
  // A tmux session: its Claude transcript mirrored as the thread (devd/src/mirrorApi.ts), null for a chat session.
  const [mirror, setMirror] = useState<MirrorInfo | null>(null);
  const [sendLock, setSendLock] = useState<MirrorLock | null>(null);
  // /mirror itself failed: the error gets an Open terminal button, the way out a tmux session always had.
  const [mirrorFailed, setMirrorFailed] = useState(false);
  const mirrored = mirror !== null;
  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;
  const threadRef = useRef(thread);
  threadRef.current = thread;
  const bottom = useRef<HTMLDivElement | null>(null);
  // Set by the New session dialog (openedNotice), e.g. a pull conflict the agent was asked to resolve.
  const notice = (useLocation().state as { notice?: string | null } | null)?.notice ?? null;

  // The runtime the session list names, read when the page opens: it decides the route without the /thread probe.
  const knownRuntime = session?.runtime;
  useEffect(() => {
    let alive = true;
    // The tab too: another session's (now often a remembered Terminal) must not carry over to this one.
    setThread(null); setMore(false); held.current = emptyHeld(); setLoadErr(null); setMirror(null); setSendLock(null); setMirrorFailed(false); setTabState(UNSETTLED);
    const failed = (e: unknown) => { if (alive) setLoadErr({ status: e instanceof ApiError ? e.status : 0, message: (e as Error).message }); };
    const tail = { limit: THREAD_PAGE };
    const loadMirror = () => api.mirror(id, tail).then((m) => {
      if (!alive) return;
      setMirror(m.mirror); setThread(m.snapshot); setMore(hasOlderThan(m.snapshot));
    }, (e2) => {
      // The list said tmux, devd says it is a chat session now: its thread, by the probe.
      if (knownRuntime === "tmux" && e2 instanceof ApiError && e2.status === 409 && e2.message === "not-a-tmux-session") { probe(); return; }
      if (alive) setMirrorFailed(true);
      failed(e2);
    });
    // Unknown runtime (the list not loaded yet, an older devd): /thread answers 409 for a tmux session.
    const probe = () => api.thread(id, tail).then(
      (t) => { if (alive) { setThread(t); setMore(hasOlderThan(t)); } },
      (e) => {
        if (!(e instanceof ApiError && e.status === 409 && e.message === "not-a-chat-session")) { failed(e); return; }
        void loadMirror();
      },
    );
    if (knownRuntime === "tmux") void loadMirror();
    else void probe();
    return () => { alive = false; };
  }, [id]);

  // The session a page back was asked for: its answer is dropped if the page opened another one meanwhile.
  const opened = useRef(0);
  useEffect(() => { opened.current++; }, [id]);
  const loadOlder = async () => {
    const asked = opened.current;
    const t = threadRef.current;
    const beforeSeq = t ? olderBeforeSeq(t) : null;
    if (beforeSeq === null) { setMore(false); return; }
    const opts = { beforeSeq, limit: THREAD_PAGE };
    const page = mirrorRef.current !== null ? (await api.mirror(id, opts)).snapshot : await api.thread(id, opts);
    if (opened.current !== asked) return;
    const older = hasOlderThan(page);
    setThread(olderUpdate(page, older, () => held.current));
    setMore(older);
  };

  const { paused, badFrame } = useEventStream({
    sessionId: id,
    enabled: thread !== null,
    mirror: mirrored,
    // devd repeats the info on every (re)connect: a refused send's lock goes only when the pane really changed.
    onMirror: (info) => {
      const prev = mirrorRef.current;
      if (prev && (prev.sendBlock?.code !== info.sendBlock?.code || prev.activity !== info.activity)) setSendLock(null);
      setMirror(info);
    },
    afterSeq: () => threadRef.current!.lastSeq,
    // Held state goes in by key, so an updater run twice (StrictMode) holds the same thing once.
    onSnapshot: (m) => setThread((t) => {
      if (!t) return t;
      const r = mergeLive(t, m, moreRef.current, held.current);
      held.current = r.held;
      return r.thread;
    }),
    onThread: (e) => setThread((t) => {
      if (!t) return t;
      const r = applyLive(t, e, moreRef.current, held.current);
      held.current = r.held;
      return r.thread;
    }),
    onNotice: (item) => setThread((t) => (t ? applyNotice(t, item) : t)),
    onEffort: (effort) => setThread((t) => (t ? applyEffort(t, effort) : t)),
    onCommands: (commands) => setThread((t) => (t ? applyCommands(t, commands) : t)),
  });

  // Opening the page marks the thread seen; so does a run ending while the user looks at it, and coming back to
  // the tab or window. Opening and coming back are looks: they post even when nothing new arrived, since devd
  // restarts the inbox's auto-settle clock on them (seenToPost). One post per open (`openedId`, which also keeps
  // StrictMode's second effect run quiet) and per return (focus and visibilitychange arrive together: FOCUS_LOOK_GAP_MS).
  const loaded = thread !== null;
  const ended = thread ? lastEndedSeq(thread) : 0;
  const openedId = useRef<string | null>(null);
  const lastReturn = useRef(-Infinity);
  useEffect(() => {
    // A mirror has no seen marker (the inbox shows tmux sessions by their hooks).
    if (mirrored) return;
    const markSeen = (look: boolean) => {
      const t = threadRef.current;
      if (!t || document.visibilityState !== "visible") return;
      const seq = seenToPost(t, look);
      if (seq === null) return;
      api.markSeen(id, seq).then(() => setSeenErr(null), (e) => setSeenErr((e as Error).message));
    };
    const opening = loaded && openedId.current !== id;
    if (opening) openedId.current = id;
    markSeen(opening);
    const onReturn = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastReturn.current < FOCUS_LOOK_GAP_MS) return;
      lastReturn.current = Date.now();
      markSeen(true);
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [id, loaded, ended, mirrored]);

  // A tmux session has no thread seen marker: looking at it clears its finish in the inbox (POST /seen).
  useTmuxSeen(id, mirrored || mirrorFailed);

  // Follow the conversation while the user is at its end (any change: text, tool output, a resolved request);
  // leave them alone when they scrolled up.
  const lastSeq = thread?.lastSeq ?? 0;
  const running = mirror ? mirror.activity === "busy" : thread ? activeRun(thread) !== undefined : false;
  // The thread's end says the agent is at work (the terminal's own status for a tmux session), as the CLI's spinner line
  // does, whether or not a call shows its own progress above; not under an open question, which waits on the owner.
  const working = running && thread !== null && thread.items.length > 0 && thread.pending.length === 0;
  const atEnd = useRef(true);
  useEffect(() => {
    const onScroll = () => { atEnd.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160; };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // To the page's end, not the marker's: the sticky composer would cover the last lines.
  useLayoutEffect(() => {
    if (atEnd.current && bottom.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [lastSeq, working]);
  // The composer's toolbar loads after the thread and can wrap to more lines (a phone): keep the end in view.
  const composerBox = useRef<HTMLDivElement | null>(null);
  // Also called by the changes card, which loads after the thread and adds its height below the last answer.
  const pinEnd = useCallback(() => { if (atEnd.current) window.scrollTo({ top: document.documentElement.scrollHeight }); }, []);
  useEffect(() => {
    const el = composerBox.current;
    if (!el) return;
    const ro = new ResizeObserver(pinEnd);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loaded]);

  // A tmux session's entry in this browser's remembered tabs (tmuxTab.ts), once its mirror (or the mirror's failure)
  // and its row are here.
  const memoryKey = (mirrored || mirrorFailed) && session ? tabKey(id, session.created_at) : null;
  const unsupported = mirror ? mirrorUnsupported(mirror) : null;
  // Why Chat cannot show this tmux session; the terminal it opens on instead says so in its header.
  const chatUnavailable = unsupported ?? (mirrorFailed && loadErr ? `Could not load the terminal's conversation: ${loadErr.message}` : null);
  // It opens on the tab last chosen for it, else Chat; a Chat that cannot be shown opens Terminal. Once: the stream's
  // later mirror states, or a tab the user already picked, are left alone.
  const readable = chatUnavailable === null;
  useEffect(() => {
    if (memoryKey !== null) setTabState((st) => autoOpen(st, browserStorage, memoryKey, readable));
  }, [memoryKey, readable]);
  // The user's own switch; a tmux session remembers it for next time (a chat session has no Terminal to remember).
  const choose = (next: TmuxTab) => setTabState(userChoose(browserStorage, memoryKey, next));
  const mirrorLine = mirror ? mirrorNotice(mirror, sendLock) : null;
  const openTerminal = (
    <Button type="button" variant="outline" size="sm" className="flex-none" onClick={() => { setSendLock(null); choose("terminal"); }}>Open terminal</Button>
  );
  // devd searches the session's repo once the session is known.
  const vpsRepo = session !== undefined;
  const searchFiles = useMemo(() => (vpsRepo ? (q: string) => api.sessionFiles(id, q) : undefined), [id, vpsRepo]);
  const title = session?.name?.trim() || (session ? `${session.project}/${session.repo}` : id);
  // The header names the thread like a breadcrumb: where it runs, then what it is called, as in the inbox
  // (threadHeading). null while the thread loads (no nickname): the crumb alone stands in.
  const heading = threadHeading(id, session, thread?.items, more ? { topic: thread?.topic } : undefined);
  // The tooltip's whole first message is known only when the thread's start is loaded.
  const firstMessage = more ? undefined : thread?.items.find((i) => i.kind === "user" && i.text !== "")?.text;
  // An older devd sends no topic: say so once rather than quietly naming the thread "repo #n" (devd and the dashboard
  // ship together, so this is a deploy in progress).
  const noTopic = more && thread !== null && !("topic" in thread);
  useEffect(() => { if (noTopic) console.warn("devd sent no thread topic: the heading names the repo until the thread's start is loaded"); }, [noTopic]);
  const view = useMemo(() => (thread ? tailView(thread.items.filter((i) => !isHousekeepingNotice(i)), more, thread.runs, thread.pending) : null), [thread, more]);
  useEffect(() => { document.title = `devbox · ${heading ?? id}`; }, [id, heading]);
  const place = session ? `${session.project} / ${session.repo}` : null;

  return (
    <div className="flex min-h-[calc(100dvh-12rem)] flex-col">
      {/* Pinned at the top (a thread page has no mobile app bar); it spans main's padding so text scrolls under an
          opaque bar with a hairline, not beside it. */}
      <header className="sticky top-0 z-20 -mx-4 -mt-6 mb-6 flex min-h-14 min-w-0 items-center gap-2 border-b border-border bg-background px-4 py-2 sm:-mx-6 sm:px-6 lg:-mx-10 lg:-mt-8 lg:px-10 lg:py-3">
        <Link to="/" aria-label="Back to Inbox" title="Inbox"
          className="-ml-1.5 grid size-8 flex-none place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Link>
        {/* On a phone the crumb gives way to the title; from sm it leads the row. */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {place && heading !== null && (
            <>
              <span className="hidden flex-none truncate text-sm text-muted-foreground sm:inline">{place}</span>
              <span className="hidden text-muted-foreground/50 sm:inline" aria-hidden="true">/</span>
            </>
          )}
          {heading !== null
            ? <h1 className="min-w-0 truncate text-sm font-medium text-foreground" title={session?.name?.trim() || (firstMessage?.split("\n")[0] ?? heading)}>{heading}</h1>
            : <h1 className="min-w-0 truncate text-sm text-muted-foreground">{place}</h1>}
        </div>
        <div className="flex flex-none items-center gap-2">
          {running && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" aria-hidden="true" />running
            </span>
          )}
          <Tabs value={tab} onValueChange={(v) => choose(v as TmuxTab)}>
            {/* Compact segments; min-h-0! beats the global 44px phone button height, which made the active segment
                overflow the track and draw a double border. */}
            {/* On a phone the segments are icons (named for screen readers) so the title keeps the row. */}
            <TabsList className="h-8 rounded-md p-0.5">
              {([["chat", "Chat", MessageSquare], ["terminal", "Terminal", SquareTerminal]] as const).map(([v, label, Icon]) => (
                <TabsTrigger key={v} value={v} aria-label={label} title={label}
                  className="min-h-0! rounded-[5px] px-2 text-[13px] sm:px-3 dark:data-[state=active]:border-transparent dark:data-[state=active]:bg-foreground/10">
                  <Icon className="size-3.5 sm:hidden" aria-hidden="true" />
                  <span className="hidden sm:inline">{label}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      </header>

      {tab === "terminal" && (
        <Suspense fallback={null}>
          <Terminal id={id} tmux="main" title={title} onClose={() => choose("chat")}
            headerExtra={chatUnavailable && <span role="status" className="min-w-0 truncate text-xs text-amber-300" title={chatUnavailable}>{chatUnavailable}</span>} />
        </Suspense>
      )}

      {(paused || badFrame) && (
        <p role="status" className="mx-auto mb-3 w-full max-w-[42rem] rounded-md border border-amber-600/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
          {paused ? "live updates paused — reconnecting" : `live update dropped: ${badFrame} — reload to catch up`}
        </p>
      )}
      {notice && <p role="status" className="mx-auto mb-3 w-full max-w-[42rem] text-sm text-muted-foreground">{notice}</p>}
      <SettleProblem className="mx-auto mb-3 w-full max-w-[42rem]" />
      {seenErr && <p role="alert" className="mx-auto mb-3 w-full max-w-[42rem] text-sm text-destructive">could not mark the thread as seen: {seenErr}</p>}

      {loadErr ? (
        <div className="flex items-center gap-3">
          <p role="alert" className="text-sm text-destructive">Could not load the {mirrorFailed ? "terminal's conversation" : "thread"}: {loadErr.message}</p>
          {mirrorFailed && openTerminal}
        </div>
      ) : unsupported !== null ? (
        <EmptyState title={unsupported} hint="Its agent runs in the terminal." action={openTerminal} />
      ) : !thread ? (
        <RowsSkeleton rows={4} />
      ) : (
        <>
          <div className="mx-auto w-full max-w-[42rem] flex-1">
            {thread.items.length === 0
              ? <EmptyState title="No messages yet" hint={mirrored ? "The agent's conversation in the terminal shows up here." : "Write the first message below."} />
              : <>
                <OlderItems firstSeq={thread.items[0]?.seq} more={more} load={loadOlder} />
                <MessageList sessionId={id} mirrored={mirrored} items={view!.items} partialRun={view!.partialRun} runs={thread.runs} pending={thread.pending} queued={queuedRunIds(thread)} critic={criticRunIds(thread)} onAnswer={(rid, a) => mirrored ? api.answerMirrorRequest(id, rid, a).then(() => {}) : api.answerRequest(id, rid, a)} onLayout={pinEnd} />
              </>}
            {/* An older devd sends no queue. */}
            <QueuedMessages sessionId={id} texts={mirror?.queued ?? []} />
            {working && (
              <p role="status" className="mt-4 flex items-center gap-1.5 text-sm text-muted-foreground sm:mt-5">
                <Loader2 className="size-3.5 flex-none animate-spin" aria-hidden="true" />Working…
              </p>
            )}
            {thread.background.length > 0 && (
              <p className="mt-3 text-xs text-muted-foreground">background: {thread.background.map((b) => b.label).join(", ")}</p>
            )}
            <div ref={bottom} />
          </div>
          {/* Above the mobile bottom bar (h-16); from lg there is none. The transcript fades into the dock in the strip
              above it; in dark the dock is a faintly tinted band (one floor for the box), in light the page itself.
              The negative bottom margin cancels main's bottom padding (App.tsx pb-24 / lg:pb-10), which would otherwise
              leave a gap under the dock at the end of the thread. */}
          <div ref={composerBox} className="sticky bottom-16 z-10 -mx-4 -mb-8 mt-8 bg-[var(--dock)] px-4 pb-3 pt-3 [--dock:var(--background)] before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-gradient-to-t before:from-[var(--dock)] before:to-transparent sm:-mx-6 sm:px-6 lg:bottom-0 lg:-mx-10 lg:-mb-10 lg:px-10 lg:pb-5 dark:[--dock:color-mix(in_oklab,var(--muted)_35%,var(--background))]">
            <div className="mx-auto w-full max-w-[42rem]">
              {mirror ? (
                // The terminal's agent: what is typed here goes into its pane. No switchers (mirrorComposerProps).
                <Composer
                  running={false} onStop={async () => {}}
                  onSend={async (text, images) => {
                    // Uploaded first: a failed upload typed nothing, so it is the composer's error, not "may have arrived".
                    // Only an offline Mac locks here: the image is fine, it can go once the Mac answers.
                    const paths: string[] = [];
                    try {
                      for (const image of images) paths.push((await api.uploadThreadImage(id, image)).path);
                    } catch (e) {
                      const offline = mirrorMacOffline(e);
                      if (!offline) throw e;
                      setSendLock(offline);
                      return false;
                    }
                    return sendToMirror(() => api.sendMirrorMessage(id, mirrorMessageText(text, paths)), setSendLock, () => choose("terminal"));
                  }}
                  {...mirrorComposerProps(mirror)}
                  notices={<>
                    {mirror.goal && <div className={mirrorLine ? "mb-1.5" : undefined}><GoalLine goal={mirror.goal} /></div>}
                    {/* Always mounted, only its text changes, so screen readers hear each new line once. */}
                    <p role="status" className="sr-only">{mirrorLine ? `${mirrorLine.kind === "prompt" ? "Waiting for you in the terminal: " : ""}${mirrorLine.text}` : ""}</p>
                    {mirrorLine && (
                      <div className={`flex items-center gap-3 rounded-md border px-3 py-2 text-sm ${mirrorLine.kind === "prompt"
                        ? "border-amber-600/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        : "border-border bg-muted/50 text-muted-foreground"}`}>
                        <span className="min-w-0 flex-1">{mirrorLine.kind === "prompt" ? <><span className="font-medium">Waiting for you in the terminal:</span> {mirrorLine.text}</> : mirrorLine.text}</span>
                        {openTerminal}
                        {mirrorLine.dismissible && (
                          <Button type="button" variant="ghost" size="icon-sm" className="flex-none" aria-label="Dismiss" title="Dismiss" onClick={() => setSendLock(null)}>
                            <X className="size-4" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    )}
                  </>}
                />
              ) : (
              // Keyed: another session's page starts with none of this one's target, menus or notes.
              <Switchers key={id} sessionId={id} thread={thread}>
                {({ menus, status }) => (
                  <Composer
                    running={running} onStop={() => api.interrupt(id)}
                    onSend={async (text, images) => {
                      const paths: string[] = [];
                      for (const image of images) paths.push((await api.uploadThreadImage(id, image)).path);
                      await api.sendMessage(id, text, paths);
                    }}
                    controls={menus} notices={status}
                    commands={thread.commands} searchFiles={searchFiles}
                  />
                )}
              </Switchers>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Route /s/:id — a chat session: its conversation, and the tmux terminal of the same container as a tab. */
export function SessionPage() {
  const { id } = useParams();
  if (!id) return null; // the router does not route here without :id, this is just for the types
  return <ChatPage key={id} id={id} />;
}
