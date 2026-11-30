import Foundation
import KitCore
import KitNet

// Where the offsite list comes from: the destination the PC uploads to, signed in from the PC.
// Each destination the app knows (Info.plist Destinations: where the phone reaches it, and
// DestinationKeys: the PC's key for its sign-in) is asked whether the PC serves its sign-in; the
// PC serves it only for the destinations in its sites file.

enum OffsiteError: LocalizedError {
    case signedOut(String)
    case failed(String)
    var errorDescription: String? {
        switch self {
        case .signedOut(let text), .failed(let text): text
        }
    }
}

protocol OffsiteSource: Sendable {
    var destination: String { get }
    // The PC signs this phone in for this destination (it uploads there).
    func served() async -> Bool
    // The account's videos, newest first.
    func list() async throws -> [OffsiteVideo]
    // The highest rendition of a video the list did not carry one for.
    func source(_ video: OffsiteVideo) async throws -> (url: URL, height: Int?)
}

// The PC's sign-in route for one destination, at home and (with the gateway's key) away.
struct OffsitePC: Sendable {
    let destination: String
    let key: String
    let bases: [URL]
    let gatewayKey: String?
    let http = HTTPClient(.init(connectionsPerHost: 2, requestTimeout: 30, resourceTimeout: 40))

    init(destination: String, key: String, home: URL = PCReach.home, away: URL? = PCReach.away) {
        self.destination = destination
        self.key = key
        let gateway = (Bundle.main.object(forInfoDictionaryKey: "PCAppsKey") as? String).flatMap { $0.isEmpty ? nil : $0 }
        gatewayKey = gateway
        bases = [home] + (gateway != nil ? [away].compactMap { $0 } : [])
    }

    func headers(_ base: URL, _ more: [String: String] = [:]) -> [String: String] {
        var headers = more
        headers["X-Phone-Key"] = key
        if let gatewayKey, base != bases.first { headers["X-PC-Apps-Key"] = gatewayKey }
        return headers
    }

    // The first PC address whose route answers JSON (the server answers an unknown path with
    // its web page), with the answer.
    func ask(_ route: String, method: String = "GET", headers more: [String: String] = [:], body: Data? = nil,
             timeout: TimeInterval = 4) async -> (base: URL, response: HTTPResponse)? {
        for base in bases {
            let request = HTTPRequest(base.appendingPathComponent(route), method: method, headers: headers(base, more), body: body,
                                      retry: .never, timeout: timeout, accept: Set(200...599))
            if let response = try? await http.send(request), response.header("Content-Type")?.contains("application/json") == true {
                return (base, response)
            }
        }
        return nil
    }
}

