import Foundation

// MARK: - Quota & Status Models

enum QuotaSeverity: Int, Comparable, Equatable, Sendable {
    case normal = 0
    case low = 1       // <= 20%
    case critical = 2  // <= 5%

    static func < (lhs: QuotaSeverity, rhs: QuotaSeverity) -> Bool {
        lhs.rawValue < rhs.rawValue
    }

    static func from(remainingPercent: Double) -> QuotaSeverity {
        if remainingPercent <= 5 { return .critical }
        if remainingPercent <= 20 { return .low }
        return .normal
    }
}

struct QuotaWindow: Equatable, Sendable {
    let remainingPercent: Double
    let resetsAt: String?

    var clampedPercent: Double {
        min(max(remainingPercent, 0), 100)
    }

    var severity: QuotaSeverity {
        QuotaSeverity.from(remainingPercent: clampedPercent)
    }
}

struct QuotaGroup: Equatable, Sendable, Identifiable {
    let id: String
    let title: String?
    let fiveHour: QuotaWindow?
    let weekly: QuotaWindow?

    var isEmpty: Bool {
        fiveHour == nil && weekly == nil
    }

    var minRemainingPercent: Double? {
        [fiveHour?.clampedPercent, weekly?.clampedPercent].compactMap { $0 }.min()
    }

    var severity: QuotaSeverity {
        minRemainingPercent.map(QuotaSeverity.from(remainingPercent:)) ?? .normal
    }
}

struct BackendQuota: Equatable, Sendable {
    let groups: [QuotaGroup]
    let planType: String?

    var isEmpty: Bool {
        groups.allSatisfy(\.isEmpty)
    }

    var minRemainingPercent: Double? {
        groups.compactMap(\.minRemainingPercent).min()
    }
}

struct BackendStatus: Equatable, Sendable {
    let installed: Bool
    let loggedIn: Bool
    let inUse: Int
    let maxConcurrent: Int
    let home: String?
    let project: String?
    let quota: BackendQuota?

    var activeMinRemainingPercent: Double? {
        guard installed, loggedIn else { return nil }
        return quota?.minRemainingPercent
    }

    var quotaSeverity: QuotaSeverity {
        activeMinRemainingPercent.map(QuotaSeverity.from(remainingPercent:)) ?? .normal
    }
}

struct LowQuotaEntry: Equatable, Sendable, Identifiable {
    let provider: BackendProvider
    let remainingPercent: Double

    var id: String { provider.id }

    var severity: QuotaSeverity {
        QuotaSeverity.from(remainingPercent: remainingPercent)
    }
}

struct GatewayStatus: Equatable, Sendable {
    let port: Int
    let maxConcurrent: Int
    let claude: BackendStatus
    let codex: BackendStatus
    let agy: BackendStatus

    var providerStatuses: [(BackendProvider, BackendStatus)] {
        [(.claude, claude), (.codex, codex), (.agy, agy)]
    }

    var worstQuotaSeverity: QuotaSeverity {
        providerStatuses.map(\.1.quotaSeverity).max() ?? .normal
    }

    func lowQuotaEntries(threshold: Double = 10) -> [LowQuotaEntry] {
        providerStatuses.compactMap { provider, status in
            guard let pct = status.activeMinRemainingPercent, pct <= threshold else { return nil }
            return LowQuotaEntry(provider: provider, remainingPercent: pct)
        }
    }

