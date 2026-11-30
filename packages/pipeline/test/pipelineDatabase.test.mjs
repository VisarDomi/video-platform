import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PipelineDatabase, calendarMonth, retainedEvidence } from "../dist/db/pipelineDatabase.js";
import { createDryRunUploadPlan } from "../dist/upload/dryRunPlan.js";
import { PipelineOrchestrator } from "../dist/scheduler/orchestrator.js";
import { UploadCoordinator, UploadTransportError } from "../dist/upload/uploadCoordinator.js";
import { REQUEST_OVERHEAD_RESERVATION_BYTES } from "../dist/domain/uploadBudget.js";

async function databaseFixture(t, closeAfter = true) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "video-pipeline-db-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, "pipeline.sqlite");
    const database = new PipelineDatabase(databasePath);
    if (closeAfter) t.after(() => database.close());
    return { database, databasePath, directory };
}

function input(directory, suffix = "one") {
    const sourcePath = path.join(directory, suffix);
    return {
        provider: "live-a",
        sourceKind: "edited",
        sourcePath,
        playlistPath: path.join(sourcePath, "playlist.m3u8"),
        sourceFingerprint: `fingerprint-${suffix}`,
        durationSeconds: 600,
    };
}

function advanceToRemuxed(database, id) {
    database.transition(id, "server_ready", "remuxed");
}

function advanceToMetadataReady(database, recording, directory, sizeBytes = 1_000) {
    advanceToRemuxed(database, recording.id);
    const sha256 = "a".repeat(64);
    database.saveArtifact(recording.id, {
        path: path.join(directory, `${recording.id}.mp4`),
        sizeBytes,
        sha256,
        validatedAt: new Date("2026-08-12T08:00:00Z").toISOString(),
    });
    database.saveDescription(recording.id, {
        artifactSha256: sha256,
        promptVersion: "test-v1",
        fps: 2,
        output: { title: "Specific test title", description: "A concrete test description for metadata.", tags: ["room", "standing"] },
        evidencePath: path.join(directory, "evidence.json"),
    });
    database.saveProvenance(recording.id, {
        observedIdentifier: "alias",
        status: "resolved",
        streamerId: "streamer-id",
        alias: "alias",
        streamerUrl: "https://live-a.example/streamer-id",
        aliasUrl: "https://live-a.example/alias",
        reason: null,
        updatedAt: new Date("2026-08-12T08:00:00Z").toISOString(),
    });
    database.saveUploadMetadata(recording.id, {
        title: `Specific test title [${path.basename(directory)}]`,
        description: "A concrete test description.\n\nRecorded: unknown\nSource: https://live-a.example/streamer-id",
        tags: ["live-a", "tennis", "room"],
    });
    database.recordResolutionPolicyAssessment(recording.id, "resolution-policy-v6: test fixture");
    return database.get(recording.id);
}

test("schema initialization is idempotent and discovery deduplicates across restarts", async (t) => {
    const { database, databasePath, directory } = await databaseFixture(t, false);
    const first = database.discover(input(directory));
    const second = database.discover(input(directory));
    assert.equal(first.id, second.id);
    assert.equal(database.list().length, 1);
    assert.equal(database.getProductionVersion(), "production-v6");
    assert.equal(database.integrityCheck(), "ok");

    database.close();
    const reopened = new PipelineDatabase(databasePath);
    assert.equal(reopened.list().length, 1);
    assert.equal(reopened.integrityCheck(), "ok");
    reopened.close();
});

test("production rollover retires workflow state while preserving quota, overrides, and campaign configuration", async (t) => {
    const { database, databasePath, directory } = await databaseFixture(t, false);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 1_000);
    database.saveManualProvenance(recording.id, {
        observedIdentifier: "alias",
        streamerId: "manual-id",
        alias: "alias",
        streamerUrl: "https://example.test/manual-id",
    });
    database.configureCampaign("live-c", 123_456_789);
    const now = new Date("2026-08-30T10:00:00Z");
    const reservation = database.reserveUpload(recording.id, 1_000, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.finishUploadAttempt(attempt, {
        status: "accepted",
        transmittedBytes: 900,
        remoteId: "old-remote",
        remoteUrl: "https://example.test/old-remote",
    }, now);
    database.markRemoteVerified(recording.id, "old-remote", "https://example.test/old-remote", now);
    database.close();

    const raw = new DatabaseSync(databasePath);
    raw.prepare("UPDATE production_version SET version = 'legacy-production-v1' WHERE id = 1").run();
    raw.close();
    const reopened = new PipelineDatabase(databasePath);
    const plan = reopened.planProductionRollover();
    assert.equal(plan.required, true);
    assert.equal(plan.recordingCount, 1);
    assert.equal(plan.remoteUploadCount, 1);
    const leased = reopened.claimRecording(
        recording.id,
        ["upload_verified"],
        "still-running-old-worker",
        60_000,
    );
    assert.equal(leased?.id, recording.id);
    assert.equal(reopened.planProductionRollover().leasedRecordingCount, 1);
    assert.throws(() => reopened.commitProductionRollover(), /refuses 1 leased recording/);
    reopened.releaseLease(recording.id, "still-running-old-worker");
    assert.equal(plan.preservedBandwidthBytes, 900);
    assert(plan.ownedPaths.includes(path.resolve(path.join(directory, `${recording.id}.mp4`))));

    const rollover = reopened.commitProductionRollover();
    assert.equal(rollover.rolledOver, true);
    assert.equal(reopened.getProductionVersion(), "production-v6");
    assert.deepEqual(reopened.list(), []);
    assert.deepEqual(reopened.uploadUsage("2026-08"), { spent: 900, reserved: 0 });
    assert.equal(reopened.getProvenanceOverride("live-a", "alias")?.streamerId, "manual-id");
    assert.equal(reopened.getCampaignControl().providerFilter, "live-c");
    assert.equal(reopened.getCampaignControl().dailyUploadLimitBytes, 123_456_789);
    assert.deepEqual(reopened.listProductionRollovers().map((row) => ({
        fromVersion: row.fromVersion,
        toVersion: row.toVersion,
        retiredRecordings: row.retiredRecordings,
        retiredRemoteUploads: row.retiredRemoteUploads,
    })), [{
        fromVersion: "legacy-production-v1",
        toVersion: "production-v6",
        retiredRecordings: 1,
        retiredRemoteUploads: 1,
    }]);
    assert.equal(reopened.commitProductionRollover().rolledOver, false);
    reopened.close();
    const archive = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(archive.prepare("SELECT COUNT(*) AS count FROM retired_recordings").get().count, 1);
    assert.equal(archive.prepare("SELECT COUNT(*) AS count FROM retired_upload_attempts").get().count, 1);
    assert.equal(archive.prepare("SELECT COUNT(*) AS count FROM retired_remote_uploads").get().count, 1);
    archive.close();
});

