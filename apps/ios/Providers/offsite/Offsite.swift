import Foundation

// The offsite copies: the videos the PC's pipeline uploaded to its destination, read from the
// destination itself, as the simulator's upload destinations serve them (packages/simulator,
// "form-host" and "api-host"; on the PC their plug-ins, plugins/form-host and plugins/api-host).
// This file is the reading only (no UIKit or network), so it is tested on the PC.
//
// - form-host: one session per account, shared with the PC (the pipeline's own); the account's
//   list is its asynchronous list block, public and private tabs, page by page. A video's
//   public page names its renditions.
// - api-host: an API with a token family of the phone's own; the list is paged JSON, each video
//   with its renditions.

struct OffsiteVideo: Codable, Sendable, Equatable {
    var destination: String
    var id: String
    var title: String
    // The video's page on the destination (form-host: where its renditions are read).
    var page: String
    // The highest rendition when the list names it (api-host).
    var media: String?
    var height: Int?
    var duration: Double?

    var key: String { destination + ":" + id }
}

enum Offsite {
    // MARK: form-host

    static let formHostListBlock = "list_videos_my_uploaded_videos"

    // A page of the account's list block: its playable videos (processing and failed uploads are
    // not offsite copies yet) and how many pages the tab has.
    static func formHostRows(_ html: String, destination: String, base: URL) -> (videos: [OffsiteVideo], pages: Int) {
        let rows = matches(#"<div class="item" data-item-id="([^"]+)"><p class="inf"><a href="([^"]+)">([^<]*)</a>"#, in: html)
        let videos = rows.compactMap { row -> OffsiteVideo? in
            guard let page = URL(string: row[2], relativeTo: base)?.absoluteURL, page.host == base.host else { return nil }
            return OffsiteVideo(destination: destination, id: row[1], title: unescape(row[3]), page: page.absoluteString)
        }
        let pages = matches(#"data-pages="(\d+)""#, in: html).first.flatMap { Int($0[1]) } ?? 1
        return (videos, max(1, pages))
    }

    // The list block's address for one tab and page.
    static func formHostListURL(_ base: URL, privateTab: Bool, page: Int) -> URL {
        var components = URLComponents(url: base.appendingPathComponent("my/videos/"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "mode", value: "async"), URLQueryItem(name: "function", value: "get_block"),
            URLQueryItem(name: "block_id", value: formHostListBlock), URLQueryItem(name: "sort_by", value: ""),
            URLQueryItem(name: "is_private", value: privateTab ? "1" : "0"), URLQueryItem(name: "from_my_videos", value: String(page)),
        ]
        return components.url!
    }

    // A video page's highest rendition: its download links name each one's height.
    static func formHostSource(_ html: String, page: URL) -> (url: URL, height: Int)? {
        matches(#"<a class="download" href="([^"]+)" data-height="(\d+)""#, in: html).compactMap { link -> (URL, Int)? in
            guard let height = Int(link[2]), var components = URLComponents(string: unescape(link[1])) else { return nil }
            components.queryItems = components.queryItems?.filter { $0.name != "download" }
            if components.queryItems?.isEmpty == true { components.queryItems = nil }
            guard let url = components.url(relativeTo: page)?.absoluteURL, url.host == page.host else { return nil }
            return (url, height)
        }.max { $0.1 < $1.1 }
    }

    // MARK: api-host

    struct ApiPage: Decodable {
        struct Item: Decodable {
            struct Snippet: Decodable { var title: String }
            struct Status: Decodable { var uploadStatus: String }
            struct Rendition: Decodable { var height: Int; var url: String }
            struct FileDetails: Decodable { var duration: Double? }
            var id: String
            var snippet: Snippet
            var status: Status
            var renditions: [Rendition]?
            var fileDetails: FileDetails?
            var watchUrl: String
        }
        var items: [Item]
        var nextPageToken: String?
    }

    // A page of the account's videos: the ready ones, with their highest rendition.
    static func apiHostPage(_ data: Data, destination: String) throws -> (videos: [OffsiteVideo], next: String?) {
        let page = try JSONDecoder().decode(ApiPage.self, from: data)
        let videos = page.items.filter { $0.status.uploadStatus == "ready" }.compactMap { item -> OffsiteVideo? in
            guard let best = (item.renditions ?? []).max(by: { $0.height < $1.height }) else { return nil }
            return OffsiteVideo(destination: destination, id: item.id, title: item.snippet.title, page: item.watchUrl,
                                media: best.url, height: best.height, duration: item.fileDetails?.duration)
        }
        return (videos, page.nextPageToken)
    }

    // MARK: the list

    // Both destinations list the newest upload first; the list shows the oldest first, as the
    // recordings were made, without duplicates (a video moving between pages while it is read).
    static func order(_ newestFirst: [OffsiteVideo]) -> [OffsiteVideo] {
        var seen = Set<String>()
        return newestFirst.reversed().filter { seen.insert($0.key).inserted }
    }

    // MARK: text

    static func matches(_ pattern: String, in text: String) -> [[String]] {
        guard let expression = try? NSRegularExpression(pattern: pattern) else { return [] }
        let range = NSRange(text.startIndex..., in: text)
        return expression.matches(in: text, range: range).map { match in
            (0..<match.numberOfRanges).map { index in
                Range(match.range(at: index), in: text).map { String(text[$0]) } ?? ""
            }
        }
    }

    // HTML's character references: the named ones a page escapes with, and numeric ones.
    static func unescape(_ text: String) -> String {
        guard text.contains("&") else { return text }
        let named = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'"]
        var result = ""
        var rest = Substring(text)
        while let start = rest.firstIndex(of: "&") {
            result += rest[..<start]
            let after = rest[rest.index(after: start)...]
            if let end = after.prefix(10).firstIndex(of: ";") {
                let name = String(after[..<end])
                var scalar: Unicode.Scalar?
                if name.hasPrefix("#x") || name.hasPrefix("#X") { scalar = UInt32(name.dropFirst(2), radix: 16).flatMap(Unicode.Scalar.init) }
                else if name.hasPrefix("#") { scalar = UInt32(name.dropFirst()).flatMap(Unicode.Scalar.init) }
                if let character = scalar.map({ String(Character($0)) }) ?? named[name] {
                    result += character
                    rest = after[after.index(after: end)...]
                    continue
                }
            }
            result += "&"
            rest = after
        }
        return result + rest
    }
}
