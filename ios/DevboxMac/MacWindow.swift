import SwiftUI

/// One Mac window: the inbox as the sidebar, the selected thread as the detail. The selected thread is the window's
/// scene value, so `openWindow(value:)` focuses the window that shows it. Every window reports its thread to
/// `ThreadWindows`, and the first window of a launch reopens the threads the last run had open.
struct MacWindow: View {
    static let sceneId = "thread"

    @Binding var thread: String?
    @EnvironmentObject private var state: MacAppState
    @EnvironmentObject private var appModel: AppModel
    @Environment(\.openWindow) private var openWindow
    /// Identifies this window to `ThreadWindows` while it is open (the restore list holds threads, not windows).
    @State private var windowId = UUID().uuidString
    @State private var newSession = false
    /// Set by ⌘F; the sessions sidebar focuses its search field and clears it, also when ⌘F first had to leave the
    /// dashboard (the sidebar then appears with it already set).
    @State private var findPending = false
    /// The dashboard page this window shows; nil while it shows the sessions (the inbox and a thread).
    @State private var page: MacDashboardPage?

    var body: some View {
        MacWindowContent(thread: $thread, page: $page, newSession: $newSession, findPending: $findPending)
            .safeAreaInset(edge: .top) {
                if let problem = state.restoreNotice {
                    HStack {
                        Label(problem, systemImage: "exclamationmark.triangle").font(Theme.F.meta)
                        Spacer()
                        Button("Dismiss") { state.restoreNotice = nil }
                    }
                    .padding(8)
                    .background(Theme.C.warn.opacity(0.18))
                }
            }
            // The app restores its windows itself (ThreadWindows); macOS restoring them too would double them.
            .background(WindowConfigurator { window in
                window.isRestorable = false
                #if DEBUG
                if let size = FixtureMode.windowSize {
                    window.setFrame(NSRect(origin: window.frame.origin, size: size), display: true)
                    // A screenshot run shows the window as the user sees it in use: key, not dimmed as inactive.
                    NSApp.activate(ignoringOtherApps: true)
                    window.makeKeyAndOrderFront(nil)
                }
                #endif
            })
            .onAppear {
                state.setOpenWindow(openWindow)
                state.windows.show(window: windowId, thread: thread)
                let plan = state.windows.restorePlan(current: thread)
                if let adopt = plan.adopt { thread = adopt }
                for id in plan.open { openWindow(value: id) }
            }
            .onChange(of: thread) { _, id in state.windows.show(window: windowId, thread: id) }
            // ⌘N and ⌘F (DevboxMacApp's commands) act on the key window; without a configured devd they are disabled.
            .focusedSceneValue(\.macWindowActions, appModel.client == nil ? nil
                               : MacWindowActions(newSession: { newSession = true },
                                                  find: { page = nil; findPending = true },
                                                  toggleDashboard: { page = page == nil ? .initial : nil },
                                                  inDashboard: page != nil))
            // A thread brought forward (a notification, a link, Open in New Window) shows the thread, not the dashboard.
            .onReceive(state.focusedThread) { page = MacWindow.page(page, afterFocusOn: $0, showing: thread) }
            .onDisappear { state.windows.close(window: windowId) }
    }
}

/// The window's sidebar and detail, apart from the window's own bookkeeping (MacWindow), so the offscreen screenshot
/// test can host it without opening or restoring windows.
struct MacWindowContent: View {
    @Binding var thread: String?
    @Binding var page: MacDashboardPage?
    @Binding var newSession: Bool
    @Binding var findPending: Bool
    @EnvironmentObject private var state: MacAppState
    @EnvironmentObject private var appModel: AppModel
    /// Logs the sidebar's layout when it rests inconsistent, with what happened in the window just before.
    @State private var diagnostics = MacSidebarDiagnostics()
    /// A chat image opened over the window (MacImageLightbox).
    @State private var lightbox: NSImage?
    /// Asks the shown session's composer to take the keyboard (\.composerFocus): a new value for each session picked
    /// with the pointer, so what he types next is its prompt. nil after ↑/↓, which stay in the sidebar.
    @State private var composerFocus: Int?

    /// The event that changed the selection is ↑ or ↓ in the sidebar.
    private static func byArrowKey(_ event: NSEvent?) -> Bool {
        guard let event, event.type == .keyDown else { return false }
        return event.specialKey == .upArrow || event.specialKey == .downArrow
    }

    var body: some View {
        if let client = appModel.client, let inbox = state.inbox, let live = state.live, let usage = state.usage {
            NavigationSplitView {
                Group {
                    if page != nil {
                        MacDashboardSidebar(store: inbox, page: $page, back: { page = nil })
                    } else {
                        MacInboxSidebar(store: inbox, usage: usage, selection: $thread, findPending: $findPending,
                                        newSession: { newSession = true }, openDashboard: { page = .initial },
                                        openLimits: { page = .subscriptions })
                    }
                }
                .navigationSplitViewColumnWidth(min: 260, ideal: 300)
            } detail: {
                if let page {
                    MacDashboardDetail(page: page, client: client, openChat: { id in
                        thread = id
                        self.page = nil
                    })
                } else if let id = thread, let endedId = InboxView.endedId(fromTag: id) {
                    // An ended session's transcript; continuing it selects the new session in this window, while the
                    // transcript is still what it shows.
                    EndedTranscriptScreen(endedId: endedId, client: client) { if thread == id { thread = $0 } }
                        .id("\(id)|\(appModel.clientIdentity)")
                } else if let id = thread {
                    MacThreadDetail(threadId: id, client: client, inbox: inbox)
                        .id("\(id)|\(appModel.clientIdentity)")
                } else {
                    ContentUnavailableView {
                        Label("No thread open", systemImage: "bubble.left.and.bubble.right").symbolRenderingMode(.hierarchical)
                    } description: {
                        Text("Pick a thread on the left, or start one with ⌘N.")
                    } actions: {
                        Button("New Session") { newSession = true }
                    }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Theme.C.background)
                        .toolbarBackground(Theme.C.background, for: .windowToolbar)
                        .toolbarBackground(.visible, for: .windowToolbar)
                }
            }
            .environmentObject(live)
            .environment(\.macSidebarDiagnostics, diagnostics)
            .environment(\.showImage) { image in withAnimation(.easeOut(duration: 0.15)) { lightbox = image } }
            .environment(\.composerFocus, composerFocus)
            .overlay {
                if let lightbox {
                    MacImageLightbox(image: lightbox) { withAnimation(.easeOut(duration: 0.15)) { self.lightbox = nil } }
                }
            }
            // The image belongs to the thread it was opened from.
            .onChange(of: thread) { lightbox = nil }
            .onChange(of: thread) { composerFocus = Self.byArrowKey(NSApp.currentEvent) ? nil : (composerFocus ?? 0) + 1 }
            .onChange(of: page) { lightbox = nil }
            .sheet(isPresented: $newSession) {
                // The iPhone's cascade with the Mac's own layout and devd's progress; the new session opens in this window.
                MacNewSessionSheet(actions: SessionActions(client: client), onStarted: { await live.refreshNow() },
                                   onOpen: { id in
                                       thread = id
                                       page = nil
                                   })
                    .environmentObject(live)
            }
        } else {
            switch appModel.configState {
            case .notConfigured:
                NavigationStack { SettingsScreen() }
            case .unknown:
                ContentUnavailableView {
                    Label("Couldn't load the saved sign-in", systemImage: "key.slash")
                } actions: {
                    Button("Try again") { appModel.reloadConfiguration() }
                    SettingsLink { Text("Open Settings") }
                }
            case .configured:
                ProgressView()
            }
        }
    }
}