test("production rollover refuses an upload that is still in flight", async (t) => {
    const { database, databasePath, directory } = await databaseFixture(t, false);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 1_000);
    const now = new Date("2026-08-30T10:00:00Z");
    const reservation = database.reserveUpload(recording.id, 1_000, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.close();
    const raw = new DatabaseSync(databasePath);
    raw.prepare("UPDATE production_version SET version = 'legacy-production-v1' WHERE id = 1").run();
    raw.close();

    const reopened = new PipelineDatabase(databasePath);
    assert.equal(reopened.planProductionRollover().activeUploadCount, 1);
    assert.throws(() => reopened.commitProductionRollover(), /1 active upload/);
    reopened.finishUploadAttempt(attempt, {
        status: "failed",
        transmittedBytes: 0,
        error: "test stopped before rollover",
    }, now);
    assert.equal(reopened.commitProductionRollover().rolledOver, true);
    reopened.close();
});

test("changed source fingerprints block downstream reuse", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const changed = database.discover({ ...input(directory), sourceFingerprint: "changed" });
    assert.equal(changed.state, "blocked");
    assert.match(changed.blockReason, /source changed/);
});

test("leases prevent duplicate claims and expired leases are recoverable", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const now = new Date("2026-08-12T08:00:00Z");
    assert.equal(database.claimNext(["server_ready"], "worker-a", 1_000, now)?.id, recording.id);
    assert.equal(database.claimNext(["server_ready"], "worker-b", 1_000, now), null);
    assert.equal(
        database.claimNext(["server_ready"], "worker-b", 1_000, new Date(now.getTime() + 1_001))?.id,
        recording.id,
    );
    assert.throws(() => database.releaseLease(recording.id, "worker-a"), /not owned/);
    database.releaseLease(recording.id, "worker-b");
});

test("state transitions cannot skip, reverse, or double-complete stages", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    assert.throws(() => database.transition(recording.id, "server_ready", "described"), /Invalid pipeline transition/);
    database.transition(recording.id, "server_ready", "remuxed");
    assert.throws(() => database.transition(recording.id, "server_ready", "remuxed"), /expected state/);
    assert.throws(() => database.transition(recording.id, "remuxed", "server_ready"), /Invalid pipeline transition/);
});

test("description evidence must name the exact validated artifact hash", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToRemuxed(database, recording.id);
    database.saveArtifact(recording.id, {
        path: path.join(directory, "artifact.mp4"),
        sizeBytes: 100,
        sha256: "b".repeat(64),
        validatedAt: new Date().toISOString(),
    });
    assert.throws(() => database.saveDescription(recording.id, {
        artifactSha256: "c".repeat(64),
        promptVersion: "test",
        fps: 1,
        output: {},
        evidencePath: path.join(directory, "evidence.json"),
    }), /does not match/);
    assert.equal(database.get(recording.id)?.state, "artifact_valid");
});

test("named artifact variants coexist without changing canonical state or artifact", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    assert.equal(recording.state, "server_ready");
    const variant = database.saveArtifactVariant(recording.id, "upscale1080p", {
        path: path.join(directory, `${recording.id}.upscale1080p.mp4`),
        sizeBytes: 2_000,
        sha256: "d".repeat(64),
        validatedAt: new Date("2026-08-28T08:00:00Z").toISOString(),
    }, 300, 10);
    assert.equal(variant.variant, "upscale1080p");
    assert.equal(variant.sourceFrameCount, 300);
    assert.equal(variant.droppedSourceFrames, 10);
    assert.equal(database.getArtifact(recording.id), null);
    assert.equal(database.get(recording.id)?.state, "server_ready");
    assert.deepEqual(database.listArtifactVariants(recording.id), [variant]);
    assert.throws(() => database.saveArtifactVariant(recording.id, "upscale1440p", {
        path: path.join(directory, `${recording.id}.upscale1440p.mp4`),
        sizeBytes: 2_000,
        sha256: "e".repeat(64),
        validatedAt: new Date().toISOString(),
    }, 10, 10), /valid source and dropped frame counts/);
});

test("the allowance releases one daily amount per local day and carries it over inside the month", async (t) => {
    const { database } = await databaseFixture(t);
    const gb = 1_000_000_000;
    const daily = 25 * gb;
    // Nothing spent: the twice-a-day cap (50 GB) binds from day 2; on day 1 only 25 GB exist.
    for (const [instant, room] of [
        ["2026-10-31T22:59:59.999Z", 50],   // Oct 31 in Tirana: released 775, capped at 50
        ["2026-10-31T23:00:00.000Z", 25],   // Nov 1 in Tirana
        ["2026-11-01T22:59:59.999Z", 25],
        ["2026-11-01T23:00:00.000Z", 50],   // Nov 2
        ["2026-06-30T21:59:59.999Z", 50],   // summer time: Jun 30
        ["2026-06-30T22:00:00.000Z", 25],   // Jul 1
    ]) {
        const now = new Date(instant);
        assert.equal(database.canReserve(room * gb, now, "Europe/Tirane", daily), true, instant);
        assert.equal(database.canReserve(room * gb + 1, now, "Europe/Tirane", daily), false, instant);
    }
    const budget = database.uploadBudget(new Date("2026-11-24T10:00:00Z"), "Europe/Tirane", daily);
    assert.deepEqual({ uplink: budget.uplink, day: budget.localDay, date: budget.localDate, released: budget.releasedBytes,
        available: budget.availableBytes, today: budget.todayRoomBytes, remaining: budget.remainingBytes },
    { uplink: "home", day: 24, date: "2026-11-24", released: 600 * gb, available: 600 * gb, today: 50 * gb, remaining: 50 * gb });
});

