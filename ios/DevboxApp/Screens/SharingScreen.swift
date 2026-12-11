import SwiftUI

/// Terminal sharing across every session, like the dashboard's Sharing page: live links with Extend and Revoke,
/// sessions still restricted after a share with their rebuild, and the history. It loads the sessions itself
/// (`GET /api/stats/live`) instead of reading a `LiveStore`, because the Mac shows it in the Settings window, which has
/// none. The three lists load and fail on their own, so a failed history never hides Revoke.
struct SharingScreen: View {
    let client: DevdClient

    @State private var shares: [ActiveShare]?
    @State private var sharesError: String?
    @State private var history: [ShareHistoryRow]?
    @State private var historyError: String?
    @State private var sessions: [SessionLive]?
    @State private var sessionsError: String?
    @State private var busy = false
    @State private var actionError: String?
    @State private var revoke: ActiveShare?
    @State private var rebuild: SessionLive?
    @StateObject private var rebuilds = RebuildFollower()

    var body: some View {
        ScreenScroll {
            #if os(macOS)
            // The Settings window shows no toolbar item, so Refresh sits in the content.
            HStack {
                Spacer()
                Button { Task { await loadAll() } } label: { Label("Refresh", systemImage: "arrow.clockwise") }
            }
            #endif
            if let actionError {
                Text("Error: \(actionError)").font(Theme.F.meta).foregroundStyle(Theme.C.dangerText)
            }
            activeSection
            if let shares, let sessions {
                let tainted = ShareView.taintedWithoutShare(sessions, shares: shares)
                if !tainted.isEmpty { taintedSection(tainted) }
            } else if let sessionsError {
                failure("Couldn't load the sessions: \(sessionsError)") { await loadSessions() }
            }
            historySection
        }
        .navigationTitle("Sharing")
        #if os(iOS)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await loadAll() } } label: { Label("Refresh", systemImage: "arrow.clockwise") }
            }
        }
        #endif
        // Polled like the web: the active list (and the sessions behind its labels and taint) every 15 s, the
        // history every 30 s, so an expired link does not stay listed.
        .task { await poll(every: .seconds(15)) { await loadShares(); await loadSessions() } }
        .task { await poll(every: .seconds(30)) { await loadHistory() } }
        .refreshable { await loadAll() }
        .onDisappear { rebuilds.stopFollowing() }
        .confirmationDialog(
            "Revoke this share?",
            isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } }),
            titleVisibility: .visible,
            presenting: revoke
        ) { share in
            Button("Revoke", role: .destructive) { run { try await client.revokeShare(share.id) } }
            Button("Cancel", role: .cancel) {}
        } message: { share in
            Text("The link to \(label(share)) stops working at once.")
        }
        .confirmationDialog(
            "\(ShareView.taintAction)?",
            isPresented: Binding(get: { rebuild != nil }, set: { if !$0 { rebuild = nil } }),
            titleVisibility: .visible,
            presenting: rebuild
        ) { session in
            Button(ShareView.taintAction, role: .destructive) {
                rebuilds.start(session.id, client: client) { await loadSessions() }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("The container is rebuilt (unfinished work in /workspace is kept) — this lifts the post-sharing restriction.")
        }
    }

    @ViewBuilder
    private var activeSection: some View {
        let live = shares.map { ShareView.liveShares($0) }
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("Active shares", trailing: live.map { "\($0.count)" })
            if let sharesError {
                failure(sharesError) { await loadShares() }
            } else if let live {
                if live.isEmpty {
                    EmptyState("Nothing is shared", systemImage: "link")
                } else {
                    Card {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(live.enumerated()), id: \.element.id) { index, share in
                                if index > 0 { Divider() }
                                LiveShareRow(share: share, label: label(share), disabled: busy,
                                             extend: { minutes in run { _ = try await client.extendShare(share.id, minutes: minutes) } },
                                             revoke: { revoke = share })
                            }
                        }
                    }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
    }

    private func taintedSection(_ tainted: [SessionLive]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("Restricted sessions", trailing: "\(tainted.count)")
            Card {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(tainted.enumerated()), id: \.element.id) { index, session in
                        if index > 0 { Divider() }
                        RebuildRow(title: ShareView.label(name: session.name, repo: session.repo, sessionId: session.id),
                                   state: rebuilds.states[session.id]) { rebuild = session }
                            .padding(.vertical, 8)
                    }
                }
            }
        }
    }

    private var historySection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("History", trailing: history.map { "\($0.count)" })
            if let historyError {
                failure(historyError) { await loadHistory() }
            } else if let history {
                if history.isEmpty {
                    EmptyState("No shares yet", systemImage: "clock")
                } else {
                    Card {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(history.enumerated()), id: \.element.id) { index, row in
                                if index > 0 { Divider() }
                                HStack(spacing: 8) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(ShareView.label(name: row.name, repo: row.repo, sessionId: row.session_id))
                                            .font(Theme.F.body.weight(.medium))
                                        Text(ShareView.historyLine(row))
                                            .font(Theme.F.meta)
                                            .foregroundStyle(Theme.C.mutedForeground)
                                    }
                                    Spacer(minLength: 8)
                                    Badge(ShareView.statusLabel(row.status), variant: row.status == .live ? .default : .secondary)
                                }
                                .padding(.vertical, 8)
                            }
                        }
                    }
                }
            }
        }
    }

    private func failure(_ message: String, retry: @escaping () async -> Void) -> some View {
        HStack(spacing: 8) {
            Text(message).font(Theme.F.meta).foregroundStyle(Theme.C.dangerText)
            Spacer(minLength: 8)
            Button("Retry") { Task { await retry() } }
                .buttonStyle(DevboxButtonStyle(variant: .ghost))
        }
    }

    /// The share's session from the live list, for the web's label; the bare id while the list is not loaded.
    private func label(_ share: ActiveShare) -> String {
        let session = sessions?.first { $0.id == share.session_id }
        return ShareView.label(name: share.name, repo: session?.repo, sessionId: share.session_id)
    }

    private func poll(every interval: Duration, _ load: () async -> Void) async {
        while !Task.isCancelled {
            await load()
            try? await Task.sleep(for: interval)
        }
    }

    private func loadAll() async {
        async let a: Void = loadShares()
        async let b: Void = loadSessions()
        async let c: Void = loadHistory()
        _ = await (a, b, c)
    }

    private func loadShares() async {
        do { shares = try await client.shares(); sharesError = nil } catch { if !isCancellation(error) { sharesError = errorText(error) } }
    }

    private func loadHistory() async {
        do { history = try await client.shareHistory(); historyError = nil } catch { if !isCancellation(error) { historyError = errorText(error) } }
    }

    private func loadSessions() async {
        do {
            let live: LiveStats = try await client.get("/api/stats/live")
            sessions = live.sessions
            sessionsError = nil
        } catch {
            if !isCancellation(error) { sessionsError = errorText(error) }
        }
    }

    /// A load cancelled with the screen (its task ended) is not a failure to show.
    private func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    private func run(_ operation: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        actionError = nil
        Task {
            do { try await operation() } catch { actionError = errorText(error) }
            async let shares: Void = loadShares()
            async let history: Void = loadHistory()
            _ = await (shares, history)
            busy = false
        }
    }
}

