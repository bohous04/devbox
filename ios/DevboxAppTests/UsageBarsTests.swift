import XCTest
@testable import DevboxApp

/// `UsageBars` — the cases of `dashboard/src/usageBars.test.ts`.
final class UsageBarsTests: XCTestCase {
    private static let now = 1_800_000_000_000
    private static let min = 60_000
    private static let day = 86_400_000

    private func acc(_ id: String, disabled: Bool = false, quarantined: Bool = false,
                     fiveHourPct: Double? = 10, fiveHourResetsAt: Int? = now + 30 * min,
                     sevenDayPct: Double? = 40, sevenDayResetsAt: Int? = now + 3 * day,
                     fetchedAt: Int? = now - min, error: String? = nil, errorCount: Int = 0) -> AccountView {
        AccountView(id: id, label: "\(id)@x.cz", disabled: disabled, quarantined: quarantined,
                    fiveHourPct: fiveHourPct, fiveHourResetsAt: fiveHourResetsAt,
                    sevenDayPct: sevenDayPct, sevenDayResetsAt: sevenDayResetsAt,
                    limits: [], fetchedAt: fetchedAt, error: error, errorCount: errorCount, orgId: nil, observedOrgId: nil, leases: [])
    }

    private func win(_ minutes: Int, _ usedPct: Double?, _ resetsAt: Int?) -> CodexWindowView {
        CodexWindowView(kind: minutes == 300 ? .primary : .secondary, usedPct: usedPct, windowMinutes: minutes, resetsAt: resetsAt)
    }

    private func codex(_ id: String, _ windows: [CodexWindowView]?, disabled: Bool = false,
                       state: SubscriptionState = .ok) -> CodexAccountView {
        CodexAccountView(id: id, label: id, disabled: disabled, usage: windows.map {
            CodexSubscriptionView(state: state, planType: "plus", windows: $0, credits: nil, limitReached: nil,
                                  fetchedAt: Self.now - Self.min, error: nil)
        })
    }

    private func rows(_ anthropic: [AccountView]?, _ codex: [CodexAccountView]?, threshold: Double = 90) -> [UsageBars.Row] {
        UsageBars.rows(anthropic: anthropic, codex: codex, now: Self.now, thresholdPct: threshold)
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
        let r = rows([
            acc("off", disabled: true, sevenDayResetsAt: Self.now + Self.min),
            acc("full", sevenDayPct: 95, sevenDayResetsAt: Self.now + Self.day),
            acc("late", sevenDayResetsAt: Self.now + 5 * Self.day),
            acc("soon", sevenDayResetsAt: Self.now + 2 * Self.day),
        ], [codex("b", []), codex("a", [])])
        XCTAssertEqual(r.map(\.key), ["claude:soon", "claude:late", "claude:full", "claude:off", "codex:b", "codex:a"])
    }

    func testCodexWindowsByLengthAndUnknownStaysNil() {
        let r = rows(nil, [
            codex("m", [win(300, 12, Self.now + Self.min), win(10080, 55, Self.now + 2 * Self.day)]),
            codex("n", [win(300, 30, Self.now + Self.min), win(10080, nil, nil)]),
            codex("x", nil),
        ])
        XCTAssertEqual(r[0], .init(provider: .codex, id: "m", label: "m", weeklyPct: 55, weeklyResetsAt: Self.now + 2 * Self.day, fiveHourPct: 12))
        XCTAssertEqual(r[1], .init(provider: .codex, id: "n", label: "n", weeklyPct: nil, weeklyResetsAt: nil, fiveHourPct: 30))
        XCTAssertEqual(r[2], .init(provider: .codex, id: "x", label: "x", weeklyPct: nil, weeklyResetsAt: nil, fiveHourPct: nil))
    }

    func testUnmeasuredClaudeAccountStaysNilNeverZero() {
        XCTAssertEqual(rows([acc("new", fiveHourPct: nil, sevenDayPct: nil, sevenDayResetsAt: nil)], nil),
                       [.init(provider: .claude, id: "new", label: "new@x.cz", weeklyPct: nil, weeklyResetsAt: nil, fiveHourPct: nil)])
        XCTAssertEqual(rows(nil, nil), [])
    }

