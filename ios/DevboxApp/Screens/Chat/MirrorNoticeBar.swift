import SwiftUI

/// The line above a tmux session's composer (MirrorView.notice, the web's): the agent waiting for an answer in the
/// terminal, or why a message cannot go in now, with Open terminal; a refused send's lock can also be dismissed.
struct MirrorNoticeBar: View {
    let notice: MirrorView.Notice
    let openTerminal: () -> Void
    let dismiss: () -> Void

    static let maxLines = 4

    private var prompt: Bool { notice.kind == .prompt }

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Group {
                if prompt {
                    Text("\(Text(MirrorView.promptLead).fontWeight(.medium)) \(notice.text)")
                } else {
                    Text(notice.text)
                }
            }
            .font(Theme.F.body)
            .foregroundStyle(prompt ? Theme.C.warnText : Theme.C.mutedForeground)
            // devd's text is a hook's reason of any length (a whole plan to approve): uncapped, the bar outgrew the
            // window and pushed the Mac's sidebar and thread out of view. The full text stays in the terminal and in
            // the pointer's help.
            .lineLimit(Self.maxLines)
            .truncationMode(.tail)
            .help(notice.text)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            Button("Open terminal", action: openTerminal)
                .font(Theme.F.meta.weight(.medium))
                .foregroundStyle(Theme.C.foreground)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(Theme.C.card, in: RoundedRectangle(cornerRadius: Theme.R.md))
                .overlay(RoundedRectangle(cornerRadius: Theme.R.md).strokeBorder(Theme.C.border))
                .iPhoneTapTarget()
                .buttonStyle(.plain)
                .fixedSize()
            if notice.dismissible {
                Button(action: dismiss) {
                    Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.C.mutedForeground)
                        .frame(width: 28, height: 28).contentShape(Rectangle())
                        .iPhoneTapTarget()
                }
                .buttonStyle(.plain)
                .help("Dismiss")
                .accessibilityLabel("Dismiss")
            }
        }
        .padding(.leading, 12).padding(.trailing, 8).padding(.vertical, 8)
        .background(prompt ? Theme.C.warn.opacity(0.12) : Theme.C.muted.opacity(0.5), in: RoundedRectangle(cornerRadius: Theme.R.md))
        .overlay(RoundedRectangle(cornerRadius: Theme.R.md).strokeBorder(prompt ? Theme.C.warn.opacity(0.4) : Theme.C.border))
    }
}

/// The goal a terminal's Claude works toward (`/goal`, MirrorInfo.goal), above the composer for as long as it stands:
/// its condition on one line and how long it has been going. A click or tap shows more of it; the whole text is in
/// the pointer's help and for VoiceOver.
struct MirrorGoalBar: View {
    let goal: MirrorInfo.Goal
    @State private var expanded = false

    static let expandedLines = 8

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "target").accessibilityHidden(true)
            Text("Goal").fontWeight(.medium).foregroundStyle(Theme.C.foreground)
            Text(expanded ? goal.condition : MirrorView.goalLine(goal.condition))
                .lineLimit(expanded ? Self.expandedLines : 1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            TimelineView(.periodic(from: .now, by: 60)) { context in
                Text(Format.durationLabel(Double(InboxView.ms(context.date) - goal.since)))
                    .font(Theme.F.meta).monospacedDigit()
            }
        }
        .font(Theme.F.body)
        .foregroundStyle(Theme.C.mutedForeground)
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Theme.C.muted.opacity(0.5), in: RoundedRectangle(cornerRadius: Theme.R.md))
        .overlay(RoundedRectangle(cornerRadius: Theme.R.md).strokeBorder(Theme.C.border))
        .contentShape(Rectangle())
        .onTapGesture { expanded.toggle() }
        .help(goal.condition)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Goal: \(goal.condition)")
    }
}
