"""Cancellation for local shorts generation, scoped to one browser job."""
import asyncio
from contextlib import suppress
import logging
import multiprocessing
import subprocess
from threading import Event

from fastapi import HTTPException, Request

# Only the ASGI event loop changes these collections. Worker threads read Event.
_active = {}
_cancelled = set()


async def cancel(job_id):
    # The cancellation beacon can arrive before multipart parsing finishes.
    if job_id not in _cancelled:
        _cancelled.add(job_id)
        asyncio.get_running_loop().call_later(60, _cancelled.discard, job_id)
    current = _active.get(job_id)
    if current:
        stop, finished = current
        stop.set()
        await finished.wait()


async def watch(request: Request):
    job_id = request.headers.get("x-analysis-id")
    if not job_id:
        yield
        return
    if job_id in _cancelled:
        raise HTTPException(409, "취소된 작업입니다.")
    if job_id in _active:
        raise HTTPException(409, "이미 실행 중인 작업입니다.")
    stop = request.state.stop = Event()
    finished = asyncio.Event()
    _active[job_id] = stop, finished

    async def monitor():
        while not stop.is_set():
            if await request.is_disconnected():
                stop.set()
                return
            await asyncio.sleep(.25)

    task = asyncio.create_task(monitor())
    try:
        yield
    finally:
        stop.set()
        _active.pop(job_id, None)
        finished.set()
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def check(request):
    stop = getattr(request.state, 'stop', None)
    if stop is not None and stop.is_set():
        raise HTTPException(409, "작업을 취소했습니다.")


def ffmpeg_output(command, check_cancel):
    if check_cancel is None:
        return subprocess.check_output(command)
    check_cancel()
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        try:
            while True:
                check_cancel()
                try:
                    raw, _ = process.communicate(timeout=.2)
                    break
                except subprocess.TimeoutExpired:
                    continue
        except BaseException:
            process.kill()
            process.communicate()
            raise
        if process.returncode:
            raise subprocess.CalledProcessError(process.returncode, command)
        return raw


def _align_worker(pipe, path, lyrics, max_seconds, stop):
    from scripts.sync_music_test import align_video

    def progress(stage, fraction):
        pipe.send(('progress', (stage, fraction)))

    def check_stop():
        if stop.is_set():
            raise InterruptedError()

    try:
        result = align_video(path, lyrics, max_seconds=max_seconds, progress=progress,
                             read_audio=lambda cmd: ffmpeg_output(cmd, check_stop))
        pipe.send(('result', result))
    except InterruptedError:
        if not stop.is_set():
            raise
    except ValueError as exc:
        pipe.send(('invalid', str(exc)))
    except Exception:
        logging.exception("Shorts alignment worker failed")
        pipe.send(('error', 'Alignment failed'))
    finally:
        pipe.close()


def align(request, path, lyrics, max_seconds, report):
    # A GPU/model load cannot be interrupted safely in the server thread.
    # Spawn only on cache misses, never fork a CUDA context.
    context = multiprocessing.get_context('spawn')
    reader, writer = context.Pipe(duplex=False)
    stop = context.Event()
    worker = context.Process(target=_align_worker, args=(writer, path, lyrics, max_seconds, stop))
    with reader, writer:
        check(request)
        worker.start()
        writer.close()
        try:
            while True:
                check(request)
                if not reader.poll(.1):
                    continue
                kind, value = reader.recv()
                if kind == 'progress':
                    report(*value)
                elif kind == 'invalid':
                    raise ValueError(value)
                elif kind == 'result':
                    return value
                else:
                    raise RuntimeError(value)
        finally:
            # Let the worker close any FFmpeg child before forcing a GPU stop.
            if request.state.stop.is_set():
                stop.set()
                worker.join(timeout=.5)
            else:
                worker.join(timeout=1)
            if worker.is_alive():
                worker.terminate()
            worker.join()
            worker.close()