/// The inbox as the sidebar: one list of what is not on a shelf (InboxView.list), each row with a mark only
/// when it has something to say, and the working, snoozed and settled shelves pinned to the bottom over the footer,
/// collapsed until opened (each window remembers which). Rows are MacInboxRow, with the latest message only for a row
/// that asks something and in Working and Snoozed, and their times tick every 15 s. A row settles in one gesture:
/// its ✓ on hover, or ⌘⇧S on the selection; the notice under the list then offers ⌘Z (MacSettler). Above them: the
/// search field (⌘F) and New session (⌘N). ↑/↓ move the selection (List); the context menu has the row actions and
/// "Open in New Window". A tmux session's finish clears when it is looked at (`markSeen`).
struct MacInboxSidebar: View {
    @ObservedObject var store: InboxStore
    /// The usage bars under the shelves (MacAppState polls it).
    @ObservedObject var usage: UsageBarsStore
    @Binding var selection: String?
    /// ⌘F was pressed in this window: focus the search field, then clear it.
    @Binding var findPending: Bool
    let newSession: () -> Void
    let openDashboard: () -> Void
    /// The dashboard's AI limits page, from the usage bars.
    let openLimits: () -> Void
    @EnvironmentObject private var state: MacAppState
    /// The shelves' open state, kept per window; they start shut, and one opens at a time (`openShelf`).
    @SceneStorage("macShelfWorkingOpen") private var workingOpen = MacSidebarLayout.startsOpen("Working")
    @SceneStorage("macShelfSnoozedOpen") private var snoozedOpen = MacSidebarLayout.startsOpen("Snoozed")
    @SceneStorage("macShelfSettledOpen") private var settledOpen = MacSidebarLayout.startsOpen("Settled")
    @State private var actionsFor: InboxItem?
    /// A settle of the selected row on its way (devd may ask first), and the selection move once it lands.
    @State private var follow = MacSettleFollow()
    /// The terminal's F9 actions in the row menu (MacSessionActions.swift).
    @StateObject private var sessionActions = MacSessionActions()
    @State private var query = ""
    @FocusState private var searching: Bool
    @State private var sidebarHeight: CGFloat = 0
    /// The tools' and the footer's heights: the shelves leave the list room under the one and over the other.
    @State private var toolsHeight: CGFloat = 0
    @State private var footerHeight: CGFloat = 0
    /// The pinned shelves' rows' list height with the rows it was measured with (macOS 15+); see `shelfContent`.
    @State private var shelfMeasure: MacSidebarLayout.ShelfMeasure?
    /// The shelves' header strip's height, over their rows.
    @State private var stripHeight: CGFloat = 0
    /// Which of the two lists has the keyboard, so ↑/↓ can carry it across their seam.
    @FocusState private var focusedList: MacSidebarLayout.Part?
    /// Key, active or inactive: a tmux session in a window that becomes key again is being looked at.
    @Environment(\.controlActiveState) private var activeState
    /// This sidebar's window, once it is in one.
    @State private var window: ObjectIdentifier?
    /// The window's layout diagnostics (MacWindowContent's); nil outside a window that has them.
    @Environment(\.macSidebarDiagnostics) private var diagnostics

    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            let now = InboxView.ms(context.date)
            let shown = store.items?.filter { InboxView.matches($0, query) }
            let g = shown.map(InboxView.group)
            let list = g.map(InboxView.list) ?? []
            let pinned = g.map { InboxView.shelves($0, ended: store.ended.filter { InboxView.matches($0, query) }, endedError: store.endedError) } ?? []
            // Selection ids: a transcript row's is its tag (InboxView.endedTag), so ↑/↓ and the height count it too.
            let shelfRows = visibleRows(pinned).map(\.id)
            let usageHeight = UsageBarsBlock.height(rows: usage.rows(now: now), stale: usage.stale)
            // Rows squeezed to no height (a short window, the headers first) are out of ↑/↓'s reach.
            let seam = (list: list.map(\.sessionId),
                        shelves: shelfSize(shelfLayout(pinned, rows: shelfRows, usageHeight: usageHeight)).rows > 0 ? shelfRows : [])
            ScrollViewReader { proxy in List(selection: $selection) {
                if store.paused || store.badFrame != nil {
                    Text(store.paused ? "Live updates paused — refreshing every 5 s\(store.loadError.map { " (last refresh failed: \($0))" } ?? "")"
                         : "Live update dropped: \(store.badFrame ?? "")")
                        .font(Theme.F.meta)
                        .foregroundStyle(Theme.C.warnText)
                        .listRowSeparator(.hidden)
                }
                if let shown {
                    if shown.isEmpty, filtering {
                        Text("No session matches “\(query)”").font(.callout).foregroundStyle(Theme.C.mutedForeground)
                    } else if list.isEmpty, !filtering {
                        Label { Text("Nothing waiting for you") } icon: { Image(systemName: "checkmark.circle").foregroundStyle(InboxTone.doneIcon) }
                            .font(.callout)
                            .foregroundStyle(Theme.C.mutedForeground)
                            .padding(.vertical, 4)
                    } else {
                        rows(list, now: now, inList: true)
                    }
                } else if let error = store.loadError {
                    Label { Text("Can't load the inbox: \(error)") } icon: { Image(systemName: "exclamationmark.triangle") }
                        .font(Theme.F.meta)
                        .foregroundStyle(Theme.C.dangerText)
                } else {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading the inbox…").foregroundStyle(Theme.C.mutedForeground)
                    }
                    .font(.callout)
                    .padding(.vertical, 6)
                }
            }
            .listStyle(.sidebar)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { diagnostics?.geometry.mainList = $0 }
            .onGeometryChange(for: EdgeInsets.self) { $0.safeAreaInsets } action: { diagnostics?.listSafeArea = $0 }
            .modifier(MacListScroll { diagnostics?.geometry.scroll = $0 })
            .focused($focusedList, equals: .list)
            .onKeyPress(.downArrow) { cross(down: true, seam) }
            .onChange(of: focusedList) { _, part in reveal(in: part, .list, proxy) }
            } // ScrollViewReader
            // An opaque sidebar, one tone with the window, instead of the translucent material.
            .scrollContentBackground(.hidden)
            .background(MacTone.sidebar)
            .safeAreaInset(edge: .top, spacing: 0) {
                tools.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { toolsHeight = $0; diagnostics?.geometry.tools = $0 }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 0) {
                    shelves(pinned, rows: shelfRows, usageHeight: usageHeight, now: now, seam: seam)
                    VStack(spacing: 0) {
                        MacSettleNotice(settler: state.settler) { Task { await state.settler.undo(in: store) } }
                        footer
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footerHeight = $0; diagnostics?.geometry.footer = $0 }
                }
            }
            .environment(\.inboxShowsAgent, store.items.map(InboxView.mixedAgents) ?? false)
            .environment(\.inboxBadgeSlots, store.badgeSlots)
            .task { await store.loadBadgeSlots() }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
            if abs($0 - sidebarHeight) > 1, sidebarHeight > 0 { diagnostics?.record("height \(Int($0))") }
            sidebarHeight = $0
            diagnostics?.geometry.sidebar = $0
        }
        .navigationTitle("Inbox")
        .onChange(of: findPending, initial: true) { _, pending in
            guard pending else { return }
            searching = true
            findPending = false
        }
        .sheet(item: $actionsFor) { item in
            InboxRowActions(item: item, store: store) { settle(item) }.frame(minWidth: 360, minHeight: 320)
        }
        .modifier(SettleConfirmation(settler: state.settler, store: store, window: window))
        .macSessionActions(sessionActions, inbox: store)
        .focusedSceneValue(\.macSettle, settleAction)
        .modifier(MacSettleFocus(settler: state.settler) { Task { await state.settler.undo(in: store) } })
        // ⌘Z is taken only in a window whose sidebar shows the notice (MacAppState).
        .background(WindowConfigurator { w in DispatchQueue.main.async { window = ObjectIdentifier(w); diagnostics?.window = w } })
        .onChange(of: window) { old, new in
            if let old { state.settler.leftSidebar(window: old) }
            if let new { state.settler.showingSidebar(window: new) }
        }
        .onDisappear {
            if let window { state.settler.leftSidebar(window: window) }
            // Its measures go with it (the dashboard's sidebar, or the column collapsed): nothing stale is judged.
            diagnostics?.geometry = .init()
            diagnostics?.record("sessions sidebar hidden")
        }
        // The selected row settled (now, or after devd's question): the selection moves on as the row leaves.
        .onReceive(state.settler.$notice) { notice in follow.landed(notice?.sessionId, selection: &selection, parts: shownParts) }
        .onReceive(state.settler.$abandoned) { id in follow.abandoned(id) }
        // Seen only in the window the owner is using. The selected row is marked only where that leaves it in place
        // (MacSettler.seenMoves); otherwise when he leaves it, so no row jumps from under the pointer.
        .onChange(of: selection) { old, new in
            diagnostics?.selection = (new, part(of: new))
            diagnostics?.record("select \(old ?? "none") -> \(new ?? "none") in \(part(of: new))")
            // The move after a settle is not his: the notice (kept for VoiceOver) and ⌘Z stay, and nothing is seen.
            guard follow.byOwner(new) else { return }
            state.settler.actionTaken()
            // Not key: a selection changed from elsewhere (a notification, a link) is no look, so the row left is
            // not marked either. Its finish then stays until he picks it again; better than clearing one unseen.
            guard activeState == .key else { return }
            markSeen(old)
            markSeen(new, selected: true, look: true)
        }
        // Not a look: the selected row changed under him (an inbox update), so an idle one is not posted again. A new
        // selection is the handler above's (which a move after a settle skips).
        .onChange(of: selectedItem?.attention.section) { old, section in
            guard let selection, old != nil, old != section else { return }
            diagnostics?.selection = (selection, part(of: selection))
            diagnostics?.record("\(selection) \(old.map { "\($0)" } ?? "none") -> \(section.map { "\($0)" } ?? "gone") in \(part(of: selection))")
        }
        .onChange(of: selectedItem) { old, item in
            guard follow.isUpdate(from: old?.sessionId, to: item?.sessionId), activeState == .key else { return }
            markSeen(item?.sessionId, selected: true)
        }
        .onChange(of: activeState) { _, active in if active == .key { markSeen(selection, selected: true, look: true) } }
        .onAppear { if activeState == .key { markSeen(selection, selected: true, look: true) } }
    }

    private var selectedItem: InboxItem? { selection.flatMap { id in store.items?.first { $0.sessionId == id } } }

    /// Which part of the sidebar shows the row `id`, for the diagnostics?.
    private func part(of id: String?) -> String {
        guard let id else { return "none" }
        let parts = shownParts
        return parts.list.contains(id) ? "list" : parts.shelves.contains(id) ? "shelves" : "none"
    }

    /// ⌘⇧S for the selected row; nil when nothing selected can be settled.
    private var settleAction: MacSettleAction? {
        guard let item = selectedItem, MacSettler.canSettle(item) else { return nil }
        return MacSettleAction { settle(item) }
    }

    private func settle(_ item: InboxItem) {
        follow.settle(item.sessionId, selection: selection, parts: shownParts)
        Task { await state.settler.settle(item, in: store, window: window) }
    }

    /// The rows' ids as the sidebar shows them: the list, and the open shelves' rows.
    private var shownParts: MacSettleFollow.Parts {
        guard let items = store.items else { return .init(list: [], shelves: []) }
        let g = InboxView.group(items.filter { InboxView.matches($0, query) })
        let pinned = InboxView.shelves(g, ended: store.ended.filter { InboxView.matches($0, query) }, endedError: store.endedError)
        return .init(list: InboxView.list(g).map(\.sessionId), shelves: visibleRows(pinned).map(\.id))
    }

    /// `look`: he opened the row or came back to the window; an idle tmux session then records the look (devd
    /// restarts its auto-settle clock), once per look (InboxSettler.look).
    private func markSeen(_ id: String?, selected: Bool = false, look: Bool = false) {
        guard let item = id.flatMap({ id in store.items?.first { $0.sessionId == id } }) else { return }
        if MacSettler.wantsSeen(item) {
            guard !(selected && MacSettler.seenMoves(item)) else { return }
            Task { await state.settler.seen(item, in: store) }
        } else if look, MacSettler.looks(item, on: .foreground) {
            Task { await state.settler.look(item, in: store) }
        }
    }

    /// Search and New session, above the list.
    private var tools: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(Theme.C.mutedForeground).accessibilityHidden(true)
                TextField("Search", text: $query)
                    .textFieldStyle(.plain)
                    .focused($searching)
                    .onExitCommand { query = ""; searching = false }
                if !query.isEmpty {
                    Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
                        .buttonStyle(.plain).foregroundStyle(Theme.C.mutedForeground)
                        .accessibilityLabel("Clear search")
                }
            }
            .font(.system(size: 13))
            .padding(.horizontal, 8).frame(height: 28)
            .background(Theme.C.foreground.opacity(0.06), in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(searching ? Theme.C.link.opacity(0.6) : .clear))
            .help("Search sessions (⌘F)")
            Button(action: newSession) {
                // The field's twin: same height and fill, so the two read as one row of tools.
                Image(systemName: "square.and.pencil").font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Theme.C.foreground.opacity(0.8))
                    .frame(width: 28, height: 28)
                    .background(Theme.C.foreground.opacity(0.06), in: RoundedRectangle(cornerRadius: 7))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("New session (⌘N)")
            .accessibilityLabel("New session")
        }
        .padding(.horizontal, 12).padding(.bottom, 8)
        .background(MacTone.sidebar)
    }

    /// The Dashboard button and Settings (⌘,), anchored under the list; the connection only when it has a problem.
    private var footer: some View {
        MacSidebarFooter(store: store, showsConnection: false) { MacDashboardButton(action: openDashboard) }
    }

    /// What the footer says about the inbox's link to devd.
    static func connection(paused: Bool, loadError: String?, loaded: Bool) -> (text: String, color: Color) {
        if paused { return ("Reconnecting — refreshing every 5 s", InboxTone.action) }
        if !loaded, loadError != nil { return ("Can't reach devd", InboxTone.danger) }
        if !loaded { return ("Connecting…", Theme.C.mutedForeground) }
        return ("Connected", InboxTone.doneIcon)
    }

    /// The shelves, pinned under the list and over the footer, under a rule: what runs on its own, and
    /// what was put aside. The headers down to the open shelf's are a fixed strip, so they stay in view; under it a list
    /// of their own, sharing the selection, shows the open shelf's rows, so they sit under their own header, then the
    /// headers of the shelves after it (scrolling with the rows: past a long open shelf they are reached by scrolling,
    /// and Settled, the long one, is last, with no header after it) (while searching, every header is in the strip and the list has every shelf's
    /// matches), as tall as its content until the block reaches `shelfShare` of the sidebar and scrolling inside
    /// beyond that. Each account's weekly usage is
    /// the list's last section: inside the list, the bars count in its measured height and scroll with it, instead of
    /// growing the footer after the main list has taken its insets; with every shelf shut they sit right under the
    /// strip. Nothing, rule included, while every shelf is empty and no account is known.
    /// `rows`: the shown rows' ids (`visibleRows`), `usageHeight` the bars' (UsageBarsBlock.height).
    @ViewBuilder
    private func shelves(_ pinned: [InboxView.Shelf], rows: [String], usageHeight: CGFloat, now: Int,
                         seam: (list: [String], shelves: [String])) -> some View {
        if !pinned.isEmpty || usageHeight > 0 {
            let open = openShelf(in: pinned)
            let (strip, after) = MacSidebarLayout.splitHeads(pinned.map(\.label), open: filtering ? nil : open)
            let layout = shelfLayout(pinned, rows: rows, usageHeight: usageHeight)
            let size = shelfSize(layout)
            VStack(spacing: 0) {
                VStack(spacing: 0) {
                    ForEach(pinned.filter { strip.contains($0.label) }, id: \.label) { shelf in
                        head(shelf, open: open, in: pinned)
                    }
                }
                // The chevron where the rows' titles start, the count where they end (MacGroupHead's own trailing inset).
                .padding(.leading, 14).padding(.trailing, 2).padding(.bottom, pinned.isEmpty ? 0 : 6)
                // Its own height whatever the block is given: the rows under it give way, not the headers.
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { stripHeight = $0; diagnostics?.geometry.strip = $0 }
                if !rows.isEmpty || !after.isEmpty || usageHeight > 0 {
                    ScrollViewReader { proxy in
                        List(selection: $selection) {
                            // While searching, every shelf's matches under a heading of their own, in the strip's order.
                            ForEach(pinned, id: \.label) { shelf in
                                if filtering {
                                    Section { shelfRows(shelf, now: now) } header: {
                                        // The strip's look, in its muted colour rather than the list's vibrant one.
                                        Text(shelf.label).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.C.mutedForeground)
                                    }
                                } else if shelf.label == open {
                                    Section {
                                        shelfRows(shelf, now: now)
                                        ForEach(pinned.filter { after.contains($0.label) }, id: \.label) { later in
                                            // Lined up with the strip's headers: the sidebar list insets its rows' content
                                            // 16 pt more than the strip does.
                                            head(later, open: open, in: pinned)
                                                .padding(.leading, -2).padding(.trailing, -14)
                                                .listRowInsets(EdgeInsets())
                                                .selectionDisabled()
                                        }
                                    }
                                }
                            }
                            if usageHeight > 0 {
                                Section {
                                    // Insets of its own, so the row is as tall as the block says (the estimate counts on it).
                                    UsageBarsBlock(store: usage, now: now, open: openLimits)
                                        .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12))
                                        .selectionDisabled()
                                }
                            }
                        }
                        .listStyle(.sidebar)
                        // The headers after the open shelf's rows as low as the strip's, not a row's minimum.
                        .environment(\.defaultMinListRowHeight, 0)
                        .focused($focusedList, equals: .shelves)
                        .onKeyPress(.upArrow) { cross(down: false, seam) }
                        .onChange(of: focusedList) { _, part in reveal(in: part, .shelves, proxy) }
                    }
                    .scrollContentBackground(.hidden)
                    .modifier(MacListContentHeight { shelfMeasure = MacSidebarLayout.ShelfMeasure(layout: layout, height: $0) })
                    // Measured afresh when the list comes back, not sized by the rows it had before.
                    .onDisappear { shelfMeasure = nil }
                    .frame(height: size.rows)
                    // Between the strip and the rows; without a strip the block's own rule is there.
                    .overlay(alignment: .top) { if !pinned.isEmpty { rule } }
                }
            }
            .frame(height: size.block, alignment: .top)
            .clipped()
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { diagnostics?.geometry.shelf = $0 }
            .onDisappear { diagnostics?.geometry.shelf = 0; diagnostics?.geometry.strip = 0 }
            .background(MacTone.sidebar)
            .overlay(alignment: .top) { rule }
        }
    }

    private var rule: some View { Rectangle().fill(Theme.C.border).frame(height: 1 / 3).accessibilityHidden(true) }

    /// A shelf's header with its note (an error under it), one row in the list; a click opens it and shuts the others.
    private func head(_ shelf: InboxView.Shelf, open: String?, in pinned: [InboxView.Shelf]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            MacGroupHead(label: shelf.label, count: shelf.count, open: filtering || shelf.label == open) {
                toggle(shelf.label, in: pinned)
            }
            #if DEBUG
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                MacSidebarLayout.debugHeadFrames[shelf.label] = $0
            }
            #endif
            if let note = shelf.note {
                Text(note).font(Theme.F.meta).foregroundStyle(Theme.C.dangerText)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    // Wraps where the rows' text ends, as the header's count does.
                    .padding(.top, 4).padding(.trailing, 14)
            }
        }
    }

    /// What the shelves' list shows: the shown rows' ids (`visibleRows`), the headers after the open shelf's rows and
    /// the usage bars.
    private func shelfLayout(_ pinned: [InboxView.Shelf], rows: [String], usageHeight: CGFloat) -> MacSidebarLayout.ShelfLayout {
        let after = MacSidebarLayout.splitHeads(pinned.map(\.label), open: filtering ? nil : openShelf(in: pinned)).after
        return MacSidebarLayout.ShelfLayout(rows: rows, heads: after.count, usageHeight: usageHeight)
    }

    /// The shelves block's height and its rows' list's (MacSidebarLayout.shelfBlock), for what the list shows.
    private func shelfSize(_ layout: MacSidebarLayout.ShelfLayout) -> (block: CGFloat, rows: CGFloat) {
        let listed = !layout.rows.isEmpty || layout.heads > 0 || layout.usageHeight > 0
        let content = listed ? MacSidebarLayout.shelfContent(measured: shelfMeasure, layout: layout) : 0
        return MacSidebarLayout.shelfBlock(strip: stripHeight, rows: content, sidebar: sidebarHeight, chrome: toolsHeight + footerHeight)
    }

    private func shelfRows(_ shelf: InboxView.Shelf, now: Int) -> some View {
        ForEach(shelf.rows) { r in
            switch r {
            case .session(let item): row(item, now: now, preview: shelf.preview, inList: false)
            case .ended(let e): endedRow(e, now: now)
            }
        }
    }

    /// Moves the selection and the keyboard to the other list when ↑/↓ reaches the seam; elsewhere the list moves it.
    private func cross(down: Bool, _ seam: (list: [String], shelves: [String])) -> KeyPress.Result {
        guard let next = MacSidebarLayout.crossing(from: selection, down: down, list: seam.list, shelves: seam.shelves) else {
            return .ignored
        }
        selection = next
        focusedList = down ? .shelves : .list
        return .handled
    }

    /// Scrolls the selected row into view in the list that just took the keyboard (after ↑/↓ crossed into it); a row
    /// of the other list is not in this one, and scrolling to it does nothing.
    private func reveal(in part: MacSidebarLayout.Part?, _ list: MacSidebarLayout.Part, _ proxy: ScrollViewProxy) {
        guard part == list, let selection else { return }
        proxy.scrollTo(selection)
    }

    /// The search filters the rows (MacSidebarLayout.filters); a blank one shows the sidebar as it is.
    private var filtering: Bool { MacSidebarLayout.filters(query) }

    /// The rows the shelves show: the open one's (none while all are shut); while searching, every shelf's matches.
    private func visibleRows(_ pinned: [InboxView.Shelf]) -> [InboxView.ShelfRow] {
        let open = openShelf(in: pinned)
        return pinned.filter { filtering || $0.label == open }.flatMap(\.rows)
    }

    /// An ended session's transcript (Settled only): it opens read-only in the detail and only hides.
    private func endedRow(_ e: EndedSession, now: Int) -> some View {
        MacEndedRow(ended: e, now: now)
            .tag(InboxView.endedTag(e.id) as String?)
            .contextMenu {
                Button("Hide") {
                    Task {
                        do { try await store.hideEnded(e.id) } catch {
                            state.settler.report("Couldn't hide “\(InboxView.endedTitle(e))”: \(chatErrorText(error))")
                        }
                    }
                }
            }
    }

    /// The one open shelf of those shown (MacSidebarLayout.openShelf); nil while all are shut.
    private func openShelf(in pinned: [InboxView.Shelf]) -> String? {
        MacSidebarLayout.openShelf(among: pinned.map(\.label), working: workingOpen, snoozed: snoozedOpen, settled: settledOpen)
    }

    /// Opens `shelf` and shuts the others, or shuts it when it is the open one. Not while searching: every shelf
    /// shows its matches then, so a click would only change what shows after the search. The open shelf's rows
    /// leave either way; when the keyboard is on the selected one, it goes back to the list, which stays.
    private func toggle(_ shelf: String, in pinned: [InboxView.Shelf]) {
        guard !filtering else { return }
        let open = MacSidebarLayout.toggled(openShelf(in: pinned), shelf)
        diagnostics?.record("\(open == shelf ? "open" : "shut") \(shelf)")
        if focusedList == .shelves, let selection, visibleRows(pinned).contains(where: { $0.id == selection }) {
            focusedList = .list
        }
        workingOpen = open == "Working"
        snoozedOpen = open == "Snoozed"
        settledOpen = open == "Settled"
    }

    /// `inList`: a row of the one list, which settles from its ✓ and says what it asks; `preview` for a shelf's rows.
    private func rows(_ items: [InboxItem], now: Int, preview: Bool = false, inList: Bool = false) -> some View {
        ForEach(items) { item in row(item, now: now, preview: preview, inList: inList) }
    }

    private func row(_ item: InboxItem, now: Int, preview: Bool, inList: Bool) -> some View {
        MacInboxRow(item: item, now: now, preview: inList ? InboxView.asks(item) : preview,
                    settle: inList ? { settle(item) } : nil,
                    rename: { name in state.rename(item, to: name) })
            .tag(item.sessionId as String?)
            .contextMenu {
                Button("Open in New Window") { state.openThread(item.sessionId) }
                Divider()
                if MacSettler.canSettle(item) {
                    Button("Settle and End") { settle(item) }
                        .keyboardShortcut("s", modifiers: [.command, .shift])
                    Button("Snooze…") { actionsFor = item }
                        .disabled(InboxView.shelfBlock(item) != nil)
                } else {
                    if MacSettler.canEnd(item) { Button("Settle and End") { settle(item) } }
                    if MacSettler.canUnsettle(item) {
                        Button("Back to the Inbox") {
                            Task {
                                do { try await store.unsettle(item.sessionId) } catch {
                                    state.settler.report("Couldn't bring back “\(InboxView.rowTitle(item))”: \(chatErrorText(error))")
                                }
                            }
                        }
                    }
                }
                Divider()
                MacSessionMenuItems(item: item, actions: sessionActions)
            }
    }
}

