import SwiftUI

/// The parts of a box in the window.
enum BoxTab: String, CaseIterable, Identifiable {
    case overview = "Overview"
    case commands = "Commands"
    case settings = "Settings"

    var id: String { rawValue }
}

/// The window of "Open Ferry": a sidebar with the boxes, and the selected box in the rest of the window.
/// It shows the same data as the menu and has the same actions.
struct BoxesWindow: View {
    static let id = "boxes"

    @ObservedObject var model: StatusModel
    @State private var selection: BoxSection.ID?
    /// The tab stays when the operator selects another box.
    @State private var tab = BoxTab.overview

    /// The selected box, or the first box when the selection has no box.
    private var current: BoxSection? {
        model.sections.first(where: { $0.id == selection }) ?? model.sections.first
    }

    var body: some View {
        NavigationSplitView {
            List(selection: Binding(get: { current?.id }, set: { selection = $0 })) {
                ForEach(model.sections) { section in
                    SidebarRow(section: section)
                }
            }
            .navigationSplitViewColumnWidth(min: 150, ideal: 180, max: 280)
        } detail: {
            VStack(spacing: 0) {
                if let section = current {
                    // The id gives each box its own text field drafts and queue values.
                    BoxDetail(model: model, section: section, tab: $tab)
                        .id(section.id)
                } else {
                    ContentUnavailableView("No boxes", systemImage: "ferry", description: Text(model.summary))
                }
                messages
            }
        }
        .navigationTitle("Ferry")
        .navigationSubtitle(model.summary)
        .toolbar {
            ToolbarItemGroup {
                Button { model.refresh() } label: {
                    Label(model.refreshing ? "Refreshing..." : "Refresh now", systemImage: "arrow.clockwise")
                }
                .disabled(model.refreshing)
                .keyboardShortcut("r")
                .help("Check the boxes again")
                Button { model.sync() } label: {
                    Label(model.syncing ? "Syncing..." : "Sync now", systemImage: "arrow.triangle.2.circlepath")
                }
                .labelStyle(.titleAndIcon)
                .disabled(model.syncing)
                .help("Run ferry sync for all boxes")
            }
        }
        .frame(minWidth: 760, minHeight: 420)
        .onAppear { model.loadConfig() }
        // The app is a menu bar app again when the window closes. "Open Ferry" gives it the Dock icon.
        .onDisappear { NSApplication.shared.setActivationPolicy(.accessory) }
    }

    /// The error of the last refresh and the result of the last sync, below the box.
    @ViewBuilder
    private var messages: some View {
        if model.refreshError != nil || model.syncMessage != nil {
            Divider()
            VStack(alignment: .leading, spacing: 4) {
                if let error = model.refreshError {
                    Text(error).foregroundStyle(.red)
                }
                if let message = model.syncMessage {
                    Text(message)
                }
            }
            .font(.callout)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    /// Open the window in front of the windows of other apps, and give the app a Dock icon. BoxesWindow removes the icon again.
    static func show(_ openWindow: OpenWindowAction) {
        NSApplication.shared.setActivationPolicy(.regular)
        openWindow(id: id)
        // macOS ignores an activation in the same event as the policy change, and the menu is still closing.
        // orderFrontRegardless puts the window in front also when macOS does not activate the app.
        DispatchQueue.main.async {
            NSApplication.shared.activate(ignoringOtherApps: true)
            let window = NSApplication.shared.windows.first { $0.identifier?.rawValue.hasPrefix(id) == true }
            window?.makeKeyAndOrderFront(nil)
            window?.orderFrontRegardless()
        }
    }
}

/// One box in the sidebar: its state, its name, and the count of items that need action.
private struct SidebarRow: View {
    let section: BoxSection

    var body: some View {
        Label {
            Text(section.name)
        } icon: {
            StateDot(box: section.box)
        }
        .badge(section.actionCount)
    }
}

/// Green for an online box, red for an offline box, and gray for a box without a status.
struct StateDot: View {
    let box: BriefBox?

    var body: some View {
        Image(systemName: "circle.fill")
            .font(.system(size: 8))
            .foregroundStyle(box.map { $0.online ? Color.green : Color.red } ?? Color.secondary)
            .accessibilityLabel(box.stateTitle)
            .help(box.stateTitle)
    }
}

extension BriefBox? {
    var stateTitle: String { map { $0.online ? "Online" : "Offline" } ?? "No status" }
}
