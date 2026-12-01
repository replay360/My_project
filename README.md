# EgyBest Embed Extractor — Netlify

## Netlify settings

- Branch: `main`
- Base directory: leave blank
- Build command: leave blank
- Publish directory: `public`
- Functions directory: `netlify/functions`

The root `package.json` declares the production dependencies. The additional
`netlify/package.json` declares the function directory as ES modules; this is
included to address Netlify's runtime lookup for `/var/task/netlify/package.json`.

## API

Health check:

`/.netlify/functions/extract/health`

Movie example:

`/.netlify/functions/extract?title=The%20Odyssey&year=2026`

Series example:

`/.netlify/functions/extract?title=Example&season=1&episode=2`

## Important

The extractor source (`netlify/functions/extract.mjs`) is preserved unchanged.
Chromium launch and compatibility with the target website must still be tested
on the deployed Netlify function. A successful static-site deploy does not prove
the browser automation works. The function may also time out if the target site
responds slowly. The in-memory cache is best-effort and can reset between
function instances.

Before making the endpoint public, add authentication and rate limiting.