// form-host: the PC's own session, shared (GET /api/<destination>/shared-session). It is kept in
// memory and sent as it came: nothing the site answers is stored, so a page can never replace
// it, and only the list block (which never rotates the session) is read with it. A signed-out
// answer pulls the PC's current session once; the PC never signs in for it.
actor FormHostSource: OffsiteSource {
    nonisolated let destination: String
    private let base: URL
    private let pc: OffsitePC
    private let http = HTTPClient(.init(connectionsPerHost: 2, requestTimeout: 20, resourceTimeout: 30))
    private var cookies: String?

    init(destination: String, base: URL, pc: OffsitePC) {
        self.destination = destination
        self.base = base
        self.pc = pc
    }

    private var route: String { "api/\(destination)/shared-session" }

    func served() async -> Bool {
        guard let response = await pc.ask(route)?.response else { return false }
        if response.status == 200 { cookies = Self.header(response) }
        return response.status != 404
    }

    private static func header(_ response: HTTPResponse) -> String? {
        struct Snapshot: Decodable { struct Cookie: Decodable { var name: String; var value: String }; var cookies: [Cookie] }
        guard let snapshot = try? response.json(Snapshot.self), snapshot.cookies.contains(where: { $0.name == "sid" }) else { return nil }
        return snapshot.cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    private func pull() async throws -> String {
        guard let response = await pc.ask(route, timeout: 15)?.response else { throw OffsiteError.failed("The PC is not reachable.") }
        switch response.status {
        case 200:
            guard let header = Self.header(response) else { throw OffsiteError.signedOut("The PC answered without its session.") }
            cookies = header
            return header
        case 401: throw OffsiteError.failed("The PC refused this app's key.")
        case 503: throw OffsiteError.signedOut("The PC has no session yet: it signs in at its first upload.")
        default: throw OffsiteError.failed("The PC answered \(response.status).")
        }
    }

    func list() async throws -> [OffsiteVideo] {
        var videos: [OffsiteVideo] = []
        for privateTab in [false, true] {
            var page = 1, pages = 1
            repeat {
                let html = try await read(Offsite.formHostListURL(base, privateTab: privateTab, page: page))
                let rows = Offsite.formHostRows(html, destination: destination, base: base)
                videos += rows.videos
                pages = rows.pages
                page += 1
            } while page <= pages
        }
        return videos
    }

    // A list block with the shared session; a sign-in page means the PC's session moved on.
    private func read(_ url: URL) async throws -> String {
        var pulled = false
        while true {
            let session: String
            if let cookies { session = cookies } else { session = try await pull(); pulled = true }
            let response = try await http.send(HTTPRequest(url, headers: ["Cookie": session], retry: .never, accept: Set(200...599)))
            if response.url.path.hasPrefix("/login") {
                cookies = nil
                if pulled { throw OffsiteError.signedOut("The PC's session for the destination is signed out.") }
                continue
            }
            guard response.status == 200 else { throw OffsiteError.failed("The destination answered \(response.status).") }
            return response.text
        }
    }

    func source(_ video: OffsiteVideo) async throws -> (url: URL, height: Int?) {
        guard let page = URL(string: video.page) else { throw OffsiteError.failed("This video has no page.") }
        let response = try await http.send(HTTPRequest(page, retry: .never, accept: Set(200...599)))
        guard response.status == 200 else { throw OffsiteError.failed("The video's page answered \(response.status).") }
        guard let best = Offsite.formHostSource(response.text, page: response.url) else { throw OffsiteError.failed("The video's page names no rendition.") }
        return (best.url, best.height)
    }
}

// api-host: a token family of the phone's own, handed over once by the PC (POST
// /api/<destination>/phone-session) and renewed here from then on. The rotated refresh token is
// on the disk before the access token it came with is used (a spent one is gone for good); the
// access token lives in memory. One renewal at a time. The handoff's request ID is durable, so
// a lost answer or a relaunch gets the same family, never a second one.
actor ApiHostSource: OffsiteSource {
    nonisolated let destination: String
    private let base: URL
    private let pc: OffsitePC
    private let http = HTTPClient(.init(connectionsPerHost: 2, requestTimeout: 20, resourceTimeout: 30))
    private let tokensFile: URL
    private let pendingFile: URL
    private struct Stored: Codable { var clientId: String; var refreshToken: String }
    private struct Pending: Codable { var id: String }
    private var access: (token: String, expires: Date)?
    private var renewal: Task<String, Error>?

    init(destination: String, base: URL, pc: OffsitePC, directory: URL) {
        self.destination = destination
        self.base = base
        self.pc = pc
        tokensFile = directory.appendingPathComponent("\(destination)-tokens.json")
        pendingFile = directory.appendingPathComponent("\(destination)-pc-request.json")
    }

    private var route: String { "api/\(destination)/phone-session" }

    func served() async -> Bool {
        guard let response = await pc.ask(route)?.response else { return false }
        return response.status != 404
    }

    private func bearer() async throws -> String {
        if let access, access.expires.timeIntervalSinceNow > 60 { return access.token }
        if let renewal { return try await renewal.value }
        let task = Task { try await self.renew() }
        renewal = task
        defer { renewal = nil }
        return try await task.value
    }

    private func renew() async throws -> String {
        if let stored = try? DurableFile.readJSON(Stored.self, from: tokensFile) {
            let body = form(["grant_type": "refresh_token", "refresh_token": stored.refreshToken, "client_id": stored.clientId, "client_secret": ""])
            let response = try await http.send(HTTPRequest(base.appendingPathComponent("oauth/token"), method: "POST",
                headers: ["Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"], body: body, retry: .never, accept: Set(200...599)))
            struct Grant: Decodable { var access_token: String; var expires_in: Double; var refresh_token: String? }
            if response.status == 200, let grant = try? response.json(Grant.self) {
                if let rotated = grant.refresh_token, rotated != stored.refreshToken {
                    try DurableFile.writeJSON(Stored(clientId: stored.clientId, refreshToken: rotated), to: tokensFile)
                }
                access = (grant.access_token, Date().addingTimeInterval(grant.expires_in))
                return grant.access_token
            }
            guard response.status == 400 || response.status == 401 else { throw OffsiteError.failed("The destination's sign-in answered \(response.status).") }
            // The family is spent or revoked: a new one from the PC.
            try? FileManager.default.removeItem(at: tokensFile)
        }
        return try await handoff()
    }

    private func handoff() async throws -> String {
        let pending: Pending
        if let kept = try? DurableFile.readJSON(Pending.self, from: pendingFile) { pending = kept }
        else { pending = Pending(id: UUID().uuidString); try DurableFile.writeJSON(pending, to: pendingFile) }
        guard let response = await pc.ask(route, method: "POST", headers: ["X-Phone-Request-ID": pending.id, "Content-Type": "application/json"],
                                          body: Data("{\"setup\":true}".utf8), timeout: 60)?.response else {
            throw OffsiteError.failed("The PC is not reachable to sign this phone in.")
        }
        struct Answer: Decodable { struct Cookie: Decodable { var name: String; var value: String; var expires: Double? }; var cookies: [Cookie]?; var error: String? }
        let answer = try? response.json(Answer.self)
        let cookies = answer?.cookies ?? []
        let value = { (name: String) in cookies.first { $0.name == name } }
        guard response.status == 200, let client = value("client_id")?.value, let refresh = value("refresh_token")?.value,
              let token = value("access_token") else {
            throw OffsiteError.signedOut(answer?.error ?? "The PC could not sign this phone in (\(response.status)).")
        }
        try DurableFile.writeJSON(Stored(clientId: client, refreshToken: refresh), to: tokensFile)
        try? FileManager.default.removeItem(at: pendingFile)
        // The phone holds its family: the PC may forget the handoff.
        let (pc, route) = (pc, route)
        Task { _ = await pc.ask(route, method: "DELETE", headers: ["X-Phone-Request-ID": pending.id], timeout: 5) }
        access = (token.value, token.expires.map(Date.init(timeIntervalSince1970:)) ?? Date().addingTimeInterval(300))
        return token.value
    }

    private func form(_ fields: [String: String]) -> Data {
        var components = URLComponents()
        components.queryItems = fields.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return Data((components.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
    }

    func list() async throws -> [OffsiteVideo] {
        var videos: [OffsiteVideo] = []
        var token: String?
        repeat {
            var components = URLComponents(url: base.appendingPathComponent("v1/videos"), resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "pageSize", value: "50")] + (token.map { [URLQueryItem(name: "pageToken", value: $0)] } ?? [])
            let page = try Offsite.apiHostPage(try await read(components.url!), destination: destination)
            videos += page.videos
            token = page.next
        } while token != nil
        return videos
    }

    // An API read with the phone's access token; a 401 renews it once.
    private func read(_ url: URL) async throws -> Data {
        for attempt in 0..<2 {
            let token = try await bearer()
            let response = try await http.send(HTTPRequest(url, headers: ["Authorization": "Bearer \(token)", "Accept": "application/json"],
                                                           retry: .never, accept: Set(200...599)))
            if response.status == 401 && attempt == 0 { access = nil; continue }
            guard response.status == 200 else { throw OffsiteError.failed("The destination answered \(response.status).") }
            return response.data
        }
        throw OffsiteError.signedOut("The destination refused this phone's sign-in.")
    }

    func source(_ video: OffsiteVideo) async throws -> (url: URL, height: Int?) {
        guard let media = video.media.flatMap(URL.init(string:)) else { throw OffsiteError.failed("This video has no rendition yet.") }
        return (media, video.height)
    }
}
