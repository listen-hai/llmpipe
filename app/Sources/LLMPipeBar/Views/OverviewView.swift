import SwiftUI

struct OverviewView: View {
    @ObservedObject var controller: GatewayController
    @Binding var selectedTab: SidebarTab

    @State private var copiedEndpoint: Bool = false
    @State private var copiedResetTask: Task<Void, Never>?
    @State private var pulseActive: Bool = false

    private var statusDotColor: Color {
        gatewayStatusDotColor(for: controller.connectionState)
    }

    private var overviewHeadlineText: String {
        switch controller.connectionState {
        case .running(let status):
            return "Running on :\(status.port)"
        case .stopped:
            return "Gateway Stopped"
        case .unauthorized:
            return "Unauthorized on :\(controller.activePort)"
        case .notInstalled:
            return "Not Set Up"
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Text("Overview")
                        .font(.title3.weight(.semibold))
                    Spacer()
                    Button {
                        controller.refreshNow()
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(controller.isBusy)
                }

                // Gateway Hero Card
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        ZStack {
                            if controller.isRunning {
                                Circle()
                                    .fill(statusDotColor.opacity(0.32))
                                    .frame(width: 9, height: 9)
                                    .scaleEffect(pulseActive ? 2.1 : 1.0)
                                    .opacity(pulseActive ? 0.0 : 0.7)
                                    .animation(
                                        .easeOut(duration: 2.0).repeatForever(autoreverses: false),
                                        value: pulseActive
                                    )
                            }
                            Circle()
                                .fill(statusDotColor)
                                .frame(width: 9, height: 9)
                        }
                        .frame(width: 14, height: 14)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: overviewHeadlineText)
                                .font(.headline)
                                .monospacedDigit()
                            Text("Local OpenAI-compatible gateway")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }

                        Spacer()

