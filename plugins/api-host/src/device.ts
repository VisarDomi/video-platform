import { requestSignal } from "sdk";
import type { ApiHostConfig } from "./config.js";

// A phone's own token family (the offsite browser's sign-in from the PC): a password login
// under the host's public client, whose rotating refresh token the phone then owns and
// renews by itself. The pipeline's family and its client secret never leave the PC; this
// login ends no other session (the host allows several).
export async function provisionDevice(config: ApiHostConfig, account: { readonly email: string; readonly password: string },
    stopSignal?: AbortSignal): Promise<{ cookies: Array<{ name: string; value: string; expires?: number }> }> {
    if (!config.deviceClientId) throw new Error("api-host: config.deviceClientId names no client for phones");
    const response = await fetch(`${config.baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "password", username: account.email, password: account.password, client_id: config.deviceClientId, client_secret: "" }),
        signal: requestSignal(config.requestTimeoutMs, stopSignal),
    });
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok || typeof body?.access_token !== "string" || typeof body.refresh_token !== "string" || typeof body.expires_in !== "number") {
        throw new Error(`api-host: the phone's login answered ${response.status}${typeof body?.error === "string" ? ` (${body.error})` : ""}`);
    }
    const now = Math.floor(Date.now() / 1000);
    return { cookies: [
        { name: "client_id", value: config.deviceClientId },
        { name: "refresh_token", value: body.refresh_token },
        { name: "access_token", value: body.access_token, expires: now + body.expires_in },
    ] };
}
