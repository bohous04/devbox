import Foundation
import os

/// Pure rules of the inbox's usage block: a port of `dashboard/src/usageBars.ts` (UsageBarsTests runs its cases).
enum UsageBars {
    static let weekMs = 7 * 86_400_000
    /// A measurement older than this is named in the row's title: devd polls an idle account every 5 minutes, so half
    /// an hour without one means the poller is stuck on it, not between two polls.
    static let staleMs = 30 * 60_000
    /// Codex, which has no pool, is near its limit here; Claude at the pool's threshold.
    static let defaultThresholdPct: Double = 90

    enum Provider: String, CaseIterable {
        case claude, codex

        var label: String { self == .claude ? "Claude" : "Codex" }
        var mark: AgentLogo.Mark { self == .claude ? .claude : .openai }
    }

    /// One account's row. nil = not measured: drawn as "–", never as an empty (falsely zero) bar. `off` says why the
    /// account is out of the pool (it counts in no budget); `issue` why its number may be old (the row is dimmed).
    struct Row: Equatable, Identifiable {
        let provider: Provider
        let id: String
        let label: String
        let weeklyPct: Double?
        let weeklyResetsAt: Int?
        let fiveHourPct: Double?
        var off: String? = nil
        var issue: String? = nil

        var key: String { "\(provider.rawValue):\(id)" }
    }

    /// How much of the weekly window has elapsed, 0...1, from its reset: the pace marker.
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

    /// A window's number with its reset, void once the reset has passed (devd/accountPolicy effPct): the window started
    /// again and the stored number is the old week's, until the poller measures the new one.
    private static func current(_ pct: Double?, _ resetsAt: Int?, now: Int) -> (pct: Double?, resetsAt: Int?) {
        if let resetsAt, resetsAt <= now { return (nil, nil) }
        return (pct, resetsAt)
    }

    private static func staleness(_ fetchedAt: Int?, now: Int) -> String? {
        guard let fetchedAt, now - fetchedAt > staleMs else { return nil }
        return SubscriptionsStore.measuredLabel(fetchedAt, now: date(now))
    }

    private static func date(_ ms: Int) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }

    /// Codex reports its windows by length: 300 min is the 5-hour one, 10080 the weekly one.
    private static func codexWindow(_ a: CodexAccountView, _ minutes: Int) -> CodexWindowView? {
        a.usage?.windows.first { $0.windowMinutes == minutes }
    }

    /// The accounts the Subscriptions page lists, in the dashboard's order: Claude's by `orderAccounts`, then Codex's as
    /// devd lists them. nil = that list did not load.
    static func rows(anthropic: [AccountView]?, codex: [CodexAccountView]?, now: Int,
                     thresholdPct: Double = SubscriptionsStore.defaultThresholdPct) -> [Row] {
        let claude = orderAccounts(anthropic ?? [], now: now, thresholdPct: thresholdPct).map { a -> Row in
            let weekly = current(a.sevenDayPct, a.sevenDayResetsAt, now: now)
            let failing = SubscriptionsStore.usageErrorView(a.error, a.errorCount)
            return Row(provider: .claude, id: a.id, label: a.label,
                       weeklyPct: weekly.pct, weeklyResetsAt: weekly.resetsAt,
                       fiveHourPct: current(a.fiveHourPct, a.fiveHourResetsAt, now: now).pct,
                       // Quarantine first, as the Subscriptions badge (accountStatus): it is the one to act on.
                       off: a.quarantined ? "re-login needed" : a.disabled ? "disabled" : nil,
                       issue: failing?.transient == false ? "usage unavailable" : staleness(a.fetchedAt, now: now))
        }
        let chatgpt = (codex ?? []).map { a -> Row in
            let w = codexWindow(a, 10080), h = codexWindow(a, 300)
            let weekly = current(w?.usedPct, w?.resetsAt, now: now)
            var issue: String?
            if let usage = a.usage { issue = usage.state != .ok ? "usage unavailable" : staleness(usage.fetchedAt, now: now) }
            return Row(provider: .codex, id: a.id, label: a.label,
                       weeklyPct: weekly.pct, weeklyResetsAt: weekly.resetsAt,
                       fiveHourPct: current(h?.usedPct, h?.resetsAt, now: now).pct,
                       off: a.disabled ? "disabled" : nil, issue: issue)
        }
        return claude + chatgpt
    }

    /// The short name before a bar, so like marks tell apart: the address's own part, without the domain or the tier.
    static func shortLabel(_ label: String) -> String {
        String(SubscriptionsStore.splitTierLabel(label).name.split(separator: "@", omittingEmptySubsequences: false).first ?? "")
    }

    static func nearLimit(_ r: Row, thresholdPct: Double?) -> Bool {
        let at = r.provider == .claude ? thresholdPct ?? defaultThresholdPct : defaultThresholdPct
        return (r.weeklyPct ?? -1) >= at
    }

    /// A provider's accounts as one weekly budget, 100 % each. An account out of the pool, or not measured, adds to
    /// neither side and is named apart. Only for a provider with more than one account.
    struct Pooled: Equatable {
        let provider: Provider
        let usedPct: Double
        let budgetPct: Int
        let unmeasured: Int
        var off = 0
    }

    static func pooled(_ rows: [Row]) -> [Pooled] {
        Provider.allCases.compactMap { provider in
            let mine = rows.filter { $0.provider == provider }
            guard mine.count > 1 else { return nil }
            let live = mine.filter { $0.off == nil }
            let measured = live.compactMap(\.weeklyPct)
            return Pooled(provider: provider, usedPct: measured.reduce(0, +), budgetPct: 100 * measured.count,
                          unmeasured: live.count - measured.count, off: mine.count - live.count)
        }
    }

    /// A whole percent. Percentages are never negative, where `rounded()` and the dashboard's `Math.round` agree.
    static func round(_ pct: Double) -> Int { Int(pct.rounded()) }

    static func pooledLabel(_ p: Pooled) -> String {
        var text = "\(p.provider.label) \(round(p.usedPct))% of \(p.budgetPct)%"
        if p.unmeasured > 0 { text += " · \(p.unmeasured) unmeasured" }
        if p.off > 0 { text += " · \(p.off) off" }
        return text
    }

    /// The row's tooltip and accessibility label: the bar alone does not say which account it is, what the tick means,
    /// or why it is dimmed.
    static func title(_ r: Row, now: Int) -> String {
        let who = "\(r.provider.label) · \(r.label)"
        var text: String
        if let weekly = r.weeklyPct {
            let reset = r.weeklyResetsAt.map {
                "\(SubscriptionsStore.resetCountdown($0, now: date(now))), \(round((paceFraction($0, now: now) ?? 0) * 100))% of the week gone"
            } ?? "reset time unknown"
            let fiveHour = r.fiveHourPct.map { " · 5-hour \(round($0))%" } ?? ""
            text = "\(who) — weekly \(round(weekly))%, \(reset)\(fiveHour)"
        } else {
            text = "\(who) — weekly not measured yet"
        }
        for note in [r.off, r.issue].compactMap({ $0 }) { text += " · \(note)" }
        return text
    }
}

