import Foundation

// The offsite browser's reading (Providers/offsite/Offsite.swift), on the markup and JSON the
// simulator's upload destinations serve.
@main
struct OffsiteTests {
    static func main() throws {
        func check(_ condition: Bool, _ label: String) { if !condition { print("FAIL:", label); exit(1) } }
        let form = URL(string: "https://localhost:28085")!

        // form-host's list block: ready rows only, titles unescaped, its own pages only.
        let block = """
        <div id="list_videos_my_uploaded_videos" data-page="1" data-pages="2">
        <div class="list-videos"><div class="item" data-item-id="12"><p class="inf"><a href="/video/12/final-set/">Final set &#38; tie-break &#34;one&#34;</a></p><a class="edit" href="/edit-video/12/">Edit</a></div>
        <div class="item processing" data-item-id="13"><p class="inf"><a href="">Still processing</a></p><span class="line-processing">Processing</span></div>
        <div class="item error" data-item-id="14"><p class="inf"><span class="title">Broken</span></p><span class="line-error">Error</span></div>
        <div class="item" data-item-id="11"><p class="inf"><a href="https://elsewhere.test/video/11/x/">Not this host</a></p></div>
        <div class="item" data-item-id="10"><p class="inf"><a href="/video/10/first-round/">First round</a></p><span class="line-limited">Limited</span><a class="edit" href="/edit-video/10/">Edit</a></div></div></div>
        """
        let rows = Offsite.formHostRows(block, destination: "form-host", base: form)
        check(rows.pages == 2, "the tab's page count")
        check(rows.videos.map(\.id) == ["12", "10"], "ready rows of this host only: \(rows.videos.map(\.id))")
        check(rows.videos.first?.title == "Final set & tie-break \"one\"", "titles are unescaped: \(rows.videos.first?.title ?? "")")
        check(rows.videos.first?.page == "https://localhost:28085/video/12/final-set/", "pages are absolute")
        check(Offsite.formHostRows("<p>There are no videos in this list.</p>", destination: "form-host", base: form).pages == 1, "an empty tab has one page")
        let list = Offsite.formHostListURL(form, privateTab: true, page: 3).absoluteString
        check(list == "https://localhost:28085/my/videos/?mode=async&function=get_block&block_id=list_videos_my_uploaded_videos&sort_by=&is_private=1&from_my_videos=3", list)

        // A video page: its highest rendition, without the download switch.
        let page = URL(string: "https://localhost:28085/video/12/final-set/")!
        let html = """
        <p class="downloads"><a class="download" href="https://localhost:28085/get_file/12/480/12_480p.mp4/?download=true" data-height="480">480p</a> <a class="download" href="https://localhost:28085/get_file/12/1080/12_1080p.mp4/?download=true" data-height="1080">1080p</a> <a class="download" href="https://other.test/get_file/12/2160/x.mp4/?download=true" data-height="2160">4K</a></p>
        """
        let best = Offsite.formHostSource(html, page: page)
        check(best?.height == 1080 && best?.url.absoluteString == "https://localhost:28085/get_file/12/1080/12_1080p.mp4/", "the highest rendition of this host: \(String(describing: best))")
        check(Offsite.formHostSource("<p>No downloads</p>", page: page) == nil, "a page without renditions")

        // api-host: the ready videos, each with its highest rendition, and the next page.
        let json = """
        {"kind":"videoList","totalResults":3,"items":[
         {"kind":"video","id":"v3","snippet":{"title":"Semi-final"},"status":{"uploadStatus":"processing"},"renditions":[],"watchUrl":"https://localhost:28086/watch/v3"},
         {"kind":"video","id":"v2","snippet":{"title":"Quarter-final"},"status":{"uploadStatus":"ready","privacyStatus":"public"},"fileDetails":{"bytes":5,"duration":61.5},
          "renditions":[{"height":720,"width":1280,"label":"720p","url":"https://localhost:28086/media/v2/720.mp4"},{"height":1080,"width":1920,"label":"1080p","url":"https://localhost:28086/media/v2/1080.mp4"}],"watchUrl":"https://localhost:28086/watch/v2"},
         {"kind":"video","id":"v1","snippet":{"title":"Rejected"},"status":{"uploadStatus":"rejected"},"renditions":[],"watchUrl":"https://localhost:28086/watch/v1"}],
         "nextPageToken":"abc"}
        """
        let api = try Offsite.apiHostPage(Data(json.utf8), destination: "api-host")
        check(api.next == "abc", "the next page")
        check(api.videos.count == 1 && api.videos[0].id == "v2", "ready videos only")
        check(api.videos[0].media == "https://localhost:28086/media/v2/1080.mp4" && api.videos[0].height == 1080 && api.videos[0].duration == 61.5, "the highest rendition and the duration")
        check(try Offsite.apiHostPage(Data(#"{"items":[]}"#.utf8), destination: "api-host").next == nil, "the last page")

        // Oldest first, each copy once.
        let video = { (id: String) in OffsiteVideo(destination: "form-host", id: id, title: id, page: "") }
        check(Offsite.order([video("3"), video("2"), video("2"), video("1")]).map(\.id) == ["1", "2", "3"], "oldest first, without duplicates")
        check(Offsite.unescape("a &amp; b &lt;c&gt; &#x27;d&#39; &unknown; &") == "a & b <c> 'd' &unknown; &", "character references")
        print("PASS: offsite copies: the list block, renditions, the API's pages and the order")
    }
}
