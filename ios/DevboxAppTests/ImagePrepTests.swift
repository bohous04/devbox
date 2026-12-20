import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import DevboxApp

/// Chat images before upload (dashboard/src/imageView.ts limits): at most 2048 px and 4 MB, re-encoded without
/// metadata (EXIF, GPS included) as JPEG, or as PNG when the image has alpha; over 20 MB refused, at most 10 per message.
final class ImagePrepTests: XCTestCase {
    private func image(width: Int, height: Int, type: UTType, gps: Bool = false, alpha: Bool = false) throws -> Data {
        let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: (alpha ? CGImageAlphaInfo.premultipliedLast : .noneSkipLast).rawValue)!
        // Noise, so the encoder cannot squeeze it to nothing.
        for i in stride(from: 0, to: width, by: 16) {
            ctx.setFillColor(CGColor(red: CGFloat(i % 255) / 255, green: CGFloat((i * 7) % 255) / 255, blue: 0.5, alpha: 1))
            ctx.fill(CGRect(x: i, y: 0, width: 8, height: height))
        }
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil))
        let props: [CFString: Any] = gps ? [kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 50.08, kCGImagePropertyGPSLatitudeRef: "N"]] : [:]
        CGImageDestinationAddImage(dest, ctx.makeImage()!, props as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    private func info(_ data: Data) throws -> (width: Int, height: Int, type: String, props: [CFString: Any]) {
        let src = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let p = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any])
        return (p[kCGImagePropertyPixelWidth] as! Int, p[kCGImagePropertyPixelHeight] as! Int, CGImageSourceGetType(src)! as String, p)
    }

    func testLargeImageIsScaledToTheLimitAsJpeg() throws {
        let out = try ImagePrep.prepare(try image(width: 3000, height: 1500, type: .png))
        let i = try info(out)
        XCTAssertEqual(i.type, UTType.jpeg.identifier)
        XCTAssertEqual(max(i.width, i.height), 2048)
        XCTAssertEqual(i.height, 1024)
        XCTAssertLessThanOrEqual(out.count, ImagePrep.maxImageBytes)
    }

    func testSmallJpegKeepsItsSizeButLosesItsGpsPosition() throws {
        let input = try image(width: 400, height: 300, type: .jpeg, gps: true)
        XCTAssertNotNil(try info(input).props[kCGImagePropertyGPSDictionary], "the fixture must carry GPS")
        let i = try info(try ImagePrep.prepare(input))
        XCTAssertEqual([i.width, i.height], [400, 300])
        XCTAssertNil(i.props[kCGImagePropertyGPSDictionary])
    }

    /// S5-R27: as the dashboard, a PNG with alpha stays PNG so its transparency survives; metadata still goes.
    func testPngWithAlphaStaysPngWithoutMetadata() throws {
        let input = try image(width: 3000, height: 1500, type: .png, gps: true, alpha: true)
        XCTAssertEqual(try info(input).props[kCGImagePropertyHasAlpha] as? Bool, true, "the fixture must have alpha")
        let out = try ImagePrep.prepare(input)
        let i = try info(out)
        XCTAssertEqual(i.type, UTType.png.identifier)
        XCTAssertEqual(i.props[kCGImagePropertyHasAlpha] as? Bool, true)
        XCTAssertEqual([i.width, i.height], [2048, 1024])
        XCTAssertNil(i.props[kCGImagePropertyGPSDictionary])
        XCTAssertLessThanOrEqual(out.count, ImagePrep.maxImageBytes)
    }

    func testOpaquePngBecomesJpeg() throws {
        let input = try image(width: 400, height: 300, type: .png)
        XCTAssertNotEqual(try info(input).props[kCGImagePropertyHasAlpha] as? Bool, true, "the fixture must be opaque")
        XCTAssertEqual(try info(try ImagePrep.prepare(input)).type, UTType.jpeg.identifier)
    }

    func testOver20MbIsRefusedWithTheDashboardsMessage() {
        let huge = Data(count: 21 * 1024 * 1024)
        XCTAssertThrowsError(try ImagePrep.prepare(huge)) { e in
            XCTAssertEqual((e as? ImagePrep.Failure)?.message, "The image is 21.0 MB; images over 20 MB cannot be attached")
        }
    }

    func testNotAnImageIsRefused() {
        XCTAssertThrowsError(try ImagePrep.prepare(Data("hello".utf8))) { e in
            XCTAssertEqual((e as? ImagePrep.Failure)?.message, "The image could not be read")
        }
    }

    func testTakeImagesCapsAtTen() {
        XCTAssertEqual(ImagePrep.take(attached: 8, adding: 3).take, 2)
        XCTAssertEqual(ImagePrep.take(attached: 8, adding: 3).message, "At most 10 images per message; 1 was left out")
        XCTAssertEqual(ImagePrep.take(attached: 10, adding: 2).message, "At most 10 images per message; 2 were left out")
        XCTAssertNil(ImagePrep.take(attached: 0, adding: 10).message)
    }

    /// Text is a message anywhere; images alone only where they are one (a terminal session).
    func testImagesAloneAreAMessageOnlyWhereTheyCanBe() {
        XCTAssertTrue(ImagePrep.isMessage(text: "hi", images: 0, imagesAlone: false))
        XCTAssertTrue(ImagePrep.isMessage(text: "", images: 1, imagesAlone: true))
        XCTAssertTrue(ImagePrep.isMessage(text: " \n", images: 2, imagesAlone: true))
        XCTAssertFalse(ImagePrep.isMessage(text: " \n", images: 2, imagesAlone: false))
        XCTAssertFalse(ImagePrep.isMessage(text: "", images: 0, imagesAlone: true))
    }

    /// What a drop, a paste or the file picker hands over: image data, an image file (Finder's drag is a file URL), or
    /// something else, which is refused by its name instead of being dropped silently.
    func testLoadImageTakesImageDataAndImageFilesAndNamesTheRest() async throws {
        let png = try image(width: 4, height: 4, type: .png)
        let fromData = try await ImagePrep.loadImage(NSItemProvider(item: png as NSData, typeIdentifier: UTType.png.identifier))
        XCTAssertEqual(fromData, png)

        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let shot = dir.appending(path: "shot.png")
        try png.write(to: shot)
        let fromFile = try await ImagePrep.loadImage(NSItemProvider(object: shot as NSURL))
        XCTAssertEqual(fromFile, png)

        let notes = dir.appending(path: "notes.pdf")
        try Data("%PDF".utf8).write(to: notes)
        do {
            _ = try await ImagePrep.loadImage(NSItemProvider(object: notes as NSURL))
            XCTFail("a pdf is not an image")
        } catch {
            XCTAssertEqual(chatErrorText(error), "notes.pdf is not an image; only images can be attached")
        }
        do {
            _ = try await ImagePrep.loadImage(NSItemProvider(object: "hello" as NSString))
            XCTFail("text is not an image")
        } catch {
            XCTAssertEqual(chatErrorText(error), "This item is not an image; only images can be attached")
        }
    }

    func testAttachmentPathForTheThumbnailRoute() {
        XCTAssertEqual(ImagePrep.attachmentPath(sessionId: "s1", path: "/inbox/s1/ab c.jpg"), "/api/sessions/s1/thread/attachments/ab%20c.jpg")
    }
}
