import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Chat images before upload, with the dashboard's limits (dashboard/src/imageView.ts): the longest side at most
/// 2048 px and at most 4 MB, inputs over 20 MB refused, at most 10 per message (devd refuses more). Every image is
/// re-encoded without its metadata, so EXIF (the GPS position included) never leaves the phone: as PNG when it has
/// alpha (its transparency kept, as the dashboard keeps PNG), as JPEG otherwise (photos, opaque screenshots).
enum ImagePrep {
    static let maxImageSide = 2048
    static let maxImageBytes = 4 * 1024 * 1024
    static let maxInputBytes = 20 * 1024 * 1024
    static let maxImagesPerMessage = 10

    struct Failure: Error, CustomStringConvertible {
        let message: String
        var description: String { message }
    }

    /// The image as PNG (with alpha) or JPEG within the limits, or a `Failure` with the user-facing reason.
    static func prepare(_ data: Data) throws -> Data {
        if data.count > maxInputBytes {
            throw Failure(message: String(format: "The image is %.1f MB; images over 20 MB cannot be attached", Double(data.count) / 1024 / 1024))
        }
        guard let src = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(src) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int else {
            throw Failure(message: "The image could not be read")
        }
        let type: UTType = props[kCGImagePropertyHasAlpha] as? Bool == true ? .png : .jpeg
        var side = min(max(w, h), maxImageSide)
        // Each round shrinks by area; a few are plenty, more means the encoder does not get under 4 MB.
        for _ in 0..<4 {
            let out = try encode(src, maxSide: side, as: type)
            if out.count <= maxImageBytes { return out }
            side = max(1, Int(Double(side) * (Double(maxImageBytes) / Double(out.count)).squareRoot() * 0.9))
        }
        throw Failure(message: "The image could not be scaled down under 4 MB")
    }

    /// Decodes at most `maxSide` on the longest side (upright: the EXIF orientation is applied) and writes it as
    /// `type` with no properties copied over.
    private static func encode(_ src: CGImageSource, maxSide: Int, as type: UTType) throws -> Data {
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else {
            throw Failure(message: "The image could not be read")
        }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else {
            throw Failure(message: "The image could not be scaled down")
        }
        let quality: [CFString: Any] = type == .jpeg ? [kCGImageDestinationLossyCompressionQuality: 0.85] : [:]
        CGImageDestinationAddImage(dest, image, quality as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw Failure(message: "The image could not be scaled down") }
        return out as Data
    }

    /// The image data of a dropped, pasted or picked item: image data itself, or an image file (Finder hands over a file
    /// URL). Anything else is a `Failure` naming it: only images can be attached, and nothing is dropped silently.
    static func loadImage(_ item: NSItemProvider) async throws -> Data {
        if item.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            return try await withCheckedThrowingContinuation { c in
                _ = item.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, error in
                    if let data { c.resume(returning: data) } else { c.resume(throwing: error ?? Failure(message: "The image could not be read")) }
                }
            }
        }
        if item.canLoadObject(ofClass: URL.self) {
            let url: URL = try await withCheckedThrowingContinuation { c in
                _ = item.loadObject(ofClass: URL.self) { url, error in
                    if let url { c.resume(returning: url) } else { c.resume(throwing: error ?? Failure(message: "The file could not be read")) }
                }
            }
            guard url.isFileURL, UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) == true else {
                throw notAnImage(url.lastPathComponent)
            }
            return try readFile(url)
        }
        throw notAnImage(item.suggestedName ?? "This item")
    }

    /// A file the user picked or dropped, inside the sandbox's grant for it.
    static func readFile(_ url: URL) throws -> Data {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        return try Data(contentsOf: url)
    }

    private static func notAnImage(_ name: String) -> Failure {
        Failure(message: "\(name) is not an image; only images can be attached")
    }

    /// How many of `adding` images fit next to the `attached` ones, and what to tell the user about the rest.
    static func take(attached: Int, adding: Int) -> (take: Int, message: String?) {
        let take = max(0, min(adding, maxImagesPerMessage - attached))
        let left = adding - take
        return (take, left == 0 ? nil : "At most \(maxImagesPerMessage) images per message; \(left) \(left == 1 ? "was" : "were") left out")
    }

    /// Whether there is a message to send: text, or images where they are one on their own (`imagesAlone`).
    static func isMessage(text: String, images: Int, imagesAlone: Bool) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (imagesAlone && images > 0)
    }

    /// Where a thread image (container path `/inbox/<id>/<name>`) is read for its thumbnail (devd/src/threadApi.ts).
    static func attachmentPath(sessionId: String, path: String) -> String {
        let name = path.split(separator: "/").last.map(String.init) ?? path
        return "/api/sessions/\(pathSegment(sessionId))/thread/attachments/\(pathSegment(name))"
    }

    /// A tmux session's image, named in its message's text (devd/src/mirrorApi.ts).
    static func mirrorAttachmentPath(sessionId: String, path: String) -> String {
        let name = path.split(separator: "/").last.map(String.init) ?? path
        return "/api/sessions/\(pathSegment(sessionId))/mirror/attachments/\(pathSegment(name))"
    }

    /// An image a tmux session's agent names by path, read where it runs (devd/src/mirrorApi.ts `/mirror/files`).
    static func agentImagePath(sessionId: String, path: String) -> String {
        let q = path.addingPercentEncoding(withAllowedCharacters: ChangesStore.unreserved) ?? path
        return "/api/sessions/\(pathSegment(sessionId))/mirror/files?path=\(q)"
    }

    /// The same image of an ended session's transcript, from its archive (devd/src/endedApi.ts).
    static func endedAttachmentPath(endedId: String, path: String) -> String {
        let name = path.split(separator: "/").last.map(String.init) ?? path
        return "/api/ended/\(pathSegment(endedId))/attachments/\(pathSegment(name))"
    }
}