    static func parse(from data: Data) throws -> GatewayStatus {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: [], debugDescription: "Root /status payload is not a JSON object")
            )
        }
        let port = intValue(root["port"]) ?? GatewayConfig.defaultPort
        let maxConcurrent = intValue(root["max_concurrent"]) ?? GatewayConfig.defaultMaxConcurrent
        let backends = root["backends"] as? [String: Any] ?? [:]

        let claude = parseBackend(backends["claude"] as? [String: Any], kind: .claude, defaultMax: maxConcurrent)
        let codex = parseBackend(backends["codex"] as? [String: Any], kind: .codex, defaultMax: maxConcurrent)
        let agy = parseBackend(backends["agy"] as? [String: Any], kind: .agy, defaultMax: maxConcurrent)

        return GatewayStatus(
            port: port,
            maxConcurrent: maxConcurrent,
            claude: claude,
            codex: codex,
            agy: agy
        )
    }

    private enum BackendKind {
        case claude
        case codex
        case agy
    }

    private static func parseBackend(
        _ dict: [String: Any]?,
        kind: BackendKind,
        defaultMax: Int
    ) -> BackendStatus {
        guard let dict else {
            return BackendStatus(
                installed: false,
                loggedIn: false,
                inUse: 0,
                maxConcurrent: defaultMax,
                home: nil,
                project: nil,
                quota: nil
            )
        }

        let installed = boolValue(dict["installed"]) ?? false
        let loggedIn = boolValue(dict["logged_in"]) ?? false
        let inUse = intValue(dict["in_use"]) ?? 0
        let maxConcurrent = intValue(dict["max_concurrent"]) ?? defaultMax
        let home = dict["home"] as? String
        let project = dict["project"] as? String

        let quota: BackendQuota?
        if let rawQuota = dict["quota"] as? [String: Any] {
            switch kind {
            case .claude:
                quota = parseClaudeQuota(rawQuota)
            case .codex:
                quota = parseFlatQuota(rawQuota)
            case .agy:
                quota = parseAgyQuota(rawQuota)
            }
        } else {
            quota = nil
        }

        return BackendStatus(
            installed: installed,
            loggedIn: loggedIn,
            inUse: inUse,
            maxConcurrent: maxConcurrent,
            home: home,
            project: project,
            quota: quota?.isEmpty == true ? nil : quota
        )
    }

    /// Parses Claude's `unifiedWindows` shape (either directly `{"5h": {...}, "7d": {...}}`
    /// or wrapped in `{"unifiedWindows": {...}}`) as well as flat remaining-percent keys.
    private static func parseClaudeQuota(_ raw: [String: Any]) -> BackendQuota? {
        let windows = (raw["unifiedWindows"] as? [String: Any]) ?? raw

        let fiveHour = parseUnifiedWindow(
            firstDict(in: windows, keys: ["5h", "five_hour", "5_hour", "fiveHour", "primary"])
        ) ?? parseFlatWindow(raw, prefix: "five_hour")

        let weekly = parseUnifiedWindow(
            firstDict(in: windows, keys: ["7d", "weekly", "7_day", "seven_day", "sevenDay", "secondary"])
        ) ?? parseFlatWindow(raw, prefix: "weekly")

        let group = QuotaGroup(id: "default", title: nil, fiveHour: fiveHour, weekly: weekly)
        guard !group.isEmpty else { return nil }
        return BackendQuota(groups: [group], planType: raw["plan_type"] as? String)
    }

    private static func parseUnifiedWindow(_ win: [String: Any]?) -> QuotaWindow? {
        guard let win else { return nil }
        let remaining: Double?
        if let rem = doubleValue(win["remaining_percent"] ?? win["remainingPercent"]) {
            remaining = rem
        } else if let util = doubleValue(win["utilization"]) {
            // Claude reports utilization as a 0.0...1.0 ratio; guard against 0...100 values too.
            remaining = util <= 1.0 ? (1.0 - util) * 100.0 : (100.0 - util)
        } else if let used = doubleValue(win["used_percent"] ?? win["usedPercent"]) {
            remaining = 100.0 - used
        } else {
            remaining = nil
        }
        guard let remaining, remaining.isFinite else { return nil }
        let resets = formatResetTime(win["resetsAt"] ?? win["resets_at"] ?? win["resetAt"] ?? win["reset_at"])
        return QuotaWindow(remainingPercent: min(max(remaining, 0), 100), resetsAt: resets)
    }

    /// Parses Codex flat quota (`five_hour_remaining_percent`, `weekly_remaining_percent`, etc.).
    private static func parseFlatQuota(_ raw: [String: Any]) -> BackendQuota? {
        guard let group = parseFlatGroup(raw, id: "default", title: nil) else { return nil }
        return BackendQuota(groups: [group], planType: raw["plan_type"] as? String)
    }

    /// Parses Agy quota (`{"gemini": {...}, "claude_gpt": {...}}` or flat),
    /// preserving both `gemini` and `claude_gpt` groups when present.
    private static func parseAgyQuota(_ raw: [String: Any]) -> BackendQuota? {
        var groups: [QuotaGroup] = []
        if let gemini = raw["gemini"] as? [String: Any],
           let group = parseFlatGroup(gemini, id: "gemini", title: "Gemini") {
            groups.append(group)
        }
        if let claudeGpt = raw["claude_gpt"] as? [String: Any],
           let group = parseFlatGroup(claudeGpt, id: "claude_gpt", title: "Claude / GPT") {
            groups.append(group)
        }
        if groups.isEmpty, let flat = parseFlatGroup(raw, id: "default", title: nil) {
            groups.append(flat)
        }
        guard !groups.isEmpty else { return nil }
        return BackendQuota(groups: groups, planType: raw["plan_type"] as? String)
    }

    private static func parseFlatGroup(_ raw: [String: Any], id: String, title: String?) -> QuotaGroup? {
        let fiveHour = parseFlatWindow(raw, prefix: "five_hour")
        let weekly = parseFlatWindow(raw, prefix: "weekly")
        let group = QuotaGroup(id: id, title: title, fiveHour: fiveHour, weekly: weekly)
        return group.isEmpty ? nil : group
    }

    private static func parseFlatWindow(_ dict: [String: Any], prefix: String) -> QuotaWindow? {
        guard let rem = doubleValue(dict["\(prefix)_remaining_percent"]), rem.isFinite else {
            return nil
        }
        let resets = formatResetTime(dict["\(prefix)_resets_at"])
        return QuotaWindow(remainingPercent: min(max(rem, 0), 100), resetsAt: resets)
    }

    private static func firstDict(in dict: [String: Any], keys: [String]) -> [String: Any]? {
        for key in keys {
            if let found = dict[key] as? [String: Any] {
                return found
            }
        }
        return nil
    }

    private static func boolValue(_ value: Any?) -> Bool? {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.boolValue }
        return nil
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let i = value as? Int { return i }
        if let n = value as? NSNumber { return n.intValue }
        if let s = value as? String { return Int(s) }
        return nil
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber { return n.doubleValue }
        if let s = value as? String { return Double(s) }
        return nil
    }

    // Valid epoch seconds range: 2000-01-01 to 2200-01-01.
    private static let minValidEpochSeconds: Double = 946_684_800
    private static let maxValidEpochSeconds: Double = 7_258_118_400

    /// Formats Unix timestamps, ISO-8601 dates, or pre-formatted strings (from `agy usage`).
    static func formatResetTime(_ raw: Any?) -> String? {
        guard let raw, !(raw is NSNull) else { return nil }

        if let num = doubleValue(raw), num.isFinite, num > 0 {
            let seconds = num > 10_000_000_000 ? num / 1000.0 : num
            guard seconds.isFinite,
                  seconds >= minValidEpochSeconds,
                  seconds <= maxValidEpochSeconds else {
                return nil
            }
            return formatFutureDate(Date(timeIntervalSince1970: seconds))
        }

        if let str = raw as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }

            if let date = parseISO8601(trimmed) {
                return formatFutureDate(date)
            }
            return trimmed
        }
        return nil
    }

    private static func parseISO8601(_ string: String) -> Date? {
        let withFrac = ISO8601DateFormatter()
        withFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = withFrac.date(from: string) { return d }

        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: string)
    }

    private static func formatFutureDate(_ date: Date) -> String? {
        let delta = date.timeIntervalSinceNow
        guard delta.isFinite else { return nil }
        if delta <= 0 {
            return "now"
        }
        // Cap delta before Int conversion to prevent arithmetic traps on extreme dates.
        let maxMinutes: Double = 100 * 365 * 24 * 60
        let totalMinutes = Int(min(delta / 60.0, maxMinutes))
        let days = totalMinutes / (24 * 60)
        let hours = (totalMinutes % (24 * 60)) / 60
        let minutes = totalMinutes % 60

        if days > 0 {
            return "in \(days)d \(hours)h"
        } else if hours > 0 {
            return "in \(hours)h \(minutes)m"
        } else {
            return "in \(max(minutes, 1))m"
        }
    }
}

