import asyncio
import os
from fastapi import FastAPI, HTTPException, Query
from extractor import extract, ExtractionError

app = FastAPI(title="EgyBest Extractor API", version="1.0.0")
semaphore = asyncio.Semaphore(1)

@app.get("/")
async def home():
    return {
        "status": "ok",
        "service": "EgyBest Python Extractor",
        "usage": "/extract?title=The%20Odyssey&year=2026"
    }

@app.get("/health")
async def health():
    return {"status": "ok"}

@app.get("/extract")
async def extract_endpoint(
    title: str = Query(..., min_length=1, max_length=200),
    year: str = Query("", max_length=4),
    season: int | None = Query(None, ge=1, le=100),
    episode: int | None = Query(None, ge=1, le=500),
):
    async with semaphore:
        try:
            return await asyncio.wait_for(
                extract(title.strip(), year.strip(), season, episode),
                timeout=180
            )
        except ExtractionError as exc:
            raise HTTPException(
                status_code=502,
                detail={"ok": False, "error": exc.code, "message": str(exc), "details": exc.details}
            )
        except asyncio.TimeoutError:
            raise HTTPException(
                status_code=504,
                detail={"ok": False, "error": "timeout", "message": "Extraction timed out."}
            )
        except Exception as exc:
            raise HTTPException(
                status_code=500,
                detail={"ok": False, "error": "internal_error", "message": str(exc)[:500]}
            )
