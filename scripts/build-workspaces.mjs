#!/usr/bin/env node
// Builds workspaces in parallel (bounded by CPU parallelism). Each argument may be either a
// workspace directory itself (e.g. `packages/server`) or a parent folder of workspaces
// (e.g. `plugins`, `private/plugins`). Missing folders are skipped so public clones work
// without `private/`.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = path.join(root, "node_modules", ".bin", "tsc");

const targets = [];
for (const arg of process.argv.slice(2)) {
    const targetPath = path.join(root, arg);
    if (!existsSync(targetPath)) continue;
    const directManifest = path.join(targetPath, "package.json");
    if (existsSync(directManifest)) {
        const pkg = JSON.parse(readFileSync(directManifest, "utf8"));
        if (pkg.scripts?.build) targets.push({ rel: arg, dir: targetPath, buildScript: pkg.scripts.build });
        continue;
    }
    for (const name of readdirSync(targetPath, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
        const dir = path.join(targetPath, name);
        const manifest = path.join(dir, "package.json");
        if (!existsSync(manifest)) continue;
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        if (pkg.scripts?.build) targets.push({ rel: path.join(arg, name), dir, buildScript: pkg.scripts.build });
    }
}

if (targets.length === 0) process.exit(0);

function buildOne(target) {
    return new Promise((resolve) => {
        const useDirectTsc = target.buildScript.trim() === "tsc" && existsSync(tscBin) && existsSync(path.join(target.dir, "tsconfig.json"));
        const cmd = useDirectTsc ? tscBin : "npm";
        const args = useDirectTsc ? ["-p", path.join(target.dir, "tsconfig.json")] : ["run", "build", "-w", target.rel];
        const child = spawn(cmd, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (chunk) => { out += chunk.toString(); });
        child.stderr.on("data", (chunk) => { out += chunk.toString(); });
        child.on("error", (error) => resolve({ target, code: 1, out: `${out}\n${error.message}` }));
        child.on("close", (code) => resolve({ target, code: code ?? 1, out }));
    });
}

const concurrency = Math.max(2, os.availableParallelism());
let cursor = 0;
let failed = false;

async function worker() {
    while (true) {
        const index = cursor++;
        if (index >= targets.length) return;
        const result = await buildOne(targets[index]);
        if (result.code !== 0) {
            failed = true;
            process.stderr.write(`\n[build-workspaces] failed: ${result.target.rel}\n${result.out}\n`);
        }
    }
}

await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
if (failed) process.exit(1);
