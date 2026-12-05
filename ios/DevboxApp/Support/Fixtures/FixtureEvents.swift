#if DEBUG
import Foundation

/// `-DevboxEvents "<event>@<seconds>,…"`: changes that happen while a fixture run is open, so a UI test can catch
/// the app in the middle of them. The seconds count from when the inbox's stream first opens (the inbox is loaded
/// by then). Events:
/// - `<sessionId>=<section>[:<reason>]`: devd moves that session (an `inbox` frame on the open streams; the inbox
///   route answers with the moved row from then on, so a reload agrees with the frame).
/// - `appearance=light|dark`: the system's appearance switches, as the automatic dark mode does (the Mac applies it).
/// A malformed list stops the app, as the other fixture arguments do.
enum FixtureEvents {
    enum Change: Equatable {
        case move(sessionId: String, section: String, reason: String?)
        case appearance(String)
    }

    struct Event: Equatable {
        let at: TimeInterval
        let change: Change
    }

    static let scheduled: [Event] = {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-DevboxEvents") else { return [] }
        guard FixtureMode.isActive, i + 1 < args.count, let events = parse(args[i + 1]) else {
            fatalError("-DevboxEvents takes \"<id>=<section>[:<reason>]@<s>,appearance=light|dark@<s>,…\" and needs -DevboxFixtures")
        }
        return events
    }()

    static func parse(_ text: String) -> [Event]? {
        var out: [Event] = []
        for part in text.split(separator: ",") {
            let timed = part.split(separator: "@")
            guard timed.count == 2, let at = TimeInterval(timed[1]), at >= 0 else { return nil }
            let what = timed[0].split(separator: "=")
            guard what.count == 2 else { return nil }
            let (name, value) = (String(what[0]), String(what[1]))
            if name == "appearance" {
                guard ["light", "dark"].contains(value) else { return nil }
                out.append(Event(at: at, change: .appearance(value)))
            } else {
                let state = value.split(separator: ":").map(String.init)
                guard (1...2).contains(state.count), ["needs_you", "working", "idle", "snoozed", "settled"].contains(state[0]) else { return nil }
                out.append(Event(at: at, change: .move(sessionId: name, section: state[0], reason: state.count == 2 ? state[1] : nil)))
            }
        }
        return out.isEmpty ? nil : out
    }

    /// The moves that already happened, by session: the inbox route applies them.
    static var moved: [String: (section: String, reason: String?, since: Int)] {
        lock.withLock { applied }
    }

    /// The inbox stream opened: the first time, the clock starts. Each open stream gets the frames of the moves
    /// still to come; one that opens later learns of earlier moves from the inbox route.
    static func streamOpened(_ stream: FixtureURLProtocol) {
        lock.withLock {
            streams.append(Weak(stream))
            guard !started else { return }
            started = true
            for event in scheduled {
                DispatchQueue.main.asyncAfter(deadline: .now() + event.at) { fire(event.change) }
            }
        }
    }

    /// The appearance changes, for the Mac to apply as they come.
    nonisolated(unsafe) static var onAppearance: ((String) -> Void)?

    private static func fire(_ change: Change) {
        switch change {
        case .appearance(let look):
            onAppearance?(look)
        case .move(let id, let section, let reason):
            let since = Int(Date().timeIntervalSince1970 * 1000)
            let open: [FixtureURLProtocol] = lock.withLock {
                applied[id] = (section, reason, since)
                return streams.compactMap(\.value)
            }
            guard let row = InboxFixtures.items(now: Date()).first(where: { $0["sessionId"] as? String == id }),
                  let json = try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) else {
                fatalError("-DevboxEvents moves \(id), which the fixture inbox does not have")
            }
            let frame = Data("event: inbox\ndata: \(String(decoding: json, as: UTF8.self))\n\n".utf8)
            open.forEach { $0.send(frame) }
        }
    }

    private final class Weak {
        weak var value: FixtureURLProtocol?
        init(_ value: FixtureURLProtocol) { self.value = value }
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var started = false
    nonisolated(unsafe) private static var streams: [Weak] = []
    nonisolated(unsafe) private static var applied: [String: (section: String, reason: String?, since: Int)] = [:]
}
#endif
