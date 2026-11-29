import { LIST_API, type ListAction } from '../constants.js';
import type { Membership } from '../player/DownloadListButton.js';
import { getProvider } from '../providers/index.js';
import type { ListEntry } from '../providers/types.js';
import type { Video } from '../types.js';

// The +/- button's streamer, by the streamer in the recording's filename.
export async function videoMembership(video: Video): Promise<Membership | null> {
	const source = getProvider(video.provider);
	return membership({ list: source.id, identifier: extractIdentifier(video.filename) });
}

function membership(entry: ListEntry): Membership {
	return {
		async isMember() {
			const result = (await request(entry, 'member')) as { member?: unknown } | null;
			if (typeof result?.member !== 'boolean') throw new Error('Download-list membership was not answered');
			return result.member;
		},
		async change(add) {
			const result = (await request(entry, add ? 'add' : 'remove')) as { success?: boolean } | null;
			if (result?.success !== true) throw new Error('Download-list update was not confirmed');
		}
	};
}

async function request({ list, identifier }: ListEntry, action: ListAction): Promise<unknown> {
	const failed = (status: number, body?: unknown) =>
		new Error((body as { error?: string } | null)?.error ?? `Download-list ${action} failed: ${status}`);
	const url = LIST_API(list, action);
	const response = await (action === 'add' || action === 'remove'
		? fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier }) })
		: fetch(`${url}?identifier=${encodeURIComponent(identifier)}`));
	const body = await response.json().catch(() => null) as unknown;
	if (!response.ok) throw failed(response.status, body);
	return body;
}

export function extractIdentifier(filename: string): string {
	const parts = filename.split(' ');
	return parts.length >= 3 ? parts.slice(2).join(' ') : filename;
}
