import XCTest
@testable import DevboxApp

/// `UsageBars` — the cases of `dashboard/src/usageBars.test.ts`.
final class UsageBarsTests: XCTestCase {
    private static let now = 1_800_000_000_000
    private static let min = 60_000
    private static let day = 86_400_000

    private func acc(_ id: String, disabled: Bool = false, fiveHourPct: Double? = 10, sevenDayPct: Double? = 40,
                     sevenDayResetsAt: Int? = now + 3 * day) -> AccountView {
        AccountView(id: id, label: "\(id)@x.cz", disabled: disabled, quarantined: false,
                    fiveHourPct: fiveHourPct, fiveHourResetsAt: Self.now + 30 * Self.min,
                    sevenDayPct: sevenDayPct, sevenDayResetsAt: sevenDayResetsAt,
                    limits: [], fetchedAt: Self.now - Self.min, error: nil, errorCount: 0, orgId: nil, observedOrgId: nil, leases: [])
    }

    private func win(_ minutes: Int, _ usedPct: Double?, _ resetsAt: Int?) -> CodexWindowView {
        CodexWindowView(kind: minutes == 300 ? .primary : .secondary, usedPct: usedPct, windowMinutes: minutes, resetsAt: resetsAt)
    }

    private func codex(_ id: String, _ windows: [CodexWindowView]?) -> CodexAccountView {
        CodexAccountView(id: id, label: id, disabled: false, usage: windows.map {
            CodexSubscriptionView(state: .ok, planType: "plus", windows: $0, credits: nil, limitReached: nil,
                                  fetchedAt: Self.now - Self.min, error: nil)
        })
    }

    func testPaceIsTheElapsedShareOfTheWeekFromItsReset() {
        XCTAssertEqual(UsageBars.paceFraction(Self.now + 7 * Self.day, now: Self.now), 0)
        XCTAssertEqual(UsageBars.paceFraction(Self.now + Self.day * 7 / 2, now: Self.now), 0.5)
        XCTAssertEqual(UsageBars.paceFraction(Self.now, now: Self.now), 1)
        XCTAssertEqual(UsageBars.weekMs, 7 * Self.day)
    }

    func testPaceIsClampedAndNoneWithoutAReset() {
        XCTAssertEqual(UsageBars.paceFraction(Self.now + 9 * Self.day, now: Self.now), 0)
        XCTAssertEqual(UsageBars.paceFraction(Self.now - Self.day, now: Self.now), 1)
        XCTAssertNil(UsageBars.paceFraction(nil, now: Self.now))
    }

    func testRowsClaudeInTheSubscriptionsOrderThenCodexAsListed() {
        let rows = UsageBars.rows(anthropic: [
            acc("off", disabled: true, sevenDayResetsAt: Self.now + Self.min),
            acc("full", sevenDayPct: 95, sevenDayResetsAt: Self.now + Self.day),
            acc("late", sevenDayResetsAt: Self.now + 5 * Self.day),
            acc("soon", sevenDayResetsAt: Self.now + 2 * Self.day),
        ], codex: [codex("b", []), codex("a", [])], now: Self.now, thresholdPct: 90)
        XCTAssertEqual(rows.map(\.key), ["claude:soon", "claude:late", "claude:full", "claude:off", "codex:b", "codex:a"])
    }

    func testCodexWindowsByLengthAndUnknownStaysNil() {
        let rows = UsageBars.rows(anthropic: nil, codex: [
            codex("m", [win(300, 12, Self.now + Self.min), win(10080, 55, Self.now + 2 * Self.day)]),
            codex("n", [win(300, 30, Self.now + Self.min), win(10080, nil, nil)]),
            codex("x", nil),
        ], now: Self.now, thresholdPct: 90)
        XCTAssertEqual(rows[0], .init(provider: .codex, id: "m", label: "m", weeklyPct: 55, weeklyResetsAt: Self.now + 2 * Self.day, fiveHourPct: 12))
        XCTAssertEqual(rows[1], .init(provider: .codex, id: "n", label: "n", weeklyPct: nil, weeklyResetsAt: nil, fiveHourPct: 30))
        XCTAssertEqual(rows[2], .init(provider: .codex, id: "x", label: "x", weeklyPct: nil, weeklyResetsAt: nil, fiveHourPct: nil))
    }