/// A sidebar's selection after its selected row settles: it moves to the row that takes its place, within the part
/// the row was in (the list's last row goes to the list's row above, never down to a shelf). The settle may wait on
/// devd's question, so the move waits for its notice; a failed or cancelled settle drops it.
struct MacSettleFollow {
    /// The sidebar's rows as shown: the list, and the open shelves' rows.
    struct Parts: Equatable {
        let list: [String]
        let shelves: [String]
    }

    private var pending: (id: String, before: [String], inList: Bool)?
    /// Where the move set the selection, until the selection's change handler sees it (`byOwner`).
    private var moved: (to: String?, set: Bool) = (nil, false)
    /// The row the last move selected, until the owner's own pick.
    private var movedTo: String?

    /// A settle of `id` starts; only the selected row's moves the selection.
    mutating func settle(_ id: String, selection: String?, parts: Parts) {
        guard id == selection else { return }
        let inList = parts.list.contains(id)
        pending = (id, inList ? parts.list : parts.shelves, inList)
    }

    mutating func abandoned(_ id: String?) {
        if pending?.id == id { pending = nil }
    }

    /// The notice for `id` came: if the row is still selected, the selection moves on, worked out from the rows shown
    /// now (any that left meanwhile skipped).
    mutating func landed(_ id: String?, selection: inout String?, parts: Parts) {
        guard let p = pending, p.id == id else { return }
        pending = nil
        guard selection == p.id else { return }
        let next = MacSidebarLayout.afterSettle(p.id, before: p.before, now: p.inList ? parts.list : parts.shelves)
        moved = (next, true)
        movedTo = next
        selection = next
    }

