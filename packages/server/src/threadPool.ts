// Size libuv's thread pool before fs/zlib/crypto work initializes it so library rescans,
// HLS streaming, and finalization I/O do not contend on Node's default 4 threads.
process.env.UV_THREADPOOL_SIZE ??= "32";
