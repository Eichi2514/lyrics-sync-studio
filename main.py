from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
from threading import Lock
import logging
import json
import shutil
from starlette.background import BackgroundTask
from scripts.video_export import inspect_video, export_video

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
app = FastAPI(title="Lyrics Sync Studio")
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")
analysis_lock = Lock()
MAX_BYTES = 512 * 1024 * 1024
export_lock = Lock()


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
                        raise HTTPException(413, "영상은 512MB 이하만 분석할 수 있습니다.")
                    out.write(chunk)
            if not size:
                raise HTTPException(400, "영상 파일이 비어 있습니다.")
            inspect_video(path)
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


@app.post("/api/export")
def render_video(request: Request, video: UploadFile = File(...), scene: str = Form(...)):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 출력할 수 있습니다.")
    if Path(video.filename or "").suffix.lower() != ".mp4":
        raise HTTPException(400, "MP4 영상을 선택해 주세요.")
    if len(scene) > 2_000_000:
        raise HTTPException(400, "자막 설정이 너무 큽니다.")
    if not export_lock.acquire(blocking=False):
        raise HTTPException(409, "다른 영상을 저장 중입니다.")
    folder = None
    handed_off = False
    try:
        data = json.loads(scene)
        folder = Path(mkdtemp(prefix="lyrics-export-"))
        source = folder / "source.mp4"
        size = 0
        with source.open("wb") as out:
            while chunk := video.file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_BYTES:
                    raise HTTPException(413, "영상은 512MB 이하만 저장할 수 있습니다.")
                out.write(chunk)
        if not size:
            raise ValueError("영상이 비어 있습니다.")
        output = folder / "result.mp4"
        export_video(source, output, data, "http://127.0.0.1:8081", folder)
        name = "@" + Path(video.filename or "video.mp4").name
        response = FileResponse(output, media_type="video/mp4", filename=name,
                                background=BackgroundTask(shutil.rmtree, folder, ignore_errors=True))
        handed_off = True
        return response
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception:
        logging.exception("Video export failed")
        raise HTTPException(500, "MP4 저장 실패. 서버 터미널의 오류를 확인해 주세요.")
    finally:
        video.file.close()
        if folder is not None and not handed_off:
            shutil.rmtree(folder, ignore_errors=True)
        export_lock.release()


@app.get("/api/fonts")
def installed_fonts():
    """Read font family names visible to the local Windows user, not font files."""
    import os
    if os.name != "nt":
        raise HTTPException(501, "Windows에서 설치 글꼴 조회를 지원합니다.")
    import ctypes
    from ctypes import wintypes

    class LOGFONTW(ctypes.Structure):
        _fields_ = [(name, wintypes.LONG) for name in (
            "lfHeight", "lfWidth", "lfEscapement", "lfOrientation", "lfWeight"
        )] + [(name, wintypes.BYTE) for name in (
            "lfItalic", "lfUnderline", "lfStrikeOut", "lfCharSet", "lfOutPrecision",
            "lfClipPrecision", "lfQuality", "lfPitchAndFamily"
        )] + [("lfFaceName", wintypes.WCHAR * 32)]

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.POINTER(LOGFONTW),
                                      ctypes.c_void_p, wintypes.DWORD, wintypes.LPARAM)
    user32.GetDC.argtypes = [wintypes.HWND]
    user32.GetDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    user32.ReleaseDC.restype = ctypes.c_int
    gdi32.EnumFontFamiliesExW.argtypes = [wintypes.HDC, ctypes.POINTER(LOGFONTW),
                                         callback_type, wintypes.LPARAM, wintypes.DWORD]
    gdi32.EnumFontFamiliesExW.restype = ctypes.c_int
    names = set()

    @callback_type
    def collect(font, _metric, _type, _param):
        name = font.contents.lfFaceName.strip()
        if name and not name.startswith("@"):
            names.add(name)
        return 1

    query = LOGFONTW()
    query.lfCharSet = 1  # DEFAULT_CHARSET: enumerate all character sets.
    dc = user32.GetDC(None)
    if not dc:
        raise HTTPException(500, "글꼴 목록을 조회할 수 없습니다.")
    try:
        gdi32.EnumFontFamiliesExW(dc, ctypes.byref(query), collect, 0, 0)
    finally:
        user32.ReleaseDC(None, dc)
    if not names:
        raise HTTPException(500, "설치 글꼴 목록이 비어 있습니다.")
    return {"fonts": sorted(names, key=str.casefold)}
