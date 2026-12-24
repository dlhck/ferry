import SwiftUI

/// The settings in ~/.ferry/config.toml: the keys of one box, then the global keys.
/// Each change runs one `ferry config set|unset` command.
struct BoxSettings: View {
    @ObservedObject var model: StatusModel
    let name: String
    @State private var memoryDraft = ""
    @State private var projectDraft = ""

    var body: some View {
        if let config = model.config {
            Form {
                if let box = config.boxes.first(where: { $0.name == name }) {
                    settings(box, warnings: config.warnings ?? [])
                }
                Section("All boxes") {
                    if let error = model.configError, error.box == nil {
                        errorText(error.message)
                    }
                    // A change needs a sync of each box.
                    Toggle("Agent notifications", isOn: Binding(
                        get: { config.notifications.agents },
                        set: { model.changeConfig(configArguments(key: "notifications.agents", values: [String($0)], box: nil), box: nil) }
                    ))
                }
            }
            .formStyle(.grouped)
            .disabled(model.configBusy)
        } else {
            NoSettings(model: model)
        }
    }

    @ViewBuilder
    private func settings(_ box: ConfigReport.Box, warnings: [String]) -> some View {
        Section("Agents") {
            if let error = model.configError, error.box == box.name {
                errorText(error.message)
            }
            Picker(selection: Binding(
                get: { box.commandQueue ?? "off" },
                set: { change(configArguments(key: "command_queue", values: $0 == "off" ? nil : [$0], box: box.name), box) }
            )) {
                Text("Off").tag("off")
                Text("Watch only").tag("watch")
                Text("On").tag("on")
            } label: {
                Text("Command queue")
                Text("On holds a heavy agent command until the box has room, for 5 minutes at most. Watch only shows what the queue would do.")
            }
            LabeledContent {
                TextField("Memory limit", text: $memoryDraft, prompt: Text("For example 6G or 50%"))
                    .labelsHidden()
                    .frame(maxWidth: 180)
                Button("Apply") {
                    change(configArguments(key: "agent_memory_max", values: [trimmed(memoryDraft)], box: box.name), box)
                    memoryDraft = ""
                }
                .disabled(trimmed(memoryDraft).isEmpty)
                Button("Clear") { change(configArguments(key: "agent_memory_max", values: nil, box: box.name), box) }
                    .disabled(box.agentMemoryMax == nil)
            } label: {
                Text("Agent memory limit")
                Text(box.agentMemoryMax.map { "Limit: \($0)" } ?? "No limit")
            }
        }
        Section("MCP") {
            Toggle("MCP gateway", isOn: Binding(
                get: { box.mcpGateway },
                set: { change(configArguments(key: "mcp_gateway", values: [String($0)], box: box.name), box) }
            ))
            if !warnings.isEmpty {
                Text(warnings.joined(separator: " ")).foregroundStyle(.secondary).textSelection(.enabled)
            }
            LabeledContent("Shared stdio servers") {
                if box.stdioServers.isEmpty {
                    Text("Ferry carries no stdio MCP server for this box.")
                } else {
                    VStack(alignment: .leading) {
                        ForEach(box.stdioServers, id: \.self) { server in
                            Toggle(server, isOn: Binding(
                                get: { box.mcpGatewayShared.contains(server) },
                                set: { on in
                                    let shared = on ? box.mcpGatewayShared + [server] : box.mcpGatewayShared.filter { $0 != server }
                                    change(listArguments(key: "mcp_gateway_shared", values: shared, box: box.name), box)
                                }
                            ))
                            .toggleStyle(.checkbox)
                        }
                    }
                }
            }
        }
        Section("Projects") {
            ForEach(box.projects, id: \.self) { project in
                LabeledContent {
                    Button("Remove") {
                        change(listArguments(key: "projects", values: box.projects.filter { $0 != project }, box: box.name), box)
                    }
                } label: {
                    Text(project).textSelection(.enabled)
                }
            }
            HStack {
                TextField("Project path", text: $projectDraft, prompt: Text("Project path, for example code/app"))
                    .labelsHidden()
                Button("Add") {
                    change(listArguments(key: "projects", values: box.projects + [trimmed(projectDraft)], box: box.name), box)
                    projectDraft = ""
                }
                .disabled(trimmed(projectDraft).isEmpty)
            }
        }
    }

    private func errorText(_ message: String) -> some View {
        Text(message).foregroundStyle(.red).textSelection(.enabled)
    }

    private func trimmed(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespaces)
    }

    private func change(_ arguments: [String], _ box: ConfigReport.Box) {
        model.changeConfig(arguments, box: box.name)
    }
}
