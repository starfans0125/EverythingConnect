import Foundation
import Vision
import AppKit
import CoreGraphics
import ImageIO
import ScreenCaptureKit

struct OCRBlock: Codable {
    let text: String
    let confidence: Float
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let cx: Double
    let cy: Double
}

struct OCRResult: Codable {
    let source: String
    let width: Int
    let height: Int
    let windowX: Double?
    let windowY: Double?
    let pixelWidth: Int?
    let pixelHeight: Int?
    let count: Int
    let text: String
    let blocks: [OCRBlock]
}

struct CommandResponse<T: Codable>: Codable {
    let ok: Bool
    let error: String?
    let data: T?
}

func printJSON<T: Codable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{\"ok\":false,\"error\":\"Failed to encode JSON\"}")
    }
}

let args = Array(CommandLine.arguments.dropFirst())
let subcommand = args.first ?? "help"

func argValue(_ flag: String) -> String? {
    var idx = 1
    while idx + 1 < args.count {
        if args[idx] == flag { return args[idx + 1] }
        idx += 1
    }
    return nil
}

func recognizeText(in cgImage: CGImage, originX: Double, originY: Double, logicalWidth: Double, logicalHeight: Double, languages: [String]) throws -> [OCRBlock] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if !languages.isEmpty {
        request.recognitionLanguages = languages
    }
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])
    let observations = request.results ?? []
    var blocks: [OCRBlock] = []
    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        let box = obs.boundingBox
        // Vision boundingBox uses bottom-left normalized coordinates; convert to top-left screen/image coordinates.
        let x = originX + Double(box.origin.x) * logicalWidth
        let y = originY + (1.0 - Double(box.origin.y + box.size.height)) * logicalHeight
        let w = Double(box.size.width) * logicalWidth
        let h = Double(box.size.height) * logicalHeight
        blocks.append(OCRBlock(
            text: top.string,
            confidence: top.confidence,
            x: (x * 10).rounded() / 10,
            y: (y * 10).rounded() / 10,
            width: (w * 10).rounded() / 10,
            height: (h * 10).rounded() / 10,
            cx: ((x + w / 2.0) * 10).rounded() / 10,
            cy: ((y + h / 2.0) * 10).rounded() / 10
        ))
    }
    blocks.sort { a, b in
        if abs(a.y - b.y) > 8 { return a.y < b.y }
        return a.x < b.x
    }
    return blocks
}

func loadCGImage(at path: String) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func captureWindowImage(bundleId: String) -> Result<(CGImage, CGRect, String), NSError> {
    guard CGPreflightScreenCaptureAccess() else {
        return .failure(NSError(domain: "ec-ocr", code: 2, userInfo: [NSLocalizedDescriptionKey: "SCREEN_CAPTURE_DENIED: Grant Screen Recording permission to capture window images"]))
    }
    let apps = NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == bundleId }
    guard let app = apps.first else {
        return .failure(NSError(domain: "ec-ocr", code: 3, userInfo: [NSLocalizedDescriptionKey: "APP_NOT_RUNNING: \(bundleId)"]))
    }
    let pid = app.processIdentifier
    guard let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return .failure(NSError(domain: "ec-ocr", code: 4, userInfo: [NSLocalizedDescriptionKey: "Unable to list macOS windows"]))
    }
    var bestWindow: (CGWindowID, CGRect, String, Double)?
    for info in windowList {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
              let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
              let wid = info[kCGWindowNumber as String] as? CGWindowID,
              let boundsDict = info[kCGWindowBounds as String] as? NSDictionary else { continue }
        let alpha = (info[kCGWindowAlpha as String] as? Double) ?? 1.0
        if alpha <= 0.05 { continue }
        var rect = CGRect.zero
        guard CGRectMakeWithDictionaryRepresentation(boundsDict, &rect),
              rect.width >= 30 && rect.height >= 30 else { continue }
        let area = Double(rect.width * rect.height)
        let title = (info[kCGWindowName as String] as? String) ?? bundleId
        if bestWindow == nil || area > bestWindow!.3 {
            bestWindow = (wid, rect, title, area)
        }
    }
    guard let (wid, rect, title, _) = bestWindow else {
        return .failure(NSError(domain: "ec-ocr", code: 4, userInfo: [NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: No visible on-screen window for \(bundleId)"]))
    }
    if #available(macOS 14.0, *) {
        let sem = DispatchSemaphore(value: 0)
        var captured: Result<CGImage, Error>?
        Task.detached(priority: .userInitiated) {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                if let scWin = content.windows.first(where: { $0.windowID == wid }) {
                    let filter = SCContentFilter(desktopIndependentWindow: scWin)
                    let cfg = SCStreamConfiguration()
                    let scale = Int(max(1.0, NSScreen.screens.first(where: { $0.frame.intersects(rect) })?.backingScaleFactor ?? 2.0))
                    cfg.width = max(1, Int(scWin.frame.width) * scale)
                    cfg.height = max(1, Int(scWin.frame.height) * scale)
                    cfg.showsCursor = false
                    let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                    captured = .success(img)
                } else {
                    captured = .failure(NSError(domain: "ec-ocr", code: 4, userInfo: [NSLocalizedDescriptionKey: "SC_WINDOW_MISSING"]))
                }
            } catch {
                captured = .failure(error)
            }
            sem.signal()
        }
        if sem.wait(timeout: .now() + .seconds(8)) == .success, let cap = captured {
            if case .success(let img) = cap {
                return .success((img, rect, title))
            }
        }
    }
    let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent("ec-ocr-\(UUID().uuidString).png")
    defer { try? FileManager.default.removeItem(at: tempUrl) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-o", "-l", String(wid), tempUrl.path]
    do {
        try proc.run()
        proc.waitUntilExit()
    } catch {
        return .failure(NSError(domain: "ec-ocr", code: 2, userInfo: [NSLocalizedDescriptionKey: "SCREEN_CAPTURE_FAILED: \(error.localizedDescription)"]))
    }
    guard proc.terminationStatus == 0, let img = loadCGImage(at: tempUrl.path) else {
        return .failure(NSError(domain: "ec-ocr", code: 2, userInfo: [NSLocalizedDescriptionKey: "SCREEN_CAPTURE_DENIED: Grant Screen Recording permission to capture window images"]))
    }
    return .success((img, rect, title))
}

let langList = (argValue("--lang") ?? "zh-Hans,zh-Hant,en-US")
    .split(separator: ",")
    .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
    .filter { !$0.isEmpty }

switch subcommand {
case "ocr-image":
    guard let file = argValue("--file") else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --file", data: nil))
        exit(1)
    }
    guard let img = loadCGImage(at: file) else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Could not load image file: \(file)", data: nil))
        exit(4)
    }
    do {
        let blocks = try recognizeText(in: img, originX: 0, originY: 0, logicalWidth: Double(img.width), logicalHeight: Double(img.height), languages: langList)
        let text = blocks.map(\.text).joined(separator: "\n")
        printJSON(CommandResponse(ok: true, error: nil, data: OCRResult(
            source: file, width: img.width, height: img.height, windowX: nil, windowY: nil,
            pixelWidth: img.width, pixelHeight: img.height, count: blocks.count, text: text, blocks: blocks)))
    } catch {
        printJSON(CommandResponse<[String: String]>(ok: false, error: error.localizedDescription, data: nil))
        exit(5)
    }

