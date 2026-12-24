import SwiftUI

/// The command queue of a box in status.json.
struct QueueSummary: Decodable, Sendable {
    /// `watch` or `on`.
    let mode: String
    /// All commands that run. In the `watch` mode, this includes the commands that would wait.
    let running: Int
    let waiting: Int
    let longestWaitSeconds: Int

    /// `3 running · 2 waiting (longest 1m 40s)`, with `would wait` in the `watch` mode, or nil when no command runs or waits.
    var title: String? {
        guard running > 0 || waiting > 0 else { return nil }
        let wait = waiting > 0 ? " · \(waiting) \(mode == "on" ? "waiting" : "would wait") (longest \(duration(longestWaitSeconds)))" : ""
        return "\(running) running\(wait)"
    }
}

/// The part of the `ferry ps --json` result that the app uses.
struct QueueReport: Decodable, Sendable {
    struct Box: Decodable, Sendable {
        let online: Bool
        /// Why the box is offline.
        let error: String?
        /// Nil when the queue service does not run on the box.
        let queue: Queue?
    }

    struct Queue: Decodable, Sendable {
        struct Memory: Decodable, Sendable {
            let totalKiB: Double
            let availableKiB: Double
        }

        /// `watch` or `on`.
        let mode: String
        /// The time on the box.
        let updatedAt: String
        /// The percent of the last 10 seconds in which a process waited for a CPU. Nil when the kernel does not report it.
        let cpuPressure: Double?
        let memory: Memory
        let overloaded: Bool
        let commands: [Command]
        /// The harnesses whose commands do not go through the queue. Nil for an older Ferry.
        let unmanaged: [String]?
    }

    /// A shell command of an agent. It has a short name and no arguments.
    struct Command: Decodable, Sendable {
        let harness: String
        let project: String?
        let label: String
        /// The time on the box.
        let startedAt: String
        let memoryKiB: Double
        let cores: Double
        /// `running`, `waiting`, `would-wait`, `would-slow`, or `would-pause`. The app shows another state as it is.
        let state: String
        /// `cpu` or `memory`.
        let reason: String?
        let waitSeconds: Int
    }

    let boxes: [Box]
}

/// `40s`, `1m 40s`, or `2h 5m`.
func duration(_ seconds: Int) -> String {
    let seconds = max(0, seconds)
    if seconds < 60 { return "\(seconds)s" }
    if seconds < 3600 { return "\(seconds / 60)m \(seconds % 60)s" }
    return "\(seconds / 3600)h \(seconds % 3600 / 60)m"
}

/// The live command queue of one box. It reads the box only while the view is on the screen, because each read is an SSH command.
struct CommandQueueView: View {
    let box: String
    @State private var report: QueueReport.Box?
    /// The error of the last read. The last values stay.
    @State private var error: String?

