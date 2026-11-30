import * as path from "path";

import type { SessionRenewal, ShortTokens, SiteAuth, TokenBag } from "sdk";
import { CredentialStore } from "shared";
import logger from "../common/logger.js";
import { getConfig } from "../common/config.js";

// One account's session in memory, and its saves to the core's credential store (the
// durable session/<email>.json and the short-lived tokens in memory, read by every
// consumer of the site's credentials).
export class AuthContext {
    private readonly email: string;
    private readonly provider: SiteAuth;
    private readonly store: CredentialStore;
    private tokenBag: TokenBag | null = null;
    private durableSave: Promise<void> = Promise.resolve();
    private shortSave: Promise<void> = Promise.resolve();
    // The durable record (JSON) last queued for the disk; an equal one is not written again.
    private queuedDurable: string | null = null;

    constructor(email: string, provider: SiteAuth, store: CredentialStore = new CredentialStore(getConfig().sessionPath, getConfig().shortSessionPath)) {
        this.email = email;
        this.provider = provider;
        this.store = store;
    }

    public getRefreshToken(): string | null {
        return this.tokenBag?.refreshToken ?? null;
    }

    public getSessionToken(): string | null {
        return this.tokenBag?.sessionToken ?? null;
    }

    public getTokenBag(): TokenBag | null {
        return this.tokenBag;
    }

    public updateFromRefresh(result: SessionRenewal): boolean {
        if (!this.tokenBag) return false;
        // A request using the previous ST must not attach its late stream tokens
        // to this generation. AuthService checks this immutable owner identity.
        this.tokenBag = { ...this.tokenBag, sessionToken: result.newSessionToken,
            refreshToken: result.newRefreshToken ?? this.tokenBag.refreshToken,
            extras: { ...this.tokenBag.extras, ...result.extras } };
        return !!result.newRefreshToken;
    }

    public updateFromTokenData(result: ShortTokens): void {
        if (!this.tokenBag) return;
        this.tokenBag.extras = { ...this.tokenBag.extras, ...result.extras };
    }

    public updateFromLogin(bag: TokenBag): void {
        this.tokenBag = bag;
    }

    public async loadTokenFromFile(): Promise<boolean> {
        try {
            // A missing file is no session; any file the site's auth cannot read (torn, or
            // not a record) is reported.
            const record = await this.store.load(this.email);
            const bag = record === undefined ? null : this.provider.deserializeTokens(record as Record<string, unknown>);

            if (bag) {
                this.tokenBag = bag;
                return true;
            }
        } catch (error: any) {
            logger.error(`Failed to read session file for ${this.email} at ${this.store.path(this.email)}`, { error });
        }
        return false;
    }

    // Saves the session: its short-lived tokens to memory, and the rest durably when it
    // changed. Durable when it resolves: a rotated refresh token is on disk.
    public async saveTokenToFile(): Promise<void> {
        await Promise.all([this.queueShortSave(), this.queueDurableSave() ?? this.durableSave]);
    }

    // The short-lived-token refresh's save: its tokens to memory, and the disk only when the
    // refresh also brought a new session. An unchanged session never waits on the disk,
    // not even on a session save still being flushed.
    public async saveShortTokens(): Promise<void> {
        await Promise.all([this.queueShortSave(), this.queueDurableSave()]);
    }

    // The bag as it is now, split into its durable record and its short-lived tokens.
    private records(bag: TokenBag): { durable: Record<string, unknown>; short: Record<string, unknown> } {
        const durable = { ...this.provider.serializeTokens(bag) };
        const short: Record<string, unknown> = {};
        for (const field of this.provider.shortTokenFields) {
            if (field in durable) short[field] = durable[field];
            delete durable[field];
        }
        return { durable, short };
    }

    // Queues the durable record unless it equals the last one queued. The session and
    // short-token refresh loops can save at the same time: saves commit in the order they
    // were queued, so neither steals the other's temporary file or overwrites a newly
    // rotated refresh token with an older snapshot.
    private queueDurableSave(): Promise<void> | null {
        if (!this.tokenBag) return null;
        const { durable } = this.records(this.tokenBag);
        const serialized = JSON.stringify(durable);
        if (serialized === this.queuedDurable) return null;
        this.queuedDurable = serialized;
        const filePath = this.store.path(this.email);
        this.durableSave = this.durableSave.catch(() => {}).then(() => this.store.write(this.email, durable)).then(
            () => { logger.verbose(`Session for ${this.email} saved to ${path.basename(filePath)}`); },
            (error) => {
                // Not saved: the next save writes it again.
                if (this.queuedDurable === serialized) this.queuedDurable = null;
                logger.error(`Failed to save session file for ${this.email} at ${filePath}`, { error });
                throw error;
            },
        );
        return this.durableSave;
    }

    private queueShortSave(): Promise<void> {
        if (!this.tokenBag || this.provider.shortTokenFields.length === 0) return Promise.resolve();
        const { short } = this.records(this.tokenBag);
        this.shortSave = this.shortSave.catch(() => {}).then(() => this.store.writeShort(this.email, short)).catch((error) => {
            logger.error(`Failed to save short-lived tokens for ${this.email} at ${this.store.shortPath(this.email)}`, { error });
            throw error;
        });
        return this.shortSave;
    }
}
