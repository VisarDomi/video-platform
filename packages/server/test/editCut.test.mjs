import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// The server's folders and its state follow these; set before any of its modules load.
const home = await mkdtemp(path.join(os.tmpdir(), "edit-cut-"));
process.env.HOME = home;
process.env.VIDEO_DOWNLOADS_ROOT = path.join(home, "downloads");
process.env.VIDEO_SERVICES_DATA_ROOT = path.join(home, "services");
test.after(() => rm(home, { recursive: true, force: true }));

const { configureProviders, getProviderPaths } = await import("../dist/core/config.js");
const { resolveVideo } = await import("../dist/core/utils.js");
const { editVideo, recoverInterruptedEdits } = await import("../dist/services/video/edit.service.js");
const { withRecordingMutation } = await import("../dist/services/video/recordingMutations.js");

const PROVIDER = "live-a";
configureProviders([PROVIDER]);
const paths = getProviderPaths(PROVIDER);
const database = path.join(home, "finalization.sqlite");
const options = { finalizationDatabasePath: database };

const segment = (index) => `${index}_stream_${index}.ts`;

async function recording(name, count) {
    const folder = path.join(paths.downloaded, name);
    await mkdir(folder, { recursive: true });
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:0"];
    for (let index = 0; index < count; index++) {
        lines.push("#EXTINF:1,", segment(index));
        await writeFile(path.join(folder, segment(index)), `bytes of ${index}`);
    }
    lines.push("#EXT-X-ENDLIST");
    await writeFile(path.join(folder, "playlist.m3u8"), `${lines.join("\n")}\n`);
    return folder;
}

// What the /edit route does for one request.
function cutRequest(name, keep) {
    return withRecordingMutation(PROVIDER, name, async () => editVideo(await resolveVideo(name, PROVIDER), keep, options));
}

async function segmentsIn(folder) {
    return (await readdir(folder)).filter((entry) => entry.endsWith(".ts")).sort();
}

test("a cut sent twice at once is applied once, and no segment is left behind", async () => {
    const name = "2026-11-27 155947 channel-a";
    await recording(name, 40);
    const keep = Array.from({ length: 10 }, (_, offset) => segment(30 + offset));

    const answers = await Promise.all([cutRequest(name, keep), cutRequest(name, keep)]);

    assert.deepEqual(answers, ["cut", "already-cut"]);
    assert.deepEqual(await segmentsIn(path.join(paths.edited, name)), [...keep].sort());
    assert.equal((await segmentsIn(path.join(paths.trash, name))).length, 30);
    assert.deepEqual((await readdir(paths.edited)).filter((entry) => entry.startsWith(".")), []);
    await assert.rejects(readdir(path.join(paths.downloaded, name)), { code: "ENOENT" });
});

test("a cut that names no segment of the recording is refused, not answered as done", async () => {
    const name = "2026-11-27 160000 channel-b";
    const folder = await recording(name, 5);
    await assert.rejects(cutRequest(name, [segment(7), segment(8)]), { name: "EditConflictError" });
    assert.equal((await segmentsIn(folder)).length, 5);
});

test("a different cut of an already-cut recording is refused", async () => {
    const name = "2026-11-27 161000 channel-c";
    await recording(name, 6);
    assert.equal(await cutRequest(name, [segment(0), segment(1)]), "cut");
    await assert.rejects(cutRequest(name, [segment(2)]), { name: "EditConflictError" });
    assert.deepEqual(await segmentsIn(path.join(paths.edited, name)), [segment(0), segment(1)]);
});

test("a cut a power cut interrupted mid-build is undone at the next start: every segment returns", async () => {
    const name = "2026-11-27 162000 channel-d";
    const source = await recording(name, 8);
    // The state a power cut leaves after three of the four kept segments moved.
    const building = path.join(paths.edited, ".building-interrupted");
    await mkdir(building, { recursive: true });
    for (const index of [4, 5, 6]) {
        await rm(path.join(source, segment(index)));
        await writeFile(path.join(building, segment(index)), `bytes of ${index}`);
    }
    await writeFile(path.join(paths.edited, ".edit-interrupted.json"),
        JSON.stringify({ version: 1, source, building, final: path.join(paths.edited, name) }));

    await recoverInterruptedEdits([PROVIDER], options);

    assert.deepEqual(await segmentsIn(source), Array.from({ length: 8 }, (_, index) => segment(index)).sort());
    assert.equal(await readFile(path.join(source, segment(5)), "utf8"), "bytes of 5");
    assert.deepEqual((await readdir(paths.edited)).filter((entry) => entry.startsWith(".")), []);
    // The recording can be cut again afterwards.
    assert.equal(await cutRequest(name, [segment(4), segment(5)]), "cut");
});

test("a cut a power cut interrupted after publishing moves the rest of its backup to the trash at the next start", async () => {
    const name = "2026-11-27 163000 channel-e";
    const source = await recording(name, 4);
    const final = path.join(paths.edited, name);
    await mkdir(final, { recursive: true });
    for (const index of [2, 3]) {
        await rm(path.join(source, segment(index)));
        await writeFile(path.join(final, segment(index)), `bytes of ${index}`);
    }
    await writeFile(path.join(final, "playlist.m3u8"), `#EXTM3U\n#EXTINF:1,\n${segment(2)}\n#EXTINF:1,\n${segment(3)}\n#EXT-X-ENDLIST\n`);
    await writeFile(path.join(paths.edited, ".edit-published.json"),
        JSON.stringify({ version: 1, source, building: path.join(paths.edited, ".building-published"), final }));

    await recoverInterruptedEdits([PROVIDER], options);

    await assert.rejects(readdir(source), { code: "ENOENT" });
    assert.deepEqual(await segmentsIn(path.join(paths.trash, name)), [segment(0), segment(1)]);
    assert.deepEqual(await segmentsIn(final), [segment(2), segment(3)]);
    assert.deepEqual((await readdir(paths.edited)).filter((entry) => entry.startsWith(".")), []);
});