test("spent and reserved bytes count per uplink, per month and per local day", async (t) => {
    const { database, databasePath, directory } = await databaseFixture(t);
    const first = database.discover(input(directory, "budget-one"));
    const second = database.discover(input(directory, "budget-two"));
    const third = database.discover(input(directory, "budget-three"));
    for (const recording of [first, second, third]) advanceToMetadataReady(database, recording, directory, 1_000);
    const gb = 1_000_000_000;
    const daily = 25 * gb;
    const tz = "Europe/Tirane";
    // Nov 3, 10:00 in Tirana: 75 GB released, 50 GB room today.
    const day3 = new Date("2026-11-03T09:00:00Z");
    const reservation = database.reserveUpload(first.id, 40 * gb, day3, tz, daily);
    assert.equal(database.canReserve(10 * gb, day3, tz, daily), true);
    assert.equal(database.canReserve(10 * gb + 1, day3, tz, daily), false, "a reservation counts against today");
    assert.throws(() => database.reserveUpload(second.id, 10 * gb + 1, day3, tz, daily), /limit exceeded/);
    // Another uplink has its own allowance.
    assert.equal(database.canReserve(50 * gb, day3, tz, daily, "office"), true);
    const office = database.reserveUpload(second.id, 50 * gb, day3, tz, daily, database.getActiveUploadProvider(), "office");
    const officeAttempt = database.beginUpload(second.id, office, day3);
    database.finishUploadAttempt(officeAttempt, { status: "failed", transmittedBytes: 30 * gb }, day3);
    assert.deepEqual(database.uploadUsage("2026-11", "office"), { spent: 30 * gb, reserved: 0 });
    const attempt = database.beginUpload(first.id, reservation, day3);
    database.finishUploadAttempt(attempt, { status: "failed", transmittedBytes: 35 * gb }, day3);
    assert.deepEqual(database.uploadUsage("2026-11", "home"), { spent: 35 * gb, reserved: 0 });
    assert.deepEqual(database.uploadUsage("2026-11"), { spent: 65 * gb, reserved: 0 });
    assert.equal(database.canReserve(15 * gb, day3, tz, daily), true);
    assert.equal(database.canReserve(15 * gb + 1, day3, tz, daily), false, "twice the daily amount in one local day");
    // Local midnight: a new day. Released 100, spent 35: 65 left, room 50.
    const day4 = new Date("2026-11-03T23:00:00Z");
    assert.equal(database.canReserve(50 * gb, day4, tz, daily), true);
    assert.equal(database.canReserve(50 * gb + 1, day4, tz, daily), false);
    // Carry-over: by Nov 30, 750 released, 35 spent; the day caps it.
    assert.equal(database.uploadBudget(new Date("2026-11-30T12:00:00Z"), tz, daily).availableBytes, 715 * gb);
    // A new month starts again from one daily amount; nothing carries across.
    const december = database.uploadBudget(new Date("2026-12-01T12:00:00Z"), tz, daily);
    assert.deepEqual([december.availableBytes, december.remainingBytes], [25 * gb, 25 * gb]);
    // Bytes are billed to the uplink the attempt left from, and the attempt names it.
    const raw = new DatabaseSync(databasePath, { readOnly: true });
    t.after(() => raw.close());
    assert.deepEqual(raw.prepare("SELECT uplink, transmitted_bytes AS bytes FROM bandwidth_events ORDER BY id").all()
        .map((row) => ({ ...row })), [{ uplink: "office", bytes: 30 * gb }, { uplink: "home", bytes: 35 * gb }]);
    assert.deepEqual(raw.prepare("SELECT uplink FROM upload_attempts ORDER BY started_at, uplink DESC").all()
        .map((row) => row.uplink), ["office", "home"]);
    assert.equal(database.get(third.id).state, "metadata_ready");
});

test("the allowance reserves atomically, counts retries, and rolls over by time zone", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const first = database.discover(input(directory, "one"));
    const second = database.discover(input(directory, "two"));
    advanceToMetadataReady(database, first, directory, 600);
    advanceToMetadataReady(database, second, directory, 500);
    const now = new Date("2026-08-01T08:00:00Z");
    const firstReservation = database.reserveUpload(first.id, 600, now, "Europe/Tirane", 1_000);
    assert.throws(() => database.reserveUpload(second.id, 500, now, "Europe/Tirane", 1_000), /limit exceeded/);
    const attempt = database.beginUpload(first.id, firstReservation, now);
    database.finishUploadAttempt(attempt, {
        status: "failed",
        transmittedBytes: 250,
        error: "connection reset",
    }, now);
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 250, reserved: 0 });
    assert.throws(() => database.reserveUpload(first.id, 800, now, "Europe/Tirane", 1_000), /Weekly upload retry/);
    assert.throws(() => database.reserveUpload(first.id, 2_001, new Date("2026-08-08T08:00:00Z"), "Europe/Tirane", 1_000), /limit exceeded/);
    assert.equal(calendarMonth(new Date("2026-08-31T22:30:00Z"), "Europe/Tirane"), "2026-09");
    assert(database.canReserve(1_000, new Date("2026-09-01T08:00:00Z"), "Europe/Tirane", 1_000));
    assert(!database.canReserve(1_001, new Date("2026-09-01T08:00:00Z"), "Europe/Tirane", 1_000));
});

