# EgyBest Python Extractor — Render

## Files
- `app.py`: FastAPI web API.
- `extractor.py`: Python + Playwright extraction logic adapted from the supplied original script.
- `Dockerfile`: installs Chromium and its runtime dependencies.
- `render.yaml`: Render service configuration.

## Deploy
1. Upload these files to the root of a GitHub repository.
2. In Render choose **New → Web Service** and connect that repository.
3. Select Docker runtime if prompted. The Dockerfile handles installation and startup.
4. Keep the instance plan on Free. Do not add a paid instance.
5. After deployment, test `/health`, then `/extract?title=The%20Odyssey&year=2026`.

## Important
This service runs Chromium in headless mode. It does not bypass Cloudflare or other access controls.
If EgyBest presents a Cloudflare challenge to Render's server IP, the API reports `cloudflare_challenge`.
Changing from JavaScript to Python does not guarantee that the hosting IP will be accepted.
Render's free instance has limited RAM; Chromium may exceed the available memory or the service may be suspended when idle.
