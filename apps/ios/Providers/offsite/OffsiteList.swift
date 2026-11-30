import UIKit
import KitCore

// The offsite copies, native (Info.plist NativeList "offsite"): the videos the PC's pipeline
// uploaded to its destination, read from the destination with the sign-in the PC gives
// (OffsiteSources), oldest first, playing the destination's highest rendition. It opens with
// the last complete list (kept on the phone) and reads the destination again behind it (pull
// down, or come back after half an hour). It shows the copies only: nothing here deletes or
// changes one, and the backups stay on the PC.
@MainActor
final class OffsiteListController: VideoListController, SiteList {
    private let sources: [any OffsiteSource]
    private let keptWriter: BackgroundWriter
    private struct Kept: Codable { var destination: String; var videos: [OffsiteVideo] }
    private var kept: Kept?
    private var current: (any OffsiteSource)?
    private var loading: Task<Void, Never>?
    private var listOperation = OperationState()
    private var retry: Task<Void, Never>?
    private var retryDelay: Double = 1
    private var lastSuccess: Date?
    private var lastError: String?
    private var active = true

    // From the app's Info.plist: the destinations it knows (where the phone reaches each, and
    // the PC's key for each one's sign-in).
    static func make() -> Self? {
        let info = Bundle.main.infoDictionary ?? [:]
        guard let destinations = info["Destinations"] as? [String: String] else { return nil }
        let keys = info["DestinationKeys"] as? [String: String] ?? [:]
        let directory = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support/Offsite")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                 attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        let sources: [any OffsiteSource] = destinations.sorted { $0.key < $1.key }.compactMap { name, address in
            guard let base = URL(string: address), let key = keys[name], !key.isEmpty else { return nil }
            let pc = OffsitePC(destination: name, key: key)
            switch name {
            case "form-host": return FormHostSource(destination: name, base: base, pc: pc)
            case "api-host": return ApiHostSource(destination: name, base: base, pc: pc, directory: directory)
            default: return nil
            }
        }
        return Self(sources: sources, directory: directory)
    }

    required init(sources: [any OffsiteSource], directory: URL) {
        self.sources = sources
        keptWriter = BackgroundWriter(url: directory.appendingPathComponent("offsite-list.json"), label: "offsite-list")
        super.init(viewerProvider: "offsite", directory: directory, media: ViewerMedia())
        if let saved = try? DurableFile.readJSON(Kept.self, from: keptWriter.url) {
            kept = saved
            current = sources.first { $0.destination == saved.destination }
            publish()
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is unused") }

    override func viewDidLoad() {
        super.viewDidLoad()
        DebugState.shared.register("offsite") { [weak self] in
            guard let self else { return [:] }
            return ["destination": current?.destination ?? "", "videos": kept?.videos.count ?? 0, "loading": loading != nil,
                    "lastError": lastError ?? "", "lastSuccess": lastSuccess?.timeIntervalSince1970 ?? 0]
        }
        loadList()
    }

    // MARK: app lifecycle

    func resumed(afterBackground: Bool) {
        active = true
        if lastError != nil || (lastSuccess.map { Date().timeIntervalSince($0) > 1800 } ?? true) { reload() }
    }

    func paused() {
        active = false
        listOperation.cancel()
        loading?.cancel(); loading = nil
        retry?.cancel(); retry = nil
        refresh.endRefreshing()
    }

    override func flushCachedList() { keptWriter.flush() }

    // MARK: the list

    override func reload() {
        retryDelay = 1
        loadList()
    }

    // The destination the PC serves a sign-in for: the one the list came from while it still
    // does, else the first that does.
    private func destination() async -> (any OffsiteSource)? {
        let ordered = (current.map { [$0] } ?? []) + sources.filter { $0.destination != current?.destination }
        for source in ordered {
            if await source.served() { return source }
        }
        return nil
    }

    private func loadList() {
        guard active else { return }
        if sources.isEmpty {
            showFailure("This app has no way to sign in: build it with the PC's keys for its destinations.")
            return
        }
        retry?.cancel(); retry = nil
        loading?.cancel()
        let operation = listOperation.begin()
        loading = Task { [weak self] in
            guard let self else { return }
            defer { if listOperation.finish(operation) { refresh.endRefreshing(); loading = nil } }
            do {
                guard let source = await destination() else { throw OffsiteError.failed("The PC is not reachable, or uploads to no destination this app knows.") }
                let videos = Offsite.order(try await source.list())
                guard !Task.isCancelled, listOperation.owns(operation) else { return }
                current = source
                let fresh = Kept(destination: source.destination, videos: videos)
                kept = fresh
                keptWriter.save(json: fresh)
                lastSuccess = Date()
                lastError = nil
                retryDelay = 1
                publish()
                hideFailure()
            } catch {
                guard !Task.isCancelled, listOperation.owns(operation) else { return }
                lastError = error.localizedDescription
                if (kept?.videos ?? []).isEmpty { showFailure("Can't read the offsite copies.\n\(error.localizedDescription)") }
                if case OffsiteError.signedOut = error { return }
                let delay = retryDelay
                retryDelay = min(60, retryDelay * 2)
                retry = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(delay))
                    guard !Task.isCancelled else { return }
                    self?.loadList()
                }
            }
        }
    }

    private func publish() {
        let videos = kept?.videos ?? []
        setVideos(videos.map(Self.describe))
        status.text = videos.isEmpty && loaded ? "No offsite copies yet." : nil
        status.isHidden = status.text == nil
    }

    // A copy as the viewer takes it: its rendition when the list names one, else its page's.
    private static func describe(_ video: OffsiteVideo) -> ViewerVideo {
        var raw: [String: Any] = [
            "filename": video.key, "provider": "offsite", "type": RecordingVariant.backup, "title": video.title, "pageUrl": video.page,
            "duration": video.duration ?? 0, "size": 0, "isLive": false, "local": false, "live": false,
        ]
        if let media = video.media { raw["media"] = ["url": media, "kind": "mp4"] }
        return ViewerVideo(raw)!
    }

    // MARK: ViewerHost

    override func resolve(_ video: ViewerVideo) async throws -> MediaSource {
        if let media = video.media { return media }
        guard let copy = kept?.videos.first(where: { $0.key == video.filename }),
              let source = sources.first(where: { $0.destination == copy.destination }) else { throw ViewerFailure.page("This copy is no longer listed.") }
        let found = try await source.source(copy)
        return MediaSource(url: found.url, kind: "mp4")
    }

    override func login() { reload() }
}