case "ocr-window":
    guard let bundleId = argValue("--bundle-id") else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --bundle-id", data: nil))
        exit(1)
    }
    switch captureWindowImage(bundleId: bundleId) {
    case .failure(let err):
        printJSON(CommandResponse<[String: String]>(ok: false, error: err.localizedDescription, data: nil))
        exit(Int32(err.code))
    case .success(let (img, rect, title)):
        do {
            let blocks = try recognizeText(in: img, originX: Double(rect.origin.x), originY: Double(rect.origin.y),
                                           logicalWidth: Double(rect.width), logicalHeight: Double(rect.height), languages: langList)
            let text = blocks.map(\.text).joined(separator: "\n")
            printJSON(CommandResponse(ok: true, error: nil, data: OCRResult(
                source: title, width: Int(rect.width), height: Int(rect.height),
                windowX: Double(rect.origin.x), windowY: Double(rect.origin.y),
                pixelWidth: img.width, pixelHeight: img.height, count: blocks.count, text: text, blocks: blocks)))
        } catch {
            printJSON(CommandResponse<[String: String]>(ok: false, error: error.localizedDescription, data: nil))
            exit(5)
        }
    }

case "find-text":
    guard let query = argValue("--query")?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Missing --query", data: nil))
        exit(1)
    }
    let blocks: [OCRBlock]
    let sourceLabel: String
    if let file = argValue("--file") {
        guard let img = loadCGImage(at: file) else {
            printJSON(CommandResponse<[String: String]>(ok: false, error: "Could not load image file: \(file)", data: nil))
            exit(4)
        }
        do {
            blocks = try recognizeText(in: img, originX: 0, originY: 0, logicalWidth: Double(img.width), logicalHeight: Double(img.height), languages: langList)
            sourceLabel = file
        } catch {
            printJSON(CommandResponse<[String: String]>(ok: false, error: error.localizedDescription, data: nil))
            exit(5)
        }
    } else if let bundleId = argValue("--bundle-id") {
        switch captureWindowImage(bundleId: bundleId) {
        case .failure(let err):
            printJSON(CommandResponse<[String: String]>(ok: false, error: err.localizedDescription, data: nil))
            exit(Int32(err.code))
        case .success(let (img, rect, title)):
            do {
                blocks = try recognizeText(in: img, originX: Double(rect.origin.x), originY: Double(rect.origin.y),
                                           logicalWidth: Double(rect.width), logicalHeight: Double(rect.height), languages: langList)
                sourceLabel = title
            } catch {
                printJSON(CommandResponse<[String: String]>(ok: false, error: error.localizedDescription, data: nil))
                exit(5)
            }
        }
    } else {
        printJSON(CommandResponse<[String: String]>(ok: false, error: "Expected --file or --bundle-id", data: nil))
        exit(1)
    }
    let needle = query.lowercased()
    let matches = blocks.filter { $0.text.lowercased().contains(needle) }
    struct FindResult: Codable { let source: String; let query: String; let count: Int; let matches: [OCRBlock] }
    printJSON(CommandResponse(ok: true, error: nil, data: FindResult(source: sourceLabel, query: query, count: matches.count, matches: matches)))

default:
    struct HelpInfo: Codable { let commands: [String] }
    printJSON(CommandResponse(ok: true, error: nil, data: HelpInfo(commands: [
        "ocr-image --file <imagePath> [--lang zh-Hans,zh-Hant,en-US]",
        "ocr-window --bundle-id <bundleId> [--lang zh-Hans,zh-Hant,en-US]",
        "find-text (--file <imagePath> | --bundle-id <bundleId>) --query <text> [--lang ...]"
    ])))
}