    /// The selection changed to `new`: false when that is the move after a settle, not the owner's own pick.
    mutating func byOwner(_ new: String?) -> Bool {
        defer { moved = (nil, false) }
        let owner = !(moved.set && moved.to == new)
        if owner { movedTo = nil }
        return owner
    }

    /// Whether the selected row changing from `old` to `new` (session ids, nil while not in the inbox) is an update
    /// of the row he is on: the same row, or the selected one arriving in the inbox. The move's row arriving is not:
    /// it was selected for him, so it is not seen.
    func isUpdate(from old: String?, to new: String?) -> Bool {
        old == new || (old == nil && new != movedTo)
    }
}

/// One list of what is not on a shelf scrolls; the shelves under it stay shut until opened, one at a time, and are
/// pinned to the bottom of the sidebar, over the footer.
enum MacSidebarLayout {
    /// The sidebar's two lists.
    enum Part { case list, shelves }

    /// The share of the sidebar's height the pinned shelves may take before they scroll inside.
    static let shelfShare: CGFloat = 0.45
    /// The height the scrolling list keeps at least, so what needs you stays in reach in a short window.
    static let listMinimum: CGFloat = 120
    /// A sidebar list's two-line row and its own padding with the gap between its rows' section and the usage bars',
    /// as macOS draws them at the default sidebar size (measured on the screenshot test's render). Without usage bars
    /// the gap is not there and the estimate runs a few points tall.
    static let rowHeight: CGFloat = 50, listPadding: CGFloat = 42
    /// A shelf header as a row of the list (after the open shelf's rows), with its row padding.
    static let headHeight: CGFloat = 32