    func testANumberWhoseWindowResetIsVoid() {
        let claude = rows([acc("r", fiveHourPct: 30, fiveHourResetsAt: Self.now - Self.min, sevenDayPct: 80,
                               sevenDayResetsAt: Self.now - Self.min)], nil)[0]
        XCTAssertNil(claude.weeklyPct); XCTAssertNil(claude.weeklyResetsAt); XCTAssertNil(claude.fiveHourPct)
        let chatgpt = rows(nil, [codex("r", [win(300, 20, Self.now), win(10080, 70, Self.now - Self.day)])])[0]
        XCTAssertNil(chatgpt.weeklyPct); XCTAssertNil(chatgpt.weeklyResetsAt); XCTAssertNil(chatgpt.fiveHourPct)
    }

    func testOffAndDoubtfulAccountsSayWhy() {
        let r = rows([
            acc("q", disabled: true, quarantined: true),
            acc("d", disabled: true),
            acc("e", error: "HTTP 500", errorCount: 1),
            acc("r", error: "HTTP 429 Too Many Requests", errorCount: 1),
            acc("old", fetchedAt: Self.now - 3 * 60 * Self.min),
        ], [
            codex("x", [win(10080, 5, Self.now + Self.day)], disabled: true),
            codex("y", [win(10080, 5, Self.now + Self.day)], state: .error),
        ])
        let by = Dictionary(uniqueKeysWithValues: r.map { ($0.id, [$0.off ?? "-", $0.issue ?? "-"]) })
        XCTAssertEqual(by, [
            "q": ["re-login needed", "-"],
            "d": ["disabled", "-"],
            "e": ["-", "usage unavailable"],
            "r": ["-", "-"],
            "old": ["-", "measured 3 h ago"],
            "x": ["disabled", "-"],
            "y": ["-", "usage unavailable"],
        ])
    }

    func testShortLabelIsTheAccountsOwnPart() {
        XCTAssertEqual(UsageBars.shortLabel("misa@lnrt.cz (Max 20x)"), "misa")
        XCTAssertEqual(UsageBars.shortLabel("Personal"), "Personal")
    }

    func testNearLimitClaudeAtThePoolThresholdCodexAt90() {
        let claude = rows([acc("a", sevenDayPct: 85)], nil, threshold: 80)[0]
        XCTAssertTrue(UsageBars.nearLimit(claude, thresholdPct: 80))
        XCTAssertFalse(UsageBars.nearLimit(claude, thresholdPct: nil))
        let r = rows(nil, [codex("l", [win(10080, 85, Self.now + Self.day)]), codex("h", [win(10080, 90, Self.now + Self.day)])], threshold: 80)
        XCTAssertEqual([UsageBars.nearLimit(r[0], thresholdPct: 80), UsageBars.nearLimit(r[1], thresholdPct: 80)], [false, true])
    }

    func testPooledSumsMeasuredWeeklyAgainstHundredEachOnlyForSeveral() {
        let pooled = UsageBars.pooled(rows([acc("a", sevenDayPct: 80), acc("b", sevenDayPct: 100), acc("c", sevenDayPct: 50.4)],
                                           [codex("solo", [win(10080, 20, Self.now + Self.day)])]))
        XCTAssertEqual(pooled.map(\.provider), [.claude])
        XCTAssertEqual(pooled[0].usedPct, 230.4, accuracy: 1e-9)
        XCTAssertEqual([pooled[0].budgetPct, pooled[0].unmeasured, pooled[0].off], [300, 0, 0])
    }

    func testPooledUnmeasuredAddsToNeitherSide() {
        let pooled = UsageBars.pooled(rows(nil, [
            codex("a", [win(10080, 40, Self.now + Self.day)]), codex("b", nil), codex("c", [win(10080, 10.6, Self.now + Self.day)]),
        ]))
        XCTAssertEqual(pooled.count, 1)
        XCTAssertEqual(pooled[0].usedPct, 50.6, accuracy: 1e-9)
        XCTAssertEqual([pooled[0].budgetPct, pooled[0].unmeasured, pooled[0].off], [200, 1, 0])
    }

