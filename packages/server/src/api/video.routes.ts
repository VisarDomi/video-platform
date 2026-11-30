import { Router, type Request, type Response } from "express";
import { promises as fs } from "node:fs";
import path from "path";
import os from "os";
import { promisify } from "node:util";
import zlib from "zlib";
import { libraryIndex } from "../services/video/library-index.js";
import * as moveService from "../services/video/move.service.js";
import * as editService from "../services/video/edit.service.js";
import { withRecordingMutation } from "../services/video/recordingMutations.js";
import * as utils from "../core/utils.js";
import { defaultProvider, getProviderPaths } from "../core/config.js";
import logger from "../core/logger.js";
import { DESTINATIONS, API } from "../core/constants.js";
import * as types from "../core/types.js";

const gzipAsync = promisify(zlib.gzip);
let cachedCert: Buffer | null = null;
const router = Router();

router.get("/cert", async (_req, res) => {
    try {
        if (!cachedCert) {
            const certPath = path.join(os.homedir(), ".local/share/mkcert", "rootCA.pem");
            cachedCert = await fs.readFile(certPath);
        }
        res.set({
            "Content-Disposition": 'attachment; filename="rootCA.pem"',
            "Content-Type": "application/x-x509-ca-cert",
        });
        res.send(cachedCert);
    } catch (error: any) {
        logger.error("Failed to read rootCA.pem", { message: error.message });
        res.status(500).json({ error: "Certificate not found on server" });
    }
});

function knownProvider(provider: string): boolean {
    try { getProviderPaths(provider); return true; } catch { return false; }
}

async function sendJSON(req: Request, res: Response, json: Buffer, gzip?: Buffer): Promise<void> {
    res.set({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", Vary: "Accept-Encoding" });
    if (/\bgzip\b/.test(req.get("Accept-Encoding") ?? "") && json.length > 1024) {
        const payload = gzip ?? await gzipAsync(json);
        res.set("Content-Encoding", "gzip");
        res.end(payload);
    } else {
        res.end(json);
    }
}

// The recordings of a provider, from the library index (services/video/library-index.ts):
// the whole list (encoded once per revision, gzipped, 304 when unchanged), or with `after`
// only the names after it.
router.get("/videos", async (req, res) => {
    const provider = (req.query.provider as string) || defaultProvider();
    if (!knownProvider(provider)) return res.status(400).json({ error: `Unknown provider: ${provider}` });
    try {
        const index = libraryIndex(provider);
        const after = req.query.after as string | undefined;
        if (after) return void await sendJSON(req, res, Buffer.from(JSON.stringify(await index.videos(after))));
        const encoded = await index.encodedList();
        const etag = `W/"${index.epoch}-${encoded.revision}"`;
        res.set("ETag", etag);
        if (req.get("If-None-Match") === etag) return res.status(304).end();
        await sendJSON(req, res, encoded.json, encoded.gzip);
    } catch (error: any) {
        logger.error("Failed to retrieve videos", { error });
        res.status(500).json({ error: "Failed to retrieve videos" });
    }
});

// What changed since a revision: `?provider=&epoch=&since=&wait=<seconds, at most 25>`. With
// nothing new it waits for the next change (long polling). A client without a revision, of
// another epoch (the server restarted) or too far behind gets the whole list instead.
router.get("/videos/changes", async (req, res) => {
    const provider = (req.query.provider as string) || defaultProvider();
    if (!knownProvider(provider)) return res.status(400).json({ error: `Unknown provider: ${provider}` });
    try {
        const since = req.query.since === undefined ? undefined : Number(req.query.since);
        const safeSince = Number.isSafeInteger(since) ? since : undefined;
        const epoch = req.query.epoch as string | undefined;
        const wait = Math.min(25, Math.max(0, Number(req.query.wait) || 0)) * 1000;
        const index = libraryIndex(provider);
        await index.start();
        if (index.needsFullSnapshot(safeSince, epoch)) {
            const encoded = await index.encodedFullChanges();
            await sendJSON(req, res, encoded.json, encoded.gzip);
            return;
        }
        let closed = false;
        req.on("close", () => { closed = true; });
        const changes = await index.changes(safeSince, epoch, wait);
        if (closed) return;
        await sendJSON(req, res, Buffer.from(JSON.stringify(changes)));
    } catch (error: any) {
        logger.error("Failed to retrieve video changes", { error });
        res.status(500).json({ error: "Failed to retrieve video changes" });
    }
});

router.post("/edit", async (req, res) => {
    const { filename, segments, provider }: { filename: string; segments: string[], provider?: string } = req.body;
    const targetProvider = provider || defaultProvider();

    if (!filename || !segments || segments.length === 0) {
        logger.warn(`[api/edit] rejected: filename=${filename ?? "missing"} segments=${segments?.length ?? "missing"} provider=${targetProvider}`);
        return res.status(400).send(API.MESSAGES.INVALID_REQUEST_FILENAME_SEGMENTS_REQUIRED);
    }

    logger.debug(`[api/edit] request: filename=${filename} segments=${segments.length} provider=${targetProvider}`);

    try {
        await withRecordingMutation(targetProvider, filename, async () => {
            const ref = await utils.resolveVideo(filename, targetProvider);
            await editService.editVideo(ref, segments);
            await libraryIndex(targetProvider).refresh();
        });
        res.json({ success: true });
    } catch (error: any) {
        if (error.name === "FileNotFoundError") {
            return res.status(404).json({ success: false, error: error.message });
        }
        if (error.name === "EditConflictError") {
            logger.warn(`[api/edit] refused: ${error.message}`);
            return res.status(409).json({ success: false, error: error.message });
        }
        logger.error(`[api/edit] failed: filename=${filename} provider=${targetProvider}`, { message: error.message });
        res.status(500).json({ success: false, error: error.message });
    }
});

// A move's destination as a request names it. The phone apps installed in production still
// name the backup "original" (POST /api/videos/:filename/original) until they are re-pushed,
// so that name is accepted here, at the HTTP boundary, and nowhere past it.
export function requestedDestination(value: unknown): types.Destination | null {
    if (value === "original") return DESTINATIONS.BACKUP;
    return value === DESTINATIONS.TRASH || value === DESTINATIONS.BACKUP || value === DESTINATIONS.EDITED ? value : null;
}

// Moves a recording: to the trash, to edited/ (save) or back to the backup.
router.post("/videos/:filename/:destination", async (req, res) => {
    const { filename } = req.params as { filename: string };
    const destination = requestedDestination(req.params.destination);
    const provider = (req.query.provider as string) || defaultProvider();

    if (!filename || !destination) {
        return res.status(400).send(API.MESSAGES.INVALID_REQUEST_DESTINATION);
    }
    try {
        await withRecordingMutation(provider, filename, async () => {
            const ref = await utils.resolveVideo(filename, provider);
            await moveService.moveVideo(ref, destination);
            await libraryIndex(provider).refresh();
        });
        res.json({ success: true });
    } catch (error: any) {
        if (error.name === "FileNotFoundError") {
            return res.status(404).json({ success: false, error: error.message });
        }
        logger.error(`Error moving:`, { message: error.message });
        res.status(500).json({ success: false, error: error.message });
    }
});

export default router;