    /// Where ↑/↓ goes across the seam between the lists' visible rows: from the last row of the list down to the first
    /// shelf row, and back up. Nil elsewhere, where the list itself moves the selection.
    static func crossing(from id: String?, down: Bool, list: [String], shelves: [String]) -> String? {
        guard let id else { return nil }
        if down, id == list.last { return shelves.first }
        if !down, id == shelves.first { return list.last }
        return nil
    }

    /// Where the selection goes when its row settles and leaves (T3 Code's): of the rows around it when it was
    /// settled (`before`), the first below it that is still shown (`now`), else the nearest above; nil when none is.
    static func afterSettle(_ id: String, before: [String], now: [String]) -> String? {
        guard let i = before.firstIndex(of: id) else { return nil }
        let shown = Set(now.filter { $0 != id })
        return before[(i + 1)...].first(where: shown.contains) ?? before[..<i].last(where: shown.contains)
    }

    /// The one open shelf from the window's stored flags: the first of `shelves` (those shown, in order) stored open.
    /// A window from before one shelf opened at a time may have stored several; it shows the first of them, and the
    /// next toggle stores one.
    static func openShelf(among shelves: [String], working: Bool, snoozed: Bool, settled: Bool) -> String? {
        shelves.first { ["Working": working, "Snoozed": snoozed, "Settled": settled][$0] == true }
    }

    /// The open shelf after a click on `shelf`'s header: the open one shuts, any other opens in its place.
    static func toggled(_ open: String?, _ shelf: String) -> String? { open == shelf ? nil : shelf }

    /// The shelves block's height and, within it, its rows' list's: the header strip on top as tall as it is, the
    /// rows under it. The block is as tall as both up to `shelfHeight`'s caps, and the rows give way first, so the
    /// headers stay in view while the rows scroll under them. In a short window the strip alone may pass the share
    /// cap: it keeps its height then (the rows none), as long as the list keeps `listMinimum`.
    static func shelfBlock(strip: CGFloat, rows: CGFloat, sidebar: CGFloat, chrome: CGFloat) -> (block: CGFloat, rows: CGFloat) {
        let capped = shelfHeight(content: strip + rows, sidebar: sidebar, chrome: chrome)
        let headers = strip.isFinite && sidebar.isFinite && chrome.isFinite
            ? max(0, min(strip, sidebar - chrome - listMinimum)).rounded() : 0
        let block = max(capped, headers)
        return (block, strip.isFinite ? max(0, block - max(0, strip.rounded())) : 0)
    }

    /// The headers in the fixed strip and those under the open shelf's rows, in the shelves' order: the open one's
    /// rows sit under its own header, so the headers after it follow them in the list. With none open (or while
    /// searching, `open` nil) every header is in the strip.
    static func splitHeads(_ shelves: [String], open: String?) -> (strip: [String], after: [String]) {
        guard let open, let i = shelves.firstIndex(of: open) else { return (shelves, []) }
        return (Array(shelves[...i]), Array(shelves[(i + 1)...]))
    }

    /// What the shelves' rows' list shows: which rows (none of a shut shelf), the headers after the open shelf's rows,
    /// and the usage bars under them.
    struct ShelfLayout: Equatable {
        let rows: [String]
        /// The headers in the list, after the open shelf's rows (`splitHeads`).
        var heads: Int = 0
        /// The usage bars' block under the shelves (UsageBarsBlock.height, 0 without it): counted in the estimate,
        /// which is all macOS 14 has, and a change re-measures the list from it.
        var usageHeight: CGFloat = 0
    }

    /// The shelves' list height as measured, and for which layout.
    struct ShelfMeasure: Equatable {
        let layout: ShelfLayout
        let height: CGFloat
    }

    /// The rows' list's content height: as measured, while it shows the rows it was measured with; else the estimate.
    /// A scroll view's content is never shorter than its frame, so a measurement cannot shrink the block: after a
    /// shelf closed it still read the open height, and the block stayed tall with its headers over empty room. From
    /// the estimate the list measures itself again, and grows if its rows are taller than estimated.
    static func shelfContent(measured: ShelfMeasure?, layout: ShelfLayout) -> CGFloat {
        if let measured, measured.layout == layout { return measured.height }
        return estimatedContent(rows: layout.rows.count) + CGFloat(layout.heads) * headHeight + layout.usageHeight
    }