/// One live link: who it is for, until when, Extend and Revoke. The session detail and the Sharing screen both list
/// them. At accessibility text sizes the buttons go under the text.
struct LiveShareRow: View {
    let share: ActiveShare
    let label: String
    let disabled: Bool
    let extend: (Int) -> Void
    let revoke: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 8) { text; buttons }
            } else {
                HStack(spacing: 8) { text; Spacer(minLength: 8); buttons }
            }
        }
        .padding(.vertical, 8)
    }

    private var text: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(Theme.F.body.weight(.medium))
            Text("Valid until \(ShareView.expiryLabel(Double(share.expires_at)))")
                .font(Theme.F.meta)
                .foregroundStyle(Theme.C.mutedForeground)
        }
    }

    private var buttons: some View {
        HStack(spacing: 8) {
            Menu("Extend") {
                ForEach(ShareView.extendPresets, id: \.minutes) { preset in
                    Button(preset.label) { extend(preset.minutes) }
                }
            }
            // A button-styled menu, so the Mac draws the app's outline button, not its pop-up bezel.
            .menuStyle(.button)
            .menuIndicator(.hidden)
            .buttonStyle(DevboxButtonStyle(variant: .outline))
            .fixedSize()
            .accessibilityLabel("Extend the share of \(label)")
            Button("Revoke", action: revoke)
                .buttonStyle(DevboxButtonStyle(variant: .outline))
                .fixedSize()
                .accessibilityLabel("Revoke the share of \(label)")
        }
        .disabled(disabled)
    }
}

/// A session still restricted after a share, with its rebuild: the button, then "Rebuilding…" while devd runs it
/// (`RebuildFollower`), and a failure said under it.
struct RebuildRow: View {
    let title: String?
    let state: RebuildFollower.State?
    let rebuild: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.C.warn)
                VStack(alignment: .leading, spacing: 2) {
                    if let title { Text(title).font(Theme.F.body.weight(.medium)) }
                    Text(ShareView.taintMessage).font(title == nil ? Theme.F.body : Theme.F.meta)
                        .foregroundStyle(title == nil ? Theme.C.foreground : Theme.C.mutedForeground)
                }
            }
            switch state {
            case .running(let lostContact):
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Rebuilding…").font(Theme.F.body)
                }
                .accessibilityElement(children: .combine)
                if let lostContact {
                    Text("Lost contact with devd (\(lostContact)) — retrying; the rebuild itself goes on.")
                        .font(Theme.F.meta).foregroundStyle(Theme.C.warnText)
                }
            case .failed(let message):
                Text(message).font(Theme.F.meta).foregroundStyle(Theme.C.dangerText)
                button
            case nil:
                button
            }
        }
    }

    private var button: some View {
        Button(ShareView.taintAction, action: rebuild)
            .buttonStyle(DevboxButtonStyle(variant: .outline))
            .accessibilityLabel(title.map { "\(ShareView.taintAction) \($0)" } ?? ShareView.taintAction)
    }
}