test("accepted uploads require remote identity and preserve exact byte accounting", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 1_000);
    const now = new Date("2026-08-12T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 1_000, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    assert.throws(() => database.finishUploadAttempt(attempt, {
        status: "accepted",
        transmittedBytes: 1_000,
    }, now), /requires remoteId/);
    const result = database.finishUploadAttempt(attempt, {
        status: "accepted",
        transmittedBytes: 1_000,
        remoteId: "remote-1",
        remoteUrl: "https://example.invalid/video/remote-1",
    }, now);
    assert.equal(result.state, "uploaded");
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 1_000, reserved: 0 });
    assert.throws(() => database.markRemoteVerified(
        recording.id,
        "wrong",
        "https://example.invalid/video/wrong",
    ), /does not match/);
    assert.equal(database.markRemoteVerified(
        recording.id,
        "remote-1",
        "https://example.invalid/video/remote-1",
    ).state, "upload_verified");
});

test("uncertain remote acceptance requires reconciliation instead of blind retry", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-08-12T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 500, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    assert.equal(database.finishUploadAttempt(attempt, {
        status: "uncertain",
        transmittedBytes: 500,
        error: "response lost after request body was sent",
        confirmation: { confirmAfter: new Date(now.getTime() + 86_400_000) },
    }, now).state, "upload_uncertain");
    assert.equal(database.claimNext(["described"], "retry-worker", 1_000, now), null);
    assert.equal(database.reconcileUncertain(
        attempt,
        "remote-uncertain",
        "https://example.invalid/video/remote-uncertain",
        now,
    ).state, "uploaded");
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 500, reserved: 0 });
});

test("dry-run plans are deterministic and mutate neither state nor quota", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 400);
    const before = database.get(recording.id);
    const limit = REQUEST_OVERHEAD_RESERVATION_BYTES + 1_000;
    const first = await createDryRunUploadPlan(database, new Date("2026-08-12T08:00:00Z"), "Europe/Tirane", limit);
    const second = await createDryRunUploadPlan(database, new Date("2026-08-12T08:00:00Z"), "Europe/Tirane", limit);
    assert.deepEqual(first, second);
    assert.equal(first[0].disposition, "would_upload");
    const wrongGeneration = await createDryRunUploadPlan(
        database,
        new Date("2026-08-12T08:00:00Z"),
        "Europe/Tirane",
        limit,
        path.join(directory, "production-v6"),
    );
    assert.equal(wrongGeneration[0].reason, "artifact_generation_mismatch");
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 0, reserved: 0 });
    assert.deepEqual(database.get(recording.id), before);
});

test("dry-run releases match admission, including overhead and simulated reservations", async (t) => {
    const { database, databasePath, directory } = await databaseFixture(t);
    for (const suffix of ["preview-one", "preview-two"]) {
        advanceToMetadataReady(database, database.discover(input(directory, suffix)), directory, 1_000);
    }
    database.configureCampaign("all", 25_000_000_000);
    const spent = 250_000_000_000 - REQUEST_OVERHEAD_RESERVATION_BYTES - 1_500;
    const seed = new DatabaseSync(databasePath);
    seed.prepare(`INSERT INTO bandwidth_events
        (recording_id, attempt_id, provider, calendar_month, transmitted_bytes, created_at)
        VALUES ('prior-recording', 'prior-attempt', 'video-host', '2026-11', ?, '2026-11-01T12:00:00Z')`).run(spent);
    seed.close();
    const beforeRelease = new Date("2026-11-10T22:59:59.999Z");
    assert.equal(database.canReserve(REQUEST_OVERHEAD_RESERVATION_BYTES + 1_000, beforeRelease), true);
    assert.deepEqual((await createDryRunUploadPlan(database, beforeRelease)).map(item => item.disposition),
        ["would_upload", "blocked"]);
    assert.equal((await createDryRunUploadPlan(database, beforeRelease))[1].reason, "upload_allowance");
    const afterRelease = new Date("2026-11-10T23:00:00.000Z");
    assert.deepEqual((await createDryRunUploadPlan(database, afterRelease)).map(item => item.disposition),
        ["would_upload", "would_upload"]);
    assert.deepEqual(database.uploadUsage("2026-11"), { spent, reserved: 0 });
});

test("the orchestrator resumes one durable stage at a time", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const calls = [];
    const artifactPath = path.join(directory, "artifact.mp4");
    const artifactHash = "f".repeat(64);
    const stages = {
        async remux() { calls.push("remux"); return artifactPath; },
        async validateArtifact() {
            calls.push("validate");
            return {
                path: artifactPath,
                sizeBytes: 100,
                sha256: artifactHash,
                validatedAt: new Date().toISOString(),
            };
        },
        async describe() {
            calls.push("describe");
            return {
                artifactSha256: artifactHash,
                promptVersion: "test-v1",
                fps: 2,
                output: { title: "Test" },
                evidencePath: path.join(directory, "evidence.json"),
            };
        },
    };
    const orchestrator = new PipelineOrchestrator(database, stages, "worker-test");
    for (let index = 0; index < 3; index++) await orchestrator.processOne();
    assert.deepEqual(calls, ["remux", "validate", "describe"]);
    assert.equal(database.get(recording.id)?.state, "described");
    assert.equal(database.get(recording.id)?.leaseOwner, null);
});

test("the production orchestrator ignores downloader recordings", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const downloader = database.discover({ ...input(directory, "raw"), sourceKind: "downloader" });
    const edited = database.discover(input(directory, "edited"));
    const artifactPath = path.join(directory, "artifact.mp4");
    const stages = {
        async remux() { return artifactPath; },
        async validateArtifact() { throw new Error("not called"); },
        async describe() { throw new Error("not called"); },
    };
    const result = await new PipelineOrchestrator(database, stages, "edited-only-worker").processOne();
    assert.equal(result?.id, edited.id);
    assert.equal(result?.state, "remuxed");
    assert.equal(database.get(downloader.id)?.state, "server_ready");
});