    /// The rows' list height from its visible rows, for before it has measured itself (its first layout or new rows)
    /// and for macOS 14, which cannot measure a list. Off only at a non-default sidebar size.
    static func estimatedContent(rows: Int) -> CGFloat {
        CGFloat(rows) * rowHeight + listPadding
    }

    /// The pinned shelves' height: their content, up to `shelfShare` of the sidebar and never into the room the
    /// list keeps between the tools and the footer (`chrome`). A sidebar or chrome that is not a real size draws no
    /// block, as before the first measurement: Swift's `min` passes a NaN bound over, so a NaN cap let the content
    /// through uncapped, and an infinite one an infinite frame.
    static func shelfHeight(content: CGFloat, sidebar: CGFloat, chrome: CGFloat) -> CGFloat {
        guard sidebar.isFinite, chrome.isFinite, !content.isNaN else { return 0 }
        let cap = min(sidebar * shelfShare, sidebar - chrome - listMinimum)
        return max(0, min(content, cap)).rounded()
    }

    /// Whether the search filters anything: InboxView.matches takes a blank query (spaces only) as no query, so it
    /// opens no shelf either and the empty inbox still says so, instead of every shelf opening on a typed space.
    static func filters(_ query: String) -> Bool { query.contains { !$0.isWhitespace } }

    /// Whether a shelf is open in a new window: never, except a shelf the screenshot test opens.
    static func startsOpen(_ shelf: String) -> Bool {
        #if DEBUG
        if debugOpenShelves.contains(shelf) { return true }
        #endif
        return false
    }

    #if DEBUG
    nonisolated(unsafe) static var debugOpenShelves: Set<String> = []
    /// Where each shelf's header is drawn, for the screenshot test that scrolls the rows under them.
    nonisolated(unsafe) static var debugHeadFrames: [String: CGRect] = [:]
    #endif
}

/// Reports a list's full height (its rows and its insets) on macOS 15+, which can read a scroll view's geometry.
private struct MacListContentHeight: ViewModifier {
    let measured: (CGFloat) -> Void

    func body(content: Content) -> some View {
        if #available(macOS 15, *) {
            content.onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height + $0.contentInsets.top + $0.contentInsets.bottom }
                action: { _, new in measured(new) }
        } else {
            content
        }
    }
}

/// Reports the main list's scroll position, content and insets on macOS 15+, for the diagnostics?.
private struct MacListScroll: ViewModifier {
    let changed: (MacSidebarDiagnostics.Scroll) -> Void

    func body(content: Content) -> some View {
        if #available(macOS 15, *) {
            content.onScrollGeometryChange(for: MacSidebarDiagnostics.Scroll.self) {
                .init(offset: $0.contentOffset.y, content: $0.contentSize.height, container: $0.containerSize.height,
                      insetTop: $0.contentInsets.top, insetBottom: $0.contentInsets.bottom)
            } action: { _, new in changed(new) }
        } else {
            content
        }
    }
}

/// A group heading as a disclosure button: small and muted, a step below the row titles, with room above it; the
/// count aligned where the rows end.
private struct MacGroupHead: View {
    let label: String
    let count: Int
    let open: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold))
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .frame(width: 10)
                Text(label)
                Spacer(minLength: 8)
                Text("\(count)").monospacedDigit()
            }
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Theme.C.mutedForeground)
            .padding(.top, 10)
            // The strip runs wider than the rows; the inset ends the count where the rows' text ends.
            .padding(.trailing, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(label), \(count)")
        .accessibilityValue(open ? "expanded" : "collapsed")
    }
}

/// A sidebar row: the title with its state on the right (a chip when the row has something to say, InboxView.statusParts,
/// otherwise how long ago, after a live dot while it works) and one muted line: the project's badge, `InboxView.secondLine`,
/// the agent's glyph (while the rows shown mix agents) and "tmux". Every title is regular: a row that needs you stands
/// out by its chip; danger and asks are loud, the rest quiet. With `settle`, a ✓ takes the state's place while the
/// pointer is over the row, as in T3 Code; it is disabled, with the reason, while a request is open. The message, the
/// agent's name and the full project name are also in the tooltip and the spoken label, which starts with the chip.
/// An ended session's transcript in the sidebar, in MacInboxRow's sizes and selection-aware styles: a quiet title, a
/// muted "Ended" mark with its age, and the project badge, repo, branch and tail under it.
struct MacEndedRow: View {
    let ended: EndedSession
    let now: Int
    @Environment(\.inboxShowsAgent) private var showAgent

    var body: some View {
        let spoken = InboxView.endedSpoken(ended, now: now, showAgent: showAgent)
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(InboxView.endedTitle(ended))
                    .font(.system(size: 13))
                    .modifier(MacSelectionTone(color: MacInboxRow.quietTitle, onSelection: MacInboxRow.style(.primary)))
                    .lineLimit(1)
                Spacer(minLength: 0)
                Text("Ended  \(InboxView.shortAgo(now - ended.endedAt))").font(.system(size: 11)).monospacedDigit()
                    .modifier(MacSelectionTone(color: Theme.C.mutedForeground, onSelection: MacInboxRow.style(.secondary)))
            }
            HStack(spacing: 5) {
                ProjectBadge(project: ended.project, size: 8.5)
                    .help(ended.project)
                Text(InboxView.endedSecondLine(ended))
                    .font(.system(size: 11.5))
                    .modifier(MacSelectionTone(color: nil, onSelection: MacInboxRow.style(.secondary)))
                    .lineLimit(1)
                Spacer(minLength: 0)
                if showAgent {
                    AgentLogo(mark: AgentLogo.Mark(agent: ended.agent), size: 11)
                        .modifier(MacSelectionTone(color: nil, onSelection: MacInboxRow.style(.tertiary)))
                        .accessibilityHidden(true)
                }
                // The sidebar is narrow: the agent shows as its glyph only, as MacInboxRow's tail.
                let tail = InboxView.endedMetaTail(ended, showAgent: false)
                if !tail.isEmpty {
                    Text(tail.joined(separator: " · ")).font(.system(size: 10.5)).lineLimit(1).fixedSize()
                        .modifier(MacSelectionTone(color: nil, onSelection: MacInboxRow.style(.tertiary)))
                }
            }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
        .help(spoken)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
    }
}

struct MacInboxRow: View {
    let item: InboxItem
    let now: Int
    let preview: Bool
    var settle: (() -> Void)?
    /// Saves a name typed over the title after a double click (MacRenamableTitle).
    var rename: ((String) -> Void)?
    @Environment(\.inboxShowsAgent) private var showAgent
    @State private var hovering = false

    /// The text's hierarchical style. The offscreen screenshot test draws without the window server's vibrancy, which
    /// these styles need there, so it sets `flatStyles` for the flat colours they show unselected. The app never does.
    enum Tier { case primary, secondary, tertiary }

    static func style(_ tier: Tier) -> AnyShapeStyle {
        #if DEBUG
        if flatStyles {
            switch tier {
            case .primary: return AnyShapeStyle(Theme.C.foreground)
            case .secondary: return AnyShapeStyle(Theme.C.mutedForeground)
            case .tertiary: return AnyShapeStyle(Theme.C.mutedForeground.opacity(0.75))
            }
        }
        #endif
        switch tier {
        case .primary: return AnyShapeStyle(.primary)
        case .secondary: return AnyShapeStyle(.secondary)
        case .tertiary: return AnyShapeStyle(.tertiary)
        }
    }

    /// The title of a row with nothing to say: a step under the others, still well over AA on the sidebar.
    static let quietTitle = InboxTone.quietTitle

    #if DEBUG
    nonisolated(unsafe) static var flatStyles = false
    /// The row the screenshot test draws as hovered (offscreen there is no pointer).
    nonisolated(unsafe) static var debugHovered: String?
    /// The row the screenshot test draws as on the focused list's accent selection: offscreen the window is never
    /// key, so the system never raises the selected row's prominence itself.
    nonisolated(unsafe) static var debugEmphasized: String?
    #endif

    private var emphasizedForShot: Bool {
        #if DEBUG
        Self.debugEmphasized == item.sessionId
        #else
        false
        #endif
    }

    private var showsSettle: Bool {
        guard settle != nil else { return false }
        #if DEBUG
        if Self.debugHovered == item.sessionId { return true }
        #endif
        return hovering
    }

