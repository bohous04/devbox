#if DEBUG
import Foundation
import os

/// `-DevboxEvents "<event>@<seconds>,…"`: changes that happen while a fixture run is open, so a UI test can catch
/// the app in the middle of them. The seconds count from when the inbox's stream first opens (the inbox is loaded
/// by then). Events:
/// - `<sessionId>=<section>[:<reason>]`: devd moves that session (an `inbox` frame on the open inbox streams; the
///   inbox route answers with the moved row from then on, so a reload agrees with the frame).
/// - `<sessionId>=removed`: the session leaves the inbox (a removal frame; the inbox route leaves it out).
/// - `inbox=garbled`: an inbox frame the app cannot read.
/// - `stream=down|up`: the inbox stream drops and is refused (503) until `up`.
/// - `<sessionId>.activity=busy|waiting|idle`: devd's look at a tmux pane changes (a `mirror` frame on that
///   session's open mirror streams, and its mirror route from then on).
/// - `appearance=light|dark`: the system's appearance switches, as the automatic dark mode does (the Mac applies it).
/// A malformed list stops the app, as the other fixture arguments do.
enum FixtureEvents {
    enum Change: Equatable {
        case move(sessionId: String, section: String, reason: String?)
        case activity(sessionId: String, activity: String)
        case appearance(String)
        case removed(sessionId: String)
        case garbled
        case stream(up: Bool)
    }

    struct Event: Equatable {
        let at: TimeInterval
        let change: Change
    }

    /// Which frames an open stream takes: the inbox's, or one tmux session's mirror.
    enum Channel: Hashable {
        case inbox
        case mirror(String)
    }

    static let scheduled: [Event] = {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-DevboxEvents") else { return [] }
        guard FixtureMode.isActive, i + 1 < args.count, let events = parse(args[i + 1]) else {
            fatalError("-DevboxEvents takes \"<id>=<section>[:<reason>]@<s>,<id>.activity=busy|waiting|idle@<s>,appearance=light|dark@<s>,…\" and needs -DevboxFixtures")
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
            if name == "inbox" {
                guard value == "garbled" else { return nil }
                out.append(Event(at: at, change: .garbled))
            } else if name == "stream" {
                guard ["down", "up"].contains(value) else { return nil }
                out.append(Event(at: at, change: .stream(up: value == "up")))
            } else if value == "removed" {
                out.append(Event(at: at, change: .removed(sessionId: name)))
            } else if name == "appearance" {
                guard ["light", "dark"].contains(value) else { return nil }
                out.append(Event(at: at, change: .appearance(value)))
            } else if name.hasSuffix(".activity") {
                guard ["busy", "waiting", "idle"].contains(value) else { return nil }
                out.append(Event(at: at, change: .activity(sessionId: String(name.dropLast(".activity".count)), activity: value)))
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

    /// The sessions that already left the inbox: the inbox route leaves them out.
    static var removedIds: Set<String> {
        lock.withLock { gone }
    }

    /// Whether the inbox stream is down (`stream=down`): its route then refuses.
    static var streamDown: Bool {
        lock.withLock { down }
    }

    /// The pane activities that already changed, by session: the mirror route applies them.
    static var activities: [String: String] {
        lock.withLock { looked }
    }

    /// A stream opened. The inbox's first starts the clock. Each open stream gets the frames still to come; one that
    /// opens later learns of earlier changes from its route.
    static func streamOpened(_ stream: FixtureURLProtocol, channel: Channel) {
        lock.withLock {
            streams.append((channel, Weak(stream)))
            guard channel == .inbox, !started else { return }
            started = true
            for event in scheduled {
                DispatchQueue.main.asyncAfter(deadline: .now() + event.at) { fire(event.change) }
            }
        }
    }

    /// The appearance changes, for the Mac to apply as they come (on the main queue).
    nonisolated(unsafe) static var onAppearance: ((String) -> Void)?

    private static let logger = Logger(subsystem: "com.example.devbox", category: "Fixtures")

    private static func fire(_ change: Change) {
        logger.notice("fixture event: \(String(describing: change), privacy: .public)")
        switch change {
        case .appearance(let look):
            onAppearance?(look)
        case .move(let id, let section, let reason):
            let since = Int(Date().timeIntervalSince1970 * 1000)
            lock.withLock { applied[id] = (section, reason, since) }
            guard let row = InboxFixtures.items(now: Date()).first(where: { $0["sessionId"] as? String == id }) else {
                fatalError("-DevboxEvents moves \(id), which the fixture inbox does not have")
            }
            send("inbox", row, on: .inbox)
        case .removed(let id):
            lock.withLock { _ = gone.insert(id) }
            send("inbox", ["sessionId": id, "removed": true], on: .inbox)
        case .garbled:
            let frame = Data("event: inbox\ndata: {\"sessionId\": 7, \"attention\": [\n\n".utf8)
            lock.withLock { streams.filter { $0.0 == .inbox }.compactMap(\.1.value) }.forEach { $0.send(frame) }
        case .stream(let up):
            let open: [FixtureURLProtocol] = lock.withLock {
                down = !up
                return up ? [] : streams.filter { $0.0 == .inbox }.compactMap(\.1.value)
            }
            open.forEach { $0.fail() }
        case .activity(let id, let activity):
            lock.withLock { looked[id] = activity }
            guard let info = MirrorFixtures.info(id) else { fatalError("-DevboxEvents changes \(id), which has no fixture mirror") }
            send("mirror", info, on: .mirror(id))
        }
    }

    private static func send(_ name: String, _ value: Any, on channel: Channel) {
        let json = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        let frame = Data("event: \(name)\ndata: \(String(decoding: json, as: UTF8.self))\n\n".utf8)
        let open = lock.withLock { streams.filter { $0.0 == channel }.compactMap(\.1.value) }
        open.forEach { $0.send(frame) }
    }

    private final class Weak {
        weak var value: FixtureURLProtocol?
        init(_ value: FixtureURLProtocol) { self.value = value }
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var started = false
    nonisolated(unsafe) private static var streams: [(Channel, Weak)] = []
    nonisolated(unsafe) private static var applied: [String: (section: String, reason: String?, since: Int)] = [:]
    nonisolated(unsafe) private static var looked: [String: String] = [:]
    nonisolated(unsafe) private static var gone: Set<String> = []
    nonisolated(unsafe) private static var down = false
}
#endif
