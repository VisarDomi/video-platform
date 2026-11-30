import type { DownloadListAdapter } from "sdk";

// The download-list bar's page code (packages/live-extensions): a channel page is /<name>,
// by the channel's current name, with the channel in <main data-channel-id data-status>. The
// bar takes the numeric ID, which outlives renames (the catalog resolves it to the name).
// The simulated sites share a host, so the page's own markup tells this site's pages from
// the others'.
export const adapter: DownloadListAdapter = {
    identify(): string | null {
        if (!/^\/[A-Za-z0-9_.-]{1,64}\/?$/.test(location.pathname)) return null;
        const channel = document.querySelector("main[data-channel-id][data-status]")?.getAttribute("data-channel-id");
        return channel && /^\d+$/.test(channel) ? channel : null;
    },
};
