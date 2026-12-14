import SwiftUI

/// "New session" sheet — mirrors the `NewSession` component from `dashboard/src/pages/Sessions.tsx`:
/// cascade Folder → Project → Repo → Agent (auto-fill of `soleProject` and `defaultAgentFor` when
/// picking a repo), then Open/Start (+ "New session", only when the repo already has a session). Pure functions are
/// in `NewSessionLogic.swift`, the network calls in `SessionActions.tree/openSession/openSolo`.
///
/// Where: VPS (the cascade above) or Mac, mirroring the dashboard's New session page. On the Mac the source is a new
/// local project, a folder already on the Mac, or a devbox repo (the same cascade, cloned onto the Mac on first use);
/// a Mac session is always new and always tmux, and runs Claude or Codex only (`SessionActions.openMacSession`).
///
/// Unlike the web (where `NewSession` stays permanently mounted and fetches the tree only once
/// per page lifetime) this sheet refetches the tree on EVERY open — SwiftUI `.sheet`
/// creates a new view instance on each presentation, so `@State` would not persist anyway, and
/// a fresh tree is desirable besides (a repo may have been added via the Folders tab in the meantime).
struct NewSessionSheet: View {
    @EnvironmentObject private var store: LiveStore
    @Environment(\.dismiss) private var dismiss
    let actions: SessionActions
    let onStarted: () async -> Void
    /// Opens a chat session's thread (Inbox tab); the sheet dismisses itself first.
    let onOpenChat: (String) -> Void

    @State private var tree: [TreeProject]?
    @State private var folder = ""
    @State private var project = ""
    @State private var repo = ""
    @State private var agent: AgentName = .claude
    @State private var msg: String?
    /// A chat session whose start came with a runtime notice: opened with "Open chat" once the notice was read.
    @State private var chatId: String?
    @State private var err: String?
    @State private var busy = false
    @State private var host: SessionHost = .vps
    /// The Mac's project folders, read when Mac is picked; devd's or the listener's refusal otherwise.
    @State private var mac: MacProjectsList?
    @State private var macErr: String?
    /// The folder on the Mac picked as the source; picking a devbox repo clears it, and the other way round.
    @State private var macPath: String?
    @State private var newName = ""
    @State private var creating = false
    @State private var createErr: String?
    /// Why the preselected agent is not the remembered one (the Mac runs Claude and Codex only).
    @State private var agentNotice: String?

    private var folders: [String] {
        tree.map(NewSessionLogic.folderChoices) ?? []
    }

    private var projects: [String] {
        guard let tree, !folder.isEmpty else { return [] }
        return NewSessionLogic.projectChoices(tree, folder: folder)
    }

    private var repos: [NewSessionLogic.RepoChoice] {
        guard let tree, !folder.isEmpty, !project.isEmpty else { return [] }
        let all = NewSessionLogic.repoChoices(tree, folder: folder, project: project)
        // devd runs no scratch workspace on the Mac.
        return host == .mac ? all.filter { $0.value != NewSessionLogic.SOLO } : all
    }

    /// What a Mac start runs on; nil until a folder on the Mac or a devbox repo is picked.
    private var macSource: MacSource? {
        if let macPath { return .local(path: macPath) }
        guard !repo.isEmpty else { return nil }
        return .devbox(folder: folder, project: project, repo: repo, cloneUrl: selected?.cloneUrl)
    }

    private var selected: NewSessionLogic.RepoChoice? {
        repos.first { $0.value == repo }
    }

