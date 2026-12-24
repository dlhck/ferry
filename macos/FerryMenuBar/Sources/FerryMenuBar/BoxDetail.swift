import SwiftUI

/// The selected box: a header with the tabs, and the selected tab in the rest of the space.
struct BoxDetail: View {
    @ObservedObject var model: StatusModel
    let section: BoxSection
    @Binding var tab: BoxTab

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                StateDot(box: section.box)
                Text(section.name).font(.title2.bold())
                Text(section.box?.host ?? section.box.stateTitle)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .truncationMode(.middle)
                Spacer()
                Picker("Part", selection: $tab) {
                    ForEach(BoxTab.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
            }
            .lineLimit(1)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            if model.syncNeeded.contains(section.name) {
                HStack {
                    Label("Settings changed, sync to apply.", systemImage: "exclamationmark.triangle")
                    Spacer()
                    Button(model.syncing ? "Syncing..." : "Sync \(section.name)") { model.sync(box: section.name) }
                        .disabled(model.syncing)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .background(.yellow.opacity(0.15))
            }
            Divider()
            Group {
                switch tab {
                case .overview: BoxOverview(model: model, section: section)
                case .commands: commands
                case .settings: BoxSettings(model: model, name: section.name)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private var commands: some View {
        if let box = model.config?.boxes.first(where: { $0.name == section.name }) {
            if box.commandQueue != nil {
                CommandQueueView(box: box.name)
            } else {
                ContentUnavailableView {
                    Label("The command queue is off", systemImage: "list.bullet.rectangle")
                } description: {
                    Text("Turn it on to see the commands of the agents on this box.")
                } actions: {
                    Button("Show settings") { tab = .settings }
                }
            }
        } else {
            NoSettings(model: model)
        }
    }
}

/// The view in place of the settings of a box while the app has no settings for it.
struct NoSettings: View {
    @ObservedObject var model: StatusModel

    var body: some View {
        if let error = model.configLoadError {
            ContentUnavailableView {
                Label("Cannot read the settings", systemImage: "gearshape")
            } description: {
                Text(error).textSelection(.enabled)
            }
        } else if model.config == nil {
            ProgressView("Reading the settings...")
        } else {
            ContentUnavailableView("The Ferry config does not have this box", systemImage: "gearshape")
        }
    }
}

/// The resources of a box, the items that need action, its ports, and its MCP gateway.
private struct BoxOverview: View {
    @ObservedObject var model: StatusModel
    let section: BoxSection

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                tiles
                HStack(alignment: .top, spacing: 20) {
                    issues
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if section.tunnel != nil || section.box?.mcpGateway?.servers.isEmpty == false {
                        VStack(alignment: .leading, spacing: 16) {
                            if let tunnel = section.tunnel { ports(tunnel) }
                            if let gateway = section.box?.mcpGateway, !gateway.servers.isEmpty { servers(gateway) }
                        }
                        .frame(width: 210, alignment: .leading)
                    }
                }
            }
            .padding(16)
        }
    }

    @ViewBuilder
    private var tiles: some View {
        if let box = section.box, box.online {
            HStack(spacing: 10) {
                if let disk = box.resources?.disk {
                    Tile(title: "Free disk", value: Self.gib(disk.freeKiB), note: "of \(Self.gib(disk.totalKiB))", used: Self.used(disk.freeKiB, of: disk.totalKiB))
                }
                if let memory = box.resources?.memory {
                    Tile(title: "Free memory", value: Self.gib(memory.availableKiB), note: "of \(Self.gib(memory.totalKiB))", used: Self.used(memory.availableKiB, of: memory.totalKiB))
                }
                if let queue = box.commandQueue {
                    Tile(title: "Commands", value: "\(queue.running) running", note: "\(queue.waiting) \(queue.mode == "on" ? "waiting" : "would wait")")
                        .help("The counts of the last check")
                }
                if let gateway = box.mcpGateway {
                    Tile(title: "MCP gateway", value: gateway.title, note: gateway.reason ?? "")
                        .help(gateway.reason ?? "")
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var issues: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Needs action").font(.headline)
            if let box = section.box {
                if let error = box.error {
                    Text(error).textSelection(.enabled)
                }
                if box.online && box.issues.isEmpty {
                    Label("Nothing needs action.", systemImage: "checkmark.circle").foregroundStyle(.secondary)
                }
                ForEach(Array(box.issues.enumerated()), id: \.offset) { index, issue in
                    if index > 0 { Divider() }
                    item(issue)
                }
            } else {
                Text("The status file does not have this box.").foregroundStyle(.secondary)
            }
        }
    }

    /// Run runs the fix command in Terminal, as a click on the item in the menu does.
    private func item(_ issue: BriefIssue) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(issue.title).fontWeight(.medium)
                Text(issue.message).font(.callout).foregroundStyle(.secondary)
                if let command = issue.command {
                    Text(command).font(.callout.monospaced())
                }
            }
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let command = issue.command {
                Button("Run") { model.openInTerminal(command) }
                    .help("Run in Terminal")
            }
            Button("Copy", systemImage: "doc.on.doc") { model.copy(issue.command ?? issue.message) }
                .labelStyle(.iconOnly)
                .help(issue.command == nil ? "Copy the message" : "Copy the command")
        }
        .controlSize(.small)
    }

    @ViewBuilder
    private func ports(_ tunnel: TunnelFile) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Ports").font(.headline)
            if !tunnel.connected {
                Text("Tunnel disconnected").foregroundStyle(.red)
            } else if tunnel.forwards.isEmpty {
                Text("No ports. Run ferry expose on the box.").foregroundStyle(.secondary)
            } else {
                ForEach(Array(tunnel.forwards.enumerated()), id: \.offset) { _, forward in
                    Button(forward.title) { model.openPort(forward.localPort) }
                        .buttonStyle(.link)
                        .help("Open in the browser")
                }
            }
        }
    }

    private func servers(_ gateway: GatewayStatus) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("MCP servers").font(.headline)
            ForEach(Array(gateway.servers.enumerated()), id: \.offset) { _, server in
                LabeledContent(server.name, value: server.title)
            }
            .textSelection(.enabled)
        }
    }

    private static func gib(_ kib: Double) -> String {
        "\((kib / 1_048_576).formatted(.number.precision(.fractionLength(0...1)))) GiB"
    }

    private static func used(_ freeKiB: Double, of totalKiB: Double) -> Double? {
        totalKiB > 0 ? 1 - freeKiB / totalKiB : nil
    }
}

/// One value with a title, a note, and a bar when the value has a used part.
struct Tile: View {
    let title: String
    let value: String
    let note: String
    /// From 0 to 1.
    var used: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(value).font(.title3.weight(.semibold)).monospacedDigit().layoutPriority(1)
                Text(note).font(.caption).foregroundStyle(.secondary)
            }
            if let used {
                ProgressView(value: min(max(used, 0), 1))
                    .tint(used > 0.9 ? .red : used > 0.75 ? .orange : .accentColor)
                    .accessibilityLabel("Used")
            }
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(10)
        .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 8))
    }
}
