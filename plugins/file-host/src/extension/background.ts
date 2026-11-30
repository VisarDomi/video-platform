// The send-to-PC extension's background page, built by packages/live-extensions (kind
// "send-to-pc"): the PC's file-host service and this host's API path are build inputs. It
// talks to the PC for the page, so the page's own security policy never applies, and it
// answers only this host's file pages.
declare const __PC_SERVER__: string;
declare const __API_PATH__: string;
declare const browser: { runtime: { onMessage: { addListener(listener: (message: unknown, sender: { url?: string }) => Promise<unknown> | undefined): void } } };

const FILE_PAGE = /^\/f\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

// The page the message came from, when it is one of this host's file pages.
function filePage(value: string | undefined): URL | null {
    try {
        const url = new URL(value ?? "");
        url.pathname = url.pathname.replace(/\/$/, "");
        return url.protocol === "https:" && FILE_PAGE.test(url.pathname) ? url : null;
    } catch {
        return null;
    }
}

browser.runtime.onMessage.addListener((raw, sender) => {
    const message = raw as { action?: string };
    const page = filePage(sender?.url);
    if (!page) return undefined;
    if (message.action === "status") return status(page);
    if (message.action === "download") {
        return request("/downloads", { method: "POST", headers: { "Content-Type": "application/json", "X-Video-Download": "1" },
            body: JSON.stringify({ url: `${page.origin}${page.pathname}` }) });
    }
    return undefined;
});

// The PC's job for this page, by the key the PC gives it: the first 24 hex digits of the
// SHA-256 of the page's path.
async function status(page: URL) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(page.pathname));
    const id = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24);
    return request(`/downloads/${id}`);
}

async function request(path: string, init: RequestInit = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), init.method === "POST" ? 10_000 : 5000);
    try {
        const response = await fetch(`${__PC_SERVER__}${__API_PATH__}${path}`, { ...init, cache: "no-store", signal: controller.signal });
        return { ok: response.ok, status: response.status, job: await response.json().catch(() => null) };
    } catch {
        return { ok: false, status: 0 };
    } finally {
        clearTimeout(timeout);
    }
}
