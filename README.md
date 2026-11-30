# EgyBest Embed Extractor - Netlify

Deploy this repository in Netlify. Keep Base directory blank. Build command can stay blank. Publish directory is `public`. Functions directory is `netlify/functions`.

Netlify publishes the checked-in `public/index.html` directly, so no build command is needed to create the publish directory.

API example:
`/.netlify/functions/extract?title=The%20Odyssey&year=2026`

For series, add `&season=1&episode=2`.

Netlify synchronous functions have a 60-second execution limit. Browser cold starts and target-site response time may cause a timeout. The in-memory cache is best-effort and may reset when the function instance is recycled. Add authentication and rate limiting before exposing this API publicly. Actual Chromium launch and target-site compatibility must be tested after deployment.
