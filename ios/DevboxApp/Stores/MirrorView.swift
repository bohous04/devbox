import Foundation

/// A mirror send with no answer from devd (a timeout, a dropped connection): it may have been typed into the pane.
struct MirrorSendUnconfirmed: Error, CustomStringConvertible {
    var description: String { MirrorView.sendUnconfirmed }
}

/// A refused send's reason, shown as the composer's lock next to Open terminal.
struct MirrorLock: Equatable {
    let code: String
    let message: String
}

/// The Chat view of a tmux session (devd/src/transcriptMirror.ts): a port of `dashboard/src/mirrorView.ts`, so the
/// apps and the web lock the composer for the same reasons (devd's words; the apps say "reopen" where the web says
/// "reload the page").
enum MirrorView {
    static let placeholder = "Message the agent in the terminal"
    static let promptLead = "Waiting for you in the terminal:"
    static let noLongerTmux = "This is no longer a terminal session; reopen it."
    static let sendUnconfirmed = "The message may have reached the terminal — check it before sending again."

    /// The text typed into the pane: the images, uploaded as a chat's are (a container path `/inbox/<id>/…` on the VPS, a path on the Mac for a Mac session),
    /// follow as their paths, one per line, for the agent to read. devd refuses a `/` command among other lines.
    /// Images alone are their paths, with no blank lines in front.
    static func messageText(_ text: String, imagePaths: [String]) -> String {
        if imagePaths.isEmpty { return text }
        let lines = imagePaths.map { "Attached image: \($0)" }.joined(separator: "\n")
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? lines : text + "\n\n" + lines
    }

