import SwiftUI

/// Each account's weekly usage under the inbox's shelves (iOS inbox, Mac sidebar), as the dashboard's UsageBars: the
/// agent's mark and the account's short name, a thin bar of the weekly window, a pace tick at the week's elapsed share
/// and the % number, with a pooled line per provider that has several accounts. The whole block opens AI limits.
/// Nothing while no account is known. Every line has a fixed height, so the Mac sidebar can size the block before it
/// measures it (`height`).
struct UsageBarsBlock: View {
    @ObservedObject var store: UsageBarsStore
    let now: Int
    let open: () -> Void

    static let padding: CGFloat = 8, groupSpacing: CGFloat = 6, lineSpacing: CGFloat = 2
    static let captionHeight: CGFloat = 14, lineHeight: CGFloat = 18
    static let staleText = "Weekly usage (stale) — devd has not answered for a few minutes"

    /// The block's height for these rows, from the fixed line heights above.
    static func height(rows: [UsageBars.Row], stale: Bool) -> CGFloat {
        guard !rows.isEmpty else { return 0 }
        let pooled = UsageBars.pooled(rows)
        let groups = UsageBars.Provider.allCases.compactMap { provider -> CGFloat? in
            let lines = rows.filter { $0.provider == provider }.count
            guard lines > 0 else { return nil }
            let captions = pooled.contains { $0.provider == provider } ? 1 : 0
            return CGFloat(lines) * lineHeight + CGFloat(captions) * captionHeight + CGFloat(lines + captions - 1) * lineSpacing
        }
        let parts = groups + (stale ? [captionHeight] : [])
        return parts.reduce(0, +) + CGFloat(parts.count - 1) * groupSpacing + 2 * padding
    }

    var body: some View {
        let rows = store.rows(now: now)
        if !rows.isEmpty {
            let pooled = UsageBars.pooled(rows)
            Button(action: open) {
                VStack(alignment: .leading, spacing: Self.groupSpacing) {
                    if store.stale { caption(Self.staleText, weight: .regular) }
                    ForEach(UsageBars.Provider.allCases, id: \.self) { provider in
                        let mine = rows.filter { $0.provider == provider }
                        if !mine.isEmpty {
                            VStack(alignment: .leading, spacing: Self.lineSpacing) {
                                if let pool = pooled.first(where: { $0.provider == provider }) {
                                    caption(UsageBars.pooledLabel(pool), weight: .medium)
                                }
                                ForEach(mine, id: \.key) { UsageBarLine(row: $0, now: now, thresholdPct: store.thresholdPct) }
                            }
                        }
                    }
                }
                .padding(.vertical, Self.padding)
                .frame(maxWidth: .infinity, alignment: .leading)
                .opacity(store.stale ? 0.6 : 1)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(((store.stale ? [Self.staleText] : []) + pooled.map(UsageBars.pooledLabel)
                                 + rows.map { UsageBars.title($0, now: now) }).joined(separator: ". "))
            .accessibilityHint("Opens AI limits & accounts")
        }
    }

    private func caption(_ text: String, weight: Font.Weight) -> some View {
        Text(text)
            .font(.system(size: 11, weight: weight)).monospacedDigit()
            .foregroundStyle(Theme.C.mutedForeground)
            .lineLimit(1)
            .frame(height: Self.captionHeight)
    }
}

private struct UsageBarLine: View {
    let row: UsageBars.Row
    let now: Int
    let thresholdPct: Double?

    var body: some View {
        let pct = row.weeklyPct
        let pace = UsageBars.paceFraction(row.weeklyResetsAt, now: now)
        HStack(spacing: 8) {
            AgentLogo(mark: row.provider.mark, size: 12)
                .foregroundStyle(Theme.C.mutedForeground)
            Text(UsageBars.shortLabel(row.label))
                .font(.system(size: 11))
                .foregroundStyle(Theme.C.mutedForeground)
                .lineLimit(1).truncationMode(.tail)
                .frame(width: 64, alignment: .leading)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    // The track in the text's colour, faint: the Mac sidebar's tone is as light as `muted`.
                    Capsule().fill(Theme.C.foreground.opacity(0.1)).frame(height: 4)
                    if let pct {
                        Capsule().fill(UsageBars.nearLimit(row, thresholdPct: thresholdPct) ? Theme.C.warn : Theme.C.primary.opacity(0.8))
                            .frame(width: geo.size.width * min(1, max(0, pct / 100)), height: 4)
                    }
                    // The week's elapsed share: a bar reaching past it burns faster than the week can sustain. Taller
                    // than the track and in a colour of its own, so it stands out above and below the fill.
                    if let pace {
                        Capsule().fill(Theme.C.chart[1])
                            .frame(width: 2, height: 10)
                            .offset(x: geo.size.width * pace - 1)
                    }
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 14)
            Text(pct.map { "\(UsageBars.round($0))%" } ?? "–")
                .font(.system(size: 12)).monospacedDigit()
                .foregroundStyle(Theme.C.mutedForeground)
                .frame(width: 36, alignment: .trailing)
        }
        .frame(height: UsageBarsBlock.lineHeight)
        // Not measured, out of the pool, or a number that may be old: there, but not to be read at face value.
        .opacity(pct == nil || row.off != nil || row.issue != nil ? 0.6 : 1)
        .help(UsageBars.title(row, now: now))
    }
}
