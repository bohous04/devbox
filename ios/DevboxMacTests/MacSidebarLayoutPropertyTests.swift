import XCTest
@testable import DevboxApp

/// The sidebar's layout rules over many random and edge inputs: empty lists, one row, thousands of rows, duplicate
/// ids, a selection in neither list, and sizes that are zero, negative, NaN, infinite or huge. A seeded generator, so a
/// failure reproduces.
final class MacSidebarLayoutPropertyTests: XCTestCase {
    /// SplitMix64: small, seeded, the same sequence on every run.
    private struct Seeded: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }

    private static let edgeSizes: [CGFloat] = [0, -1, -800, 0.4, 1, 120, 350, 800, 4_000, 1e9, .greatestFiniteMagnitude,
                                               .infinity, -.infinity, .nan]

    private func size(_ rng: inout Seeded) -> CGFloat {
        Bool.random(using: &rng) ? Self.edgeSizes.randomElement(using: &rng)! : CGFloat.random(in: -200...3_000, using: &rng)
    }

    /// Ids from a small pool, so lists share and repeat them.
    private func ids(_ rng: inout Seeded, max: Int) -> [String] {
        let n = [0, 1, 2, Int.random(in: 0...max, using: &rng)].randomElement(using: &rng)!
        return (0..<n).map { _ in "s\(Int.random(in: 0..<12, using: &rng))" }
    }

    /// The block's height is a size SwiftUI can lay out: finite, never negative, never over its content, and within
    /// both caps (45 % of the sidebar, the list's 120 pt) whenever the sidebar and its chrome are real sizes. A size
    /// that is not one (NaN, infinite: not measured) draws no block, as before the first measurement.
    func testShelfHeightIsAlwaysALayableSizeWithinItsCaps() {
        var rng = Seeded(state: 0x5EED_0001)
        for _ in 0..<20_000 {
            let content = size(&rng), sidebar = size(&rng), chrome = size(&rng)
            let h = MacSidebarLayout.shelfHeight(content: content, sidebar: sidebar, chrome: chrome)
            let input = "content \(content), sidebar \(sidebar), chrome \(chrome) -> \(h)"
            XCTAssertTrue(h.isFinite, input)
            XCTAssertGreaterThanOrEqual(h, 0, input)
            guard content.isFinite || content == .infinity, sidebar.isFinite, chrome.isFinite else {
                XCTAssertEqual(h, 0, "not a real size: no block. \(input)")
                continue
            }
            XCTAssertLessThanOrEqual(h, max(0, content.rounded()), input)
            XCTAssertLessThanOrEqual(h, max(0, (sidebar * MacSidebarLayout.shelfShare).rounded()), input)
            XCTAssertLessThanOrEqual(h, max(0, (sidebar - chrome - MacSidebarLayout.listMinimum).rounded()), input)
        }
    }

    /// The cases the generator might miss, named: an unmeasured or broken sidebar never lets the content through
    /// uncapped (Swift's min/max pass a NaN bound over).
    func testShelfHeightWithAnUnreadableSizeDrawsNoBlock() {
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 1e9, sidebar: .nan, chrome: 90), 0)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 100, sidebar: 800, chrome: .nan), 0)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: .infinity, sidebar: .infinity, chrome: 90), 0)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: .nan, sidebar: 800, chrome: 90), 0)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: .infinity, sidebar: 800, chrome: 90), 360, "a huge list is capped")
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 200, sidebar: 0, chrome: 0), 0, "before the first measurement")
    }

    /// The open shelf's rows sit under its own header: the headers after it go under its rows, the rest in the strip.
    func testHeadersSplitAtTheOpenShelf() {
        let all = ["Working", "Snoozed", "Settled"]
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: nil).strip, all)
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: nil).after, [])
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: "Working").strip, ["Working"])
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: "Working").after, ["Snoozed", "Settled"])
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: "Snoozed").after, ["Settled"])
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: "Settled").strip, all)
        XCTAssertEqual(MacSidebarLayout.splitHeads(all, open: "Gone").strip, all)
    }

    /// The estimate grows with the rows and is never below the list's own padding.
    func testEstimatedContentForAnyCount() {
        for rows in [0, 1, 50, 5_000] {
            let e = MacSidebarLayout.estimatedContent(rows: rows)
            XCTAssertTrue(e.isFinite)
            XCTAssertGreaterThanOrEqual(e, MacSidebarLayout.listPadding)
            XCTAssertLessThan(e, MacSidebarLayout.estimatedContent(rows: rows + 1))
        }
    }

    /// A measurement counts only for the layout it was measured with, whatever it read.
    func testShelfContentTakesAMeasurementOnlyForItsOwnRows() {
        var rng = Seeded(state: 0x5EED_0002)
        for _ in 0..<5_000 {
            let a = MacSidebarLayout.ShelfLayout(rows: ids(&rng, max: 40))
            let b = Bool.random(using: &rng) ? a : MacSidebarLayout.ShelfLayout(rows: ids(&rng, max: 40))
            let measured = Bool.random(using: &rng) ? MacSidebarLayout.ShelfMeasure(layout: a, height: size(&rng)) : nil
            let c = MacSidebarLayout.shelfContent(measured: measured, layout: b)
            if let measured, a == b {
                XCTAssertTrue(c == measured.height || (c.isNaN && measured.height.isNaN))
            } else {
                XCTAssertEqual(c, MacSidebarLayout.estimatedContent(rows: b.rows.count))
            }
        }
    }

    /// The block is at least `shelfHeight` of the strip and the rows together, and more only to keep the strip whole,
    /// never into the list's `listMinimum`; its rows' list is a size SwiftUI can lay out, never over the block, and
    /// never over the rows' own height.
    func testShelfBlockKeepsTheCapsAndGivesTheRowsWhatIsLeft() {
        var rng = Seeded(state: 0x5EED_0007)
        for _ in 0..<20_000 {
            let strip = size(&rng), rows = size(&rng), sidebar = size(&rng), chrome = size(&rng)
            let b = MacSidebarLayout.shelfBlock(strip: strip, rows: rows, sidebar: sidebar, chrome: chrome)
            let input = "strip \(strip), rows \(rows), sidebar \(sidebar), chrome \(chrome) -> \(b)"
            let capped = MacSidebarLayout.shelfHeight(content: strip + rows, sidebar: sidebar, chrome: chrome)
            XCTAssertTrue(b.block.isFinite, input)
            XCTAssertGreaterThanOrEqual(b.block, capped, input)
            if b.block > capped {
                XCTAssertTrue(strip.isFinite && sidebar.isFinite && chrome.isFinite, "kept for a strip of a real size. \(input)")
                XCTAssertLessThanOrEqual(b.block, strip.rounded() + 0.5, input)
                XCTAssertLessThanOrEqual(b.block, (sidebar - chrome - MacSidebarLayout.listMinimum).rounded() + 0.5, input)
            }
            XCTAssertTrue(b.rows.isFinite, input)
            XCTAssertGreaterThanOrEqual(b.rows, 0, input)
            XCTAssertLessThanOrEqual(b.rows, b.block, input)
            if strip.isFinite, strip >= 0, rows.isFinite, rows >= 0 {
                XCTAssertLessThanOrEqual(b.rows, rows + 1, input)
            }
        }
    }

    /// One shelf is open at a time: a window's stored flags read as the first shown shelf stored open (several from
    /// an older window, too; one stored open but empty, so not shown, does not hide the next), and a header's click
    /// opens its shelf in place of the open one, or shuts it.
    func testOneShelfOpensAtATime() {
        let shelves = ["Working", "Snoozed", "Settled"]
        for shown in 0..<8 {
            let among = shelves.indices.filter { shown & (1 << $0) != 0 }.map { shelves[$0] }
            for bits in 0..<8 {
                let stored = (0..<3).map { bits & (1 << $0) != 0 }
                XCTAssertEqual(MacSidebarLayout.openShelf(among: among, working: stored[0], snoozed: stored[1], settled: stored[2]),
                               shelves.indices.first { stored[$0] && among.contains(shelves[$0]) }.map { shelves[$0] }, "\(among) \(stored)")
            }
        }
        for open in [nil] + shelves {
            for shelf in shelves {
                XCTAssertEqual(MacSidebarLayout.toggled(open, shelf), open == shelf ? nil : shelf, "\(String(describing: open)) \(shelf)")
            }
        }
    }

    /// ↑/↓ across the seam lands on a row of the other list, or nowhere; a selection in neither list (a row that
    /// moved onto a shut shelf) goes nowhere.
    func testCrossingLandsInTheOtherListOrNowhere() {
        var rng = Seeded(state: 0x5EED_0003)
        for _ in 0..<20_000 {
            let list = ids(&rng, max: 30), shelves = ids(&rng, max: 30)
            let from: String? = [nil, "nowhere", list.randomElement(using: &rng), shelves.randomElement(using: &rng)]
                .randomElement(using: &rng)!
            let down = Bool.random(using: &rng)
            let next = MacSidebarLayout.crossing(from: from, down: down, list: list, shelves: shelves)
            guard let next else { continue }
            XCTAssertEqual(next, down ? shelves.first : list.last, "\(String(describing: from)) \(down) \(list) \(shelves)")
            XCTAssertEqual(from, down ? list.last : shelves.first)
        }
        XCTAssertNil(MacSidebarLayout.crossing(from: "w", down: true, list: ["a"], shelves: []))
        XCTAssertNil(MacSidebarLayout.crossing(from: "w", down: false, list: ["a"], shelves: ["b"]), "in neither list")
    }

    /// After a settle the selection goes to a row that was shown before and still is, never the settled one; nil
    /// only when no such row is left.
    func testAfterSettleOnlyPicksARowStillShown() {
        var rng = Seeded(state: 0x5EED_0004)
        for _ in 0..<20_000 {
            let before = ids(&rng, max: 2_000)
            let now = Bool.random(using: &rng) ? before.filter { _ in Bool.random(using: &rng) } : ids(&rng, max: 30)
            let id = [before.randomElement(using: &rng) ?? "s0", "nowhere"].randomElement(using: &rng)!
            let next = MacSidebarLayout.afterSettle(id, before: before, now: now)
            if let next {
                XCTAssertNotEqual(next, id)
                XCTAssertTrue(before.contains(next) && now.contains(next), "\(id) \(before) \(now) -> \(next)")
            } else if before.contains(id) {
                XCTAssertTrue(Set(before).intersection(now).subtracting([id]).isEmpty, "\(id) \(before) \(now)")
            }
        }
    }

    /// A blank search filters nothing, as InboxView.matches reads it: it opens no shelf, so a typed space does not
    /// spill every shelf's rows into the sidebar. Whatever the sidebar calls not filtering, matches lets every row through.
    func testABlankSearchFiltersNothing() throws {
        XCTAssertFalse(MacSidebarLayout.filters(""))
        XCTAssertFalse(MacSidebarLayout.filters("   "))
        XCTAssertFalse(MacSidebarLayout.filters("\t \n"))
        XCTAssertTrue(MacSidebarLayout.filters("a"))
        XCTAssertTrue(MacSidebarLayout.filters("  api "))
        let item = try JSONDecoder().decode(InboxItem.self, from: Data("""
            {"sessionId":"dev-x","runtime":"chat","title":"Billing fix","project":"acme","repo":"api","agent":"claude",
             "attention":{"section":"idle","since":0,"reason":null}}
            """.utf8))
        var rng = Seeded(state: 0x5EED_0006)
        let alphabet: [Character] = [" ", "\t", "\n", "\u{00A0}", "\u{2003}", "a", "z", "é", "#"]
        for _ in 0..<5_000 {
            let q = String((0..<Int.random(in: 0...6, using: &rng)).map { _ in alphabet.randomElement(using: &rng)! })
            if !MacSidebarLayout.filters(q) { XCTAssertTrue(InboxView.matches(item, q), "“\(q)”") }
        }
    }

    /// Any order of settles, landings, abandons and picks: a landing moves the selection only from the settled row
    /// it waited for, to a row of the same part shown now, or to nothing.
    func testSettleFollowNeverSelectsARowThatIsNotThere() {
        var rng = Seeded(state: 0x5EED_0005)
        for _ in 0..<2_000 {
            var follow = MacSettleFollow()
            var selection: String? = nil
            for _ in 0..<40 {
                let parts = MacSettleFollow.Parts(list: ids(&rng, max: 8), shelves: ids(&rng, max: 8))
                let id = (parts.list + parts.shelves + ["nowhere"]).randomElement(using: &rng)!
                switch Int.random(in: 0..<4, using: &rng) {
                case 0:
                    follow.settle(id, selection: selection, parts: parts)
                case 1:
                    let old = selection
                    follow.landed(id, selection: &selection, parts: parts)
                    if selection != old {
                        XCTAssertEqual(old, id, "only the settled row's selection moves")
                        if let s = selection {
                            XCTAssertTrue(parts.list.contains(s) || parts.shelves.contains(s), "\(s) in \(parts)")
                            XCTAssertNotEqual(s, id)
                        }
                        XCTAssertFalse(follow.byOwner(selection), "the move is not the owner's")
                    }
                case 2:
                    follow.abandoned(id)
                default:
                    if selection != id {
                        selection = id
                        XCTAssertTrue(follow.byOwner(id), "a pick is his")
                    }
                }
            }
        }
    }
}
