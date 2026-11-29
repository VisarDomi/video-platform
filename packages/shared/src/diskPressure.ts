import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface DiskPressureOptions {
    // The cgroup v2 hierarchy whose I/O is sampled; a missing one leaves the top-io part out.
    readonly cgroupRoot?: string;
    readonly sampleMs?: number;
    readonly wait?: (ms: number) => Promise<unknown>;
}

// The disk's state now, for a warning about a slow durable write: the kernel's I/O pressure
// (the share of the last 10 seconds some or all tasks waited for I/O), the dirty and
// writeback page cache an fsync may wait behind, and the cgroups moving the most bytes over
// the next second (`top-io`), which says who was using the disk. Unreadable fields are left out.
export async function diskPressureSummary(procRoot = "/proc", options: DiskPressureOptions = {}): Promise<string> {
    const parts: string[] = [];
    const pressure = await readFile(`${procRoot}/pressure/io`, "utf8").catch(() => "");
    for (const kind of ["some", "full"]) {
        const value = pressure.match(new RegExp(`^${kind}\\s+avg10=([\\d.]+)`, "m"))?.[1];
        if (value !== undefined) parts.push(`io${kind}10=${value}%`);
    }
    const meminfo = await readFile(`${procRoot}/meminfo`, "utf8").catch(() => "");
    for (const [field, name] of [["Dirty", "dirty"], ["Writeback", "writeback"]]) {
        const kib = meminfo.match(new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, "m"))?.[1];
        if (kib !== undefined) parts.push(`${name}=${Math.round(Number(kib) / 1024)}MB`);
    }
    const top = await topCgroupIo(options.cgroupRoot ?? "/sys/fs/cgroup", options.sampleMs ?? 1_000, options.wait);
    if (top) parts.push(`top-io: ${top}`);
    return parts.join(" ");
}

interface IoBytes { read: number; written: number }

// Bytes read and written so far by each leaf cgroup (one without child cgroups), from
// io.stat summed over devices. Written bytes are charged to the cgroup that dirtied them,
// even when the kernel's flusher writes them back.
async function leafCgroupIo(root: string): Promise<Map<string, IoBytes>> {
    const totals = new Map<string, IoBytes>();
    const visit = async (folder: string, depth: number): Promise<void> => {
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
        const children = entries.filter((entry) => entry.isDirectory());
        if (children.length === 0 || depth >= 12) {
            const stat = await readFile(path.join(folder, "io.stat"), "utf8").catch(() => null);
            if (stat === null) return;
            const bytes = { read: 0, written: 0 };
            for (const match of stat.matchAll(/\brbytes=(\d+)/g)) bytes.read += Number(match[1]);
            for (const match of stat.matchAll(/\bwbytes=(\d+)/g)) bytes.written += Number(match[1]);
            totals.set(path.relative(root, folder) || ".", bytes);
            return;
        }
        await Promise.all(children.map((child) => visit(path.join(folder, child.name), depth + 1)));
    };
    await visit(root, 0);
    return totals;
}

// The (at most three) cgroups that moved at least 1 MB/s over `sampleMs`, busiest first,
// as "unit w=12.3MB/s r=0.4MB/s"; empty when nothing did or the hierarchy is unreadable.
export async function topCgroupIo(root: string, sampleMs = 1_000,
    wait: (ms: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<string> {
    const before = await leafCgroupIo(root);
    if (before.size === 0) return "";
    const startedAt = Date.now();
    await wait(sampleMs);
    const after = await leafCgroupIo(root);
    const seconds = Math.max(0.001, Math.max(sampleMs, Date.now() - startedAt) / 1000);
    const rates: Array<{ name: string; read: number; written: number }> = [];
    for (const [name, end] of after) {
        const start = before.get(name);
        if (!start) continue;
        const read = Math.max(0, end.read - start.read) / seconds / 1e6;
        const written = Math.max(0, end.written - start.written) / seconds / 1e6;
        if (read + written >= 1) rates.push({ name: path.basename(name), read, written });
    }
    return rates.sort((left, right) => (right.read + right.written) - (left.read + left.written)).slice(0, 3)
        .map((rate) => `${rate.name} w=${rate.written.toFixed(1)}MB/s r=${rate.read.toFixed(1)}MB/s`).join(", ");
}
