// POST /api/videos/:filename/:destination moves a recording between the backup, edited/ and
// the trash. Installed phone apps still name the backup "original"; that name is accepted too.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const sandbox = await mkdtemp(path.join(tmpdir(), "video-move-route-"));
process.env.HOME = path.join(sandbox, "home");
process.env.VIDEO_SERVICES_DATA_ROOT = path.join(sandbox, "data");
process.env.VIDEO_DOWNLOADS_ROOT = path.join(sandbox, "downloads");
test.after(() => rm(sandbox, { recursive: true, force: true }));

const { default: express } = await import("express");
const { configureProviders, getProviderPaths } = await import("../dist/core/config.js");
const { default: videoRoutes, requestedDestination } = await import("../dist/api/video.routes.js");
const { libraryIndex } = await import("../dist/services/video/library-index.js");

const present = (folder) => access(folder).then(() => true, () => false);

test("a request's destination: backup, edited and trash, with the installed apps' \"original\" read as backup", () => {
    assert.equal(requestedDestination("backup"), "backup");
    assert.equal(requestedDestination("original"), "backup");
    assert.equal(requestedDestination("edited"), "edited");
    assert.equal(requestedDestination("trash"), "trash");
    for (const other of ["Original", "downloaded", "", undefined, ["backup"]]) assert.equal(requestedDestination(other), null);
});

test("a recording returns to the backup by either name, and an unknown destination is refused", async (t) => {
    configureProviders(["live-a"]);
    const paths = getProviderPaths("live-a");
    const name = "2026-11-30 120000 alice";
    await mkdir(path.join(paths.edited, name), { recursive: true });
    await writeFile(path.join(paths.edited, name, "playlist.m3u8"), "#EXTM3U\n#EXTINF:1,\n0.ts\n#EXT-X-ENDLIST\n");
    await writeFile(path.join(paths.edited, name, "0.ts"), "segment");

    const app = express();
    app.use(express.json());
    app.use("/api", videoRoutes);
    const server = app.listen(0, "127.0.0.1");
    t.after(async () => {
        await libraryIndex("live-a").stop();
        await new Promise((resolve) => server.close(resolve));
    });
    await new Promise((resolve) => server.once("listening", resolve));
    const move = (destination) => fetch(`http://127.0.0.1:${server.address().port}/api/videos/${encodeURIComponent(name)}/${destination}?provider=live-a`, { method: "POST" });

    const legacy = await move("original");
    assert.equal(legacy.status, 200);
    assert.deepEqual(await legacy.json(), { success: true });
    assert.equal(await present(path.join(paths.downloaded, name)), true);
    assert.equal(await present(path.join(paths.edited, name)), false);

    assert.equal((await move("edited")).status, 200);
    assert.equal(await present(path.join(paths.edited, name)), true);

    assert.equal((await move("backup")).status, 200);
    assert.equal(await present(path.join(paths.downloaded, name)), true);
    assert.equal(await present(path.join(paths.edited, name)), false);

    const refused = await move("downloaded");
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /trash, backup, edited/);
    assert.equal(await present(path.join(paths.downloaded, name)), true);
});
