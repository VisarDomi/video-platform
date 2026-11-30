// The send-to-PC extension's page code on a file page (/f/<id>): the page's Download button
// sends the page to the PC's file-host queue instead, and says how the PC's copy is doing.
// The site's own download stays one long press away (a modified click is left alone).
declare const browser: { runtime: { sendMessage(message: unknown): Promise<unknown> } };

interface Job { state: "queued" | "downloading" | "complete" | "failed"; bytes: number; total?: number; error?: string }
interface Reply { ok: boolean; status: number; job?: Job | null }

const button = document.querySelector<HTMLAnchorElement>("a#download[data-file-id]");
if (button) {
    const original = button.textContent ?? "Download";
    let job: Job | null = null;
    let sending = false;
    let unreachable = false;

    const label = (): string => {
        if (sending) return "Sending to the PC…";
        if (unreachable) return "PC unreachable: tap to retry";
        if (!job) return "Download to the PC";
        if (job.state === "complete") return "On the PC ✓";
        if (job.state === "failed") return `Failed on the PC: tap to retry${job.error ? ` (${job.error})` : ""}`;
        if (job.state === "downloading" && job.total) return `Downloading on the PC: ${Math.floor((job.bytes / job.total) * 100)}%`;
        return job.state === "downloading" ? "Downloading on the PC…" : "Queued on the PC";
    };
    const paint = () => {
        button.textContent = label();
        button.title = `${original}: to the PC's file-host folder`;
    };
    const ask = async (action: "status" | "download") => {
        const reply = await (browser.runtime.sendMessage({ action }) as Promise<Reply | undefined>).catch(() => undefined);
        unreachable = !reply || reply.status === 0 || reply.status >= 500;
        if (reply?.ok && reply.job) job = reply.job;
        else if (reply?.status === 404) job = null;
        paint();
    };
    let polling: number | undefined;
    const poll = () => {
        if (polling !== undefined) return;
        polling = window.setInterval(async () => {
            await ask("status");
            if (!job || job.state === "complete" || job.state === "failed") { window.clearInterval(polling); polling = undefined; }
        }, 2000);
    };

    button.addEventListener("click", async (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (sending || (job && job.state !== "failed")) return;
        sending = true;
        paint();
        try { await ask("download"); } finally { sending = false; paint(); }
        poll();
    }, true);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) void ask("status").then(poll); });
    paint();
    void ask("status").then(() => { if (job && (job.state === "queued" || job.state === "downloading")) poll(); });
}