/// Both account lists for the usage block, polled once a minute like the dashboard's. 404/503 means this devd has no
/// such pool, so it has no rows; any other failure is logged and the last known list stays, as the Subscriptions page
/// keeps its last numbers through an error, until `staleAfterFailures` polls in a row failed and the block says so.
@MainActor
final class UsageBarsStore: ObservableObject {
    @Published private(set) var anthropic: AccountsResponse?
    @Published private(set) var codex: [CodexAccountView]?
    @Published private(set) var stale = false

    /// Failed polls in a row (a minute apart) before the numbers count as stale: one failure is a blip.
    static let staleAfterFailures = 3
    private var failures = (anthropic: 0, codex: 0)

    private static let logger = Logger(subsystem: "com.example.devbox", category: "UsageBars")

    func load(_ client: DevdClient) async {
        async let a: AccountsResponse = client.get("/api/accounts")
        async let c: CodexAccountsResponse = client.get("/api/codex-accounts")
        do { anthropic = try await a; failures.anthropic = 0 } catch {
            if Self.absent(error) { anthropic = nil; failures.anthropic = 0 } else { failures.anthropic += 1; Self.report("Anthropic", error) }
        }
        do { codex = try await c.accounts; failures.codex = 0 } catch {
            if Self.absent(error) { codex = nil; failures.codex = 0 } else { failures.codex += 1; Self.report("Codex", error) }
        }
        let isStale = max(failures.anthropic, failures.codex) >= Self.staleAfterFailures
        if isStale != stale { stale = isStale }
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

    /// The pool's threshold, nil until the Anthropic list arrives (UsageBars.nearLimit then uses 90, as the dashboard).
    var thresholdPct: Double? { anthropic?.pool.thresholdPct }

    private static func absent(_ error: Error) -> Bool {
        guard let http = error as? DevdHTTPError else { return false }
        return http.statusCode == 404 || http.statusCode == 503
    }

    private static func report(_ which: String, _ error: Error) {
        logger.error("\(which, privacy: .public) accounts for the usage bars failed: \(errorText(error), privacy: .public)")
    }
}
