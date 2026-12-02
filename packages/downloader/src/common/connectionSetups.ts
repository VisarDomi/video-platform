import diagnosticsChannel from "node:diagnostics_channel";

// How long this process's new connections took to set up: the host name's lookup (DNS), then
// the TCP connect. A live capture opens connections all the time (hedged playlist requests,
// segments after a keep-alive lapses), and one that waits on a stalled lookup holds its poll
// up; a late poll's gap line names the slowest of the setups started since the previous poll.

interface Setup {
    startedAt: number;
    host: string | null;
    lookupMs: number | null;
    connectMs: number | null;
    error: string | null;
}

// Two minutes of setups: longer than any poll interval a gap line looks back over.
const KEEP_MS = 120_000;
const MAX_KEPT = 2_000;
const recent: Setup[] = [];
let watching = false;

function onSocket(message: unknown): void {
    const socket = (message as { socket?: NodeJS.EventEmitter } | null)?.socket;
    if (!socket) return;
    const setup: Setup = { startedAt: Date.now(), host: null, lookupMs: null, connectMs: null, error: null };
    socket.once("lookup", (error: NodeJS.ErrnoException | null, _address: unknown, _family: unknown, host: string) => {
        setup.lookupMs = Date.now() - setup.startedAt;
        setup.host = host ?? null;
        if (error) setup.error = error.code ?? error.message;
    });
    socket.once("connect", () => { setup.connectMs = Date.now() - setup.startedAt; });
    // Only a setup's own failure: a connected socket's later end (the HTTP client closing an
    // idle keep-alive connection with an informational error, UND_ERR_INFO) is not one.
    socket.once("error", (error: NodeJS.ErrnoException) => {
        if (setup.connectMs === null) setup.error ??= error.code ?? error.message;
    });
    recent.push(setup);
    const cutoff = Date.now() - KEEP_MS;
    while (recent.length > 0 && (recent[0].startedAt < cutoff || recent.length > MAX_KEPT)) recent.shift();
}

// Starts recording every client connection this process opens (once; later calls do nothing).
export function watchConnectionSetups(): void {
    if (watching) return;
    watching = true;
    diagnosticsChannel.subscribe("net.client.socket", onSocket);
}

// The slowest lookup and connect among the setups started at or after sinceMs, and the
// setups that failed, as gap-line fields; "" when none started. A setup still waiting
// counts with its time so far, marked "+" (still running).
export function connectionSetupsSince(sinceMs: number, now = Date.now()): string {
    let slowestLookup: { ms: number; host: string; running: boolean } | null = null;
    let slowestConnect: { ms: number; host: string; running: boolean } | null = null;
    const errors = new Map<string, number>();
    let count = 0;
    for (const setup of recent) {
        if (setup.startedAt < sinceMs) continue;
        count++;
        const host = setup.host ?? "?";
        if (setup.error) errors.set(setup.error, (errors.get(setup.error) ?? 0) + 1);
        const lookupRunning = setup.lookupMs === null && setup.connectMs === null && setup.error === null;
        const lookupMs = setup.lookupMs ?? (lookupRunning ? now - setup.startedAt : null);
        if (lookupMs !== null && (!slowestLookup || lookupMs > slowestLookup.ms)) slowestLookup = { ms: lookupMs, host, running: lookupRunning };
        // The connect alone: from the lookup's answer (or the start, for an address) to TCP.
        const connectRunning = setup.connectMs === null && setup.error === null && !lookupRunning;
        const connectEnd = setup.connectMs ?? (connectRunning ? now - setup.startedAt : null);
        if (connectEnd !== null) {
            const ms = connectEnd - (setup.lookupMs ?? 0);
            if (!slowestConnect || ms > slowestConnect.ms) slowestConnect = { ms, host, running: connectRunning };
        }
    }
    if (count === 0) return "";
    const field = (name: string, value: { ms: number; host: string; running: boolean } | null) =>
        value ? ` ${name}=${value.ms}ms${value.running ? "+" : ""}@${value.host}` : "";
    return ` newConnections=${count}${field("slowestLookup", slowestLookup)}${field("slowestConnect", slowestConnect)}`
        + (errors.size > 0 ? ` connectionErrors=${[...errors].map(([code, n]) => `${code}x${n}`).join(",")}` : "");
}
