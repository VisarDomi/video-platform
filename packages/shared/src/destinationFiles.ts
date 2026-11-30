import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { servicesDataRoot } from "./providerLayout.js";

// Where the pipeline keeps its ledger: $VIDEO_PIPELINE_DB, else <data root>/pipeline/pipeline.sqlite.
export function pipelineDatabasePath(): string {
    return process.env.VIDEO_PIPELINE_DB ?? path.join(servicesDataRoot, "pipeline", "pipeline.sqlite");
}

// A destination's own state folder (its signed-in session), beside the ledger:
// <pipeline data>/destinations/<id>. The pipeline creates it; the server reads it for a
// companion device's shared session.
export function destinationStateDir(id: string, databasePath = pipelineDatabasePath()): string {
    return path.join(path.dirname(databasePath), "destinations", id);
}

// The destinations' accounts (with their passwords), outside any checkout:
// $VIDEO_UPLOAD_PROVIDERS_FILE, else ~/.config/video-services/upload-providers.json.
export function uploadProvidersPath(): string {
    return process.env.VIDEO_UPLOAD_PROVIDERS_FILE ?? path.join(os.homedir(), ".config", "video-services", "upload-providers.json");
}

export interface UploadProvidersFile {
    version: 1;
    // Ignored: the active destination lives in the pipeline database.
    activeProvider?: unknown;
    providers: Partial<Record<string, { email?: string; username?: string; password: string }>>;
}

export function readUploadProvidersFile(filePath: string): UploadProvidersFile {
    const info = statSync(filePath);
    if (!info.isFile() || (info.mode & 0o077) !== 0) {
        throw new Error("Upload provider credentials must be a private file (chmod 600)");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(filePath, "utf8")); } catch {
        // JSON parser diagnostics may include the actual secret. Never expose them.
        throw new Error("Upload provider credentials file is not valid JSON");
    }
    if (!parsed || typeof parsed !== "object") throw new Error("Invalid upload provider configuration");
    const config = parsed as UploadProvidersFile;
    if (config.version !== 1 || !config.providers || typeof config.providers !== "object") {
        throw new Error("Upload provider configuration requires version 1 and providers");
    }
    return config;
}

// One destination's account from the credentials file.
export function readDestinationCredentials(filePath: string, id: string): { email: string; password: string } {
    const entry = readUploadProvidersFile(filePath).providers[id];
    const email = entry?.email ?? entry?.username;
    if (typeof email !== "string" || !email.trim() || typeof entry?.password !== "string" || !entry.password) {
        throw new Error(`${id} username/email and password are missing from the configured credentials file`);
    }
    return { email: email.trim(), password: entry.password };
}
