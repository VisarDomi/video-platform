#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The core's units (systemd/user) and the deployment's own (private/systemd/user, when the
// private plug-ins are checked out): every unit, timer, slice and drop-in under them.
const sourceRoots = [path.join(repositoryRoot, "systemd", "user"), path.join(repositoryRoot, "private", "systemd", "user")];
const UNIT = /\.(?:service|timer|slice|socket|path)$|\.d\/[^/]+\.conf$/;

async function unitsUnder(root) {
    const found = [];
    async function walk(directory) {
        let entries;
        try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch (error) {
            if (error?.code === "ENOENT") return;
            throw error;
        }
        for (const entry of entries) {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) await walk(full);
            else if (UNIT.test(path.relative(root, full))) found.push(path.relative(root, full));
        }
    }
    await walk(root);
    return found;
}

// relative path -> source file; a unit defined in both roots is a mistake.
const managedFiles = new Map();
for (const root of sourceRoots) {
    for (const relativePath of await unitsUnder(root)) {
        if (managedFiles.has(relativePath)) throw new Error(`${relativePath} is defined twice`);
        managedFiles.set(relativePath, path.join(root, relativePath));
    }
}

function usage() {
    throw new Error("Usage: node scripts/sync-systemd.mjs <--check|--apply> [--home ABSOLUTE_PATH]");
}

const arguments_ = process.argv.slice(2);
const mode = arguments_.shift();
if (!["--check", "--apply"].includes(mode ?? "")) usage();
let homeDirectory = os.homedir();
if (arguments_.length > 0) {
    if (arguments_.length !== 2 || arguments_[0] !== "--home") usage();
    homeDirectory = path.resolve(arguments_[1]);
    if (!path.isAbsolute(arguments_[1]) || homeDirectory === path.parse(homeDirectory).root) {
        throw new Error("--home must be an absolute non-root directory");
    }
}
const targetRoot = path.join(homeDirectory, ".config", "systemd", "user");

// {{REPO}} is this checkout (where the units' commands live), {{HOME}} the user's home.
function renderTemplate(content, relativePath) {
    const rendered = content.toString("utf8").replaceAll("{{REPO}}", repositoryRoot).replaceAll("{{HOME}}", homeDirectory);
    const unresolved = rendered.match(/\{\{[A-Z][A-Z0-9_]*\}\}/g);
    if (unresolved) {
        throw new Error(`${relativePath} has unresolved parameters: ${[...new Set(unresolved)].join(", ")}`);
    }
    return Buffer.from(rendered);
}

async function readIfPresent(filePath) {
    try {
        return await fs.readFile(filePath);
    } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw error;
    }
}

// Temporary file, fsync, rename, directory fsync: a power cut leaves the old unit or the new.
async function installAtomic(content, targetPath) {
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
    try {
        const file = await fs.open(temporaryPath, "w", 0o644);
        try {
            await file.writeFile(content);
            await file.sync();
        } finally {
            await file.close();
        }
        await fs.rename(temporaryPath, targetPath);
        const directory = await fs.open(path.dirname(targetPath), "r");
        try { await directory.sync(); } finally { await directory.close(); }
    } finally {
        await fs.unlink(temporaryPath).catch(() => undefined);
    }
}

const mismatches = [];
for (const [relativePath, sourcePath] of managedFiles) {
    const targetPath = path.join(targetRoot, relativePath);
    const [sourceTemplate, target] = await Promise.all([
        fs.readFile(sourcePath),
        readIfPresent(targetPath),
    ]);
    const source = renderTemplate(sourceTemplate, relativePath);
    if (target === null || !source.equals(target)) mismatches.push(relativePath);
}

if (mode === "--check") {
    if (mismatches.length === 0) {
        console.log("Installed Video Vault systemd configuration matches the repository.");
    } else {
        console.error(`Systemd configuration differs: ${mismatches.join(", ")}`);
        process.exitCode = 1;
    }
} else {
    for (const relativePath of mismatches) {
        const sourceTemplate = await fs.readFile(managedFiles.get(relativePath));
        await installAtomic(
            renderTemplate(sourceTemplate, relativePath),
            path.join(targetRoot, relativePath),
        );
        console.log(`Installed ${relativePath}`);
    }
    const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
    if (reload.error) throw reload.error;
    if (reload.status !== 0) throw new Error(`systemctl --user daemon-reload exited with ${reload.status}`);
    console.log("Reloaded the user systemd manager; no services were restarted.");
}
