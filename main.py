from pathlib import Path
from typing import Annotated
from tempfile import TemporaryDirectory, mkdtemp
from threading import Lock
import base64
import hashlib
import logging
from scripts import shorts_export, shorts_jobs, shorts_scenes, sync_cache
from scripts.shorts_plan import DEFAULT_SECONDS, DEFAULT_TITLE
import json
import shutil
from starlette.background import BackgroundTask
from scripts.video_export import inspect_video, export_video

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
app = FastAPI(title="Lyrics Sync Studio")
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")
analysis_lock = Lock()
MAX_BYTES = 512 * 1024 * 1024
LONGFORM_MAX_BYTES = 8 * 1024**3
LONGFORM_MAX_SECONDS = 20 * 60
export_lock = Lock()
# Render tokens and analysis IDs occupy distinct keys and expire with the request.
_progress = {}


@app.get("/")
def index():
    return FileResponse(BASE_DIR / "static" / "index.html")


@app.get("/shorts")
def shorts():
    return FileResponse(BASE_DIR / "static" / "shorts.html")


@app.post("/api/sync")
def analyze(request: Request, video: UploadFile = File(...), lyrics: str = Form(...)):
    return run_analysis(request, video, lyrics)


@app.post("/api/shorts/cancel")
async def cancel_shorts(request: Request, job_id: str = Form(..., min_length=1, max_length=128)):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 취소할 수 있습니다.")
    await shorts_jobs.cancel(job_id)
    return {"cancelled": True}


@app.post("/api/shorts/analyze", dependencies=[Depends(shorts_jobs.watch, scope="function")])
def analyze_shorts(request: Request, video: UploadFile = File(...), lyrics: str = Form(...),
                   lead: float = Form(DEFAULT_SECONDS, ge=0, le=5), tail: float = Form(DEFAULT_SECONDS, ge=0, le=5),
                   fade_in: Annotated[float, Form(ge=0, le=5)] = DEFAULT_SECONDS,
                   fade_out: Annotated[float, Form(ge=0, le=5)] = DEFAULT_SECONDS,
                   force: Annotated[bool, Form()] = False):
    return run_analysis(request, video, lyrics, padding=(lead, tail, fade_in, fade_out), force=force)


def run_analysis(request, video, lyrics, padding=None, force=False):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 분석할 수 있습니다.")
    if Path(video.filename or "").suffix.lower() != ".mp4":
        raise HTTPException(400, "MP4 영상을 선택해 주세요.")
    if not lyrics.strip() or len(lyrics) > 5000:
        raise HTTPException(400, "가사를 입력해 주세요. (최대 5,000자)")
    max_bytes = LONGFORM_MAX_BYTES if padding is not None else MAX_BYTES
    size_error = "롱폼 영상은 8GB 이하만 분석할 수 있습니다." if padding is not None else "영상은 512MB 이하만 분석할 수 있습니다."
    if video.size is not None and video.size > max_bytes:
        raise HTTPException(413, size_error)
    if not analysis_lock.acquire(blocking=False):
        raise HTTPException(409, "다른 영상이 분석 중입니다.")
    job_id = request.headers.get("x-analysis-id") if padding is not None else None
    def report(stage, fraction):
        shorts_jobs.check(request)
        _progress["analysis:" + job_id] = dict(stage=stage, fraction=fraction)

    try:
        if job_id:
            report("원본 영상 준비", .03)
        with TemporaryDirectory(prefix="lyrics-sync-") as folder:
            path = Path(folder) / "input.mp4"
            size = 0
            hasher = hashlib.sha256() if padding is not None else None
            with path.open("wb") as out:
                while chunk := video.file.read(1024 * 1024):
                    size += len(chunk)
                    if size > max_bytes:
                        raise HTTPException(413, size_error)
                    if hasher is not None:
                        shorts_jobs.check(request)
                        hasher.update(chunk)
                    out.write(chunk)
            if not size:
                raise HTTPException(400, "영상 파일이 비어 있습니다.")
            from scripts.sync_music_test import align_video
            if padding is not None:
                from scripts.shorts_plan import prepare, segments
                duration = inspect_video(path, max_seconds=LONGFORM_MAX_SECONDS)[3]
                text, groups = prepare(lyrics)
                from scripts.sync_music_test import MODEL_ID, REVISION
                key = sync_cache.identity(video.filename, size, duration, hasher.hexdigest(),
                                          lyrics, text, MODEL_ID, REVISION)
                if job_id:
                    report("싱크 캐시 확인", .06)
                result = None if force else sync_cache.read(key)
                hit = result is not None
                if not hit:
                    if getattr(request.state, "stop", None) is not None:
                        result = shorts_jobs.align(request, path, text, LONGFORM_MAX_SECONDS, report)
                    else:
                        options = {"progress": report} if job_id else {}
                        result = align_video(path, text, max_seconds=LONGFORM_MAX_SECONDS, **options)
                    result = dict(result, lyrics_text=lyrics)
                # Cache only the alignment. Padding, fades and source handles belong to this run.
                parts = segments(groups, result["chars"], duration, *padding)
                shorts_jobs.check(request)
                cached = hit or sync_cache.write(key, result)
                shorts_jobs.check(request)
                result = dict(result, lyrics_text=lyrics, alignment_text=text, source_duration=duration, segments=parts,
                              cache_hit=hit, cache_saved=cached)
                if request.headers.get("x-keep-source") == "1":
                    if request.headers.get("x-skip-framing") != "1":
                        result["framing"] = shorts_scenes.analyze(
                            path, hasher.hexdigest(), duration, lambda: shorts_jobs.check(request),
                            report if job_id else None)
                    result["source"] = shorts_export.retain(path, result, duration)
                return result
            inspect_video(path)
            return align_video(path, lyrics)
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception:
        logging.exception("Local alignment failed")
        raise HTTPException(500, "자동 싱크 분석에 실패했습니다. 서버 터미널의 오류를 확인해 주세요.")
    finally:
        if job_id:
            _progress.pop("analysis:" + job_id, None)
        video.file.close()
        analysis_lock.release()


