import Foundation

/// Any JSON value: settings rows carry strings, numbers, booleans or lists depending on their type.
enum JSONValue: Codable, Hashable {
    case string(String), number(Double), bool(Bool), list([JSONValue]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let l = try? c.decode([JSONValue].self) { self = .list(l) }
        else { self = .null }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n): try c.encode(n)
        case .bool(let b): try c.encode(b)
        case .list(let l): try c.encode(l)
        case .null: try c.encodeNil()
        }
    }

    var string: String? { if case .string(let s) = self { return s } else { return nil } }
    var number: Double? { if case .number(let n) = self { return n } else { return nil } }
    var bool: Bool? { if case .bool(let b) = self { return b } else { return nil } }
    var strings: [String] { if case .list(let l) = self { return l.compactMap(\.string) } else { return [] } }

    /// As a plain object for a request body.
    var plain: Any {
        switch self {
        case .string(let s): return s
        case .number(let n): return n == n.rounded() ? Int(n) as Any : n as Any
        case .bool(let b): return b
        case .list(let l): return l.map(\.plain)
        case .null: return NSNull()
        }
    }
}

/// One row of the agent's settings schema (`GET /api/parley/settings/schema`). The agent decides which rows exist;
/// a fork that adds a row gets it shown here without any change to the app.
struct SettingDef: Codable, Identifiable, Hashable {
    struct Option: Codable, Hashable {
        let value: JSONValue
        let label: String?
        let description: String?
        let group: String?
    }
    let id: String
    let label: String?
    let description: String?
    let category: String?
    let group: String?
    /// enum | slider | toggle | text | string-list
    let type: String
    var value: JSONValue
    let options: [Option]?
    let min: Double?
    let max: Double?
    let step: Double?
    let placeholder: String?
    let advanced: Bool?
    let readonly: Bool?

    var title: String { label ?? id.replacingOccurrences(of: "_", with: " ").capitalized }
}

/// A scheduled job (`GET /api/parley/jobs`).
struct Job: Codable, Identifiable, Hashable {
    struct Run: Codable, Hashable {
        let status: String?
        let startedAt: String?
        let finishedAt: String?
        let durationMs: Double?
        let error: String?
        enum CodingKeys: String, CodingKey { case status, error; case startedAt = "started_at", finishedAt = "finished_at", durationMs = "duration_ms" }
    }
    let id: String
    let name: String
    let schedule: String?
    let enabled: Bool?
    /// scheduled | paused | completed | error
    let state: String?
    let nextRunAt: String?
    let lastRunAt: String?
    let lastStatus: String?
    let lastError: String?
    let prompt: String?
    let deliver: String?
    let model: String?
    let skills: [String]?
    let lastRun: Run?

    enum CodingKeys: String, CodingKey {
        case id, name, schedule, enabled, state, prompt, deliver, model, skills
        case nextRunAt = "next_run_at", lastRunAt = "last_run_at", lastStatus = "last_status", lastError = "last_error", lastRun = "last_run"
    }

    var isPaused: Bool { enabled == false || state == "paused" }
    var hasError: Bool { state == "error" || (lastStatus != nil && lastStatus != "ok") || !(lastError ?? "").isEmpty || lastRun?.status == "failed" }
    var isRunning: Bool { lastRun?.status == "running" || lastRun?.status == "queued" }
    var nextRun: Date? { nextRunAt.flatMap(ChatSummary.parseDate) }
    var lastRunDate: Date? { lastRunAt.flatMap(ChatSummary.parseDate) }
}

struct JobList: Codable {
    let data: [Job]
    var options: JobOptions? = nil
    var defaultModel: String? = nil
    enum CodingKeys: String, CodingKey { case data, options; case defaultModel = "default_model" }
}

