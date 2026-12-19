import Foundation

/// ↑/↓ in the composer walk the session's earlier prompts, as a shell's history does: ↑ on the field's first line
/// recalls the previous prompt, ↓ goes forward again and past the newest brings back what was typed before.
enum PromptHistory {
    static let limit = 100

    /// Where the walk is: `index` into the prompts, and the text the field held before it started.
    struct Walk: Equatable {
        var index: Int
        var draft: String
    }

    /// The session's own messages, newest last, at most `limit`. A terminal message's image lines
    /// (MirrorView.images) are dropped: recalled, they would be typed again as text. A prompt sent twice in a row
    /// is there once.
    static func prompts(_ items: [ThreadItem]) -> [String] {
        var out: [String] = []
        for item in items where item.kind == .user {
            let text = MirrorView.images(in: item.text).text
            if text.isEmpty || out.last == text { continue }
            out.append(text)
        }
        return Array(out.suffix(limit))
    }

    /// What ↑ (`up`) or ↓ does to the field: its new text and walk, or nil when the key stays the field's own (the
    /// caret moves inside the text). While the field still shows the recalled prompt the keys keep walking wherever
    /// the caret is; once it is edited the walk is over. `caret`: UTF-16 offset, nil when not known.
    static func step(up: Bool, text: String, caret: Int?, prompts: [String], walk: Walk?) -> (text: String, walk: Walk?)? {
        let walking = walk.flatMap { prompts.indices.contains($0.index) && prompts[$0.index] == text ? $0 : nil }
        if up {
            if let w = walking {
                guard w.index > 0 else { return (text, w) }
                let i = w.index - 1
                return (prompts[i], Walk(index: i, draft: w.draft))
            }
            guard !prompts.isEmpty, onFirstLine(text, caret: caret) else { return nil }
            let i = prompts.count - 1
            return (prompts[i], Walk(index: i, draft: text))
        }
        guard let w = walking else { return nil }
        if w.index + 1 < prompts.count {
            return (prompts[w.index + 1], Walk(index: w.index + 1, draft: w.draft))
        }
        return (w.draft, nil)
    }

    /// No line break before the caret; with the caret unknown, none in the text at all.
    static func onFirstLine(_ text: String, caret: Int?) -> Bool {
        let u = Array(text.utf16)
        let end = min(caret ?? u.count, u.count)
        return !u[..<end].contains(10)
    }
}
