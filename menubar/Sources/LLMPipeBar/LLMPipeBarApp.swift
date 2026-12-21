import SwiftUI

@main
struct LLMPipeBarApp: App {
    @StateObject private var controller = GatewayController()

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
