#!/usr/bin/env node
// Removes compiled `dist/` directories across all workspaces for a clean rebuild.
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const groups = ["packages", "plugins", "profiles", "private/plugins", "private/profiles", "private/ops"];

for (const group of groups) {
    const dir = path.join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dist = path.join(dir, entry.name, "dist");
        if (existsSync(dist)) rmSync(dist, { recursive: true, force: true });
    }
}