    var body: some View {
        let title = InboxView.rowTitle(item)
        let message = item.lastText.map(InboxView.plainPreview) ?? ""
        let detail = preview ? (message.isEmpty ? InboxView.reasonLabel(item.attention.reason) : message) : ""
        let parts = InboxView.statusParts(item, now: now)
        let mark = parts?.mark
        // The sidebar is narrow: the agent shows as its glyph only (its name is in the tooltip and the spoken label), so
        // the line gives way from its end, the message, then the branch, the repo last.
        let tail = InboxView.metaTail(item, showAgent: false)
        let spoken = InboxRow.spoken(item, now: now, title: title, detail: detail, showAgent: showAgent)
        // A row of the list with nothing to say reads a step quieter, so the eye lands on the marked ones first.
        let quiet = settle != nil && mark == nil
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                // Hierarchical styles: on the focused list's accent selection they turn light, as the system's rows do.
                MacRenamableTitle(title: title, font: .system(size: 13), save: rename) {
                    Text(title)
                        .font(.system(size: 13))
                        .modifier(MacSelectionTone(color: quiet ? Self.quietTitle : nil, onSelection: Self.style(.primary)))
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if showsSettle, let settle {
                    settleButton(settle)
                } else if let mark, mark.tone == .action || mark.tone == .danger {
                    HStack(spacing: 3) {
                        Image(systemName: InboxTone.icon(mark.tone)).font(.system(size: 10, weight: .semibold))
                        Text(mark.label).font(.system(size: 11, weight: .semibold))
                    }
                    .modifier(MacSelectionTone(color: InboxTone.text(mark.tone), onSelection: Self.style(.primary)))
                } else if let mark {
                    // A finish, work that waits on something, a snooze: news, not a block. A regular muted word; Done
                    // keeps its green check.
                    HStack(spacing: 3) {
                        Image(systemName: InboxTone.icon(mark.tone)).font(.system(size: 10))
                            .modifier(MacSelectionTone(color: mark.tone == .done ? InboxTone.doneIcon : Theme.C.mutedForeground,
                                                       onSelection: Self.style(.primary)))
                        Text(InboxRow.chipLabel(mark, until: parts?.until, now: now)).font(.system(size: 11)).monospacedDigit()
                            .modifier(MacSelectionTone(color: Theme.C.mutedForeground, onSelection: Self.style(.secondary)))
                    }
                } else {
                    HStack(spacing: 5) {
                        if item.attention.section == .working { LiveDot() }
                        Text(parts?.ago ?? "").font(.system(size: 11)).monospacedDigit()
                            .modifier(MacSelectionTone(color: item.attention.section == .working ? InboxTone.busy : nil, onSelection: Self.style(.secondary)))
                    }
                }
            }
            HStack(spacing: 5) {
                ProjectBadge(project: item.project, size: 8.5)
                    .help(item.project)
                Text(InboxView.secondLine(item, detail: detail))
                    .font(.system(size: 11.5))
                    .modifier(MacSelectionTone(color: nil, onSelection: Self.style(.secondary)))
                    .lineLimit(1)
                Spacer(minLength: 0)
                if showAgent {
                    AgentLogo(mark: AgentLogo.Mark(agent: item.agent), size: 11)
                        .modifier(MacSelectionTone(color: nil, onSelection: Self.style(.tertiary)))
                        .accessibilityHidden(true)
                }
                if !tail.isEmpty {
                    Text(tail.joined(separator: " · ")).font(.system(size: 10.5)).lineLimit(1).fixedSize()
                        .modifier(MacSelectionTone(color: nil, onSelection: Self.style(.tertiary)))
                }
            }
            // A settle whose end failed: devd brought the session back.
            if let error = item.endError {
                Text(InboxView.endErrorText(error)).font(.system(size: 11)).lineLimit(2)
                    .modifier(MacSelectionTone(color: InboxTone.text(.danger), onSelection: Self.style(.primary)))
            }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
        // A quiet fill under the pointer, as T3 Code's rows; the selection draws its own over it.
        .background {
            if showsSettle {
                RoundedRectangle(cornerRadius: 6).fill(Theme.C.foreground.opacity(0.05))
                    .padding(.horizontal, -6).padding(.vertical, -1)
            }
        }
        .onHover { hovering = $0 }
        #if DEBUG
        .modifier(MacForcedProminence(on: emphasizedForShot))
        #endif
        .help(spoken)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
        .modifier(MacSettleAccessibility(settle: settle))
    }

    /// The hovered row's ✓, in the state's place: settles and so ends the session (a working or waiting one asks
    /// first, InboxSettler.confirming).
    private func settleButton(_ settle: @escaping () -> Void) -> some View {
        Button(action: settle) {
            Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold))
                .frame(width: 24, height: 16)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(MacSelectionTone(color: Theme.C.foreground.opacity(0.75), onSelection: Self.style(.primary)))
        .frame(height: 14)
        .contentShape(Rectangle())
        .help("Settle and end the session (⌘⇧S)")
        .accessibilityLabel("Settle and End")
    }
}

#if DEBUG
/// The screenshot test's stand-in for the focused selection (MacInboxRow.debugEmphasized).
private struct MacForcedProminence: ViewModifier {
    let on: Bool

    func body(content: Content) -> some View {
        if on { content.environment(\.backgroundProminence, .increased) } else { content }
    }
}
#endif

/// The row's Settle as a VoiceOver action (the row is one element, so its ✓ is not reachable on its own).
private struct MacSettleAccessibility: ViewModifier {
    let settle: (() -> Void)?

    func body(content: Content) -> some View {
        if let settle {
            content.accessibilityAction(named: "Settle and End", settle)
        } else {
            content
        }
    }
}

/// A fixed colour, except on a focused sidebar list's accent selection, where the row's light text style takes over (a
/// fixed colour there, red or blue on blue, would not read). Read where it is drawn: the row's own body does not see
/// the selection's prominence change.
struct MacSelectionTone: ViewModifier {
    let color: Color?
    let onSelection: AnyShapeStyle
    @Environment(\.backgroundProminence) private var prominence

    func body(content: Content) -> some View {
        if let color, prominence != .increased {
            content.foregroundStyle(color)
        } else if Self.flatSelection, prominence == .increased {
            content.foregroundStyle(.white)
        } else {
            content.foregroundStyle(onSelection)
        }
    }

    /// The screenshot test's flat styles (MacInboxRow.flatStyles) cannot turn light on the accent selection as the
    /// hierarchical ones do, so there they are drawn white, the system's text on it.
    private static var flatSelection: Bool {
        #if DEBUG
        MacInboxRow.flatStyles
        #else
        false
        #endif
    }
}

/// A working row's mark: a dot that breathes while the agent runs; still with Reduce Motion.
private struct LiveDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        Circle().frame(width: 6, height: 6).modifier(MacSelectionTone(color: InboxTone.busy, onSelection: AnyShapeStyle(.primary)))
            .opacity(dim ? 0.35 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 1).repeatForever(autoreverses: true)) { dim = true }
            }
            .accessibilityHidden(true)
    }
}

/// The Mac window's own tones.
enum MacTone {
    static let sidebar = Color(light: 0xF6F6F7, dark: 0x111113)
}

/// Turns off AppKit window restoration for the window hosting this view. One path for macOS 14 and 15+
/// (`restorationBehavior(.disabled)` is a macOS 15 scene modifier).
struct WindowConfigurator: NSViewRepresentable {
    let configure: (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView { Probe(configure: configure) }
    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class Probe: NSView {
        let configure: (NSWindow) -> Void
        init(configure: @escaping (NSWindow) -> Void) {
            self.configure = configure
            super.init(frame: .zero)
        }
        required init?(coder: NSCoder) { nil }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window { configure(window) }
        }
    }
}

/// The thread as chat or terminal. A tmux session starts on the one last chosen for it (TmuxTabMemory), else Chat;
/// a Chat that cannot be shown opens the terminal, which says why.
struct MacThreadDetail: View {
    private typealias Tab = TmuxTabMemory.Tab

