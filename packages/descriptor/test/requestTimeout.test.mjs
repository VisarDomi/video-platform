import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { descriptorConfig } from "../dist/config.js";
import { chooseVideoFps } from "../dist/media.js";
import { descriptionRequestTimeoutMs, requestDescription } from "../dist/model-client.js";

const FIXED_TIMEOUT_MS = 25 * 60_000;
const fpsFor = (durationSeconds) => chooseVideoFps(durationSeconds, 115_000, 70.5, 4);

test("a 90-minute video is allowed the time its description needs, not the fixed 25 minutes", () => {
    // A 5435 s recording at its chosen frame rate (118k prompt tokens): the server spent
    // about 840 s decoding and was 92% through the prompt at 165 tokens/s when the fixed
    // 1500 s timeout cancelled it, so it needed about 1560 s.
    const durationSeconds = 5435.06;
    const allowed = descriptionRequestTimeoutMs(durationSeconds, fpsFor(durationSeconds), 70.5, FIXED_TIMEOUT_MS);
    assert.ok(allowed > 1560_000 * 1.5, `allowed ${allowed} ms`);
});

test("short videos keep the fixed timeout as their floor", () => {
    for (const durationSeconds of [12, 300, 900]) {
        assert.equal(descriptionRequestTimeoutMs(durationSeconds, fpsFor(durationSeconds), 70.5, FIXED_TIMEOUT_MS), FIXED_TIMEOUT_MS);
    }
});

test("the allowance grows with the video's length at the same token budget", () => {
    let previous = 0;
    for (const durationSeconds of [3600, 5400, 7200, 10_800]) {
        const allowed = descriptionRequestTimeoutMs(durationSeconds, fpsFor(durationSeconds), 70.5, FIXED_TIMEOUT_MS);
        assert.ok(allowed > previous, `${durationSeconds} s: ${allowed} ms`);
        previous = allowed;
    }
});

test("nonsense inputs are refused", () => {
    assert.throws(() => descriptionRequestTimeoutMs(0, 1), /durationSeconds/);
    assert.throws(() => descriptionRequestTimeoutMs(60, Number.NaN), /fps/);
});

test("requestDescription waits as long as it is told to, and no longer", async (t) => {
    const server = http.createServer((request, response) => {
        request.resume();
        request.on("end", () => setTimeout(() => {
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: "t", description: "d" }) } }] }));
        }, 300));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const originalUrl = descriptorConfig.modelUrl;
    descriptorConfig.modelUrl = `http://127.0.0.1:${server.address().port}`;
    t.after(() => { descriptorConfig.modelUrl = originalUrl; });

    await assert.rejects(requestDescription("file://clip.mp4", 1, "describe", 100), /timed out after 0s/);
    const result = await requestDescription("file://clip.mp4", 1, "describe", 5_000);
    assert.equal(result.description.title, "t");
});
