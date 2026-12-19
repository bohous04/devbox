import AppKit
import SwiftUI

/// A chat image opened over the whole window: as large as the window allows, never larger than its pixels on this
/// display (an upload carries no resolution, so its points would be its pixels: a Retina screenshot twice its size,
/// blurred). A click beside it, Esc or the close button shuts it.
struct MacImageLightbox: View {
    let image: NSImage
    let close: () -> Void
    @Environment(\.displayScale) private var scale

    /// The image's pixels as points on this display.
    private var naturalSize: CGSize {
        let px = image.representations.map { CGSize(width: $0.pixelsWide, height: $0.pixelsHigh) }.max { $0.width < $1.width }
        guard let px, px.width > 0, px.height > 0 else { return image.size }
        return CGSize(width: px.width / scale, height: px.height / scale)
    }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.opacity(0.82).ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture(perform: close)
            Image(nsImage: image).resizable().interpolation(.high).scaledToFit()
                .frame(maxWidth: naturalSize.width, maxHeight: naturalSize.height)
                .shadow(color: .black.opacity(0.4), radius: 24)
                .padding(48)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            Button(action: close) {
                Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                    .frame(width: 28, height: 28).background(.white.opacity(0.16), in: Circle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .help("Close (Esc)")
            .accessibilityLabel("Close")
            .padding(14)
        }
        .transition(.opacity)
        .accessibilityAddTraits(.isModal)
    }
}