enum Schedule {
    /// A cron expression in plain words where it is a common shape; otherwise the expression itself.
    static func describe(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return "No schedule" }
        // hermes' own shorthand: "every 30m", "every 2h".
        if let m = raw.lowercased().wholeMatch(of: #/every\s+(\d+)\s*([mhd])/#), let n = Int(m.1) {
            let unit = m.2 == "m" ? "minute" : m.2 == "h" ? "hour" : "day"
            return n == 1 ? "Every \(unit)" : "Every \(n) \(unit)s"
        }
        let f = raw.split(separator: " ").map(String.init)
        guard f.count == 5 else { return raw }
        let (minute, hour, day, month, weekday) = (f[0], f[1], f[2], f[3], f[4])
        func time(_ h: String, _ m: String) -> String? {
            guard let hh = Int(h), let mm = Int(m), (0..<24).contains(hh), (0..<60).contains(mm) else { return nil }
            return String(format: "%02d:%02d", hh, mm)
        }
        let everyDay = day == "*" && month == "*"
        if everyDay, weekday == "*" {
            if hour == "*", minute.hasPrefix("*/"), let n = Int(minute.dropFirst(2)) { return n == 1 ? "Every minute" : "Every \(n) minutes" }
            if hour == "*", let m = Int(minute) { return m == 0 ? "Every hour" : "Every hour at :\(String(format: "%02d", m))" }
            if hour.hasPrefix("*/"), let n = Int(hour.dropFirst(2)), Int(minute) != nil { return n == 1 ? "Every hour" : "Every \(n) hours" }
            let times = hour.split(separator: ",").compactMap { time(String($0), minute) }
            if !times.isEmpty, times.count == hour.split(separator: ",").count {
                return times.count == 1 ? "Daily at \(times[0])" : "Daily at " + times.dropLast().joined(separator: ", ") + " and " + times.last!
            }
        }
        if everyDay, let t = time(hour, minute) {
            if weekday == "1-5" { return "Weekdays at \(t)" }
            if weekday == "0,6" || weekday == "6,0" { return "Weekends at \(t)" }
            let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
            let days = weekday.split(separator: ",").compactMap { Int($0) }.filter { (0...7).contains($0) }.map { names[$0] }
            if !days.isEmpty, days.count == weekday.split(separator: ",").count { return days.joined(separator: ", ") + " at \(t)" }
        }
        return raw
    }

    /// Jobs grouped the way a day reads: what ran lately, what is still to come today, tomorrow, later; paused last.
    static func group(_ jobs: [Job], now: Date, calendar: Calendar = .current) -> [(title: String, jobs: [Job])] {
        let endOfToday = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now))!
        let endOfTomorrow = calendar.date(byAdding: .day, value: 1, to: endOfToday)!
        var recent: [Job] = [], today: [Job] = [], tomorrow: [Job] = [], later: [Job] = [], paused: [Job] = []
        for job in jobs {
            if let last = job.lastRunDate, now.timeIntervalSince(last) < 24 * 3600 { recent.append(job) }
            if job.isPaused { paused.append(job); continue }
            guard let next = job.nextRun else { later.append(job); continue }
            if next < endOfToday { today.append(job) } else if next < endOfTomorrow { tomorrow.append(job) } else { later.append(job) }
        }
        let byNext: (Job, Job) -> Bool = { ($0.nextRun ?? .distantFuture) < ($1.nextRun ?? .distantFuture) }
        return [
            ("Ran recently", recent.sorted { ($0.lastRunDate ?? .distantPast) > ($1.lastRunDate ?? .distantPast) }),
            ("Later today", today.sorted(by: byNext)), ("Tomorrow", tomorrow.sorted(by: byNext)),
            ("Later", later.sorted(by: byNext)), ("Paused", paused.sorted { $0.name < $1.name }),
        ].filter { !$0.1.isEmpty }.map { (title: $0.0, jobs: $0.1) }
    }
}

/// Token and cost usage (`GET /api/parley/usage?days=N`).
struct UsageReport: Codable, Hashable {
    struct Bucket: Codable, Hashable, Identifiable {
        let day: String
        let inputTokens: Double
        let outputTokens: Double
        let cacheReadTokens: Double
        let estimatedCost: Double
        let actualCost: Double
        let sessions: Double
        var id: String { day }
        enum CodingKeys: String, CodingKey {
            case day, sessions
            case inputTokens = "input_tokens", outputTokens = "output_tokens", cacheReadTokens = "cache_read_tokens"
            case estimatedCost = "estimated_cost", actualCost = "actual_cost"
        }
        var date: Date? {
            let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd"; f.timeZone = .current
            return f.date(from: day)
        }
    }
    struct Model: Codable, Hashable, Identifiable {
        let model: String
        let provider: String
        let inputTokens: Double
        let outputTokens: Double
        let cacheReadTokens: Double
        let estimatedCost: Double
        let sessions: Double
        var id: String { provider + "/" + model }
        enum CodingKeys: String, CodingKey {
            case model, provider, sessions
            case inputTokens = "input_tokens", outputTokens = "output_tokens", cacheReadTokens = "cache_read_tokens", estimatedCost = "estimated_cost"
        }
        var processed: Double { inputTokens + outputTokens }
    }
    struct Totals: Codable, Hashable {
        let inputTokens: Double
        let outputTokens: Double
        let cacheReadTokens: Double
        let estimatedCost: Double
        let actualCost: Double
        let sessions: Double
        let apiCalls: Double
        enum CodingKeys: String, CodingKey {
            case sessions
            case inputTokens = "input_tokens", outputTokens = "output_tokens", cacheReadTokens = "cache_read_tokens"
            case estimatedCost = "estimated_cost", actualCost = "actual_cost", apiCalls = "api_calls"
        }
        /// Tokens the model actually processed fresh (not read back from its cache).
        var processed: Double { inputTokens + outputTokens }
        /// Share of all input that came from the cache.
        var cacheHitRate: Double { let all = inputTokens + cacheReadTokens; return all > 0 ? cacheReadTokens / all : 0 }
    }
    let periodDays: Int
    let daily: [Bucket]
    let byModel: [Model]
    let totals: Totals
    enum CodingKeys: String, CodingKey { case daily, totals; case periodDays = "period_days", byModel = "by_model" }
}

