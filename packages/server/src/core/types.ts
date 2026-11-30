import * as constants from "./constants.js";

export type VideoType = (typeof constants.VIDEO_TYPES)[keyof typeof constants.VIDEO_TYPES];
export type ListedType = (typeof constants.LISTED_TYPES)[keyof typeof constants.LISTED_TYPES];

// A list row, as GET /api/videos sends it.
export type VideoItem = {
    filename: string;
    type: ListedType;
    size: number;
    duration: number;
    width?: number;
    height?: number;
    isLive: boolean;
};

export interface VideoRef {
    readonly filename: string;
    readonly provider: string;
    readonly type: VideoType;
    readonly dirPath: string;
}

export type Destination = (typeof constants.DESTINATIONS)[keyof typeof constants.DESTINATIONS];
