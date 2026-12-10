import Foundation

/// Continues of ended sessions in flight (POST /api/ended/:id/continue), one per transcript: a second press, or the
/// transcript opened again on the iPhone or in another Mac window, joins the running one instead of starting another
/// session (devd refuses a second one too, 409). Shared like TmuxTabMemory: the iPhone's transcript screen is built
/// outside the inbox screen that owns the InboxStore.
@MainActor
final class EndedContinues: ObservableObject {
    static let shared = EndedContinues()

    @Published private(set) var running: Set<String> = []
    private var tasks: [String: Task<ContinueResult, Error>] = [:]

    /// `start` runs only when no continue of `id` is in flight.
    func run(_ id: String, _ start: @escaping () async throws -> ContinueResult) async throws -> ContinueResult {
        if let task = tasks[id] { return try await task.value }
        let task = Task { try await start() }
        tasks[id] = task
        running.insert(id)
        defer { tasks[id] = nil; running.remove(id) }
        return try await task.value
    }

    /// `agent`: continue in another agent (always a handoff, shared/ended.ts ContinueRequest); nil sends no body, so
    /// the ended session's own agent continues as before.
    func start(_ id: String, client: DevdClient, agent: String? = nil) async throws -> ContinueResult {
        let body: (any Encodable)? = agent.map { ContinueRequest(agent: $0) }
        return try await run(id) {
            let r: ContinueResult = try await client.post("/api/ended/\(pathSegment(id))/continue", body: body, timeout: 300)
            // A devd that predates `agent` ignores the body and continues on the ended session's own agent: said as an
            // error, never shown as the continue that was asked for.
            if let agent, r.agent != agent { throw ContinueAgentIgnored(sessionId: r.sessionId) }
            return r
        }
    }
}

private struct ContinueRequest: Encodable {
    let agent: String
}

private struct ContinueAgentIgnored: Error, CustomStringConvertible {
    let sessionId: String
    var description: String { "devd is too old to continue in another agent (it started \(sessionId) on the ended session's agent): update devd" }
}