test("stage failures persist diagnostics without continuing downstream", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const stages = {
        async remux() { throw new Error("remux exploded"); },
        async validateArtifact() { throw new Error("not called"); },
        async describe() { throw new Error("not called"); },
    };
    const result = await new PipelineOrchestrator(database, stages, "worker-test").processOne();
    assert.equal(result.state, "failed");
    assert.equal(result.blockReason, "remux exploded");
    assert.equal(result.leaseOwner, null);
    assert.equal(database.retryFailed(recording.id).state, "server_ready");
});

test("mixed-resolution results persist a primary artifact and automatic queued upload", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const now = new Date("2026-08-30T10:00:00.000Z").toISOString();
    const stages = {
        async remux() {
            return {
                disposition: "artifact_set",
                reason: "mixed artifacts are automatic uploads",
                primary: {
                    part: "max1080p",
                    path: path.join(directory, "max1080p.mp4"),
                    sizeBytes: 200,
                    sha256: "a".repeat(64),
                    validatedAt: now,
                    segmentCount: 8,
                    sourceDimensions: ["1920x1080"],
                },
                queued: [{
                    part: "nonmax1080p",
                    path: path.join(directory, "nonmax-upscale1080p.mp4"),
                    sizeBytes: 100,
                    sha256: "b".repeat(64),
                    validatedAt: now,
                    segmentCount: 2,
                    sourceDimensions: ["1280x720"],
                }],
            };
        },
        async validateArtifact() { throw new Error("not called"); },
        async describe() { throw new Error("not called"); },
    };
    const result = await new PipelineOrchestrator(database, stages, "resolution-worker").processOne();
    assert.equal(result.state, "artifact_valid", result.blockReason ?? undefined);
    assert.equal(result.blockReason, null);
    assert.equal(database.getArtifactPart(recording.id), "max1080p");
    assert.deepEqual(database.listQueuedProductionArtifacts(recording.id).map((artifact) => ({
        part: artifact.part,
        segmentCount: artifact.segmentCount,
        sourceDimensions: artifact.sourceDimensions,
    })), [
        { part: "nonmax1080p", segmentCount: 2, sourceDimensions: ["1280x720"] },
    ]);
    assert.equal(database.getRemuxOutput(recording.id), null);
});

test("verification promotes the converted mixed artifact and completes only after both uploads", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const validatedAt = "2026-08-30T10:00:00.000Z";
    database.saveProductionArtifactSet(recording.id, {
        part: "max1080p",
        path: path.join(directory, "max1080p.mp4"),
        sizeBytes: 200,
        sha256: "a".repeat(64),
        validatedAt,
        segmentCount: 8,
        sourceDimensions: ["1920x1080"],
    }, [{
        part: "nonmax1080p",
        path: path.join(directory, "nonmax-upscale1080p.mp4"),
        sizeBytes: 100,
        sha256: "b".repeat(64),
        validatedAt,
        segmentCount: 2,
        sourceDimensions: ["1280x720"],
    }], "resolution-policy-v2: automatic split");
    database.saveProvenance(recording.id, {
        observedIdentifier: "alias",
        status: "resolved",
        streamerId: "streamer-id",
        alias: "alias",
        streamerUrl: "https://example.test/streamer-id",
        aliasUrl: null,
        reason: null,
        updatedAt: validatedAt,
    });

    const prepareCurrent = (sha256, label) => {
        database.saveDescription(recording.id, {
            artifactSha256: sha256,
            promptVersion: "test-v2",
            fps: 1,
            output: { title: label, description: `${label} description` },
            evidencePath: path.join(directory, `${label}.json`),
        });
        database.saveUploadMetadata(recording.id, {
            title: label,
            description: `${label} description`,
            tags: ["live-a", "tennis"],
        });
    };
    const uploadAndVerify = (remoteId, now) => {
        const reservation = database.reserveUpload(recording.id, 250, now);
        const attempt = database.beginUpload(recording.id, reservation, now);
        database.finishUploadAttempt(attempt, {
            status: "uncertain",
            transmittedBytes: 200,
            remoteId,
            confirmation: { confirmAfter: now },
        }, now);
        database.reconcileUncertain(attempt, remoteId, `https://example.test/${remoteId}`, now);
        return database.markRemoteVerified(recording.id, remoteId, `https://example.test/${remoteId}`, now);
    };

    prepareCurrent("a".repeat(64), "max");
    const afterFirst = uploadAndVerify("remote-max", new Date("2026-08-30T11:00:00Z"));
    assert.equal(afterFirst.state, "artifact_valid");
    assert.equal(database.getArtifactPart(recording.id), "nonmax1080p");
    assert.equal(database.getArtifact(recording.id).sha256, "b".repeat(64));
    assert.equal(database.getDescription(recording.id), null);
    assert.equal(database.getUploadMetadata(recording.id), null);
    assert.deepEqual(database.listQueuedProductionArtifacts(recording.id), []);
    assert.deepEqual(database.listVerifiedUploadParts(recording.id).map((row) => row.part), ["max1080p"]);

    prepareCurrent("b".repeat(64), "converted");
    const afterSecond = uploadAndVerify("remote-converted", new Date("2026-08-30T12:00:00Z"));
    assert.equal(afterSecond.state, "upload_verified");
    assert.deepEqual(database.listVerifiedUploadParts(recording.id).map((row) => row.part), [
        "max1080p",
        "nonmax1080p",
    ]);
});

