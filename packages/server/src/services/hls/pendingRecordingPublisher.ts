import { promises as fs } from "node:fs";
import path from "node:path";
import { syncDirectory } from "sdk";

export function pendingRoot(finalizedRoot: string): string {
    return path.join(finalizedRoot, ".pending");
}

export async function publishPendingRecording(pendingPath: string): Promise<string> {
    const resolvedPendingPath = path.resolve(pendingPath);
    const resolvedPendingRoot = path.dirname(resolvedPendingPath);
    if (path.basename(resolvedPendingRoot) !== ".pending") {
        throw new Error(`Refusing to publish a recording outside .pending: ${pendingPath}`);
    }

    const finalizedRoot = path.dirname(resolvedPendingRoot);
    const destinationPath = path.join(finalizedRoot, path.basename(resolvedPendingPath));
    try {
        await fs.lstat(destinationPath);
        throw new Error(`Finalized recording destination already exists: ${destinationPath}`);
    } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
    }

    await fs.rename(resolvedPendingPath, destinationPath);
    await syncDirectory(resolvedPendingRoot);
    await syncDirectory(finalizedRoot);
    return destinationPath;
}