                        HStack(spacing: 6) {
                            if controller.isRunning {
                                Button("Stop") {
                                    Task { await controller.stopGateway() }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(controller.isBusy)
                            } else {
                                Button("Start") {
                                    Task { await controller.startGateway() }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(controller.isBusy)
                            }

                            Button("Restart") {
                                Task { await controller.restartGateway() }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(controller.isBusy)

                            Button("Logs") {
                                selectedTab = .logs
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }

                    // Clickable Endpoint Pill
                    Button {
                        copyEndpoint()
                    } label: {
                        HStack(spacing: 8) {
                            Text(verbatim: controller.openAIBaseURL)
                                .font(.system(.callout, design: .monospaced))
                                .monospacedDigit()
                                .foregroundColor(.primary)
                                .lineLimit(1)
                                .truncationMode(.middle)

                            Spacer()

                            HStack(spacing: 4) {
                                Image(systemName: copiedEndpoint ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 11, weight: .medium))
                                Text(copiedEndpoint ? "Copied" : "Copy")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundColor(copiedEndpoint ? .green : .secondary)
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(Color.primary.opacity(0.04))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(
                                    copiedEndpoint ? Color.green.opacity(0.35) : Color.primary.opacity(0.08),
                                    lineWidth: 0.5
                                )
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Click to copy OpenAI-compatible base URL")
                }
                .calmCard()

                // Low-quota inline notice (<= 20%)
                if let entries = controller.currentStatus?.lowQuotaEntries(threshold: 20), !entries.isEmpty {
                    lowQuotaBanner(entries: entries)
                }

                // Quotas Card
                VStack(alignment: .leading, spacing: 8) {
                    Text("QUOTAS")
                        .font(.system(size: 11, weight: .semibold))
                        .tracking(0.5)
                        .foregroundColor(.secondary)

                    VStack(spacing: 0) {
                        quotaRow(provider: .claude, status: controller.currentStatus?.claude)
                        Divider()
                            .opacity(0.5)
                            .padding(.vertical, 11)
                        quotaRow(provider: .codex, status: controller.currentStatus?.codex)
                        Divider()
                            .opacity(0.5)
                            .padding(.vertical, 11)
                        quotaRow(provider: .agy, status: controller.currentStatus?.agy)
                    }
                    .calmCard()
                }
            }
            .padding(22)
        }
        .onAppear {
            pulseActive = controller.isRunning
        }
        .onChange(of: controller.isRunning) { running in
            pulseActive = running
        }
        .onDisappear {
            copiedResetTask?.cancel()
        }
    }

    private func lowQuotaBanner(entries: [LowQuotaEntry]) -> some View {
        let isCritical = entries.contains { $0.severity == .critical }
        let tint: Color = isCritical ? .red : .orange
        let summary = entries
            .map { "\($0.provider.displayName) \(Int(floor($0.remainingPercent)))%" }
            .joined(separator: ", ")
        return HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption.weight(.semibold))
                .foregroundColor(tint)
            Text(verbatim: "Low quota: \(summary)")
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundColor(.primary)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(tint.opacity(0.10))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(tint.opacity(0.28), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func quotaRow(provider: BackendProvider, status: BackendStatus?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle()
                    .fill(providerDotColor(for: status))
                    .frame(width: 7, height: 7)

                Text(provider.displayName)
                    .font(.callout.weight(.semibold))

                if let status, status.inUse > 0 {
                    Text(verbatim: "\(status.inUse)/\(status.maxConcurrent) active")
                        .font(.caption2.weight(.medium))
                        .monospacedDigit()
                        .foregroundColor(.accentColor)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.12))
                        .clipShape(Capsule())
                }

                Spacer()

                quotaRowTrailing(provider: provider, status: status)
            }

            if let status, status.installed, status.loggedIn, let quota = status.quota, !quota.isEmpty {
                if quota.groups.count == 1, let group = quota.groups.first {
                    quotaWindowsRow(for: group)
                        .padding(.leading, 15)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(quota.groups) { group in
                            VStack(alignment: .leading, spacing: 4) {
                                if let title = group.title, !title.isEmpty {
                                    Text(title)
                                        .font(.caption2.weight(.medium))
                                        .foregroundColor(.secondary)
                                }
                                quotaWindowsRow(for: group)
                            }
                        }
                    }
                    .padding(.leading, 15)
                }
            }
        }
    }

    @ViewBuilder
    private func quotaRowTrailing(provider: BackendProvider, status: BackendStatus?) -> some View {
        if let status {
            if !status.installed {
                Text("Not installed")
                    .font(.caption)
                    .foregroundColor(.secondary.opacity(0.75))
            } else if !status.loggedIn {
                Button("Connect") {
                    selectedTab = .providers
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            } else if let quota = status.quota, !quota.isEmpty {
                EmptyView()
            } else {
                Text("Ready")
                    .font(.caption.weight(.medium))
                    .foregroundColor(.green)
            }
        } else {
            Text("Offline")
                .font(.caption)
                .foregroundColor(.secondary.opacity(0.75))
        }
    }

    private func quotaWindowsRow(for group: QuotaGroup) -> some View {
        HStack(spacing: 16) {
            if let fiveHour = group.fiveHour {
                quotaWindowMeter(label: "5h", percent: fiveHour.clampedPercent)
            }
            if let weekly = group.weekly {
                quotaWindowMeter(label: "7d", percent: weekly.clampedPercent)
            }
        }
    }

    private func quotaWindowMeter(label: String, percent: Double) -> some View {
        let severity = QuotaSeverity.from(remainingPercent: percent)
        let rounded = Int(floor(percent))
        return HStack(spacing: 8) {
            Text(label)
                .font(.caption2.weight(.medium))
                .monospacedDigit()
                .foregroundColor(.secondary)
                .frame(width: 18, alignment: .leading)

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.primary.opacity(0.08))
                    Capsule()
                        .fill(quotaColor(for: percent))
                        .frame(width: max(0, geo.size.width * CGFloat(percent / 100.0)))
                }
            }
            .frame(height: 4)

            Text(verbatim: "\(rounded)%")
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundColor(quotaTextColor(for: severity))
                .frame(width: 34, alignment: .trailing)
        }
        .frame(maxWidth: .infinity)
    }

    private func providerDotColor(for status: BackendStatus?) -> Color {
        guard let status else { return .gray.opacity(0.55) }
        if !status.installed { return .gray.opacity(0.55) }
        guard status.loggedIn else { return .orange }
        switch status.quotaSeverity {
        case .critical: return .red
        case .low: return .orange
        case .normal: return .green
        }
    }

    private func quotaColor(for percent: Double) -> Color {
        switch QuotaSeverity.from(remainingPercent: percent) {
        case .critical: return .red
        case .low: return .orange
        case .normal: return .green
        }
    }

    private func quotaTextColor(for severity: QuotaSeverity) -> Color {
        switch severity {
        case .critical: return .red
        case .low: return .orange
        case .normal: return .secondary
        }
    }

    private func copyEndpoint() {
        controller.copyBaseURL()
        copiedResetTask?.cancel()
        withAnimation(.easeInOut(duration: 0.15)) {
            copiedEndpoint = true
        }
        copiedResetTask = Task {
            try? await Task.sleep(for: .seconds(1.8))
            if !Task.isCancelled {
                withAnimation(.easeInOut(duration: 0.2)) {
                    copiedEndpoint = false
                }
            }
        }
    }
}
