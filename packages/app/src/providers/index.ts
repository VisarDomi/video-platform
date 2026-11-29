export { getProvider } from './local-registry.js';
export { ApiError } from './types.js';
export type { VideoProvider, MediaSource } from './types.js';

import { getProvider } from './local-registry.js';
import type { Provider } from '../constants.js';
import type { Video } from '../types.js';

export function localActions(id: Provider) {
	return getProvider(id);
}

export function videoUrl(video: Video): string { return getProvider(video.provider).videoUrl(video); }
