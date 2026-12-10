import Foundation
import os

/// Pure rules of the inbox's usage block: a port of `dashboard/src/usageBars.ts` (UsageBarsTests runs its cases).
enum UsageBars {
    static let weekMs = 7 * 86_400_000

    enum Provider: String, CaseIterable {
        case claude, codex

        var label: String { self == .claude ? "Claude" : "Codex" }
        var mark: AgentLogo.Mark { self == .claude ? .claude : .openai }
    }

    /// One account's row. nil = not measured: drawn as "–", never as an empty (falsely zero) bar.
    struct Row: Equatable, Identifiable {
        let provider: Provider
        let id: String
        let label: String
        let weeklyPct: Double?
        let weeklyResetsAt: Int?
        let fiveHourPct: Double?

        var key: String { "\(provider.rawValue):\(id)" }
    }

    /// How much of the weekly window has elapsed, 0...1, from its reset: the pace marker. A reset already passed reads
    /// as the whole week (the new window is not measured yet).
    static func paceFraction(_ resetsAt: Int?, now: Int) -> Double? {
        guard let resetsAt else { return nil }
        return min(1, max(0, Double(now - (resetsAt - weekMs)) / Double(weekMs)))
    }

    /// Mirrors `orderAccounts` / shared `weeklyResetOrder`: usable with weekly room, then weekly-exhausted, then
    /// disabled or quarantined; within a group the soonest upcoming weekly reset first, unknown or passed last.
    static func orderAccounts(_ accounts: [AccountView], now: Int, thresholdPct: Double) -> [AccountView] {
        func key(_ a: AccountView) -> (group: Int, reset: Int, id: String) {
            var full = false
            if let pct = a.sevenDayPct { full = pct >= thresholdPct && (a.sevenDayResetsAt.map { $0 > now } ?? true) }
            let group = a.disabled || a.quarantined ? 2 : full ? 1 : 0
            let reset = a.sevenDayResetsAt.flatMap { $0 > now ? $0 : nil } ?? Int.max
            return (group, reset, a.id)
        }
        return accounts.map { ($0, key($0)) }.sorted { $0.1 < $1.1 }.map(\.0)
    }

    /// Codex reports its windows by length: 300 min is the 5-hour one, 10080 the weekly one.
    private static func codexWindow(_ a: CodexAccountView, _ minutes: Int) -> CodexWindowView? {
        a.usage?.windows.first { $0.windowMinutes == minutes }
    }

    /// The accounts the Subscriptions page lists, in the dashboard's order: Claude's by `orderAccounts`, then Codex's as
    /// devd lists them. nil = that list did not load.
    static func rows(anthropic: [AccountView]?, codex: [CodexAccountView]?, now: Int,
                     thresholdPct: Double = SubscriptionsStore.defaultThresholdPct) -> [Row] {
        let claude = orderAccounts(anthropic ?? [], now: now, thresholdPct: thresholdPct).map {
            Row(provider: .claude, id: $0.id, label: $0.label,
                weeklyPct: $0.sevenDayPct, weeklyResetsAt: $0.sevenDayResetsAt, fiveHourPct: $0.fiveHourPct)
        }
        let chatgpt = (codex ?? []).map { a -> Row in
            let weekly = codexWindow(a, 10080)
            return Row(provider: .codex, id: a.id, label: a.label,
                       weeklyPct: weekly?.usedPct, weeklyResetsAt: weekly?.resetsAt, fiveHourPct: codexWindow(a, 300)?.usedPct)
        }
        return claude + chatgpt
    }

    /// A provider's accounts as one weekly budget, 100 % each. An unmeasured account adds to neither side and is named
    /// apart. Only for a provider with more than one account.
    struct Pooled: Equatable {
        let provider: Provider
        let usedPct: Double
        let budgetPct: Int
        let unmeasured: Int
    }

    static func pooled(_ rows: [Row]) -> [Pooled] {
        Provider.allCases.compactMap { provider in
            let mine = rows.filter { $0.provider == provider }
            guard mine.count > 1 else { return nil }
            let measured = mine.compactMap(\.weeklyPct)
            return Pooled(provider: provider, usedPct: measured.reduce(0, +), budgetPct: 100 * measured.count,
                          unmeasured: mine.count - measured.count)
        }
    }

    /// `Math.round` (half up), not Swift's default half-away-from-zero: the same number as the dashboard's.
    static func round(_ pct: Double) -> Int { Int((pct + 0.5).rounded(.down)) }

    static func pooledLabel(_ p: Pooled) -> String {
        let base = "\(p.provider.label) \(round(p.usedPct))% of \(p.budgetPct)%"
        return p.unmeasured > 0 ? "\(base) · \(p.unmeasured) unmeasured" : base
    }

    /// The row's tooltip and accessibility label.
    static func title(_ r: Row, now: Int) -> String {
        let who = "\(r.provider.label) · \(r.label)"
        guard let weekly = r.weeklyPct else { return "\(who) — weekly not measured yet" }
        let reset = r.weeklyResetsAt.map {
            SubscriptionsStore.resetCountdown($0, now: Date(timeIntervalSince1970: Double(now) / 1000))
        } ?? "reset time unknown"
        let fiveHour = r.fiveHourPct.map { " · 5-hour \(round($0))%" } ?? ""
        return "\(who) — weekly \(round(weekly))%, \(reset)\(fiveHour)"
    }
}

/// Both account lists for the usage block, polled once a minute like the dashboard's. 404/503 means this devd has no
/// such pool, so it has no rows; any other failure is logged and the last known list stays, as the Subscriptions page
/// keeps its last numbers through an error.
@MainActor
final class UsageBarsStore: ObservableObject {
    @Published private(set) var anthropic: AccountsResponse?
    @Published private(set) var codex: [CodexAccountView]?

    private static let logger = Logger(subsystem: "com.example.devbox", category: "UsageBars")

    func load(_ client: DevdClient) async {
        async let a: AccountsResponse = client.get("/api/accounts")
        async let c: CodexAccountsResponse = client.get("/api/codex-accounts")
        do { anthropic = try await a } catch { if Self.absent(error) { anthropic = nil } else { Self.report("Anthropic", error) } }
        do { codex = try await c.accounts } catch { if Self.absent(error) { codex = nil } else { Self.report("Codex", error) } }
    }

    /// Runs for as long as the calling view's task: once now, then every minute.
    func poll(_ client: DevdClient) async {
        while !Task.isCancelled {
            await load(client)
            try? await Task.sleep(for: .seconds(60))
        }
    }

    func rows(now: Int) -> [UsageBars.Row] {
        UsageBars.rows(anthropic: anthropic?.accounts, codex: codex, now: now,
                       thresholdPct: anthropic?.pool.thresholdPct ?? SubscriptionsStore.defaultThresholdPct)
    }

    private static func absent(_ error: Error) -> Bool {
        guard let http = error as? DevdHTTPError else { return false }
        return http.statusCode == 404 || http.statusCode == 503
    }

    private static func report(_ which: String, _ error: Error) {
        logger.error("\(which, privacy: .public) accounts for the usage bars failed: \(errorText(error), privacy: .public)")
    }
}
