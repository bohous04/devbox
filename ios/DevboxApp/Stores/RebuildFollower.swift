import Foundation

/// Rebuilds started from a screen and followed until devd reports how they ended, like the dashboard's RebuildPanel
/// (ShareTerminal.tsx) without its step list. devd runs the rebuild in the background (`DevdClient.startRebuild`), so
/// closing the screen only stops the following; the rebuild goes on.
@MainActor
final class RebuildFollower: ObservableObject {
    enum State: Equatable {
        /// `lostContact`: the last poll failed (VPN, a devd restart); polling goes on.
        case running(lostContact: String?)
        case failed(String)
    }

    /// Only rebuilds in progress or failed; a successful one is dropped (its session's taint goes away).
    @Published private(set) var states: [String: State] = [:]
    private var tasks: [String: Task<Void, Never>] = [:]
    var pollInterval: Duration = .seconds(1)

    /// `onFinished` runs after the rebuild ended either way, so the screen reloads its sessions.
    func start(_ sessionId: String, client: DevdClient, onFinished: @escaping @MainActor () async -> Void) {
        guard tasks[sessionId] == nil else { return }
        states[sessionId] = .running(lostContact: nil)
        tasks[sessionId] = Task { [weak self] in
            guard let self else { return }
            let failure = await self.follow(sessionId, client: client)
            self.tasks[sessionId] = nil
            if Task.isCancelled { return }
            self.states[sessionId] = failure.map(State.failed)
            await onFinished()
        }
    }

    func stopFollowing() {
        tasks.values.forEach { $0.cancel() }
        tasks = [:]
    }

    /// nil = rebuilt; otherwise what to say.
    private func follow(_ id: String, client: DevdClient) async -> String? {
        do { try await client.startRebuild(id) } catch { return errorText(error) }
        var followed = false
        var empty = 0
        while !Task.isCancelled {
            do {
                if let progress = try await client.rebuildProgress(id) {
                    followed = true
                    empty = 0
                    states[id] = .running(lostContact: nil)
                    if let outcome = progress.outcome {
                        return outcome.ok ? nil : "Rebuild failed: \(outcome.error ?? "unknown error")"
                    }
                } else {
                    // devd forgot it (a restart, an expired outcome) or never had it: say so instead of spinning forever.
                    empty += 1
                    if followed || empty >= 5 { return ShareView.rebuildLost }
                }
            } catch {
                if Task.isCancelled { return nil }
                states[id] = .running(lostContact: errorText(error))
            }
            try? await Task.sleep(for: pollInterval)
        }
        return nil
    }
}
