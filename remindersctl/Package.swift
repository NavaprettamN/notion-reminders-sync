// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "remindersctl",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "remindersctl",
            path: "Sources/remindersctl",
            // EventKit's types aren't Sendable; strict concurrency buys nothing here.
            swiftSettings: [.swiftLanguageMode(.v5)],
            linkerSettings: [
                // EventKit refuses to hand out access to a binary with no Info.plist
                // carrying NSRemindersFullAccessUsageDescription. A SwiftPM executable
                // has no app bundle, so the plist has to be welded into the __TEXT
                // segment by the linker.
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Info.plist",
                ])
            ]
        )
    ]
)
