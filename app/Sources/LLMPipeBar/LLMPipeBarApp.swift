import AppKit
import SwiftUI

@main
struct LLMPipeBarApp: App {
    @StateObject private var controller = GatewayController()

    init() {
        if let id = Bundle.main.bundleIdentifier {
            let pid = ProcessInfo.processInfo.processIdentifier
            let others = NSRunningApplication.runningApplications(withBundleIdentifier: id)
                .filter { $0.processIdentifier != pid }
            if !others.isEmpty {
                exit(0)
            }
        }
    }

    var body: some Scene {
        MenuBarExtra {
            MenuContentView(controller: controller)
        } label: {
            menuBarIcon
        }
        .menuBarExtraStyle(.window)
    }

    private var menuBarIcon: some View {
        HStack(spacing: 3) {
            Image(systemName: controller.isRunning ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle")
                .symbolRenderingMode(.hierarchical)
                .accessibilityLabel(controller.isRunning ? "LLMPipe Running" : "LLMPipe Stopped")
        }
    }
}