test("legacy local artifacts can be durably reset for the production resolution policy", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const artifactPath = path.join(directory, "legacy-720.mp4");
    database.saveRemuxOutput(recording.id, artifactPath);
    database.saveArtifact(recording.id, {
        path: artifactPath,
        sizeBytes: 100,
        sha256: "c".repeat(64),
        validatedAt: new Date().toISOString(),
    });
    const reset = database.resetLocalWorkForResolutionPolicy(
        recording.id,
        "resolution-policy-v2: legacy 720p artifact must be rebuilt",
    );
    assert.equal(reset.recording.state, "server_ready");
    assert.deepEqual(reset.obsoletePaths, [artifactPath]);
    assert.equal(database.getArtifact(recording.id), null);
    assert.equal(database.getRemuxOutput(recording.id), null);
    assert(database.hasResolutionPolicyAssessment(recording.id, "resolution-policy-v2"));
});

test("campaign heartbeat drives the manual-command active guard", async (t) => {
    const { database } = await databaseFixture(t);
    assert.equal(database.campaignIsActive(new Date()), false);
    database.writeWorkerHeartbeat(new Date("2026-08-17T10:00:00Z"));
    assert.equal(database.campaignIsActive(new Date("2026-08-17T10:00:30Z")), true);
    assert.equal(database.campaignIsActive(new Date("2026-08-17T10:02:00Z")), false);
});

test("releaseAllLeases clears claims held by dead processes", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const claimed = database.claimRecording(
        recording.id,
        ["server_ready"],
        "dead-worker",
        30 * 60_000,
        new Date(),
        ["edited"],
    );
    assert.equal(claimed?.id, recording.id);
    assert.equal(database.get(recording.id).leaseOwner, "dead-worker");
    assert.equal(database.releaseAllLeases(), 1);
    assert.equal(database.get(recording.id).leaseOwner, null);
});

test("blocked recordings unblock back to their pre-block state", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    database.transition(recording.id, "server_ready", "blocked", "captcha needs a human decision");
    assert.equal(database.get(recording.id).state, "blocked");
    assert.equal(database.get(recording.id).blockReason, "captcha needs a human decision");
    assert.equal(database.retryBlocked(recording.id).state, "server_ready");
    assert.equal(database.get(recording.id).blockReason, null);
});

test("the upload coordinator parks submit success as uncertain until daily video-link verification", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-08-12T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now);
    let calls = 0;
    const coordinator = new UploadCoordinator(database, {
        async upload(request) {
            calls++;
            assert.equal(request.visibility, "private");
            return {
                kind: "uploaded",
                receipt: {
                    transmittedBytes: 525,
                    submittedVideoId: "91362268",
                    metadataSubmittedAt: now.toISOString(),
                },
            };
        },
    });
    await coordinator.uploadAdmitted(recording.id, reservation, {
        recordingId: recording.id,
        artifactPath: path.join(directory, "artifact.mp4"),
        sizeBytes: 500,
        title: "Fake upload",
        description: "No network transport exists in this test.",
        tags: ["live-a", "tennis"],
        visibility: "private",
    }, now);
    assert.equal(calls, 1);
    // Submit success is NOT accepted immediately: it waits for daily
    // public video-link verification.
    assert.equal(database.get(recording.id)?.state, "upload_uncertain");
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 525, reserved: 0 });
    assert.deepEqual(database.dueUploadConfirmations(new Date("2026-08-13T07:59:59Z")), []);

    const after = new Date("2026-08-13T08:00:00Z");
    const [confirmation] = database.dueUploadConfirmations(after);
    assert.ok(confirmation);
    assert.deepEqual(database.getUncertainUploadRemote(confirmation.attemptId), {
        remoteId: "91362268",
        remoteUrl: null,
    });

    // The video link opens -> that is the success signal.
    database.reconcileUncertain(confirmation.attemptId, "91362268",
        "https://video-host.example/video.91362268/", after);
    database.markRemoteVerified(recording.id, "91362268",
        "https://video-host.example/video.91362268/", after);
    assert.equal(database.get(recording.id)?.state, "upload_verified");
});

test("the destination is told which of its videos this ledger created recently and believes still exist", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const [first, second, third] = ["first", "second", "third"].map(suffix => database.discover(input(directory, suffix)));
    for (const recording of [first, second, third]) advanceToMetadataReady(database, recording, directory, 500);
    const seen = new Map();
    let submitTime = new Date();
    const coordinator = new UploadCoordinator(database, {
        async upload(request) {
            seen.set(request.recordingId, request.recentUploads);
            if (request.recordingId === third.id) {
                // The metadata step started, then the answer was lost: a video may exist.
                await request.onProgress("metadata_submitting", 500);
                throw new Error("connection lost after submit");
            }
            return { kind: "uploaded", receipt: { transmittedBytes: 500, submittedVideoId: request.recordingId === first.id ? "1001" : "1002",
                metadataSubmittedAt: submitTime.toISOString() } };
        },
    });
    let provider;
    const send = (recording, now = new Date()) => {
        submitTime = now;
        const reservation = database.reserveUpload(recording.id, 550, now);
        provider = database.reservationProvider(reservation);
        return coordinator.uploadAdmitted(recording.id, reservation, {
            recordingId: recording.id, artifactPath: path.join(directory, "artifact.mp4"), sizeBytes: 500,
            title: "Fake upload", description: "No network transport exists in this test.", tags: ["live-a"], visibility: "private",
        }, now);
    };
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    await send(first, twoDaysAgo);
    // Verification a day later updates completed_at, but submittedAt still reports the upload time.
    const [confirmation] = database.dueUploadConfirmations(new Date(twoDaysAgo.getTime() + 24 * 60 * 60_000));
    database.reconcileUncertain(confirmation.attemptId, "1001", "https://video-host.example/video/1001/", new Date(twoDaysAgo.getTime() + 24 * 60 * 60_000));
    await send(second);
    assert.deepEqual(seen.get(first.id), []);
    assert.deepEqual(seen.get(second.id).map(upload => [upload.remoteId, upload.recordingId]), [["1001", first.id]]);
    assert.equal(seen.get(second.id)[0].submittedAt, twoDaysAgo.toISOString());
    await assert.rejects(send(third), /connection lost/);
    assert.equal(database.hasUncapturedSubmission(third.id, provider), true);
    assert.equal(database.hasUncapturedSubmission(first.id, provider), false);
    // A video the destination removed is not counted on; past the cutoff, none is returned.
    database.database.prepare("INSERT INTO provider_removals (recording_id, provider, remote_id, reason, removed_at) VALUES (?, ?, ?, ?, ?)")
        .run(second.id, provider, "1002", "removed by the destination", new Date().toISOString());
    assert.deepEqual(database.recentRemoteUploads(provider, new Date(twoDaysAgo.getTime() - 60_000)).map(upload => upload.remoteId), ["1001"]);
    assert.deepEqual(database.recentRemoteUploads(provider, new Date(Date.now() + 60_000)), []);
});

