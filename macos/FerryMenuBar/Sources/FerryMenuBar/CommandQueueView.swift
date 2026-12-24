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
        VStack(alignment: .leading, spacing: 8) {
            Text("Command queue").font(.headline)
            if let error {
                Text(error).foregroundStyle(.red).textSelection(.enabled)
            }
            if let report {
                if !report.online {
                    Text(report.error ?? "The box is offline.").textSelection(.enabled)
                } else if let queue = report.queue {
                    live(queue)
                } else {
                    Text("The queue service does not run on the box. Click Sync now.")
                }
            } else if error == nil {
                Text("Reading the queue...").foregroundStyle(.secondary)
            }
        }
        // SwiftUI cancels the task when the view goes away: another box, or a closed window.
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
        if queue.mode != "on" {
            Text("Watch only: each command runs. The groups show what a queue would do.")
                .foregroundStyle(.secondary)
        }
        ForEach(queue.unmanaged ?? [], id: \.self) { harness in
            Text(harness == "codex"
                ? "The commands of a Codex session do not go through the queue. Open /hooks in Codex on the box and trust the Ferry hook."
                : "The commands of a \(harness) session do not go through the queue. Start the session again.")
        }
        if queue.overloaded {
            Text("The box is overloaded.").bold()
        }
        if let pressure = queue.cpuPressure {
            bar("CPU pressure", value: pressure / 100, text: (pressure / 100).formatted(.percent.precision(.fractionLength(0))))
                .help("The part of the last 10 seconds in which a process waited for a CPU")
        }
        if queue.memory.totalKiB > 0 {
            let used = queue.memory.totalKiB - queue.memory.availableKiB
            bar("Memory", value: used / queue.memory.totalKiB, text: "\(Self.size(used)) of \(Self.size(queue.memory.totalKiB))")
        }
        if queue.commands.isEmpty {
            Text("No agent runs a command.").foregroundStyle(.secondary)
        }
        ForEach(Self.groups(queue.commands), id: \.title) { group in
            Text("\(group.title) (\(group.commands.count))").bold()
            Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 4) {
                ForEach(Array(group.commands.enumerated()), id: \.offset) { _, command in
                    row(command, queue)
                }
            }
        }
    }

    private func bar(_ title: String, value: Double, text: String) -> some View {
        ProgressView(value: min(max(value, 0), 1)) {
            Text(title)
        } currentValueLabel: {
            Text(text)
        }
        .frame(maxWidth: 360)
    }

    private func row(_ command: QueueReport.Command, _ queue: QueueReport.Queue) -> some View {
        GridRow {
            Text(command.label).font(.body.monospaced())
            Text(command.harness)
            Text(command.project.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "")
                .help(command.project ?? "")
            Text(command.state == "waiting" ? "" : Self.age(command, updatedAt: queue.updatedAt))
            Text(command.state == "waiting" ? "" : Self.size(command.memoryKiB))
            Text(command.state == "waiting" ? "" : "\(command.cores.formatted(.number.precision(.fractionLength(0...1)))) CPUs")
            Text(Self.note(command, mode: queue.mode)).foregroundStyle(.secondary)
        }
        .lineLimit(1)
    }

    /// The groups in a fixed order, without the empty ones. An unknown state gets its own group at the end.
    private static func groups(_ commands: [QueueReport.Command]) -> [(title: String, commands: [QueueReport.Command])] {
        let titles = [("running", "Running"), ("would-slow", "Would slow down"), ("would-pause", "Would pause"), ("waiting", "Waiting"), ("would-wait", "Would wait")]
        let known = Set(titles.map(\.0))
        let other = Set(commands.map(\.state)).subtracting(known).sorted().map { ($0, $0) }
        return (titles + other).compactMap { state, title in
            let members = commands.filter { $0.state == state }
            return members.isEmpty ? nil : (title: title, commands: members)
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
