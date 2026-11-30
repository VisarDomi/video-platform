import type { LocalProvider } from '../constants.js';
import type { Video } from '../types.js';

export interface MediaSource {
	url: string;
	kind: 'hls' | 'mp4';
	quality?: string;
}

export interface LocalVideoProvider {
	readonly id: LocalProvider;
	readonly kind: 'local';
	readonly estimatedBytesPerSecond: number;
	videoUrl(video: Video): string;
	resolvePlayback(video: Video, signal?: AbortSignal): Promise<MediaSource>;
	fetchVideos(after?: string, signal?: AbortSignal): Promise<Video[]>;
	save(video: Video): Promise<void>;
	edit(video: Video, segments: string[]): Promise<void>;
	returnToBackup(video: Video): Promise<void>;
}

// A streamer in one of the PC's download lists.
export interface ListEntry {
	readonly list: LocalProvider;
	readonly identifier: string;
}

export type VideoProvider = LocalVideoProvider;

export class ApiError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}