    func testPooledLeavesAccountsOutOfThePoolOut() {
        let pooled = UsageBars.pooled(rows([acc("a", sevenDayPct: 60), acc("d", disabled: true, sevenDayPct: 90),
                                            acc("q", quarantined: true, sevenDayPct: nil)], nil))
        XCTAssertEqual(pooled, [.init(provider: .claude, usedPct: 60, budgetPct: 100, unmeasured: 0, off: 2)])
    }

    func testPooledLabelRoundedWithTheUnmeasuredAndOffNamed() {
        XCTAssertEqual(UsageBars.pooledLabel(.init(provider: .claude, usedPct: 230.4, budgetPct: 500, unmeasured: 0)), "Claude 230% of 500%")
        XCTAssertEqual(UsageBars.pooledLabel(.init(provider: .codex, usedPct: 50.6, budgetPct: 200, unmeasured: 1)),
                       "Codex 51% of 200% · 1 unmeasured")
        XCTAssertEqual(UsageBars.pooledLabel(.init(provider: .claude, usedPct: 60, budgetPct: 100, unmeasured: 1, off: 2)),
                       "Claude 60% of 100% · 1 unmeasured · 2 off")
    }

    func testTitleNamesAccountWeeklyResetPaceAndFiveHour() {
        let claude = rows([acc("a", fiveHourPct: 12, sevenDayPct: 42.4, sevenDayResetsAt: Self.now + 2 * Self.day + 3 * 60 * Self.min)], nil)[0]
        XCTAssertEqual(UsageBars.title(claude, now: Self.now),
                       "Claude · a@x.cz — weekly 42%, resets in 2d 3h, 70% of the week gone · 5-hour 12%")
        let codexRow = rows(nil, [codex("w", [win(10080, 7, nil)])])[0]
        XCTAssertEqual(UsageBars.title(codexRow, now: Self.now), "Codex · w — weekly 7%, reset time unknown")
        let none = rows(nil, [codex("n", nil)])[0]
        XCTAssertEqual(UsageBars.title(none, now: Self.now), "Codex · n — weekly not measured yet")
    }

    func testTitleSaysWhyOffOrDoubtful() {
        // The disabled account sorts last (orderAccounts).
        let r = rows([acc("d", disabled: true), acc("o", fetchedAt: Self.now - 2 * 60 * Self.min)], nil)
        XCTAssertEqual(UsageBars.title(r[1], now: Self.now),
                       "Claude · d@x.cz — weekly 40%, resets in 3d 0h, 57% of the week gone · 5-hour 10% · disabled")
        XCTAssertEqual(UsageBars.title(r[0], now: Self.now),
                       "Claude · o@x.cz — weekly 40%, resets in 3d 0h, 57% of the week gone · 5-hour 10% · measured 2 h ago")
        let broken = rows(nil, [codex("y", [], state: .error)])[0]
        XCTAssertEqual(UsageBars.title(broken, now: Self.now), "Codex · y — weekly not measured yet · usage unavailable")
    }

    /// The Mac sidebar sizes the block from this before it can measure it (macOS 14 never can).
    func testBlockHeightFromItsFixedLines() {
        let b = UsageBarsBlock.self
        XCTAssertEqual(b.height(rows: [], stale: false), 0)
        let one = rows(nil, [codex("solo", [win(10080, 20, Self.now + Self.day)])])
        XCTAssertEqual(b.height(rows: one, stale: false), b.lineHeight + 2 * b.padding)
        let three = rows([acc("a"), acc("b")], [codex("solo", nil)])
        XCTAssertEqual(b.height(rows: three, stale: true),
                       b.captionHeight                                              // stale line
                       + b.captionHeight + 2 * b.lineHeight + 2 * b.lineSpacing     // Claude: pooled line and two rows
                       + b.lineHeight                                               // Codex: one row
                       + 2 * b.groupSpacing + 2 * b.padding)
    }
}