test("an attempt's evidence keeps its latest progress samples, and diagnoses that progress samples cannot push out", () => {
    const history = [{ stage: "transfer_diagnosis", reason: "slow" }];
    for (let index = 0; index < 40; index++) history.push({ stage: "file_transfer_progress", index });
    history.push({ stage: "transfer_stall" });
    const kept = retainedEvidence(history);
    assert.equal(kept[0].stage, "transfer_diagnosis");
    assert.equal(kept.filter(item => item.stage === "file_transfer_progress").length, 16);
    assert.equal(kept.at(-2).index, 39);
    assert.equal(kept.at(-1).stage, "transfer_stall");
    const many = Array.from({ length: 40 }, (_, index) => ({ stage: "chunk_recovery", index }));
    assert.deepEqual(retainedEvidence(many).map(item => item.index), many.slice(-32).map(item => item.index));
});

test("transport errors meter bytes and uncertain acceptance cannot retry", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-08-12T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now);
    const coordinator = new UploadCoordinator(database, {
        async upload(request) {
            await request.onProgress("metadata_submitting", 525);
            throw new UploadTransportError("response disappeared", 525, true);
        },
    });
    await assert.rejects(() => coordinator.uploadAdmitted(recording.id, reservation, {
        recordingId: recording.id,
        artifactPath: path.join(directory, "artifact.mp4"),
        sizeBytes: 500,
        title: "Fake upload",
        description: "No network transport exists in this test.",
        tags: ["live-a", "tennis"],
        visibility: "private",
    }, now), /response disappeared/);
    assert.equal(database.get(recording.id)?.state, "upload_uncertain");
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 525, reserved: 0 });
});

test("restart recovery retries only before transfer starts, never after possible acceptance", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const firstNow = new Date("2026-08-12T08:00:00Z");
    const firstReservation = database.reserveUpload(recording.id, 550, firstNow);
    const firstAttempt = database.beginUpload(recording.id, firstReservation, firstNow);
    // No file-upload progress was recorded: this is the only retryable case.
    assert.deepEqual(database.recoverInterruptedUploads(new Date("2026-08-12T08:01:00Z")), [{
        recordingId: recording.id,
        disposition: "retryable",
    }]);
    assert.equal(database.get(recording.id)?.state, "metadata_ready");
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 0, reserved: 0 });

    const secondNow = new Date("2026-08-12T09:00:00Z");
    const secondReservation = database.reserveUpload(recording.id, 550, secondNow);
    const secondAttempt = database.beginUpload(recording.id, secondReservation, secondNow);
    database.updateUploadProgress(secondAttempt, "file_uploaded", 500, secondNow);
    database.updateUploadProgress(secondAttempt, "metadata_submitting", 500, secondNow);
    assert.deepEqual(database.recoverInterruptedUploads(new Date("2026-08-12T09:01:00Z")), [{
        recordingId: recording.id,
        disposition: "confirmation_required",
    }]);
    assert.equal(database.get(recording.id)?.state, "upload_uncertain");
    assert.equal(database.dueUploadConfirmations(new Date("2026-08-13T09:00:59Z")).length, 0);
    assert.equal(database.dueUploadConfirmations(new Date("2026-08-13T09:01:00Z")).length, 1);
    assert.deepEqual(database.uploadUsage("2026-08"), { spent: 500, reserved: 0 });
});

for (const bytes of [0, 500]) {
test(`interrupted file-uploading phase cannot retry blindly (${bytes} bytes recorded)`, async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-08-12T11:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.updateUploadProgress(attempt, "file_uploading", bytes, now);
    assert.deepEqual(database.recoverInterruptedUploads(new Date("2026-08-12T11:01:00Z")), [{
        recordingId: recording.id, disposition: "confirmation_required",
    }]);
    assert.equal(database.get(recording.id).state, "upload_uncertain");
    assert.throws(() => database.reserveUpload(recording.id, 550, now));
});
}

test("interrupted upload after the file completed requires confirmation before retry", async (t) => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-08-12T11:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.updateUploadProgress(attempt, "file_uploading", 500, now);
    database.updateUploadProgress(attempt, "file_uploaded", 500, now);
    database.updateUploadProgress(attempt, "metadata_submitting", 500, now);
    assert.deepEqual(database.recoverInterruptedUploads(new Date("2026-08-12T11:01:00Z")), [{
        recordingId: recording.id,
        disposition: "confirmation_required",
    }]);
    assert.equal(database.get(recording.id)?.state, "upload_uncertain");
    assert.equal(database.dueUploadConfirmations(new Date("2026-08-13T11:01:00Z")).length, 1);
});

