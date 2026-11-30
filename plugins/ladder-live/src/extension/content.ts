import type { DownloadListAdapter } from "sdk";

// The download-list bar's page code (packages/live-extensions): a channel page is /<numeric
// id> with the channel in <main data-channel-id data-live>, and its ID is what the download
// list takes. The simulated sites share a host, so the page's own markup tells this site's
// pages from the others'.
export const adapter: DownloadListAdapter = {
    identify(): string | null {
        if (!/^\/\d+\/?$/.test(location.pathname)) return null;
        const channel = document.querySelector("main[data-channel-id][data-live]")?.getAttribute("data-channel-id");
        return channel && /^\d+$/.test(channel) ? channel : null;
    },
};
