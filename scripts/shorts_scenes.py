"""Shared source timeline. All crop boundaries are absolute microseconds, end exclusive."""
from bisect import bisect_right
from collections import OrderedDict
from threading import Lock
import math

import numpy as np

_cache = OrderedDict()
_lock = Lock()


def _change(a, b):
    # 80 x 44 RGB. Discard isolated motion, including moving foreground subjects.
    delta = np.abs(a - b).mean(axis=2)
    strength = float(delta.mean())
    if strength < 24:
        return strength, False
    tiles = delta.reshape(4, 11, 8, 10).mean(axis=(1, 3))
    return strength, np.count_nonzero(tiles > 19) >= 22


def _same_view(a, b):
    # Reject exposure jumps and camera translations by comparing image structure.
    x, y = a.mean(axis=2), b.mean(axis=2)
    x -= x.mean()
    y -= y.mean()
    if min(x.std(), y.std()) < 4:
        # Solid color cuts can still have strong chromatic changes.
        rgb = (a - b).mean(axis=(0, 1))
        return np.ptp(rgb) < 40
    x /= x.std()
    y /= y.std()
    if (x*y).mean() > .60:
        return True
    # Phase correlation gives the translation even when brightness changes.
    cross = np.fft.rfft2(x) * np.fft.rfft2(y).conj()
    surface = np.fft.irfft2(cross / np.maximum(abs(cross), 1e-6))
    dy, dx = np.unravel_index(surface.argmax(), x.shape)
    h, w = x.shape
    dy, dx = (int(dy)+h//2) % h-h//2, (int(dx)+w//2) % w-w//2
    left = x[max(0,dy):h+min(0,dy), max(0,dx):w+min(0,dx)]
    right = y[max(0,-dy):h-max(0,dy), max(0,-dx):w-max(0,dx)]
    rgb_left = a[max(0,dy):h+min(0,dy), max(0,dx):w+min(0,dx)]
    rgb_right = b[max(0,-dy):h-max(0,dy), max(0,-dx):w-max(0,dx)]
    if float((left*right).mean()) > .56 and np.abs(rgb_left-rgb_right).mean() < 35:
        return True
    # A sudden centered camera zoom can also affect the whole frame. Compare
    # the overlapping center at several scales, but require strong structure.
    for wide, close in ((x, y), (y, x)):
        for scale in (.7, .8, .9, .95):
            iy = np.round((np.arange(h)-(h-1)/2)*scale+(h-1)/2).astype(int)
            ix = np.round((np.arange(w)-(w-1)/2)*scale+(w-1)/2).astype(int)
            z = wide[np.ix_(iy, ix)]
            z = z-z.mean()
            if z.std() > .1 and float((z*close).mean()/z.std()) > .76:
                return True
    return False


def detect(samples, target):
    """One frame of lookahead rejects flashes and gradual transitions."""
    frames, scenes, positions = [], [], []
    previous = previous_image = pending = None
    last_delta = 0
    start = next_sample = 0

    def finish():
        scenes.append([start, round(float(np.median(positions)), 5) if positions else .5])
        positions.clear()

    def consume(candidate, following, after):
        nonlocal start, next_sample
        t, image, small, delta, possible, before = candidate
        cut = (possible and delta > 1.7 * max(before, after)
               and (following is None or _change(previous, following)[0] >= delta*.55)
               and not _same_view(previous_image.astype(np.float32), image.astype(np.float32)))
        if cut:
            finish()
            start = next_sample = t
        if t >= next_sample:
            pos = target(image)
            if pos is not None:
                positions.append(pos)
            next_sample = t + 333333

    for t, image in samples:
        if frames and t <= frames[-1]:
            continue
        frames.append(t)
        small = image[1:89:2, ::2].astype(np.float32)
        delta, possible = _change(pending[2], small) if pending else (0, False)
        if pending:
            consume(pending, small, delta)
            previous = pending[2]
            previous_image = pending[1]
        pending = (t, image, small, delta, possible, last_delta)
        last_delta = delta
    if not pending:
        raise ValueError('영상 프레임을 읽을 수 없습니다.')
    consume(pending, None, 0)
    finish()
    return dict(frames=frames, scenes=scenes)


def _decode(path, duration, check, report):
    import av
    with av.open(path) as container:
        stream = container.streams.video[0]
        stream.thread_type = 'AUTO'
        stream.thread_count = 4
        convert = av.video.reformatter.VideoReformatter()
        origin = container.start_time or 0
        for i, frame in enumerate(container.decode(stream)):
            check()
            if frame.pts is None:
                continue
            t = max(0, round(frame.pts * frame.time_base * 1000000) - origin)
            if t >= round(duration*1000000):
                break
            if report and i % 30 == 0:
                report('전체 장면 전환 및 구도 분석', .91 + .08*t/(duration*1000000))
            thumb = convert.reformat(frame, width=160, height=90, format='rgb24',
                                     interpolation='FAST_BILINEAR')
            yield t, thumb.to_ndarray()


def analyze(path, video_hash, duration, check, report=None):
    from scripts.shorts_export import central_target
    # Keep only timestamps and coordinates. The same source can have different
    # lyrics, padding, or a new source token after a retry.
    while not _lock.acquire(timeout=.2):
        check()
    try:
        check()
        if video_hash not in _cache:
            data = detect(_decode(path, duration, check, report),
                          lambda image: central_target(image, missing=None))
            check()
            _cache[video_hash] = data
            if len(_cache) > 3:
                _cache.popitem(last=False)
        _cache.move_to_end(video_hash)
        return _cache[video_hash]
    finally:
        _lock.release()


def clip_points(plan, start, end, position=None, edits=None):
    """Implicit ends and strictly increasing starts prevent overlaps and gaps."""
    lo, hi = round(start*1e6), round(end*1e6)
    if edits is not None:
        if not isinstance(edits, list) or not edits or len(edits) > 7201:
            raise ValueError('장면 구간을 확인해 주세요.')
        frames = set(plan['frames'])
        points = []
        for item in edits:
            if not isinstance(item, list) or len(item) != 2:
                raise ValueError('장면 크롭 형식이 올바르지 않습니다.')
            t, x = item
            if (type(t) is not int or t >= hi or (t != lo if not points else
                    t <= points[-1][0] or t not in frames)
                    or type(x) not in (float, int) or not 0 <= x <= 1):
                raise ValueError('장면 경계 또는 크롭 위치가 올바르지 않습니다.')
            points.append((t, x))
        return points
    if position is not None and not 0 <= position <= 100:
        raise ValueError('크롭 위치는 0~100 사이여야 합니다.')
    points = []
    for t, x in plan['scenes']:
        if t >= hi:
            break
        if t <= lo:
            points.clear()
        points.append((max(t, lo), x if position is None else position / 100))
    return points


def crop_expression(points):
    # Crop source frames before fps conversion, so frame duplication/drop cannot
    # separate the picture from its crop. t is in the original source timeline.
    changes = []
    for t, x in points:
        if not changes or x != changes[-1][1]:
            changes.append((t, x))

    def branch(lo, hi):
        if lo == hi:
            return str(changes[lo][1])
        mid = (lo+hi+1)//2
        return f'if(lt(t,{(changes[mid][0]-.5)/1e6}),{branch(lo,mid-1)},{branch(mid,hi)})'

    return branch(0, len(changes)-1)


def seek_time(plan, start):
    frames = plan['frames']
    i = bisect_right(frames, round(start*1e6)) - 1
    return max(0, frames[max(i, 0)]-1) / 1e6