struct Skill: Codable, Identifiable, Hashable {
    let name: String
    let description: String
    let category: String
    let enabled: Bool
    /// bundled | hub | external | user …; only the user's own skills are editable.
    let source: String?
    let editable: Bool?
    var id: String { name }

    /// A short tag for where the skill comes from (as the web app shows it); nil for the user's own.
    var sourceLabel: String? {
        switch source {
        case "bundled", "builtin": return "Built in"
        case "hub": return "Hub"
        case "external": return "External"
        default: return nil
        }
    }
}

/// One of the agent's own text files: a memory file (MEMORY.md, USER.md) or a skill's SKILL.md.
struct AgentFile: Codable, Hashable {
    let id: String?
    let kind: String?
    let name: String?
    let label: String?
    let description: String?
    let exists: Bool?
    let editable: Bool?
    let readOnlyReason: String?
    let source: String?
    let path: String?
    let size: Double?
    let modifiedAt: Double?
    let charCount: Int?
    let charLimit: Int?
    /// Present when the file itself was fetched (not in the list).
    let content: String?
    let hash: String?

    enum CodingKeys: String, CodingKey {
        case id, kind, name, label, description, exists, editable, source, path, size, content, hash
        case readOnlyReason = "read_only_reason", modifiedAt = "modified_at", charCount = "char_count", charLimit = "char_limit"
    }

    var title: String { label ?? name ?? id ?? "File" }
    var modified: Date? { modifiedAt.map { Date(timeIntervalSince1970: $0) } }

    /// hermes counts a memory file against its budget entry by entry, joined by "\n§\n", padding dropped.
    static func memoryChars(_ text: String) -> Int {
        text.components(separatedBy: "\n§\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }.joined(separator: "\n§\n").count
    }
}

/// An integration the agent can add (`GET /api/parley/health/catalog`).
struct CatalogEntry: Codable, Identifiable, Hashable {
    struct Field: Codable, Hashable { let id: String; let label: String; let secret: Bool?; let required: Bool? }
    let provider: String
    let name: String
    let kind: String
    let description: String?
    /// oauth | api-key | none
    let setup: String?
    let fields: [Field]?
    let installed: Bool?
    let docsURL: String?
    var id: String { provider }

    enum CodingKeys: String, CodingKey {
        case provider, name, kind, description, setup, fields, installed
        case docsURL = "docs_url"
    }
}

/// One run of a scheduled job (`GET /api/parley/jobs/{id}/runs`).
struct JobRun: Codable, Identifiable, Hashable {
    let id: String
    let status: String?
    let source: String?
    let note: String?
    let model: String?
    let startedAt: String?
    let durationMs: Double?
    let error: String?

    enum CodingKeys: String, CodingKey {
        case id, status, source, note, model, error
        case startedAt = "started_at", durationMs = "duration_ms"
    }

    var started: Date? { startedAt.flatMap(ChatSummary.parseDate) }
}

/// The choices a job's deliver/model pickers offer, from the jobs list.
struct JobOptions: Codable, Hashable {
    struct Option: Codable, Hashable { let value: String; let label: String; let group: String? }
    let deliver: [Option]?
    let model: [Option]?
}

/// One integration or system check (`GET /api/parley/health`).
struct HealthItem: Codable, Identifiable, Hashable {
    struct Action: Codable, Hashable {
        let id: String
        let label: String
        /// oauth (sign in with the provider in the browser) | confirm (ask first) | anything else: just run it
        let flow: String?
        let danger: Bool?
        let message: String?
    }
    struct Integration: Codable, Hashable {
        let kind: String?
        let provider: String?
        let connected: Bool?
        var account: String? = nil
        var description: String? = nil
        var docsURL: String? = nil
        var setupMarkdown: String? = nil
        var actions: [Action]? = nil

        enum CodingKeys: String, CodingKey {
            case kind, provider, connected, account, description, actions
            case docsURL = "docs_url", setupMarkdown = "setup_markdown"
        }
    }
    struct Counts: Codable, Hashable { let fail: Int?; let warn: Int?; let ok: Int? }
    let id: String
    let name: String
    /// OK | WARN | FAIL | CRASHED | UNKNOWN
    let worst: String?
    let report: String?
    let integration: Integration?
    var lastRunAt: String? = nil
    var canRun: Bool? = nil
    var counts: Counts? = nil

