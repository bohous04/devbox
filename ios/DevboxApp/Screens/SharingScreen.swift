import SwiftUI

/// Terminal sharing across every session, like the dashboard's sharing overview: live links with Extend and Revoke,
/// sessions still restricted after a share with their rebuild, and the history. It loads the sessions itself
/// (`GET /api/stats/live`) instead of reading a `LiveStore`, because the Mac shows it in the Settings window, which has
/// none.
struct SharingScreen: View {
    let client: DevdClient

    @State private var shares: [ActiveShare]?
    @State private var history: [ShareHistoryRow] = []
    @State private var sessions: [SessionLive] = []
    @State private var loadError: String?
    @State private var busy = false
    @State private var actionError: String?
    @State private var revoke: ActiveShare?
    @State private var rebuild: SessionLive?

    var body: some View {
        ScreenScroll {
            if let loadError {
                Text("Failed to load: \(loadError)").font(Theme.F.meta).foregroundStyle(Theme.C.dangerText)
            }
            if let actionError {
                Text("Error: \(actionError)").font(Theme.F.meta).foregroundStyle(Theme.C.dangerText)
            }
            if let shares {
                let now = Date()
                liveSection(shares.filter { $0.expires_at > Int(now.timeIntervalSince1970 * 1000) })
                let tainted = ShareView.taintedWithoutShare(sessions, shares: shares, now: now)
                if !tainted.isEmpty { taintedSection(tainted) }
                historySection
            } else if loadError == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("Sharing")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await load() } } label: { Label("Refresh", systemImage: "arrow.clockwise") }
                    .disabled(busy)
            }
        }
        .task { await load() }
        .refreshable { await load() }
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
            Button(ShareView.taintAction, role: .destructive) { run { try await client.recreateSession(session.id) } }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("The container is rebuilt (unfinished work in /workspace is kept) — this lifts the post-sharing restriction.")
        }
    }

    private func liveSection(_ live: [ActiveShare]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("Active shares", trailing: live.isEmpty ? nil : "\(live.count)")
            if live.isEmpty {
                EmptyState("No live links. Share a session's terminal from its detail.", systemImage: "link")
            } else {
                Card {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(live.enumerated()), id: \.element.id) { index, share in
                            if index > 0 { Divider() }
                            HStack(spacing: 8) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(label(share)).font(Theme.F.body.weight(.medium))
                                    Text("Valid until \(ShareView.expiryLabel(Double(share.expires_at)))")
                                        .font(Theme.F.meta)
                                        .foregroundStyle(Theme.C.mutedForeground)
                                }
                                Spacer(minLength: 8)
                                Menu("Extend") {
                                    ForEach(ShareView.extendPresets, id: \.minutes) { preset in
                                        Button(preset.label) { run { _ = try await client.extendShare(share.id, minutes: preset.minutes) } }
                                    }
                                }
                                .buttonStyle(DevboxButtonStyle(variant: .outline))
                                .disabled(busy)
                                Button("Revoke") { revoke = share }
                                    .buttonStyle(DevboxButtonStyle(variant: .outline))
                                    .disabled(busy)
                            }
                            .padding(.vertical, 8)
                        }
                    }
                }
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
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(title(session)).font(Theme.F.body.weight(.medium))
                                Text(ShareView.taintMessage).font(Theme.F.meta).foregroundStyle(Theme.C.mutedForeground)
                            }
                            Spacer(minLength: 8)
                            Button(ShareView.taintAction) { rebuild = session }
                                .buttonStyle(DevboxButtonStyle(variant: .outline))
                                .disabled(busy)
                        }
                        .padding(.vertical, 8)
                    }
                }
            }
        }
    }

    private var historySection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionHeader("History")
            if history.isEmpty {
                EmptyState("No shares yet.", systemImage: "clock")
            } else {
                Card {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(history.enumerated()), id: \.element.id) { index, row in
                            if index > 0 { Divider() }
                            HStack(spacing: 8) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(Self.historyLabel(row)).font(Theme.F.body.weight(.medium))
                                    Text(Self.historyLine(row))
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

    /// "Created 14:02 · ended 14:30", or "· until 18:00" for a live one.
    nonisolated static func historyLine(_ row: ShareHistoryRow, now: Date = Date()) -> String {
        let created = "Created \(ShareView.expiryLabel(Double(row.created_at), now: now))"
        guard let ended = row.ended_at else { return "\(created) · until \(ShareView.expiryLabel(Double(row.expires_at), now: now))" }
        return "\(created) · ended \(ShareView.expiryLabel(Double(ended), now: now))"
    }

    /// The session's nickname, else its repo; the bare session id once the session is gone.
    nonisolated static func historyLabel(_ row: ShareHistoryRow) -> String {
        if let name = row.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        return row.repo ?? row.session_id
    }

    /// Named like the restricted sessions (nickname, else project/repo); the bare session id when the live list does
    /// not have the session.
    private func label(_ share: ActiveShare) -> String {
        sessions.first { $0.id == share.session_id }.map(title) ?? share.session_id
    }

    private func title(_ session: SessionLive) -> String {
        if let name = session.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        return "\(session.project)/\(session.repo)"
    }

    private func load() async {
        do {
            async let liveShares = client.shares()
            async let rows = client.shareHistory()
            async let live: LiveStats = client.get("/api/stats/live")
            let loaded = try await (liveShares, rows, live)
            shares = loaded.0
            history = loaded.1
            sessions = loaded.2.sessions
            loadError = nil
        } catch {
            loadError = errorText(error)
        }
    }

    private func run(_ operation: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        actionError = nil
        Task {
            do { try await operation() } catch { actionError = errorText(error) }
            await load()
            busy = false
        }
    }
}