    func testUnmeasuredClaudeAccountStaysNilNeverZero() {
        let rows = UsageBars.rows(anthropic: [acc("new", fiveHourPct: nil, sevenDayPct: nil, sevenDayResetsAt: nil)], codex: nil,
                                  now: Self.now, thresholdPct: 90)
        XCTAssertEqual(rows, [.init(provider: .claude, id: "new", label: "new@x.cz", weeklyPct: nil, weeklyResetsAt: nil, fiveHourPct: nil)])
        XCTAssertEqual(UsageBars.rows(anthropic: nil, codex: nil, now: Self.now, thresholdPct: 90), [])
    }

    func testPooledSumsMeasuredWeeklyAgainstHundredEachOnlyForSeveral() {
        let rows = UsageBars.rows(anthropic: [acc("a", sevenDayPct: 80), acc("b", sevenDayPct: 100), acc("c", sevenDayPct: 50.4)],
                                  codex: [codex("solo", [win(10080, 20, Self.now + Self.day)])], now: Self.now, thresholdPct: 90)
        let pooled = UsageBars.pooled(rows)
        XCTAssertEqual(pooled.map(\.provider), [.claude])
        XCTAssertEqual(pooled[0].usedPct, 230.4, accuracy: 1e-9)
        XCTAssertEqual(pooled[0].budgetPct, 300)
        XCTAssertEqual(pooled[0].unmeasured, 0)
    }

    func testPooledUnmeasuredAddsToNeitherSide() {
        let rows = UsageBars.rows(anthropic: nil, codex: [
            codex("a", [win(10080, 40, Self.now + Self.day)]), codex("b", nil), codex("c", [win(10080, 10.6, Self.now + Self.day)]),
        ], now: Self.now, thresholdPct: 90)
        let pooled = UsageBars.pooled(rows)
        XCTAssertEqual(pooled.count, 1)
        XCTAssertEqual(pooled[0].usedPct, 50.6, accuracy: 1e-9)
        XCTAssertEqual(pooled[0].budgetPct, 200)
        XCTAssertEqual(pooled[0].unmeasured, 1)
    }

    func testPooledLabelRoundedWithTheUnmeasuredNamed() {
        XCTAssertEqual(UsageBars.pooledLabel(.init(provider: .claude, usedPct: 230.4, budgetPct: 500, unmeasured: 0)), "Claude 230% of 500%")
        XCTAssertEqual(UsageBars.pooledLabel(.init(provider: .codex, usedPct: 50.6, budgetPct: 200, unmeasured: 1)),
                       "Codex 51% of 200% · 1 unmeasured")
    }

    func testTitleNamesAccountWeeklyResetAndFiveHour() {
        let claude = UsageBars.rows(anthropic: [acc("a", fiveHourPct: 12, sevenDayPct: 42.4,
                                                    sevenDayResetsAt: Self.now + 2 * Self.day + 3 * 60 * Self.min)],
                                    codex: nil, now: Self.now, thresholdPct: 90)[0]
        XCTAssertEqual(UsageBars.title(claude, now: Self.now), "Claude · a@x.cz — weekly 42%, resets in 2d 3h · 5-hour 12%")
        let codexRow = UsageBars.rows(anthropic: nil, codex: [codex("w", [win(10080, 7, nil)])], now: Self.now, thresholdPct: 90)[0]
        XCTAssertEqual(UsageBars.title(codexRow, now: Self.now), "Codex · w — weekly 7%, reset time unknown")
        let none = UsageBars.rows(anthropic: nil, codex: [codex("n", nil)], now: Self.now, thresholdPct: 90)[0]
        XCTAssertEqual(UsageBars.title(none, now: Self.now), "Codex · n — weekly not measured yet")
    }
}
