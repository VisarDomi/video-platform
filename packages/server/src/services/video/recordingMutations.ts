// One change at a time per recording: a save, cut, return or trash of a recording waits for
// the one before it, so a request sent twice (a double tap, a client retry) finds the
// recording as the first left it instead of racing it over the same files.
const queues = new Map<string, Promise<unknown>>();

export function withRecordingMutation<T>(provider: string, filename: string, change: () => Promise<T>): Promise<T> {
    const key = `${provider}\u0000${filename}`;
    const run = (queues.get(key) ?? Promise.resolve()).then(change);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(key, tail);
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return run;
}
