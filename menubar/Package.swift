// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LLMPipeBar",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "LLMPipeBar", targets: ["LLMPipeBar"])
    ],
    targets: [
        .executableTarget(
            name: "LLMPipeBar",
            path: "Sources/LLMPipeBar"
        )
    ]
)
