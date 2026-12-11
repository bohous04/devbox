import SwiftUI

/// A finished run's work folded to one line, "Worked for 2m 14s · 3 commands" (failures apart in red); open, it
/// lists every tool call (each with its pass or fail mark) and the narration between them.
struct WorkGroupView: View, Equatable {
    let work: WorkRow
    @State private var open = false

    static func == (a: WorkGroupView, b: WorkGroupView) -> Bool { a.work == b.work }

    private var items: [ThreadItem] { work.items.map(\.item) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                // One line while it fits; at large Dynamic Type the summary and the failure count move to a second
                // line instead of being cut, so "N failed" is never the part that disappears.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) {
                        (head + tail(leadingDot: true)).lineLimit(1).fixedSize()
                        chevron
                        Spacer(minLength: 0)
                    }
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        VStack(alignment: .leading, spacing: 2) {
                            head
                            tail(leadingDot: false)
                        }
                        chevron
                        Spacer(minLength: 0)
                    }
                }
                .font(.system(size: ChatType.s(14)))
                .foregroundStyle(open ? Theme.C.foreground : Theme.C.mutedForeground)
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Hides the run's commands" : "Shows the run's commands and notes")
            if open {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(work.items) { r in
                        if r.item.kind == .tool {
                            ToolCallView(item: r.item)
                        } else {
                            ChatMarkdown(text: r.item.text, quiet: true).padding(.vertical, 4)
                        }
                    }
                }
                .padding(.bottom, 6)
            }
        }
        .padding(.bottom, 4)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.C.border).frame(height: 1 / 3) }
    }

    private var chevron: some View {
        Image(systemName: "chevron.right").font(.system(size: ChatType.s(11), weight: .semibold))
            .rotationEffect(.degrees(open ? 90 : 0)).accessibilityHidden(true)
    }

    private var head: Text { Text(WorkGroups.label(work)) }

    /// "· 3 commands · 1 failed", the failure count in red.
    private func tail(leadingDot: Bool) -> Text {
        let dot = Text(" · ").foregroundColor(Theme.C.mutedForeground.opacity(0.6))
        var parts: [Text] = []
        let summary = WorkGroups.summary(items)
        if !summary.isEmpty { parts.append(Text(summary)) }
        let failed = WorkGroups.failures(items)
        if failed > 0 { parts.append(Text("\(failed) failed").foregroundColor(Theme.C.dangerText)) }
        guard let first = parts.first else { return Text("") }
        var t = leadingDot ? dot + first : first
        for p in parts.dropFirst() { t = t + dot + p }
        return t
    }
}

/// Tool calls in a row while the run still works, folded to "Used 15 tools" (a spinner while one runs, failures in
/// red); open, it lists every call.
struct ToolsGroupView: View, Equatable {
    let tools: ToolsRow
    @State private var open = false

    static func == (a: ToolsGroupView, b: ToolsGroupView) -> Bool { a.tools == b.tools }

    private var failed: Int { WorkGroups.failures(tools.items.map(\.item)) }
    private var now: ToolLabel? { WorkGroups.runningTool(tools.items.map(\.item)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 6) {
                    spinner
                    // One line while it fits; at large Dynamic Type the failure count moves to a second line instead
                    // of being cut (WorkGroupView). It takes its room first; the running call gets what is left and
                    // claims no minimum, so whether a call runs never changes the line count (the row would jump).
                    ViewThatFits(in: .horizontal) {
                        label(sameLine: true).lineLimit(1).fixedSize()
                        label(sameLine: false)
                    }
                    .layoutPriority(1)
                    if !open, let now { runningCall(now).frame(minWidth: 0, alignment: .leading).clipped() }
                    chevron
                    Spacer(minLength: 0)
                }
                .font(.system(size: ChatType.s(14)))
                .foregroundStyle(open ? Theme.C.foreground : Theme.C.mutedForeground)
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Hides the tool calls" : "Shows the tool calls")
            if open {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(tools.items) { ToolCallView(item: $0.item) }
                }
                .padding(.bottom, 6)
            }
        }
    }

    @ViewBuilder private var spinner: some View {
        if now != nil { ProgressView().controlSize(.mini).accessibilityLabel("running") }
    }

    /// "· Running `bun test`": what the fold is doing now, cut to fit, never wrapped.
    private func runningCall(_ now: ToolLabel) -> some View {
        HStack(spacing: 6) {
            Text("·").foregroundStyle(Theme.C.mutedForeground.opacity(0.6)).accessibilityHidden(true)
            Text(now.verb).lineLimit(1).layoutPriority(1)
            if !now.target.isEmpty {
                if now.code {
                    Text(now.target).font(.system(size: ChatType.s(13), design: .monospaced)).foregroundStyle(Theme.C.foreground.opacity(0.85))
                        .lineLimit(1).truncationMode(.tail)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Theme.C.muted, in: RoundedRectangle(cornerRadius: 5))
                } else {
                    Text(now.target).foregroundStyle(Theme.C.foreground.opacity(0.85)).lineLimit(1).truncationMode(.tail)
                }
            }
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.right").font(.system(size: ChatType.s(11), weight: .semibold))
            .rotationEffect(.degrees(open ? 90 : 0)).accessibilityHidden(true)
    }

    /// "Used 15 tools · 1 failed", the failure count in red; on a line of its own unless `sameLine`.
    private func label(sameLine: Bool) -> Text {
        let head = Text(WorkGroups.toolsLabel(tools.items.count))
        guard failed > 0 else { return head }
        let count = Text("\(failed) failed").foregroundColor(Theme.C.dangerText)
        return sameLine ? head + Text(" · ").foregroundColor(Theme.C.mutedForeground.opacity(0.6)) + count : head + Text("\n") + count
    }
}
