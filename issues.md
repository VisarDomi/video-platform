# HTTP caching

The server (`packages/server/src/main.ts`) gives the content-hashed build assets under
`/assets/` `Cache-Control: public, max-age=31536000, immutable`, completed HLS segments
`Cache-Control: public, max-age=31536000, immutable` (`no-cache` while live), and HLS
playlists `Cache-Control: max-age=0, no-cache, no-store, must-revalidate`. `index.html`, the SPA
fallback and every other static file get Express's default `public, max-age=0` with an
ETag, so clients revalidate the entry document before reuse and a deployment cannot
strand them on an old asset graph. The long lifetime belongs on hashed assets, not HTML.

## Dynamic API responses have no caching policy

The provider-list endpoints (`/api/<provider>/list|member|exists|resolve`) send no
`Cache-Control`, only an ETag (`/api/videos` sends `no-cache` with a revision ETag). Add `Cache-Control: no-store` to dynamic API
responses so the server's intent is unambiguous and Safari or an intermediary cannot reuse
a stale list.

## Missing asset paths return the SPA document

`/favicon.ico` and any missing asset-looking path (such as `/assets/missing.js`) get
`index.html` with status 200, so clients can cache HTML under an asset URL. `index.html`
links `/favicon.ico`, but the icon is in `packages/app/static/`, which Vite does not copy
into the build (its public directory is `public/`). Ship the icon and return a `404` for
asset-looking paths.
