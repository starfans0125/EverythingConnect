// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ec-vision-ocr",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "ec-vision-ocr", targets: ["ECVisionOCR"])
    ],
    targets: [
        .executableTarget(
            name: "ECVisionOCR",
            path: "Sources",
            linkerSettings: [
                .linkedFramework("Vision"),
                .linkedFramework("AppKit"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ImageIO"),
                .linkedFramework("ScreenCaptureKit")
            ]
        )
    ]
)
