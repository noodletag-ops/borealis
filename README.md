# Borealis

A dark, minimal web hub with a proxy browser, games, chat, music and movies. It is one static page (`index.html`) plus small proxy and admin files, deployed on Vercel.

## What is inside

- **Proxy** — browse other sites inside Borealis.
- **Games** — browser games with saves and multiplayer.
- **Chat** — channels for users.
- **Music and movies** — search, play and save favourites.
- **Account and settings** — profiles, themes, backgrounds and nav layout.

## Run locally

Serve the folder with any static HTTP server. A service worker needs `localhost` or HTTPS.

```sh
python3 -m http.server 8080
```

Then open `http://localhost:8080`.

## Single-file builds

Both scripts use only Node and need no installs.

- `node scripts/build-html.mjs` → `standalone/borealis.html`

  One HTML file for any static host or `file://`. It has no service worker and uses the built-in Borealis Lite proxy engine.

- `node scripts/build-single.mjs` → `standalone/middleware.js`

  One file for Vercel. It serves the page, service worker and proxy files.

A push to `main` that changes `index.html`, the proxy runtime, or a builder runs `.github/workflows/singlefile-release.yml`. The workflow rebuilds `standalone/borealis.html` and `standalone/middleware.js` from `index.html`, commits them back to `main`, and publishes a new release with `borealis.html`.

To rebuild the single files locally after editing `index.html`, run:

```sh
node scripts/build-html.mjs
node scripts/build-single.mjs
```

## Layout

| Path | Purpose |
| --- | --- |
| `index.html` | Main app (UI, CSS, JS) |
| `sw.js`, `controller/`, `scramjet/`, `vendor/` | Proxy service worker and runtime |
| `api/admin.js`, `admin/` | Admin panel |
| `scripts/` | Single-file builders and Borealis Lite engine |
| `standalone/` | Built single-file outputs |
