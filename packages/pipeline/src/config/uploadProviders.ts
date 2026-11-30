import { isDestinationId } from "sdk";
import { readDestinationCredentials, readUploadProvidersFile, type UploadProvidersFile } from "shared";

// A destination ID from the sites file ("destinations"); the ledger stores it as data.
export type ActiveUploadProvider = string;
export { readUploadProvidersFile, type UploadProvidersFile };

// The form of a destination ID. Whether the sites file names it is checked where a
// destination is chosen or created. "retired" is the ledger's own: the bandwidth of
// retired destinations is kept under it.
export function assertUploadProvider(value: unknown): asserts value is ActiveUploadProvider {
    if (!isDestinationId(value) || value === "retired") throw new Error(`Upload provider must be a destination ID, not ${JSON.stringify(value)}`);
}

export function readProviderCredentials(filePath: string, provider: ActiveUploadProvider): { email: string; password: string } {
    assertUploadProvider(provider);
    return readDestinationCredentials(filePath, provider);
}