// MARK: - Gateway Configuration (LaunchAgent Plist)

struct GatewayConfig: Equatable, Sendable {
    var port: Int = defaultPort
    var maxConcurrent: Int = defaultMaxConcurrent
    var model: String = defaultModel
    var timeoutSecs: Int = defaultTimeoutSecs
    var llmpipeHome: String = ""
    var codexHome: String = ""
    var agyProject: String = ""
    var token: String = ""
    var runAtLoad: Bool = true
    var hasClaudeOAuthToken: Bool = false

    static let defaultPort = 42069
    static let defaultMaxConcurrent = 4
    static let maxConcurrentRange = 1...64
    static let defaultModel = "sonnet"
    static let defaultTimeoutSecs = 600
    static let defaultAgyProject = "llmpipe"

    var effectiveDataDir: String {
        let trimmed = llmpipeHome.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return "\(NSHomeDirectory())/.llmpipe"
        }
        return (trimmed as NSString).expandingTildeInPath
    }

    var effectiveCodexHome: String {
        let trimmed = codexHome.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return "\(effectiveDataDir)/codex"
        }
        return (trimmed as NSString).expandingTildeInPath
    }

    var baseURLString: String {
        "http://127.0.0.1:\(port)/v1"
    }

    var statusURL: URL? {
        URL(string: "http://127.0.0.1:\(port)/status")
    }
}

