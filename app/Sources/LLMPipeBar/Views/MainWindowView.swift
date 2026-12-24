import AppKit
import SwiftUI

struct MainWindowView: View {
    @ObservedObject var controller: GatewayController

    @State private var selectedTab: SidebarTab = .overview
    @State private var showingSetupWizard: Bool = false

    private var overlayStateKey: String {
        "\(controller.isBusy)|\(controller.busyMessage ?? "")|\(controller.toastMessage ?? "")|\(controller.errorMessage ?? "")"
    }

    var body: some View {
        Group {
            if !controller.isInstalled || showingSetupWizard {
                SetupWizardView(controller: controller) {
                    showingSetupWizard = false
                    selectedTab = .overview
                    Task {
                        await controller.refreshStatus(refreshQuotas: true)
                        await controller.refreshProviderAuthStatus()
                    }
                }
            } else {
                dashboardView
            }
        }
        .frame(width: 640, height: 468)
        .onAppear {
            if !controller.isInstalled {
                showingSetupWizard = true
            }
            Task {
                await controller.refreshStatus(refreshQuotas: true)
                await controller.refreshProviderAuthStatus()
            }
        }
        .onChange(of: controller.isInstalled) { installed in
            if !installed {
                showingSetupWizard = true
            }
        }
    }

    // MARK: - Dashboard Shell

    private var dashboardView: some View {
        HStack(spacing: 0) {
            sidebarView
                .frame(width: 162)
                .frame(maxHeight: .infinity)
                .background(Color(nsColor: .controlBackgroundColor).opacity(0.6))

            Divider()

            ZStack(alignment: .bottomTrailing) {
                contentPane
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                floatingOverlayStack
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(nsColor: .windowBackgroundColor))
        }
    }

    // MARK: - Floating Toast & Status Overlay (Zero Layout Shift)

    private var floatingOverlayStack: some View {
        VStack(alignment: .trailing, spacing: 8) {
            if controller.isBusy, let busy = controller.busyMessage {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text(busy)
                        .font(.caption.weight(.medium))
                        .foregroundColor(.primary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .stroke(Color.primary.opacity(0.10), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            if let toast = controller.toastMessage {
                HStack(spacing: 7) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(.green)
                    Text(toast)
                        .font(.caption.weight(.medium))
                        .foregroundColor(.primary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .stroke(Color.green.opacity(0.30), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            if let error = controller.errorMessage {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(.orange)
                        .padding(.top, 1)

                    Text(error)
                        .font(.caption)
                        .foregroundColor(.primary)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)

                    Button {
                        controller.clearError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(.secondary)
                            .padding(2)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: 360, alignment: .leading)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(Color.orange.opacity(0.35), lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.14), radius: 12, x: 0, y: 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .padding(.trailing, 16)
        .padding(.bottom, 16)
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: overlayStateKey)
    }

    // MARK: - Sidebar

    private var sidebarView: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 9) {
                    Image(nsImage: NSApp.applicationIconImage)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: 28, height: 28)

                    Text("LLMPipe")
                        .font(.system(size: 14, weight: .semibold))
                        .lineLimit(1)
                }

                statusBadgePill
            }
            .padding(.horizontal, 14)
            .padding(.top, 18)
            .padding(.bottom, 16)

            VStack(spacing: 3) {
                ForEach(SidebarTab.allCases) { tab in
                    sidebarItem(tab)
                }
            }
            .padding(.horizontal, 10)

            Spacer()

            Divider()
                .padding(.horizontal, 12)
                .padding(.bottom, 12)

            VStack(alignment: .leading, spacing: 8) {
                if controller.isRunning {
                    Button {
                        Task { await controller.stopGateway() }
                    } label: {
                        Label("Stop Gateway", systemImage: "stop.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.regular)
                    .disabled(controller.isBusy)
                } else {
                    Button {
                        Task { await controller.startGateway() }
                    } label: {
                        Label("Start Gateway", systemImage: "play.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
                    .disabled(controller.isBusy)
                }

                if let last = controller.lastUpdated {
                    Text("Updated \(Self.timeFormatter.string(from: last))")
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundColor(.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 14)
        }
    }

    private func sidebarItem(_ tab: SidebarTab) -> some View {
        let isSelected = (selectedTab == tab)
        return Button {
            selectedTab = tab
        } label: {
            HStack(spacing: 8) {
                Image(systemName: tab.symbolName)
                    .font(.system(size: 13, weight: .medium))
                    .frame(width: 18, alignment: .center)
                Text(tab.title)
                    .font(.callout.weight(isSelected ? .semibold : .regular))
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .foregroundColor(isSelected ? .accentColor : .primary)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isSelected ? Color.accentColor.opacity(0.13) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var statusBadgePill: some View {
        let dotColor = gatewayStatusDotColor(for: controller.connectionState)
        return HStack(spacing: 6) {
            Circle()
                .fill(dotColor)
                .frame(width: 6.5, height: 6.5)
            Text(verbatim: statusBadgeText)
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundColor(dotColor == .gray ? .secondary : .primary)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(dotColor.opacity(0.12))
        .clipShape(Capsule())
    }

    private var statusBadgeText: String {
        switch controller.connectionState {
        case .running(let status):
            return "Running :\(status.port)"
        case .stopped:
            return "Stopped"
        case .unauthorized:
            return "Auth Error"
        case .notInstalled:
            return "Not Set Up"
        }
    }

    // MARK: - Content Router

    @ViewBuilder
    private var contentPane: some View {
        switch selectedTab {
        case .overview:
            OverviewView(controller: controller, selectedTab: $selectedTab)
        case .providers:
            ProvidersView(controller: controller)
        case .logs:
            LogsView(controller: controller)
        case .settings:
            SettingsView(controller: controller)
        }
    }

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .none
        f.timeStyle = .short
        return f
    }()
}

// MARK: - Shared UI Helpers

func gatewayStatusDotColor(for connectionState: ConnectionState) -> Color {
    switch connectionState {
    case .running(let status):
        switch status.worstQuotaSeverity {
        case .critical: return .red
        case .low: return .orange
        case .normal:
            let installed = [status.claude, status.codex, status.agy].filter(\.installed)
            let needsLogin = !installed.isEmpty && installed.contains { !$0.loggedIn }
            return needsLogin ? .orange : .green
        }
    case .unauthorized:
        return .orange
    case .stopped, .notInstalled:
        return .gray
    }
}

extension View {
    func calmCard(padding: CGFloat = 14) -> some View {
        self
            .padding(padding)
            .background(Color.primary.opacity(0.03))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.primary.opacity(0.08), lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