    private static let pause = Duration.seconds(5)

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let error {
                Text(error).foregroundStyle(.red).textSelection(.enabled).padding(16)
            }
            if let report {
                if !report.online {
                    ContentUnavailableView {
                        Label("The box is offline", systemImage: "bolt.horizontal.circle")
                    } description: {
                        Text(report.error ?? "").textSelection(.enabled)
                    }
                } else if let queue = report.queue {
                    live(queue)
                } else {
                    ContentUnavailableView("The queue service does not run on the box", systemImage: "list.bullet.rectangle", description: Text("Click Sync now."))
                }
            } else if error == nil {
                ProgressView("Reading the queue...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        // SwiftUI cancels the task when the view goes away: another box, another tab, or a closed window.
        .task(id: box) {
            while !Task.isCancelled {
                let outcome = await StatusModel.readQueue(box: box)
                if Task.isCancelled { return }
                switch outcome {
                case let .success(report):
                    self.report = report
                    error = nil
                case let .failure(failure):
                    error = failure.message
                }
                try? await Task.sleep(for: Self.pause)
            }
        }
    }

    @ViewBuilder
    private func live(_ queue: QueueReport.Queue) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                if let pressure = queue.cpuPressure {
                    Tile(title: "CPU pressure", value: (pressure / 100).formatted(.percent.precision(.fractionLength(0))), note: "", used: pressure / 100)
                        .help("The part of the last 10 seconds in which a process waited for a CPU")
                }
                if queue.memory.totalKiB > 0 {
                    let used = queue.memory.totalKiB - queue.memory.availableKiB
                    Tile(title: "Used memory", value: Self.size(used), note: "of \(Self.size(queue.memory.totalKiB))", used: used / queue.memory.totalKiB)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            if queue.overloaded {
                Label("The box is overloaded.", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
            }
            ForEach(queue.unmanaged ?? [], id: \.self) { harness in
                Text(harness == "codex"
                    ? "The commands of a Codex session do not go through the queue. Open /hooks in Codex on the box and trust the Ferry hook."
                    : "The commands of a \(harness) session do not go through the queue. Start the session again.")
            }
            if queue.mode != "on" {
                Text("Watch only: each command runs. The groups show what a queue would do.")
                    .foregroundStyle(.secondary)
            }
        }
        .font(.callout)
        .padding(16)
        if queue.commands.isEmpty {
            ContentUnavailableView("No agent runs a command", systemImage: "terminal")
        } else {
            table(queue)
        }
    }

    /// The commands in their groups. The table fills the rest of the window.
    private func table(_ queue: QueueReport.Queue) -> some View {
        Table(of: Row.self) {
            TableColumn("Command") { row in
                Text(row.command.label).font(.body.monospaced()).help(row.command.label)
            }
            .width(min: 120, ideal: 200)
            TableColumn("Agent") { row in Text(row.command.harness) }
                .width(min: 50, ideal: 60)
            TableColumn("Project") { row in
                Text(row.command.project.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "")
                    .help(row.command.project ?? "")
            }
            .width(min: 80, ideal: 120)
            TableColumn("Time") { row in
                Text(row.waits ? "" : Self.age(row.command, updatedAt: queue.updatedAt)).monospacedDigit()
            }
            .width(min: 50, ideal: 65)
            TableColumn("Memory") { row in
                Text(row.waits ? "" : Self.size(row.command.memoryKiB)).monospacedDigit()
            }
            .width(min: 60, ideal: 70)
            TableColumn("CPUs") { row in
                Text(row.waits ? "" : row.command.cores.formatted(.number.precision(.fractionLength(0...1)))).monospacedDigit()
            }
            .width(min: 40, ideal: 45)
            TableColumn("Wait") { row in
                let note = Self.note(row.command, mode: queue.mode)
                Text(note).foregroundStyle(.secondary).help(note)
            }
            .width(min: 60, ideal: 160)
        } rows: {
            ForEach(Self.groups(queue.commands), id: \.title) { group in
                Section("\(group.title) (\(group.rows.count))") {
                    ForEach(group.rows) { row in TableRow(row) }
                }
            }
        }
    }

    /// A command has no id in the report, so its position is the id.
    private struct Row: Identifiable {
        let id: Int
        let command: QueueReport.Command

        /// A command that waits does not run, so it has no time, memory, or CPUs.
        var waits: Bool { command.state == "waiting" }
    }

    /// The groups in a fixed order, without the empty ones. An unknown state gets its own group at the end.
    private static func groups(_ commands: [QueueReport.Command]) -> [(title: String, rows: [Row])] {
        let titles = [("running", "Running"), ("would-slow", "Would slow down"), ("would-pause", "Would pause"), ("waiting", "Waiting"), ("would-wait", "Would wait")]
        let known = Set(titles.map(\.0))
        let other = Set(commands.map(\.state)).subtracting(known).sorted().map { ($0, $0) }
        let rows = commands.enumerated().map { Row(id: $0.offset, command: $0.element) }
        return (titles + other).compactMap { state, title in
            let members = rows.filter { $0.command.state == state }
            return members.isEmpty ? nil : (title: title, rows: members)
        }
    }

    /// The run time. Both times are from the clock of the box.
    private static func age(_ command: QueueReport.Command, updatedAt: String) -> String {
        guard let start = StatusModel.parseDate(command.startedAt), let now = StatusModel.parseDate(updatedAt) else { return "" }
        return duration(Int(now.timeIntervalSince(start)))
    }

    /// Why a command waits or would wait, or how long the queue held or would have held a command that runs.
    private static func note(_ command: QueueReport.Command, mode: String) -> String {
        if command.state == "waiting" || command.state == "would-wait" {
            let need = command.reason == "memory" ? "needs memory" : command.reason == "cpu" ? "needs CPU" : "waits"
            return "\(need), \(duration(command.waitSeconds)) so far"
        }
        return command.waitSeconds > 0 ? "\(mode == "on" ? "waited" : "would have waited") \(duration(command.waitSeconds))" : ""
    }

    /// `512 MiB` or `1.4 GiB`.
    private static func size(_ kib: Double) -> String {
        if kib < 1_048_576 { return "\((kib / 1024).formatted(.number.precision(.fractionLength(0)))) MiB" }
        return "\((kib / 1_048_576).formatted(.number.precision(.fractionLength(0...1)))) GiB"
    }
}
