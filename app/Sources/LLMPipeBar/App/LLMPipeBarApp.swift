import AppKit
import SwiftUI

private final class AppDelegate: NSObject, NSApplicationDelegate {
    var openMainWindow: (() -> Void)?

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            openMainWindow?()
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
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
            if let existing = others.first {
                existing.activate(options: .activateIgnoringOtherApps)
                exit(0)
            }
        }
    }

    var body: some Scene {
        Window("LLMPipe", id: "main") {
            MainWindowView(controller: controller)
                .onAppear {
                    registerOpenMainWindow()
                }
        }
        .windowResizability(.contentSize)
        .defaultPosition(.center)

        MenuBarExtra {
            menuBarDropdownContent
        } label: {
            menuBarIcon
        }
        .menuBarExtraStyle(.menu)
    }

    private func registerOpenMainWindow() {
        appDelegate.openMainWindow = { [openWindow] in
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    @ViewBuilder
    private var menuBarDropdownContent: some View {
        Text(statusMenuLine)

        if let status = controller.currentStatus {
            let quotaLines = compactQuotaLines(for: status)
            ForEach(quotaLines, id: \.self) { line in
                Text(line)
            }
        }

        Divider()

        Button("Open LLMPipe") {
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }

        Button("Copy Base URL") {
            controller.copyBaseURL()
        }

        if controller.isInstalled {
            if controller.isRunning {
                Button("Stop Gateway") {
                    Task { await controller.stopGateway() }
                }
                .disabled(controller.isBusy)
            } else {
                Button("Start Gateway") {
                    Task { await controller.startGateway() }
                }
                .disabled(controller.isBusy)
            }

            Button("Restart Gateway") {
                Task { await controller.restartGateway() }
            }
            .disabled(controller.isBusy)
        }

        Divider()

        Button("Quit LLMPipe") {
            NSApplication.shared.terminate(nil)
        }
        .keyboardShortcut("q")
    }

    private var statusMenuLine: String {
        switch controller.connectionState {
        case .running(let status):
            return "Running on :\(status.port)"
        case .stopped:
            return "Stopped"
        case .unauthorized:
            return "Unauthorized (:\(controller.activePort))"
        case .notInstalled:
            return "Not set up"
        }
    }

    private func compactQuotaLines(for status: GatewayStatus) -> [String] {
        var lines: [String] = []
        for (provider, backend) in status.providerStatuses {
            guard backend.installed, backend.loggedIn, let quota = backend.quota, !quota.isEmpty else {
                continue
            }
            if quota.groups.count == 1, let group = quota.groups.first {
                let summary = formatQuotaGroup(group)
                if !summary.isEmpty {
                    lines.append("\(provider.displayName): \(summary)")
                }
            } else {
                for group in quota.groups {
                    let summary = formatQuotaGroup(group)
                    guard !summary.isEmpty else { continue }
                    if let title = group.title, !title.isEmpty {
                        lines.append("\(provider.displayName) (\(title)): \(summary)")
                    } else {
                        lines.append("\(provider.displayName): \(summary)")
                    }
                }
            }
        }
        return lines
    }

    private func formatQuotaGroup(_ group: QuotaGroup) -> String {
        var parts: [String] = []
        if let fiveHour = group.fiveHour {
            parts.append("\(Int(floor(fiveHour.clampedPercent)))% 5h")
        }
        if let weekly = group.weekly {
            parts.append("\(Int(floor(weekly.clampedPercent)))% 7d")
        }
        return parts.joined(separator: " · ")
    }

    private var menuBarIcon: some View {
        Image(nsImage: MenuBarGlyph.image(isRunning: controller.isRunning, severity: controller.worstQuotaSeverity))
            .accessibilityLabel(menuBarAccessibilityLabel)
            .onAppear {
                if appDelegate.openMainWindow == nil {
                    registerOpenMainWindow()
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
}

private enum MenuBarGlyph {
    private static let runningNormal: NSImage = render(color: .black, isTemplate: true)
    private static let runningLow: NSImage = render(color: .systemOrange, isTemplate: false)
    private static let runningCritical: NSImage = render(color: .systemRed, isTemplate: false)
    private static let stopped: NSImage = render(color: NSColor.black.withAlphaComponent(0.45), isTemplate: true)

    static func image(isRunning: Bool, severity: QuotaSeverity) -> NSImage {
        guard isRunning else { return stopped }
        switch severity {
        case .critical: return runningCritical
        case .low: return runningLow
        case .normal: return runningNormal
        }
    }

    private static func render(color: NSColor, isTemplate: Bool) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            let path = NSBezierPath()
            path.lineWidth = 1.65
            path.lineCapStyle = .round
            path.lineJoinStyle = .round

            let leftX: CGFloat = 2.0
            let rightX: CGFloat = 16.0
            let bendX: CGFloat = 7.75
            let topY: CGFloat = 14.0
            let midY: CGFloat = 9.0
            let botY: CGFloat = 4.0
            let radius: CGFloat = 2.15

            // Center straight pipe
            path.move(to: NSPoint(x: leftX, y: midY))
            path.line(to: NSPoint(x: rightX, y: midY))

            // Top branch curving smoothly into center
            path.move(to: NSPoint(x: leftX, y: topY))
            path.appendArc(
                from: NSPoint(x: bendX, y: topY),
                to: NSPoint(x: bendX, y: midY + radius),
                radius: radius
            )
            path.appendArc(
                from: NSPoint(x: bendX, y: midY),
                to: NSPoint(x: bendX + radius + 1.0, y: midY),
                radius: radius
            )

            // Bottom branch curving smoothly into center
            path.move(to: NSPoint(x: leftX, y: botY))
            path.appendArc(
                from: NSPoint(x: bendX, y: botY),
                to: NSPoint(x: bendX, y: midY - radius),
                radius: radius
            )
            path.appendArc(
                from: NSPoint(x: bendX, y: midY),
                to: NSPoint(x: bendX + radius + 1.0, y: midY),
                radius: radius
            )

            color.setStroke()
            path.stroke()
            return true
        }
        image.isTemplate = isTemplate
        return image
    }
}