    /// Solo has no repo of its own and the server does not accept `fresh` for it (`openSolo`) — "New session"
    /// therefore makes sense only for a real repo, same as on the web.
    private var existing: [SessionLive] {
        guard host == .vps, !repo.isEmpty, repo != NewSessionLogic.SOLO else { return [] }
        return NewSessionLogic.sessionsFor(store.live?.sessions ?? [], project: project, repo: repo)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Where", selection: $host) {
                        Text("VPS").tag(SessionHost.vps)
                        Text("Mac").tag(SessionHost.mac)
                    }
                    .pickerStyle(.segmented)
                    .disabled(busy)
                } footer: {
                    Text(host == .mac ? "A terminal session on your Mac, with Claude or Codex." : "The agent runs in a container on the server.")
                }
                .onChange(of: host) { _, newHost in
                    (folder, project, repo, macPath, msg, chatId, err, agentNotice) = ("", "", "", nil, nil, nil, nil, nil)
                    if newHost == .mac { useOnMac(agent) }
                }

                if host == .mac { macSections }

                Section {
                    Picker("Folder", selection: $folder) {
                        Text("—").tag("")
                        ForEach(folders, id: \.self) { Text($0).tag($0) }
                    }
                    .disabled(tree == nil)
                    .onChange(of: folder) { _, newFolder in
                        project = ""
                        repo = ""
                        // A folder with a single project (flat folder) → fill it in ourselves so the user on
                        // mobile sees the repo choice right away instead of a confusing empty intermediate step.
                        if let tree, let sp = NewSessionLogic.soleProject(tree, folder: newFolder) {
                            project = sp
                        }
                    }

                    Picker("Project", selection: $project) {
                        Text("—").tag("")
                        ForEach(projects, id: \.self) { Text($0).tag($0) }
                    }
                    .disabled(folder.isEmpty)
                    .onChange(of: project) { _, _ in repo = "" }

                    Picker("Repo", selection: $repo) {
                        Text("—").tag("")
                        ForEach(repos, id: \.value) { Text($0.label).tag($0.value) }
                    }
                    .disabled(project.isEmpty)
                    .onChange(of: repo) { _, newRepo in
                        let remembered = NewSessionLogic.defaultAgentFor(tree ?? [], folder: folder, project: project, repo: newRepo)
                        guard host == .mac else { agent = remembered; return }
                        // Emptied by another folder or project, or by picking a folder on the Mac: nothing to preselect.
                        guard !newRepo.isEmpty else { return }
                        macPath = nil
                        useOnMac(remembered)
                    }

                    if host == .vps {
                        Picker("Agent", selection: $agent) {
                            ForEach(AgentProfiles.ids, id: \.self) { id in
                                let profile = AgentProfiles.profile(for: id)
                                Text(profile.label + (profile.yolo ? " (yolo)" : "")).tag(id)
                            }
                        }
                        .disabled(repo.isEmpty)
                    }
                } header: {
                    if host == .mac { Text("devbox projects") }
                } footer: {
                    if host == .mac { Text("Cloned onto the Mac the first time a session starts there.") }
                }

                if host == .mac {
                    Section {
                        Picker("Agent", selection: Binding(get: { agent }, set: { agent = $0; agentNotice = nil })) {
                            ForEach(NewSessionLogic.macAgents, id: \.self) { id in
                                Text(AgentProfiles.profile(for: id).label).tag(id)
                            }
                        }
                        .disabled(macSource == nil)
                    } footer: {
                        if let agentNotice { Text(agentNotice) }
                    }
                }

                Section {
                    if host == .mac {
                        Button("Start on the Mac", action: startMac)
                            .disabled(macSource == nil || busy)
                    } else {
                        Button(existing.isEmpty ? "Start" : "Open") { start(fresh: nil) }
                            .disabled(repo.isEmpty || busy)
                    }
                    if !existing.isEmpty {
                        Button("New session") { start(fresh: true) }
                            .disabled(repo.isEmpty || busy)
                    }
                    // A repo in the old layout (shared working directory) cannot give another session its own
                    // worktree or branch — only its own container. Two agents over one git index
                    // must be told up front, not discovered from the behavior.
                    if !existing.isEmpty, let selected, selected.cloned, selected.bare != true {
                        Text("New session shares this repo's working directory and branch (own container, same files).")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if let msg {
                        Text(msg)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if let chatId {
                        Button("Open chat") { openChat(chatId) }
                    }
                    if let err {
                        Text("Error: \(err)")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("New session")
            .inlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .task { await loadTree() }
            .task(id: host) { if host == .mac { await loadMac() } }
        }
    }

    /// A new local project and the folders already on the Mac. Picking one clears the devbox repo below.
    @ViewBuilder private var macSections: some View {
        Section {
            TextField("Name", text: $newName, prompt: Text("my-project"))
                .plainEntry()
                .disabled(creating || busy)
            Button(creating ? "Creating…" : "Create", action: createProject)
                .disabled(creating || busy || mac == nil || newName.trimmingCharacters(in: .whitespaces).isEmpty)
            if let createErr {
                Text("Error: \(createErr)").font(.caption).foregroundStyle(.red)
            }
        } header: {
            Text("New local project")
        } footer: {
            Text("A git folder on your Mac with one empty commit and no remote. Letters, digits, _ and - only.")
        }

        Section("On this Mac") {
            if let macErr {
                Text("Error: \(macErr)").font(.caption).foregroundStyle(.red)
                Button("Retry") { Task { await loadMac() } }
            } else if let mac {
                if mac.projects.isEmpty {
                    Text("No git folders in \(mac.roots.joined(separator: ", ")).").foregroundStyle(.secondary)
                }
                ForEach(NewSessionLogic.macChoices(mac), id: \.value) { c in
                    Button { pickLocal(c.value) } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(c.title).foregroundStyle(.primary)
                                Text(c.detail).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if macPath == c.value { Image(systemName: "checkmark").foregroundStyle(.tint) }
                        }
                    }
                    .disabled(busy)
                    .accessibilityAddTraits(macPath == c.value ? .isSelected : [])
                }
            } else {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Reading the Mac…").foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: - Private

    private func loadTree() async {
        guard tree == nil else { return }
        do {
            tree = try await actions.tree()
        } catch {
            err = errorText(error)
        }
    }

    private func loadMac() async {
        (mac, macErr) = (nil, nil)
        do {
            mac = try await actions.macProjects()
        } catch {
            macErr = errorText(error)
        }
    }

    /// The agent a Mac start uses; a replaced one is named under the picker, never swapped silently.
    private func useOnMac(_ wanted: AgentName) {
        let r = NewSessionLogic.macAgentFor(wanted)
        (agent, agentNotice) = (r.agent, r.notice)
    }

    private func pickLocal(_ path: String) {
        macPath = path
        folder = ""
        useOnMac(agent)
    }

    private func createProject() {
        let name = newName.trimmingCharacters(in: .whitespaces)
        guard let list = mac, !name.isEmpty, !creating else { return }
        (creating, createErr) = (true, nil)
        Task {
            do {
                let made = try await actions.createMacProject(name: name)
                mac = MacProjectsList(roots: list.roots, projects: list.projects + [made], skipped: list.skipped)
                newName = ""
                pickLocal(made.path)
            } catch {
                createErr = errorText(error)
            }
            creating = false
        }
    }

    /// Always a new tmux session (devd refuses anything else for the Mac).
    private func startMac() {
        guard let source = macSource, !busy else { return }
        (err, msg, chatId, busy) = (nil, nil, nil, true)
        let capturedAgent = agent
        Task {
            do {
                // The first start of a devbox repo on the Mac clones it there, which runs for minutes before devd answers.
                let result = try await actions.openMacSession(source: source, agent: capturedAgent, timeout: 900)
                (macPath, repo) = (nil, "")
                await onStarted()
                switch NewSessionLogic.afterOpen(result) {
                case .openChat(let id):
                    openChat(id)
                case .show(let text, let id):
                    msg = text
                    chatId = id
                }
            } catch {
                err = errorText(error)
            }
            busy = false
        }
    }

    private func openChat(_ id: String) {
        dismiss()
        onOpenChat(id)
    }

    private func start(fresh: Bool?) {
        guard !folder.isEmpty, !project.isEmpty, !repo.isEmpty, !busy else { return }
        err = nil
        msg = nil
        chatId = nil
        busy = true
        let choice = selected
        let capturedFolder = folder, capturedProject = project, capturedRepo = repo, capturedAgent = agent
        Task {
            do {
                let result: OpenResult
                if capturedRepo == NewSessionLogic.SOLO {
                    result = try await actions.openSolo(folder: capturedFolder, project: capturedProject, agent: capturedAgent)
                } else {
                    result = try await actions.openSession(
                        folder: capturedFolder, project: capturedProject, repo: capturedRepo,
                        cloneUrl: choice?.cloneUrl, agent: capturedAgent, fresh: fresh
                    )
                }
                repo = ""
                await onStarted()
                switch NewSessionLogic.afterOpen(result) {
                case .openChat(let id):
                    openChat(id)
                case .show(let text, let id):
                    msg = text
                    chatId = id
                }
            } catch {
                err = errorText(error)
            }
            busy = false
        }
    }
}