    let threadId: String
    let client: DevdClient
    @ObservedObject var inbox: InboxStore
    @EnvironmentObject private var state: MacAppState
    /// The session's created_at, which keys its remembered tab (TmuxTabMemory).
    @EnvironmentObject private var live: LiveStore
    @Environment(\.dismissWindow) private var dismissWindow
    @Environment(\.macSidebarDiagnostics) private var diagnostics
    @State private var tab: Tab?
    @State private var revealChanges = 0
    /// Why Chat cannot show this tmux session (MirrorView.chatUnavailable); the terminal shows it.
    @State private var chatUnavailable: String?

    private var item: InboxItem? { inbox.items?.first { $0.sessionId == threadId } }

    var body: some View {
        let shown = tab ?? opening
        Group {
            switch shown {
            case .chat:
                let store = state.windows.store(for: threadId, client: client)
                ChatScreen(store: store, client: client, openTerminal: { choose(.terminal) },
                           closeWindow: { dismissWindow(id: MacWindow.sceneId, value: threadId) },
                           revealChanges: revealChanges)
                    .id(ObjectIdentifier(store))
                    .onReceive(store.$ended) { if $0 { state.windows.ended(threadId) } }
                    // A Chat that cannot be shown (an agent the mirror cannot read, a mirror that failed to load) opens
                    // Terminal, which says why; the stored choice is kept for when it can. A session no longer on tmux
                    // stays on Chat: its "reopen it" is the one useful thing to show.
                    .onReceive(store.$mirror.combineLatest(store.$loadError)) { mirror, loadError in
                        chatUnavailable = MirrorView.chatUnavailable(mirror: mirror, loadError: loadError, isTmux: store.isTmux)
                        if tab == nil, chatUnavailable != nil { tab = .terminal }
                    }
            case .terminal:
                TerminalScreen(sessionId: threadId, title: item?.title ?? threadId, client: client, closable: false,
                               notice: chatUnavailable, agentReadsPasteboard: item?.host == .mac)
            }
        }
        // The window names its thread, as the inbox row does, and where it runs.
        .navigationTitle(item.map(InboxView.rowTitle) ?? threadId)
        .navigationSubtitle(item.map(Self.place) ?? "")
        // What the agent is doing goes with the place, as on the iPhone; only on Chat, whose stream keeps the store current.
        .modifier(MacThreadHeading(title: item.map(InboxView.rowTitle) ?? threadId, place: item.map(Self.place),
                                   store: shown == .chat ? state.windows.store(for: threadId, client: client) : nil,
                                   rename: item.map { item in { name in state.rename(item, to: name) } }))
        // Opaque, as the thread fades out under it (ChatScreen).
        .toolbarBackground(Theme.C.background, for: .windowToolbar)
        .toolbarBackground(.visible, for: .windowToolbar)
        .toolbar {
            // With the title and breadcrumb on the left, the changes and the view switch sit on the right; without
            // the system title (MacThreadHeading) nothing else pushes them there.
            if #available(macOS 26, *) { ToolbarSpacer(.flexible, placement: .primaryAction) }
            ToolbarItem(placement: .primaryAction) {
                ChangesChip(store: state.windows.store(for: threadId, client: client), client: client,
                            shown: { diagnostics?.chipShown = $0 }) {
                    choose(.chat)
                    revealChanges += 1
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Picker("View", selection: Binding(get: { shown }, set: { choose($0) })) {
                    Text("Chat").tag(Tab.chat)
                    Text("Terminal").tag(Tab.terminal)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
        }
    }

    /// A tmux session's entry in the remembered tabs; nil for a chat session or before the inbox and live list load.
    private var memoryKey: String? {
        guard item?.runtime == .tmux, let s = live.live?.sessions.first(where: { $0.id == threadId }) else { return nil }
        return TmuxTabMemory.key(s.id, createdAt: s.created_at)
    }

    /// Before the user picks one in this window: the remembered one, else Chat (a chat session has no memory key).
    private var opening: Tab {
        memoryKey.flatMap(TmuxTabMemory.shared.tab(for:)) ?? .chat
    }

    private func choose(_ next: Tab) {
        tab = Self.chosen(next, memoryKey: memoryKey)
    }

    /// The user's own switch, remembered for a tmux session (`memoryKey`). The automatic switch to Terminal above
    /// sets `tab` itself and never comes here: it must not change the stored choice.
    static func chosen(_ next: TmuxTabMemory.Tab, memoryKey: String?, memory: TmuxTabMemory = .shared) -> TmuxTabMemory.Tab {
        if let memoryKey { memory.remember(next, for: memoryKey) }
        return next
    }
}

extension MacThreadDetail {
    /// Where the thread runs: repo, and its branch when devd recorded one.
    static func place(_ i: InboxItem) -> String {
        "\(i.project) / \(i.repo)" + (i.branch.flatMap { $0.isEmpty ? nil : " · \($0)" } ?? "")
    }
}

/// The header's title on macOS 15 and later: the window's own title is capped to a short width, so it is replaced
/// by one that runs up to the controls on the right, the place under it legible. macOS 14 keeps the system title.
private struct MacThreadHeading: ViewModifier {
    let title: String
    let place: String?
    /// The thread's store while Chat shows it: its state ("Working…", "Finished 3m ago") follows the place.
    let store: ThreadStore?
    /// Saves a name typed over the title after a double click; nil before the inbox has the session.
    let rename: ((String) -> Void)?

    func body(content: Content) -> some View {
        if #available(macOS 26, *) {
            // A plain title, as the system's own: macOS 26 puts a toolbar item in a Liquid Glass capsule sized for one
            // control, too short for two lines, which it clipped.
            content
                .toolbar(removing: .title)
                .toolbar { ToolbarItem(placement: .navigation) { heading }.sharedBackgroundVisibility(.hidden) }
        } else if #available(macOS 15, *) {
            content
                .toolbar(removing: .title)
                .toolbar { ToolbarItem(placement: .navigation) { heading } }
        } else {
            content
        }
    }

    /// One line each, never cut vertically; a narrow window shortens a line at its end (the place, the longer one).
    private var heading: some View {
        VStack(alignment: .leading, spacing: 1) {
            MacRenamableTitle(title: title, font: .system(size: 13, weight: .semibold), save: rename) {
                Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.C.foreground)
            }
            if let store {
                StateLine(place: place, store: store)
            } else if let place {
                Self.line(place)
            }
        }
        .lineLimit(1)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.leading, 4)
        .accessibilityElement(children: .combine)
    }

    fileprivate static func line(_ text: String) -> some View {
        Text(text).font(.system(size: 12)).foregroundStyle(Theme.C.mutedForeground).truncationMode(.tail)
    }

    /// The place and what the agent is doing (MirrorView.headerState), as the iPhone's header line.
    private struct StateLine: View {
        let place: String?
        @ObservedObject var store: ThreadStore
        @Environment(\.macSidebarDiagnostics) private var diagnostics

        var body: some View {
            TimelineView(.periodic(from: .now, by: 30)) { context in
                let state = MirrorView.headerState(store.mirror, thread: store.thread, now: InboxView.ms(context.date))
                let text = [place, state].compactMap { $0 }.joined(separator: " · ")
                VStack(spacing: 0) {
                    if !text.isEmpty { MacThreadHeading.line(text) }
                }
                .onChange(of: MacSidebarDiagnostics.headingKind(state), initial: true) { _, kind in diagnostics?.heading = kind }
            }
            .onDisappear { diagnostics?.heading = "none" }
        }
    }
}

/// What ⌘N, ⌘F and ⌘D do in the key window (DevboxMacApp's commands read it).
struct MacWindowActions {
    let newSession: () -> Void
    let find: () -> Void
    let toggleDashboard: () -> Void
    /// The window shows the dashboard: the ⌘D item then reads "Sessions".
    let inDashboard: Bool
}

extension MacWindow {
    /// A window asked to show its thread leaves the dashboard; other windows keep their page.
    static func page(_ page: MacDashboardPage?, afterFocusOn focused: String, showing thread: String?) -> MacDashboardPage? {
        focused == thread ? nil : page
    }
}

private struct MacWindowActionsKey: FocusedValueKey { typealias Value = MacWindowActions }

extension FocusedValues {
    var macWindowActions: MacWindowActions? {
        get { self[MacWindowActionsKey.self] }
        set { self[MacWindowActionsKey.self] = newValue }
    }
}
