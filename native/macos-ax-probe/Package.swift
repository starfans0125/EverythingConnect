// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ec-ax-probe",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "ec-ax-probe", targets: ["ECAXProbe"])
    ],
    targets: [
        .executableTarget(
            name: "ECAXProbe",
            path: "Sources",
            linkerSettings: [
                .linkedFramework("ApplicationServices"),
                .linkedFramework("AppKit")
            ]
        )
    ]
)