    /// The images a terminal message names (messageText's "Attached image: …" lines, wherever the agent's transcript
    /// put them) and its text without those lines. Only a name devd gave an upload (shared/macHost.ts THREAD_IMAGE_NAME)
    /// counts: devd serves no other (`/mirror/attachments/:name`).
    static func images(in text: String) -> (text: String, paths: [String]) {
        var paths: [String] = []
        let kept = text.components(separatedBy: "\n").filter { line in
            guard line.hasPrefix(imageLead) else { return true }
            let path = String(line.dropFirst(imageLead.count)).trimmingCharacters(in: .whitespaces)
            let name = path.split(separator: "/").last.map(String.init) ?? ""
            guard isUploadName(name) else { return true }
            paths.append(path)
            return false
        }
        return (kept.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), paths)
    }

    /// The images an agent's answer names by absolute path (`/…/shot.png`) and the files a SendUserFile call sends
    /// that are images, in order, each once, at most `agentImageLimit` (dashboard/src/mirrorView.ts agentImages). devd
    /// reads them where the agent runs (`/mirror/files`) and refuses any outside the session's folders.
    static func agentImages(text: String, tool: String? = nil, input: JSONValue? = nil) -> [String] {
        var found: [String] = []
        if tool == "SendUserFile", case .object(let o)? = input, case .array(let files)? = o["files"] {
            for case .string(let f) in files where imageFile.firstMatch(in: f, range: NSRange(f.startIndex..., in: f)) != nil {
                found.append(f)
            }
        }
        let ns = text as NSString
        for m in imagePath.matches(in: text, range: NSRange(location: 0, length: ns.length)) { found.append(ns.substring(with: m.range(at: 1))) }
        var seen = Set<String>()
        return Array(found.filter { seen.insert($0).inserted }.prefix(agentImageLimit))
    }

    static let agentImageLimit = 6
    /// An absolute path ending in an image's extension, not part of a URL or a longer word; at most 512 characters, so a
    /// long run of slashes cannot make the search slow.
    nonisolated(unsafe) private static let imagePath = try! NSRegularExpression(
        pattern: #"(?<![\w/:.~-])(/[^\s`'"()<>\[\]{}*|]{1,512}\.(?:png|jpe?g|gif|webp))(?![\w/])"#, options: [.caseInsensitive])
    /// A SendUserFile file that is an image: the whole path (spaces allowed).
    nonisolated(unsafe) private static let imageFile = try! NSRegularExpression(pattern: #"^/.*\.(?:png|jpe?g|gif|webp)$"#, options: [.caseInsensitive])

    private static let imageLead = "Attached image: "

    /// `<lowercase uuid>.<png|jpg|webp|gif>`.
    private static func isUploadName(_ name: String) -> Bool {
        let parts = name.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2, ["png", "jpg", "webp", "gif"].contains(parts[1]) else { return false }
        let base = String(parts[0])
        return base.count == 36 && base == base.lowercased() && UUID(uuidString: base) != nil
    }

    /// Whether a send that failed may still have been typed into the pane: only a request cut off on the way (a
    /// URLError, a cancelled task). Errors raised before anything went out ("No network path configured", "Invalid
    /// URL", "CF path missing service token") and a connect that never reached devd (the same codes DevdClient
    /// falls back on) are not. When both paths failed, the last one decides: it is the attempt that may have arrived.
    static func mayHaveArrived(_ error: Error) -> Bool {
        guard let last = lastAttempt(error) else { return false }
        if last is CancellationError { return true }
        guard let code = (last as? URLError)?.code else { return false }
        return ![.cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet].contains(code)
    }

    /// devd's session-level refusals (devd/src/mirrorApi.ts) come as bare codes: what they mean for the user.
    static let sessionRefusals: [String: String] = [
        "session-ending": "This session is ending; nothing more can be sent to it.",
        "unknown-session": "devd no longer has this session.",
        "not-a-tmux-session": noLongerTmux,
    ]

    /// The lock a refused send (404/409) puts on the composer; nil for any other failure, which the composer shows as
    /// its error.
    /// The error of the attempt made last: when both network paths failed (DevdClientError), the fallback's; nil
    /// when no attempt was made.
    /// devd refused to serve an image the agent named (gone, outside the session's folders, not an image), also on the
    /// fallback path: the thread shows nothing for it.
    static func imageUnavailable(_ error: Error) -> Bool {
        guard let e = lastAttempt(error) as? DevdHTTPError else { return false }
        return [403, 404, 415].contains(e.statusCode)
    }

    private static func lastAttempt(_ error: Error) -> Error? {
        guard let both = error as? DevdClientError else { return error }
        return both.underlying.last
    }

    /// A refusal devd answered, also on the fallback path after the first path failed (it is the attempt that
    /// reached devd), as the composer's lock; nil for any other failure.
    static func sendLock(_ error: Error) -> MirrorLock? {
        if let lock = macOffline(error) { return lock }
        guard let e = lastAttempt(error) as? DevdHTTPError, e.statusCode == 409 || e.statusCode == 404, let code = e.serverMessage else { return nil }
        if let message = e.serverDetail { return MirrorLock(code: code, message: message) }
        return sessionRefusals[code].map { MirrorLock(code: code, message: $0) }
    }

    /// devd's 503 mac-offline (devd/src/mirrorApi.ts, the thread image upload): a Mac session's Mac does not answer
    /// (asleep, off the tailnet). The session is fine and nothing was typed, so it locks the composer with devd's reason
    /// ("the Mac is offline: <reason>") rather than failing the send. Other 503s (mac-unavailable: Mac sessions not
    /// configured) stay the composer's error.
    static func macOffline(_ error: Error) -> MirrorLock? {
        guard let e = lastAttempt(error) as? DevdHTTPError, e.statusCode == 503, e.serverCode == "mac-offline",
              let message = e.serverMessage else { return nil }
        return MirrorLock(code: "mac-offline", message: message)
    }

    struct Notice: Equatable {
        enum Kind { case prompt, lock }
        let kind: Kind
        let text: String
        /// Only a refused send's lock: devd's own reason stays until the pane changes.
        let dismissible: Bool

        /// What VoiceOver hears when the line appears or changes.
        var announcement: String { kind == .prompt ? "\(MirrorView.promptLead) \(text)" : text }
    }

    /// The one line above the composer, with an Open terminal button: the agent waiting for an answer only the
    /// terminal can give, or why a message cannot go in now (the last refused send wins over devd's own reason).
    static func notice(_ info: MirrorInfo, lock: MirrorLock?) -> Notice? {
        if let p = info.terminalPrompt { return Notice(kind: .prompt, text: p.text, dismissible: false) }
        if let lock { return Notice(kind: .lock, text: lock.message, dismissible: true) }
        return info.sendBlock.map { Notice(kind: .lock, text: $0.message, dismissible: false) }
    }

    /// A goal's condition on one line: it is often a whole brief, with line breaks a one-line label would stop at.
    static func goalLine(_ condition: String) -> String {
        condition.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Why the composer's field is off while empty: only devd's standing reason. A refused send leaves the text in the
    /// field, so it can be sent again once the terminal is sorted out.
    static func fieldOff(_ info: MirrorInfo) -> String? { info.sendBlock?.message }

    /// Why Chat cannot show a tmux session (an agent the mirror cannot read, or the mirror failed to load); its terminal
    /// opens instead and says so (dashboard SessionPage's `chatUnavailable`). nil while it loads, or when Chat shows.
    static func chatUnavailable(mirror: MirrorInfo?, loadError: String?, isTmux: Bool) -> String? {
        guard isTmux else { return nil }
        if let reason = mirror.flatMap(unsupported) { return reason }
        return loadError.map { "Could not load the terminal's conversation: \($0)" }
    }

    /// The Chat view of an agent the mirror cannot read yet (Grok, Antigravity).
    static func unsupported(_ info: MirrorInfo) -> String? {
        guard info.state == "unsupported" else { return nil }
        return info.sendBlock?.message ?? (info.agent.map { "Chat view isn't supported for \($0) yet." } ?? "Chat view isn't supported for this session yet.")
    }

    /// The header's state after the place (the iPhone's and the Mac's): a tmux session's comes from devd's look at the
    /// pane, as the web's: its transcript has no turn yet while the agent thinks or waits for an answer only the terminal
    /// can give. Otherwise, and for a chat session (no `mirror`), the thread's runs decide (ThreadView.runState).
    static func headerState(_ mirror: MirrorInfo?, thread: ThreadSnapshot?, now: Int) -> String? {
        switch mirror?.activity {
        case "busy": return "Working…"
        case "waiting": return "Needs you"
        default: return thread.flatMap { ThreadView.runState($0, now: now) }
        }
    }

    /// Whether the thread ends in "Working…": a tmux session's pane says busy (its own status, as the header reads it),
    /// a chat session has a run going and no open question (that one waits on the owner, the header says Needs you).
    static func working(_ mirror: MirrorInfo?, thread: ThreadSnapshot) -> Bool {
        if let mirror { return mirror.activity == "busy" }
        return ThreadView.activeRun(thread) != nil && thread.pending.isEmpty
    }

    /// devd repeats the info on every (re)connect: a refused send's lock goes only when the pane really changed.
    static func keepsLock(from old: MirrorInfo?, to new: MirrorInfo) -> Bool {
        guard let old else { return true }
        return old.sendBlock?.code == new.sendBlock?.code && old.activity == new.activity
    }
}
