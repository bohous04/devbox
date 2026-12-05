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

    /// The estimate grows with headers and rows and is never below the list's own padding.
    func testEstimatedContentForAnyCount() {
        for headers in [0, 1, 3, 1_000] {
            for rows in [0, 1, 50, 5_000] {
                let e = MacSidebarLayout.estimatedContent(headers: headers, rows: rows)
                XCTAssertTrue(e.isFinite)
                XCTAssertGreaterThanOrEqual(e, MacSidebarLayout.listPadding)
                XCTAssertLessThan(MacSidebarLayout.estimatedContent(headers: headers, rows: rows), MacSidebarLayout.estimatedContent(headers: headers, rows: rows + 1))
            }
        }
    }

    /// A measurement counts only for the layout it was measured with, whatever it read.
    func testShelfContentTakesAMeasurementOnlyForItsOwnRows() {
        var rng = Seeded(state: 0x5EED_0002)
        for _ in 0..<5_000 {
            let a = MacSidebarLayout.ShelfLayout(shelves: Array(["Working", "Snoozed", "Settled"].prefix(Int.random(in: 0...3, using: &rng))),
                                                 rows: ids(&rng, max: 40))
            let b = Bool.random(using: &rng) ? a : MacSidebarLayout.ShelfLayout(shelves: a.shelves, rows: ids(&rng, max: 40))
            let measured = Bool.random(using: &rng) ? MacSidebarLayout.ShelfMeasure(layout: a, height: size(&rng)) : nil
            let c = MacSidebarLayout.shelfContent(measured: measured, layout: b)
            if let measured, a == b {
                XCTAssertTrue(c == measured.height || (c.isNaN && measured.height.isNaN))
            } else {
                XCTAssertEqual(c, MacSidebarLayout.estimatedContent(headers: b.shelves.count, rows: b.rows.count))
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