enum ConnectionState: Equatable, Sendable {
    case notInstalled
    case stopped
    case running(GatewayStatus)
    case unauthorized
}

enum BackendProvider: String, CaseIterable, Identifiable, Sendable {
    case claude
    case codex
    case agy

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .agy: return "Agy"
        }
    }
}

// MARK: - Low-Quota Alert State Machine

struct QuotaAlert: Equatable, Sendable {
    let id: String
    let title: String
    let body: String
    let severity: QuotaSeverity
}

/// Tracks per-window quota threshold crossings with hysteresis:
/// fires once when dropping to <= 20% (low) or <= 5% (critical), and
/// resets only after remaining rises above 25%.
struct QuotaAlertTracker: Sendable {
    private var levels: [String: QuotaSeverity] = [:]

    mutating func evaluate(status: GatewayStatus) -> [QuotaAlert] {
        var alerts: [QuotaAlert] = []
        for (provider, backend) in status.providerStatuses {
            guard backend.installed, backend.loggedIn, let quota = backend.quota else { continue }
            for group in quota.groups {
                let subject: String
                if let title = group.title, !title.isEmpty {
                    subject = "\(provider.displayName) \(title)"
                } else {
                    subject = provider.displayName
                }
                if let fiveHour = group.fiveHour {
                    let key = "\(provider.rawValue):\(group.id):5h"
                    if let alert = checkWindow(key: key, subject: subject, windowLabel: "5h", percent: fiveHour.clampedPercent) {
                        alerts.append(alert)
                    }
                }
                if let weekly = group.weekly {
                    let key = "\(provider.rawValue):\(group.id):weekly"
                    if let alert = checkWindow(key: key, subject: subject, windowLabel: "weekly", percent: weekly.clampedPercent) {
                        alerts.append(alert)
                    }
                }
            }
        }
        return alerts
    }

    private mutating func checkWindow(
        key: String,
        subject: String,
        windowLabel: String,
        percent: Double
    ) -> QuotaAlert? {
        if percent > 25 {
            levels[key] = .normal
            return nil
        }

        let previous = levels[key] ?? .normal
        let rounded = Int(floor(percent))

        if percent <= 5 {
            guard previous < .critical else { return nil }
            levels[key] = .critical
            return QuotaAlert(
                id: "\(key):critical",
                title: "LLMPipe Quota Critical",
                body: "\(subject) \(windowLabel) quota critical (\(rounded)% remaining)",
                severity: .critical
            )
        }

        if percent <= 20 {
            guard previous < .low else { return nil }
            levels[key] = .low
            return QuotaAlert(
                id: "\(key):low",
                title: "LLMPipe Quota Low",
                body: "\(subject) \(windowLabel) quota low (\(rounded)% remaining)",
                severity: .low
            )
        }

        return nil
    }
}
