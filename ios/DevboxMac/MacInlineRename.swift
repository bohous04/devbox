import SwiftUI

/// Renaming a session in place: a double click on its title (the sidebar row, the thread's header on macOS 15+) turns
/// it into a field holding the title as shown. Return, or focus moving elsewhere, saves; Escape cancels. The context
/// menu's "Rename Session…" sheet stays the keyboard and VoiceOver path.
enum MacInlineRename {
    /// What to post for an edit of the title `shown`: nil when nothing changed (no request, so an untouched title that
    /// comes from the repo or the topic does not become a nickname), "" to clear the nickname (the title falls back to
    /// topic/repo), else the trimmed name.
    static func name(edited: String, shown: String) -> String? {
        let trimmed = edited.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed == shown.trimmingCharacters(in: .whitespacesAndNewlines) ? nil : trimmed
    }
}

/// `label` shows the title; a double click on it swaps in a plain field in `font`. `save` gets the name to post
/// (MacInlineRename.name) and runs after the field is gone: the new title arrives over the inbox stream. Without
/// `save` (nothing to rename) the label is shown as is. A draft is dropped if its row moves to another part of the
/// sidebar while it is open.
struct MacRenamableTitle<Label: View>: View {
    let title: String
    let font: Font
    let save: ((String) -> Void)?
    @ViewBuilder let label: () -> Label
    /// The text being typed and the title it started from: a title that changes over the stream meanwhile must not
    /// turn an untouched draft into a nickname.
    @State private var draft: (text: String, shown: String)?
    @FocusState private var focused: Bool

    var body: some View {
        if let draft, let save {
            TextField("Name", text: Binding(get: { draft.text }, set: { self.draft?.text = $0 }),
                      prompt: Text("No name (shows project/repo)"))
                .textFieldStyle(.plain)
                .font(font)
                .lineLimit(1)
                .focused($focused)
                .onSubmit { finish(save) }
                .onExitCommand { self.draft = nil }
                // Focus moving elsewhere saves; Escape above has already dropped the draft.
                .onChange(of: focused) { _, now in if !now { finish(save) } }
                // After the field is in the window: focus asked for on appear is lost in list rows and toolbar items.
                .onAppear { DispatchQueue.main.async { focused = true } }
        } else {
            label()
                // Simultaneous, so a single click still reaches the list's selection undelayed.
                .simultaneousGesture(TapGesture(count: 2).onEnded { if save != nil { draft = (title, title) } })
        }
    }

    private func finish(_ save: (String) -> Void) {
        guard let edited = draft else { return }
        draft = nil
        if let name = MacInlineRename.name(edited: edited.text, shown: edited.shown) { save(name) }
    }
}
