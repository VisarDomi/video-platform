// Size libuv's thread pool before fs/crypto work initializes it so durable fsyncs and
// DNS/TLS checks do not contend on Node's default 4 threads.
process.env.UV_THREADPOOL_SIZE ??= "32";
