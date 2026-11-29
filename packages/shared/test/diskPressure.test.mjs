import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { diskPressureSummary } from "../dist/index.js";

test("a slow write's warning carries the I/O pressure and the page cache waiting to be written", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "disk-pressure-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, "pressure"));
    await writeFile(path.join(root, "pressure", "io"), "some avg10=41.20 avg60=12.00 avg300=3.00 total=1\nfull avg10=30.05 avg60=9.00 avg300=2.00 total=1\n");
    await writeFile(path.join(root, "meminfo"), "MemTotal:       32000000 kB\nDirty:           1048576 kB\nWriteback:         20480 kB\n");
    const noCgroups = { cgroupRoot: path.join(root, "no-cgroups") };
    assert.equal(await diskPressureSummary(root, noCgroups), "iosome10=41.20% iofull10=30.05% dirty=1024MB writeback=20MB");
    assert.equal(await diskPressureSummary(path.join(root, "missing"), noCgroups), "");
});

test("it names the cgroups that were moving the most bytes, busiest first", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "disk-pressure-cgroups-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cgroups = path.join(root, "cgroup");
    const units = {
        "user.slice/app.slice/encoder.service": [0, 0, 0, 80_000_000],
        "user.slice/app.slice/quiet.service": [0, 0, 0, 100_000],
        "system.slice/backup.service": [0, 5_000_000, 0, 30_000_000],
    };
    const stat = ([r0, w0, r1, w1], second) => `259:0 rbytes=${second ? r1 : r0} wbytes=${second ? w1 : w0} rios=1 wios=1\n`;
    for (const [unit, bytes] of Object.entries(units)) {
        await mkdir(path.join(cgroups, unit), { recursive: true });
        await writeFile(path.join(cgroups, unit, "io.stat"), stat(bytes, false));
    }
    // A parent's io.stat counts its children again; only leaves are read.
    await writeFile(path.join(cgroups, "user.slice", "io.stat"), "259:0 rbytes=0 wbytes=999999999999\n");
    const wait = async () => {
        for (const [unit, bytes] of Object.entries(units)) await writeFile(path.join(cgroups, unit, "io.stat"), stat(bytes, true));
    };
    const summary = await diskPressureSummary(path.join(root, "proc"), { cgroupRoot: cgroups, sampleMs: 2_000, wait });
    assert.equal(summary, "top-io: encoder.service w=40.0MB/s r=0.0MB/s, backup.service w=12.5MB/s r=0.0MB/s");
});
