import AppKit
import SwiftUI

private final class AppDelegate: NSObject, NSApplicationDelegate {
    private var didFinishLaunching = false
    private var didAutoOpen = false
    private var openSetup: (() -> Void)?

    func applicationDidFinishLaunching(_ notification: Notification) {
        didFinishLaunching = true
        triggerAutoOpenIfNeeded()
    }

    func registerAutoOpen(shouldOpen: Bool, action: @escaping () -> Void) {
        guard shouldOpen, !didAutoOpen else { return }
        openSetup = action
        triggerAutoOpenIfNeeded()
    }

    private func triggerAutoOpenIfNeeded() {
        guard didFinishLaunching, !didAutoOpen, let openSetup else { return }
        didAutoOpen = true
        DispatchQueue.main.async {
            openSetup()
            NSApp.activate(ignoringOtherApps: true)
        }
    }
}

@main
struct LLMPipeBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.openWindow) private var openWindow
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

        Window("LLMPipe Setup", id: "setup-wizard") {
            SetupWizardView(controller: controller)
        }
        .windowResizability(.contentSize)
        .defaultPosition(.center)
    }

    private var menuBarIcon: some View {
        appDelegate.registerAutoOpen(shouldOpen: !controller.isInstalled) { [openWindow] in
            openWindow(id: "setup-wizard")
        }
        return HStack(spacing: 3) {
            if controller.isRunning, let tinted = tintedMenuBarImage(for: controller.worstQuotaSeverity) {
                Image(nsImage: tinted)
                    .accessibilityLabel(menuBarAccessibilityLabel)
            } else {
                Image(systemName: controller.isRunning ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle")
                    .symbolRenderingMode(.hierarchical)
                    .accessibilityLabel(menuBarAccessibilityLabel)
            }
        }
    }

    private var menuBarAccessibilityLabel: String {
        guard controller.isRunning else { return "LLMPipe Stopped" }
        switch controller.worstQuotaSeverity {
        case .critical: return "LLMPipe Running, Critical Quota"
        case .low: return "LLMPipe Running, Low Quota"
        case .normal: return "LLMPipe Running"
        }
    }

    private func tintedMenuBarImage(for severity: QuotaSeverity) -> NSImage? {
        let color: NSColor
        switch severity {
        case .critical: color = .systemRed
        case .low: color = .systemOrange
        case .normal: return nil
        }
        let config = NSImage.SymbolConfiguration(paletteColors: [color])
        guard let image = NSImage(
            systemSymbolName: "bolt.horizontal.circle.fill",
            accessibilityDescription: menuBarAccessibilityLabel
        )?.withSymbolConfiguration(config) else {
            return nil
        }
        image.isTemplate = false
        return image
    }
}
