# Auth Decisions

## A core daemon, sites as plug-ins

The daemon (`src/main.ts`) loads the sites file and keeps every account of the
accounts file signed in on its site (`provider` in the accounts file, default: the
first site with auth). The site's plug-in implements the SDK's `SiteAuth`: sign-in,
renewals, the record the session is stored as, `classify(error)` and
`describeTokens(bag)`. The core (`AuthService`, `AuthContext`) owns the cadences'
loops, the hedging, the save queue and every re-login decision, taken from
`classify()`: `reauthenticate` and `verification` sign in again (a verification
request names the site in its warning), `needs-attention` stops automatic sign-ins,
anything else is an outage that keeps the session and retries. A real site's sign-in
(a browser that owns the login, a third-party sign-in, a phone's own token family) lives
in its plug-in.

## Token lifetimes and refresh cadence

A site's plug-in holds its external lifetimes, for example a one-hour access token and
ten-second stream tokens. Each refresh cadence is half its TTL: stream tokens every 5 seconds, the session every 30
minutes. The stream-token cadence runs from the start of each refresh, so a slow
answer does not delay the next one. A refresh unanswered after 1 second gets a
second, parallel request and the first answer wins (each bounded by 10 seconds);
a failed refresh is retried after 1 second. The usual failure is one request that
hangs while a fresh one answers in a fraction of a second; abandoning the slow
request instead would also cut off a merely slow API. Stream-token requests do
not go through the auth request queue, which runs one request at a time. A session refresh also returns a replacement refresh token
when the site issues one. The session renews 5 minutes before its token expires.

A stream-token answer that arrives after a session renewal replaced the bag keeps its
stream tokens when they are newer than the saved ones (they do not depend on the session
generation), but never its session. Dropping it would let the 10-second tokens lapse during
a renewal (`test/session-refresh.test.mjs`).

## A browser sign-in is a bug event

The session is meant to live on its refresh token. The one expected sign-in is when
`classify()` says the session reached its own end (`expired`: the refresh token's expiry);
it is logged as an ordinary info line. Every other sign-in (no usable saved session, or the
site refused a renewal: `reauthenticate`, `verification`) is logged as an error,
`[bug event] <site> browser sign-in for <account>: <cause>`, for the daily check to
investigate; a sign-in the session's ordinary renewal could have avoided is a bug to fix.
Each completed renewal logs `Session renewed by refresh token in <n> ms`.

The tokens are written through the core's `CredentialStore` (`packages/shared`), which
the site's consumers read on every call for the account the sites file names (a site's
capture and catalog through `ctx.credentials`, with headers from `auth.headersFor`).
The session (everything but the plug-in's `shortTokenFields`) is written to
`~/.local/share/video-services/session/<account email>.json`, durably, whenever it
changes. The short-lived tokens are written to the file of the same name in
`$XDG_RUNTIME_DIR/video-services/session/`, a RAM file system the system empties at boot,
without a flush; the store merges the two when a consumer reads.

**Why:** a stream token lives 10 seconds. Flushing it every 5 seconds would make each
renewal wait behind whatever else the disk is writing (a conversion's flush, held at the
pipeline's write cap, can outlast the token), and after a power cut the token is useless
anyway ([STORIES.md](../../docs/STORIES.md#stream-token-saves-waited-on-the-disk)).

## Persist a rotated refresh token before anything else

A session refresh consumes the previous refresh token, so its replacement is
saved before the stream tokens are requested; a stream-token failure or an
interruption cannot lose it (`test/session-refresh.test.mjs`). "Saved" means
durable: the temporary file is fsynced before the rename and the directory after
it, so a power cut right after a rotation cannot leave only the consumed token.

The session and stream refresh loops share a per-account queue for the session file.
Each atomic write and rename finishes before the next save starts, so concurrent saves
cannot share a temporary file or let an older snapshot replace a rotated refresh token. A
session equal to the last one queued is not written again, so a stream-token save writes
only to memory and never waits on a session save still being flushed, unless its answer
brought a new session (`test/session-save.test.mjs`). A failed write is logged and does
not stop later saves: the next save writes the session again.

## Auth queue: pass the full response, not just the body

The auth request queue (one request at a time, one second apart) resolves with
the full `Response`, not parsed JSON. Callers read `set-cookie` headers to
extract tokens; a body-only result would lose them.

## Login waiters cannot outlive their error handling

A site's sign-in response and third-party popup waits are armed before navigation/clicks and
have rejection handlers immediately. If a trigger fails or browser cleanup closes
the context, the unused waiter cannot crash the daemon as an unhandled rejection.
Awaiting the popup still reports its original failure normally; the existing login
queue and maintenance retry own recovery. Tests run isolated child processes with
strict unhandled-rejection handling and fake browser objects, without real accounts.
