# EgyBest Embed Extractor - Netlify

## Deploy
1. Upload this project to a GitHub repository.
2. In Netlify, choose **Add new site → Import an existing project**.
3. Select the repository and deploy.
4. In Site configuration → Environment variables, optionally set `BASE_URL` if the site domain changes.

## API
After deployment:

- Health is not a separate route in this minimal function deployment.
- Extract a movie:
  `https://YOUR-SITE.netlify.app/.netlify/functions/extract?title=The%20Odyssey&year=2026`
- Extract an episode:
  `https://YOUR-SITE.netlify.app/.netlify/functions/extract?title=Example&season=1&episode=2`

## Important limitations
- This is a serverless function, not a permanent background server.
- Netlify synchronous function execution has a time limit. The current function is configured for a 60-second timeout; the workflow can exceed this depending on the target site's response time.
- The in-memory cache is best-effort and may be cleared when Netlify recycles the function.
- Chromium deployment size, cold-start time, memory usage, and target-site anti-bot protections must be tested on the actual Netlify deployment. This package is a conversion, not a guarantee that the target site will permit automated browsing.
- Add API authentication/rate limiting before making this endpoint public. The source API originally allowed unrestricted CORS; this conversion preserves open CORS for compatibility.
