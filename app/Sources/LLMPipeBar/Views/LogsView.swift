import SwiftUI

struct LogsView: View {
    @ObservedObject var controller: GatewayController

    @State private var logText: String = ""
    @State private var logSizeBytes: UInt64 = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Text("Logs")
                    .font(.title3.weight(.semibold))

                Text(verbatim: "\(Self.formatLogBytes(logSizeBytes)) · auto-rotates at 5 MB")
                    .font(.caption2.weight(.medium))
                    .monospacedDigit()
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.primary.opacity(0.06))
                    .clipShape(Capsule())

                Spacer(minLength: 4)

                HStack(spacing: 6) {
                    Button("Copy") {
                        controller.copyLogText(logText)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(logText.isEmpty)

                    Button("Clear") {
                        controller.clearLog()
                        refreshLogs()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(logText.isEmpty && logSizeBytes == 0)

                    Button("Open File") {
                        controller.openLog()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            Group {
                if logText.isEmpty {
                    VStack(spacing: 6) {
                        Text("No logs yet")
                            .font(.callout)
                            .foregroundColor(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        Text(verbatim: logText)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundColor(.primary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.primary.opacity(0.03))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.primary.opacity(0.08), lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .padding(22)
        .task {
            while !Task.isCancelled {
                refreshLogs()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func refreshLogs() {
        let tail = controller.readLogTail()
        logText = tail.text
        logSizeBytes = tail.sizeBytes
    }

    private static func formatLogBytes(_ bytes: UInt64) -> String {
        if bytes < 1024 {
            return "\(bytes) B"
        } else if bytes < 1_048_576 {
            let kb = max(1, Int((Double(bytes) / 1024.0).rounded()))
            return "\(kb) KB"
        } else {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
    }
}
