import AppKit
import SwiftUI

/// A chat image opened over the whole window: as large as the window allows, never larger than the image itself (its
/// points, so a Retina screenshot shows at its real size). A click beside it, Esc or the close button shuts it.
struct MacImageLightbox: View {
    let image: NSImage
    let close: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.opacity(0.82).ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture(perform: close)
            Image(nsImage: image).resizable().interpolation(.high).scaledToFit()
                .frame(maxWidth: image.size.width, maxHeight: image.size.height)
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
    }
}
