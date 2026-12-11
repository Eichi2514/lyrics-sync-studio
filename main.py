from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
import logging

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
app = FastAPI(title="Lyrics Sync Studio")
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")
analysis_lock = Lock()
MAX_BYTES = 250 * 1024 * 1024


@app.get("/")
def index():
    return FileResponse(BASE_DIR / "static" / "index.html")


@app.post("/api/sync")
def analyze(request: Request, video: UploadFile = File(...), lyrics: str = Form(...)):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 분석할 수 있습니다.")
    if Path(video.filename or "").suffix.lower() != ".mp4":
        raise HTTPException(400, "MP4 영상을 선택해 주세요.")
    if not lyrics.strip() or len(lyrics) > 5000:
        raise HTTPException(400, "가사를 입력해 주세요. (최대 5,000자)")
    if not analysis_lock.acquire(blocking=False):
        raise HTTPException(409, "다른 영상이 분석 중입니다.")
    try:
        with TemporaryDirectory(prefix="lyrics-sync-") as folder:
            path = Path(folder) / "input.mp4"
            size = 0
            with path.open("wb") as out:
                while chunk := video.file.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_BYTES:
                        raise HTTPException(413, "영상은 250MB 이하만 분석할 수 있습니다.")
                    out.write(chunk)
            if not size:
                raise HTTPException(400, "영상 파일이 비어 있습니다.")
            from scripts.sync_music_test import align_video
            return align_video(path, lyrics)
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception:
        logging.exception("Local alignment failed")
        raise HTTPException(500, "자동 싱크 분석에 실패했습니다. 서버 터미널의 오류를 확인해 주세요.")
    finally:
        video.file.close()
        analysis_lock.release()