test("destination is pinned through reservation, interruption and confirmation; switch cannot duplicate", async t => {
    const { database, databasePath, directory } = await databaseFixture(t, false);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-10-02T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now, "Europe/Tirane", 600_000_000_000, "video-host");
    assert.throws(() => database.beginUpload(recording.id, reservation, now, "retired"), /provider/);
    const attempt = database.beginUpload(recording.id, reservation, now, "video-host");
    database.updateUploadProgress(attempt, "metadata_submitting", 500, now);
    database.close();
    const restarted = new PipelineDatabase(databasePath);
    t.after(() => restarted.close());
    restarted.recoverInterruptedUploads(now);
    const dueAt = new Date(now.getTime() + 24 * 3600_000);
    assert.equal(restarted.dueUploadConfirmations(dueAt)[0].uploadProvider, "video-host");
    const raw = new DatabaseSync(databasePath);
    assert.equal(raw.prepare("SELECT provider FROM bandwidth_events WHERE attempt_id = ?").get(attempt).provider, "video-host");
    raw.close();
    assert.throws(() => restarted.reserveUpload(recording.id, 550, dueAt, "Europe/Tirane", 600_000_000_000, "video-host"));
});

test("manual video-host adoption records destination, not recording origin", async t => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    database.parkUploadedCopy(recording.id, "123456", null);
    assert.equal(database.dueUploadConfirmations(new Date(Date.now() + 1000))[0].uploadProvider, "video-host");
});

test("already uploaded recording can be adopted and verified without preparing another artifact", async t => {
    const { database, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    const now = new Date("2026-10-02T08:00:00Z");
    database.parkUploadedCopy(recording.id, "3314558", "https://video-host.example/video/3314558/example", now, "video-host");
    const confirmation = database.dueUploadConfirmations(now)[0];
    assert.equal(confirmation.uploadProvider, "video-host");
    assert.equal(database.getUploadIdentity(recording.id).remoteId, "3314558");
    database.verifyUpload(confirmation.attemptId, "3314558", "https://video-host.example/video/3314558/example", now);
    assert.equal(database.get(recording.id).state, "upload_verified");
    assert.equal(database.getUploadIdentity(recording.id).verified, true);
    assert.equal(database.getArtifact(recording.id), null);
});

test("existing video-host upload is refused even when state is reset and video-host is selected", async t => {
    const { database, databasePath, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-10-02T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.finishUploadAttempt(attempt, { status: "accepted", transmittedBytes: 500,
        remoteId: "123456", remoteUrl: "https://video-host.example/video.example" }, now);
    database.recoverAcceptedVerifications(now);
    database.verifyUpload(attempt, "123456", "https://video-host.example/video.example", now);
    // Simulate an incorrect retry/reset by another caller. Admission still guards remote identity.
    const raw = new DatabaseSync(databasePath);
    raw.prepare("UPDATE recordings SET state = 'metadata_ready' WHERE id = ?").run(recording.id);
    raw.close();
    assert.throws(() => database.reserveUpload(recording.id, 550, new Date("2026-11-02"), "Europe/Tirane", 600_000_000_000, "video-host"), /remote upload/);
});

for (const cleaned of [false, true]) test(`a provider removal revokes ${cleaned ? "cleanup eligibility" : "verified coverage"} without erasing receipts`, async t => {
    const { database, databasePath, directory } = await databaseFixture(t);
    const recording = database.discover(input(directory));
    advanceToMetadataReady(database, recording, directory, 500);
    const now = new Date("2026-10-02T08:00:00Z");
    const reservation = database.reserveUpload(recording.id, 550, now);
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.finishUploadAttempt(attempt, { status: "accepted", transmittedBytes: 500,
        remoteId: "123456", remoteUrl: "https://video-host.example/video/123456/example" }, now);
    database.recoverAcceptedVerifications(now);
    database.verifyUpload(attempt, "123456", "https://video-host.example/video/123456/example", now);
    if (cleaned) database.transitionToCleanupEligible(recording.id, "every offsite copy verified", now);
    assert.equal(database.markProviderRemoved(attempt, "wrong-id", "unrelated", now), false);
    assert.equal(database.markProviderRemoved(attempt, "123456", "confirmed removed after verification", now), true);
    assert.equal(database.get(recording.id).state, "blocked");
    assert.equal(database.getUploadIdentity(recording.id).verified, false);
    assert.deepEqual(database.listVerifiedUploadParts(recording.id), []);
    assert.equal(database.providerRemovals(recording.id)[0].remoteId, "123456");
    assert.equal(database.markProviderRemoved(attempt, "123456", "repeat", now), false);
    const raw = new DatabaseSync(databasePath);
    assert.equal(raw.prepare("SELECT remote_id FROM remote_uploads WHERE attempt_id=?").get(attempt).remote_id, "123456");
    assert.equal(raw.prepare("SELECT SUM(transmitted_bytes) AS bytes FROM bandwidth_events").get().bytes, 500);
    raw.close();
});

test("a restart in the middle of an upload from another uplink resumes as a home upload would, billed to that uplink", async (t) => {
    const { database, databasePath, directory } = await databaseFixture(t, false);
    const recording = database.discover(input(directory, "office-cut"));
    advanceToMetadataReady(database, recording, directory, 1_000);
    const now = new Date("2026-11-24T10:00:00Z");
    const reservation = database.reserveUpload(recording.id, 2_000, now, "Europe/Tirane", 1_000_000, database.getActiveUploadProvider(), "office");
    const attempt = database.beginUpload(recording.id, reservation, now);
    database.updateUploadProgress(attempt, "metadata_submitting", 1_200, now);
    database.close();
    // The PC lost power; the next start recovers.
    const reopened = new PipelineDatabase(databasePath);
    t.after(() => reopened.close());
    assert.deepEqual(reopened.recoverInterruptedUploads(now), [{ recordingId: recording.id, disposition: "confirmation_required" }]);
    assert.equal(reopened.get(recording.id).state, "upload_uncertain");
    assert.deepEqual(reopened.uploadUsage("2026-11", "office"), { spent: 1_200, reserved: 0 });
    assert.deepEqual(reopened.uploadUsage("2026-11", "home"), { spent: 0, reserved: 0 });
});
