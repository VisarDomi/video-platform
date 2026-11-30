// A site ID of the sites file (the server lists them: services/sites.ts).
export type LocalProvider = string;
export type Provider = LocalProvider;

const mediaOrigin = '';

// A recording's variants: its backup and its edited version (saved or cut).
export const VIDEO_TYPE = {
	BACKUP: 'backup',
	EDITED: 'edited'
} as const;

// A video type as the server's list or a page address names it. The server lists a backup as
// "original" (the phone apps installed in production match that literal), and older page
// addresses say so too; the page calls it backup.
export function videoType(value: unknown): (typeof VIDEO_TYPE)[keyof typeof VIDEO_TYPE] | null {
	if (value === VIDEO_TYPE.BACKUP || value === 'original') return VIDEO_TYPE.BACKUP;
	return value === VIDEO_TYPE.EDITED ? VIDEO_TYPE.EDITED : null;
}

export const STORAGE_KEYS = {
	PROGRESS_PREFIX: 'video-progress-',
	HIGHLIGHT_PREFIX: 'video-highlight:'
} as const;

export const API = {
	VIDEOS: '/api/videos',
	EDIT: '/api/edit',
	BACKUP: (filename: string) => `/api/videos/${encodeURIComponent(filename)}/backup`,
	EDITED: (filename: string) => `/api/videos/${encodeURIComponent(filename)}/edited`,
	HLS_PLAYLIST: (provider: string, filename: string) =>
		`${mediaOrigin}/hls/${encodeURIComponent(provider)}/${encodeURIComponent(filename)}/playlist.m3u8`
} as const;

// A site's download-list endpoints.
export type ListAction = 'member' | 'exists' | 'add' | 'remove';
export const LIST_API = (site: string, action: ListAction): string => `/api/${encodeURIComponent(site)}/${action}`;

export const BPS_ESTIMATE = (2300 * 1000) / 8;

export const IS_IOS =
	/iPhone|iPad|iPod/.test(navigator.userAgent) ||
	(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const USE_NATIVE_HLS = IS_IOS;
