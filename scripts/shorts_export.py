"""Local source lifetime, clip-relative lyrics and vertical framing."""
import math
import secrets
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, Timer


_sources = {}
_lock = Lock()


class SourceExpired(ValueError):
    """The temporary original was released or the server was restarted."""


def release(token):
    with _lock:
        entry = _sources.pop(token, None)
        if entry:
            entry[1].cancel()
    # An active render retains its own reference to the TemporaryDirectory.


def source(token, new=None):
    with _lock:
        if new is None:
            if token not in _sources:
                raise SourceExpired('원본 보관 시간이 만료되었습니다. 다시 생성해 주세요.')
            new, old_timer = _sources[token]
            old_timer.cancel()
        timer = Timer(7200, release, args=(token,))
        timer.daemon = True
        _sources[token] = (new, timer)
        timer.start()
        return new


def retain(path, result, duration):
    token = secrets.token_urlsafe(32)
    temp = TemporaryDirectory(prefix='shorts-source-')
    path.replace(Path(temp.name) / 'input.mp4')
    source(token, (temp, dict(result), duration))
    return token


def full_sync(result, duration):
    """Reuse absolute alignment times; strip only non-sung section markers."""
    from scripts.shorts_plan import prepare
    text, _ = prepare(result['lyrics_text'])
    return dict(lyrics_text=text, duration=duration, chars=result['chars'])


def relative_sync(result, index, start, end, duration):
    parts = result['segments']
    if not 0 <= index < len(parts) or parts[index]['start'] is None:
        raise ValueError('정렬된 구간을 선택해 주세요.')
    part = parts[index]
    if not 0 <= start < end <= duration + .0005 or end-start > 60.00001:
        raise ValueError('원본 범위 안에서 60초 이하로 설정해 주세요.')
    if start > part['first'] or end < part['last']:
        raise ValueError('구간 안에 첫 글자와 마지막 글자가 모두 포함되어야 합니다.')
    lines = result['lyrics_text'].replace('\r\n', '\n').replace('\r', '\n').split('\n')
    mapping = {line: i for i, line in enumerate(part['line_indices'])}
    chars = []
    for record in result['chars']:
        if record['line_index'] not in mapping:
            continue
        c = dict(record, line_index=mapping[record['line_index']])
        if c['start'] is not None:
            if not start <= c['start'] <= c['end'] <= end:
                raise ValueError('문자 시간이 선택 구간을 벗어났습니다.')
            for key in ('start', 'end'):
                c[key] = round(c[key]-start, 6)
        else:
            # The existing editor displays missing records with the preceding glyph.
            continue
        chars.append(c)
    if len({c['line_index'] for c in chars}) != len(mapping):
        raise ValueError('시간을 찾지 못한 가사 줄이 있습니다. 가사를 확인해 주세요.')
    return dict(lyrics_text='\n'.join(lines[i] for i in mapping), chars=chars,
                duration=round(end-start, 6))


def audio_fades(sync, fade_in, fade_out):
    first = min(c['start'] for c in sync['chars'])
    last = max(c['end'] for c in sync['chars'])
    duration = sync['duration']
    if fade_in > first + 1e-6 or fade_out > duration - last + 1e-6:
        raise ValueError('발음과 페이드가 겹쳐 생성을 보류했습니다. 구간 경계와 페이드 시간을 확인해 주세요.')
    filters = []
    if fade_in:
        filters.append(f'afade=t=in:st=0:d={fade_in:.6f}')
    if fade_out:
        filters.append(f'afade=t=out:st={duration-fade_out:.6f}:d={fade_out:.6f}')
    return ','.join(filters)


def edited_pages(raw, start, duration):
    """Rebase saved subtitle cues if the clip margin has changed."""
    from scripts.video_export import validate_scene
    if not isinstance(raw, dict) or not isinstance(raw.get('origin'), (int, float)):
        raise ValueError('자막 편집 데이터가 올바르지 않습니다.')
    delta = raw['origin'] - start
    pages = raw.get('pages')
    validate_scene({'fields': {}, 'pages': pages}, 60)
    previous = 0
    for page in pages:
        for row in page['rows']:
            for glyph in row:
                if glyph.get('space'):
                    glyph['start'] = None
                    continue
                t = glyph.get('start')
                if t is None:
                    continue
                t = round(t + delta, 6)
                if not math.isfinite(t) or t < previous or t >= duration:
                    raise ValueError('수정한 글자 시간이 구간을 벗어나거나 순서가 바뀌었습니다.')
                glyph['start'] = previous = t
                if isinstance(glyph.get('end'), (int, float)) and math.isfinite(glyph['end']):
                    glyph['end'] = max(t, min(duration, round(glyph['end'] + delta, 6)))
        page['start'] = round(page['start'] + delta, 6)
    validate_scene({'fields': {}, 'pages': pages}, duration)
    return pages


def central_target(frame, *, missing=.5):
    """Find compact face-like regions near the center, without following identities."""
    import numpy as np
    r, g, b = frame.astype(np.float32).transpose(2, 0, 1)
    # Require both skin-like chroma and nearby dark detail. Ignore subtitles.
    y = .299*r + .587*g + .114*b
    cr = (r-y)*.713 + 128
    cb = (b-y)*.564 + 128
    mask = (y > 55) & (cr > 133) & (cr < 178) & (cb > 74) & (cb < 130)
    mask[:6] = mask[84:] = False
    # Integral sums for a 13x13 neighborhood around potential eyes.
    def density(values):
        integral = np.pad(values, 6).cumsum(0).cumsum(1)
        integral = np.pad(integral, ((1, 0), (1, 0)))
        return integral[13:, 13:] + integral[:-13, :-13] - integral[13:, :-13] - integral[:-13, 13:]
    skin = density(mask)
    eyes = density(y < 75)
    score = np.where((skin >= 45) & (eyes >= 5) & (eyes < 75), skin, 0).max(axis=0)
    x = np.arange(len(score))
    if score.max() < 24:
        return missing
    # Prefer central candidates, but do not discard a lone off-center face.
    weights = score * (.2 + .8*np.exp(-((x - 80) / 32)**2))
    primary = int(weights.argmax())
    crop_width = frame.shape[0] * 9/16
    free = frame.shape[1] - crop_width
    if free <= 0:
        return .5
    candidates = x[(abs(x-primary) <= crop_width+1) & (weights >= weights.max()*.46)]
    # If nearby candidates cannot all fit, keep the primary and maximize
    # visible candidate weight, rather than centering on empty space.
    if candidates[-1]-candidates[0] > crop_width+1:
        starts = np.arange(max(0, primary-math.floor(crop_width)), min(primary, math.ceil(free))+1)
        left = max(starts, key=lambda i: (weights[i:i+math.ceil(crop_width)].sum(), -abs(i-free/2)))
        candidates = candidates[(candidates >= left) & (candidates <= left+crop_width)]
    center = (candidates[0] + candidates[-1]) / 2
    if abs(center-frame.shape[1]/2) <= 10 and candidates[0] >= free/2-1 and candidates[-1] <= free/2+crop_width+1:
        return .5
    return float(np.clip((center-crop_width/2)/free, 0, 1))