    enum CodingKeys: String, CodingKey {
        case id, name, worst, report, integration, counts
        case lastRunAt = "last_run_at", canRun = "can_run"
    }

    /// One report line, classified by its leading status word.
    struct Line: Hashable { let status: String?; let text: String }
    var lines: [Line] {
        (report ?? "").split(separator: "\n", omittingEmptySubsequences: true).map { raw in
            let line = String(raw)
            for status in ["OK", "WARN", "FAIL"] where line.hasPrefix(status + " ") {
                return Line(status: status, text: line.dropFirst(status.count).trimmingCharacters(in: .whitespaces))
            }
            return Line(status: nil, text: line)
        }
    }

    /// One line of a health report: "OK   backup_growth — local repo 8.57 GB, +46 MB since the previous run".
    struct Check: Hashable { let status: String; let name: String; let detail: String }

    /// The report's checks whose name starts with `prefix`, in order.
    func checks(prefix: String) -> [Check] {
        (report ?? "").split(separator: "\n").compactMap { line in
            let words = line.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
            guard words.count == 2, ["OK", "WARN", "FAIL"].contains(String(words[0])) else { return nil }
            let rest = words[1].trimmingCharacters(in: .whitespaces)
            guard rest.hasPrefix(prefix), let dash = rest.range(of: " — ") else { return nil }
            return Check(status: String(words[0]), name: String(rest[..<dash.lowerBound]), detail: String(rest[dash.upperBound...]))
        }
    }
}

/// What the Parley data folder holds (`GET /api/parley/storage`).
struct StorageReport: Codable, Hashable {
    struct Category: Codable, Hashable { let bytes: Double; let files: Double?; let oldest: Double?; let items: Double? }
    struct Disk: Codable, Hashable { let free: Double?; let size: Double? }
    struct Policy: Codable, Hashable { var captureAudioTtlDays: Double; var uploadsTtlDays: Double; var maxTotalMb: Double; var autoSweep: Bool }
    struct Sweep: Codable, Hashable { let ranAt: Double?; let bytesFreed: Double?; let errors: [String]? }
    struct Due: Codable, Hashable { let captures: Double?; let uploads: Double?; let bytes: Double? }
    let categories: [String: Category]
    let totalBytes: Double
    let disk: Disk?
    var policy: Policy?
    let lastSweep: Sweep?
    let due: Due?
}

enum Format {
    /// 55,307,936 → "55.3M"; 9,812 → "9.8k".
    static func compact(_ n: Double) -> String {
        if n >= 1_000_000_000 { return String(format: "%.1fB", n / 1_000_000_000) }
        if n >= 1_000_000 { return String(format: "%.1fM", n / 1_000_000) }
        if n >= 10_000 { return String(format: "%.0fk", n / 1_000) }
        if n >= 1_000 { return String(format: "%.1fk", n / 1_000) }
        return String(Int(n))
    }

    /// 2362 s → "39 min"; 5400 s → "1 h 30 min"; 40 s → "40 s".
    static func duration(_ seconds: Double) -> String {
        let s = Int(seconds.rounded())
        if s < 60 { return "\(s) s" }
        let minutes = s / 60
        return minutes < 60 ? "\(minutes) min" : "\(minutes / 60) h" + (minutes % 60 == 0 ? "" : " \(minutes % 60) min")
    }

    static func bytes(_ n: Double) -> String { ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file) }
}

/// Things with a date, cut into Today / Yesterday / This week / Last week / Older in the order given: the same
/// cuts as the chat list.
enum DateBuckets {
    static func group<T>(_ items: [T], by date: (T) -> Date?, now: Date = Date(), calendar: Calendar = .current) -> [(title: String, items: [T])] {
        let startOfToday = calendar.startOfDay(for: now)
        var buckets: [(title: String, items: [T])] = ["Today", "Yesterday", "This week", "Last week", "Older"].map { ($0, []) }
        for item in items {
            let days = date(item).map { calendar.dateComponents([.day], from: calendar.startOfDay(for: $0), to: startOfToday).day ?? 0 } ?? Int.max
            buckets[days <= 0 ? 0 : days == 1 ? 1 : days <= 7 ? 2 : days <= 14 ? 3 : 4].items.append(item)
        }
        return buckets.filter { !$0.items.isEmpty }
    }
}

/// A connect / install / remove action in progress (`/api/parley/health/flows/{id}`).
struct HealthFlow: Codable, Hashable {
    let flowID: String?
    let kind: String?
    /// starting | waiting | done | error | cancelled
    let status: String
    let authorizationURL: String?
    let error: String?
    let message: String?
    let item: HealthItem?

    enum CodingKeys: String, CodingKey {
        case kind, status, error, message, item
        case flowID = "flow_id", authorizationURL = "authorization_url"
    }

    var settled: Bool { ["done", "error", "cancelled"].contains(status) }
}