@app.post("/api/shorts/release")
def release_source(token: str = Form(...)):
    shorts_export.release(token)
    return {"released": True}


@app.post("/api/shorts/plan")
def replan(token: str = Form(...), lead: float = Form(DEFAULT_SECONDS, ge=0, le=5),
           tail: float = Form(DEFAULT_SECONDS, ge=0, le=5),
           fade_in: Annotated[float, Form(ge=0, le=5)] = DEFAULT_SECONDS,
           fade_out: Annotated[float, Form(ge=0, le=5)] = DEFAULT_SECONDS):
    from scripts.shorts_plan import segments
    try:
        _, result, duration = shorts_export.source(token)
        groups = [part["line_indices"] for part in result["segments"]]
        return segments(groups, result["chars"], duration, lead, tail, fade_in, fade_out)
    except shorts_export.SourceExpired as exc:
        raise HTTPException(410, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@app.post("/api/shorts/progress")
async def render_progress(token: str = Form(...)):
    return _progress.get(token, {})


@app.post("/api/shorts/title-crop", dependencies=[Depends(shorts_jobs.watch, scope="function")])
def title_crop(request: Request, video: UploadFile = File(...)):
    """Preview before sync uses the same source timeline, without encoding a movie."""
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 미리보기할 수 있습니다.")
    if not video.size or video.size > LONGFORM_MAX_BYTES or Path(video.filename or "").suffix.lower() != ".mp4":
        raise HTTPException(422, "8GB 이하 MP4를 선택해 주세요.")
    import av
    try:
        check = lambda: shorts_jobs.check(request)
        digest = hashlib.sha256()
        while chunk := video.file.read(1024 * 1024):
            check()
            digest.update(chunk)
        video.file.seek(0)
        with av.open(video.file) as source:
            duration = (source.duration or 0) / 1e6
            if not source.streams.video or not 0 < duration <= LONGFORM_MAX_SECONDS:
                raise ValueError("20분 이하 영상을 선택해 주세요.")
        video.file.seek(0)
        return shorts_scenes.analyze(video.file, digest.hexdigest(), duration, check)["scenes"]
    except (ValueError, av.FFmpegError) as exc:
        raise HTTPException(422, "영상의 장면 정보를 읽을 수 없습니다.") from exc


@app.post("/api/longform/render", dependencies=[Depends(shorts_jobs.watch, scope="function")])
def render_longform(request: Request, token: str = Form(...),
                    fields: Annotated[str, Form(max_length=10000)] = "{}",
                    edit: Annotated[str, Form(max_length=2000000)] = ""):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 출력할 수 있습니다.")
    if not export_lock.acquire(blocking=False):
        raise HTTPException(409, "다른 영상이 출력 중입니다.")
    folder = None
    try:
        shorts_jobs.check(request)
        temp, result, duration = shorts_export.source(token)
        source = Path(temp.name) / "input.mp4"
        sync = shorts_export.full_sync(result, duration)
        styles = json.loads(fields)
        if not isinstance(styles, dict):
            raise ValueError("자막 설정을 확인해 주세요.")
        # Only the longform has independent lower-left placement.
        styles = {"base-size": "57.6", "base-bottom": "10.8", "base-left": "19.2", **styles}
        styles.pop("base-x", None)
        pages = None
        if edit:
            from scripts.video_export import validate_scene
            raw = json.loads(edit)
            if not isinstance(raw, dict) or raw.get("origin") != 0:
                raise ValueError("롱폼 자막 편집 데이터가 올바르지 않습니다.")
            pages = raw.get("pages")
            validate_scene({"fields": styles, "pages": pages}, duration)
        folder = Path(mkdtemp(prefix="longform-render-"))
        output = folder / "longform.mp4"
        def report(stage, fraction):
            shorts_jobs.check(request)
            _progress[token] = dict(index=-1, stage=stage, fraction=fraction)
        report("롱폼 자막 준비", .04)
        export_video(source, output, {"fields": styles}, None, folder,
                     longform=dict(sync=sync, pages=pages, report=report,
                                   check_cancel=lambda: shorts_jobs.check(request)))
        shorts_jobs.check(request)
        response = FileResponse(output, media_type="video/mp4", filename=output.name,
                                background=BackgroundTask(shutil.rmtree, folder, ignore_errors=True))
        folder = None
        return response
    except HTTPException:
        raise
    except shorts_export.SourceExpired as exc:
        raise HTTPException(410, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:
        logging.exception("Longform export failed")
        raise HTTPException(500, "롱폼 출력 실패. 서버의 FFmpeg와 브라우저 오류를 확인해 주세요.") from exc
    finally:
        _progress.pop(token, None)
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        export_lock.release()


@app.post("/api/shorts/render", dependencies=[Depends(shorts_jobs.watch, scope="function")])
def render_short(request: Request, token: str = Form(...), index: int = Form(...),
                 start: float = Form(...), end: float = Form(...),
                 position: float | None = Form(None), fields: str = Form("{}"),
                 title: UploadFile | None = File(None),
                 fade_in: Annotated[float, Form(ge=0, le=5)] = DEFAULT_SECONDS,
                 fade_out: Annotated[float, Form(ge=0, le=5)] = DEFAULT_SECONDS,
                 edit: Annotated[str, Form(max_length=950000)] = "",
                 title_size: Annotated[float, Form(ge=1, le=200)] = DEFAULT_TITLE["size"],
                 title_top: Annotated[float, Form(ge=0, le=1920)] = DEFAULT_TITLE["top"],
                 title_x: Annotated[float, Form(ge=-540, le=540)] = DEFAULT_TITLE["x"],
                 scenes: Annotated[str, Form(max_length=250000)] = ""):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "로컬 편집기에서만 출력할 수 있습니다.")
    if not export_lock.acquire(blocking=False):
        raise HTTPException(409, "다른 영상이 출력 중입니다.")
    folder = None
    try:
        shorts_jobs.check(request)
        temp, result, duration = shorts_export.source(token)
        source = Path(temp.name) / "input.mp4"
        sync = shorts_export.relative_sync(result, index, start, end, duration)
        pages = shorts_export.edited_pages(json.loads(edit), start, sync["duration"]) if edit else None
        styles = json.loads(fields)
        if not isinstance(styles, dict) or len(fields) > 10000:
            raise ValueError("자막 설정을 확인해 주세요.")
        image = None
        if title:
            raw = title.file.read(20 * 1024**2 + 1)
            if len(raw) > 20 * 1024**2:
                raise ValueError("제목 이미지는 20MB 이하로 선택해 주세요.")
            if raw.startswith(b"\x89PNG\r\n\x1a\n"):
                kind = "png"
            elif raw.startswith(b"\xff\xd8\xff"):
                kind = "jpeg"
            elif raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
                kind = "webp"
            else:
                raise ValueError("PNG, JPG, WebP 제목 이미지를 선택해 주세요.")
            image = "data:image/" + kind + ";base64," + base64.b64encode(raw).decode()
        folder = Path(mkdtemp(prefix="shorts-render-"))
        output = folder / f"shorts-{index+1:02}.mp4"
        def report(stage, fraction):
            shorts_jobs.check(request)
            _progress[token] = dict(index=index, stage=stage, fraction=fraction)

        fades = shorts_export.audio_fades(sync, fade_in, fade_out)
        report("화면 구도 계산", 0)
        def check_cancel():
            shorts_jobs.check(request)

        plan = result["framing"]
        points = shorts_scenes.clip_points(plan, start, end, position, json.loads(scenes) if scenes else None)
        clip = dict(sync=sync, start=start, title=image, pages=pages, report=report,
                    check_cancel=check_cancel, fades=fades, layout=dict(size=title_size, top=title_top, x=title_x),
                    seek=shorts_scenes.seek_time(plan, start), position=shorts_scenes.crop_expression(points))
        report("자막 준비", .04)
        export_video(source, output, {"fields": styles}, None, folder, clip=clip)
        check_cancel()
        response = FileResponse(output, media_type="video/mp4", filename=output.name,
                                background=BackgroundTask(shutil.rmtree, folder, ignore_errors=True))
        folder = None
        return response
    except HTTPException:
        raise
    except shorts_export.SourceExpired as exc:
        raise HTTPException(410, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:
        logging.exception("Shorts export failed")
        raise HTTPException(500, "숏츠 출력 실패. 서버의 FFmpeg와 브라우저 오류를 확인해 주세요.") from exc
    finally:
        _progress.pop(token, None)
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        export_lock.release()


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
