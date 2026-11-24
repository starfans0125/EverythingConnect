import AppKit
import CoreGraphics

enum IconError: Error {
    case usage, unreadableSVG(URL), invalidBitmap(String), iconutilFailed(Int32)
}

func generateIcon(source: URL, output: URL) throws {
    guard let image = NSImage(contentsOf: source), image.isValid, image.size == NSSize(width: 256, height: 256) else {
        throw IconError.unreadableSVG(source)
    }
    let smallURL = source.deletingPathExtension().appendingPathExtension("small").deletingPathExtension()
    let siblingSmall = source.deletingLastPathComponent().appendingPathComponent(
        source.deletingPathExtension().lastPathComponent + "-small." + source.pathExtension
    )
    let smallImage: NSImage? = FileManager.default.fileExists(atPath: siblingSmall.path)
        ? NSImage(contentsOf: siblingSmall)
        : (smallURL.path != source.path ? nil : nil)
    let files = FileManager.default
    let scratch = files.temporaryDirectory.appendingPathComponent("econnect-icns-" + UUID().uuidString, isDirectory: true)
    let iconset = scratch.appendingPathComponent("EverythingConnect.iconset", isDirectory: true)
    try files.createDirectory(at: iconset, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: scratch) }

    image.cacheMode = .never
    smallImage?.cacheMode = .never
    for size in [16, 32, 128, 256, 512] {
        for scale in [1, 2] {
            let pixels = size * scale
            let activeImage = (pixels <= 32 ? smallImage : nil) ?? image
            let name = "icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"
            guard let bitmap = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                                         bytesPerRow: pixels * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                         bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue),
                  let data = bitmap.data else { throw IconError.invalidBitmap(name) }
            bitmap.clear(CGRect(x: 0, y: 0, width: pixels, height: pixels))
            NSGraphicsContext.saveGraphicsState()
            let context = NSGraphicsContext(cgContext: bitmap, flipped: false)
            NSGraphicsContext.current = context
            context.imageInterpolation = .high
            activeImage.draw(in: NSRect(x: 0, y: 0, width: pixels, height: pixels), from: .zero,
                             operation: .sourceOver, fraction: 1)
            NSGraphicsContext.restoreGraphicsState()

            let bytes = data.assumingMemoryBound(to: UInt8.self)
            let offsets = stride(from: 0, to: pixels * pixels * 4, by: 4)
            guard offsets.contains(where: { bytes[$0 + 3] == 0 }),
                  offsets.contains(where: { bytes[$0 + 3] == 255 && bytes[$0] > 240 }),
                  offsets.contains(where: { bytes[$0 + 3] == 255 && bytes[$0] < 64 }),
                  let rendered = bitmap.makeImage(),
                  let png = NSBitmapImageRep(cgImage: rendered).representation(using: .png, properties: [:]) else {
                throw IconError.invalidBitmap(name)
            }
            try png.write(to: iconset.appendingPathComponent(name))
        }
    }

    let compiled = scratch.appendingPathComponent("EverythingConnect.icns")
    let iconutil = Process()
    iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
    iconutil.arguments = ["-c", "icns", iconset.path, "-o", compiled.path]
    try iconutil.run()
    iconutil.waitUntilExit()
    guard iconutil.terminationStatus == 0 else { throw IconError.iconutilFailed(iconutil.terminationStatus) }
    let icon = try Data(contentsOf: compiled)
    guard icon.count > 10_240, icon.starts(with: "icns".utf8) else { throw IconError.invalidBitmap(output.lastPathComponent) }
    try icon.write(to: output, options: .atomic)
}

do {
    guard CommandLine.arguments.count == 3 else { throw IconError.usage }
    try generateIcon(source: URL(fileURLWithPath: CommandLine.arguments[1]),
                     output: URL(fileURLWithPath: CommandLine.arguments[2]))
} catch {
    FileHandle.standardError.write(Data("generate-icns: \(error)\n".utf8))
    exit(1)
}
