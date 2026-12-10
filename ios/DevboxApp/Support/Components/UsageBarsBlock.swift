import SwiftUI

/// Each account's weekly usage under the inbox's shelves (iOS inbox, Mac sidebar), as the dashboard's UsageBars: the
/// agent's mark, a thin bar of the weekly window, a pace tick at the week's elapsed share and the % number, with a
/// pooled line per provider that has several accounts. The whole block opens AI limits. Nothing while no account is
/// known. `background`: the surface it sits on, which rings the pace tick so it reads over the fill too.
struct UsageBarsBlock: View {
    @ObservedObject var store: UsageBarsStore
    let now: Int
    let background: Color
    let open: () -> Void

    var body: some View {
        let rows = store.rows(now: now)
        if !rows.isEmpty {
            let pooled = UsageBars.pooled(rows)
            Button(action: open) {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(UsageBars.Provider.allCases, id: \.self) { provider in
                        let mine = rows.filter { $0.provider == provider }
                        if !mine.isEmpty {
                            VStack(alignment: .leading, spacing: 2) {
                                if let pool = pooled.first(where: { $0.provider == provider }) {
                                    Text(UsageBars.pooledLabel(pool))
                                        .font(.system(size: 11, weight: .medium)).monospacedDigit()
                                        .foregroundStyle(Theme.C.mutedForeground)
                                }
                                ForEach(mine, id: \.key) { UsageBarLine(row: $0, now: now, background: background) }
                            }
                        }
                    }
                }
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel((pooled.map(UsageBars.pooledLabel) + rows.map { UsageBars.title($0, now: now) }).joined(separator: ". "))
            .accessibilityHint("Opens AI limits & accounts")
        }
    }
}

private struct UsageBarLine: View {
    let row: UsageBars.Row
    let now: Int
    let background: Color

    var body: some View {
        let pct = row.weeklyPct
        let pace = UsageBars.paceFraction(row.weeklyResetsAt, now: now)
        HStack(spacing: 8) {
            AgentLogo(mark: row.provider.mark, size: 12)
                .foregroundStyle(Theme.C.mutedForeground.opacity(pct == nil ? 0.5 : 1))
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    // The track in the text's colour, faint: the Mac sidebar's tone is as light as `muted`.
                    Capsule().fill(Theme.C.foreground.opacity(0.1)).frame(height: 4)
                    if let pct {
                        Capsule().fill(pct >= 90 ? Theme.C.warn : Theme.C.primary.opacity(0.8))
                            .frame(width: geo.size.width * min(1, max(0, pct / 100)), height: 4)
                    }
                    // The week's elapsed share: a bar reaching past it burns faster than the week can sustain.
                    if let pace {
                        Capsule().fill(Theme.C.foreground.opacity(0.7))
                            .frame(width: 2, height: 10)
                            .padding(2).background(background, in: Capsule())
                            .offset(x: geo.size.width * pace - 3)
                    }
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 14)
            Text(pct.map { "\(UsageBars.round($0))%" } ?? "–")
                .font(.system(size: 12)).monospacedDigit()
                .foregroundStyle(Theme.C.mutedForeground.opacity(pct == nil ? 0.6 : 1))
                .frame(width: 36, alignment: .trailing)
        }
        .frame(minHeight: 18)
        .help(UsageBars.title(row, now: now))
    }
}
