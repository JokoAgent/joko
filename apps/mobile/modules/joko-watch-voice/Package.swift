// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "JokoWatchVoiceCore",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "JokoWatchVoiceCore",
      path: "ios",
      exclude: [
        "JokoWatchVoiceModule.swift",
        "JokoWatchVoice.podspec",
      ],
      sources: [
        "JokoWatchVoiceCodec.swift",
        "JokoWatchVoiceSessionState.swift",
      ]
    ),
    .testTarget(
      name: "JokoWatchVoiceTests",
      dependencies: ["JokoWatchVoiceCore"],
      path: "tests"
    ),
  ]
)
