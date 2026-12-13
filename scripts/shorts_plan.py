"""Map global CTC timestamps to blank-line groups, using zero-based source lines."""
import re
from collections import defaultdict

DEFAULT_SECONDS = .5
DEFAULT_TITLE = {"size": 70, "top": 96, "x": 0}


def prepare(lyrics):
    lines = lyrics.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    groups = []
    new_group = True
    for i, line in enumerate(lines):
        if not line.strip():
            new_group = True
            continue
        if new_group:
            groups.append([])
            new_group = False
        if re.fullmatch(r'[\[(]?\s*(intro|outro|instrumental|interlude|인트로|아웃트로|간주)\s*[\])]?',
                        line.strip(), re.I):
            lines[i] = ''
        else:
            groups[-1].append(i)
    if not any(groups):
        raise ValueError('인트로·간주·아웃트로 외에 분석할 가사를 입력해 주세요.')
    return '\n'.join(lines), groups


def segments(groups, chars, duration, lead=DEFAULT_SECONDS, tail=DEFAULT_SECONDS,
             fade_in=DEFAULT_SECONDS, fade_out=DEFAULT_SECONDS):
    # Each clip keeps its own margins, even when it overlaps its neighbors.
    lead = max(lead, fade_in)
    tail = max(tail, fade_out)
    by_line = defaultdict(list)
    for char in chars:
        by_line[char['line_index']].append(char)
    result = []
    for indices in groups:
        warnings = []
        item = dict(line_indices=indices, first=None, last=None, start=None, end=None,
                    duration=None, warnings=warnings, status='unaligned' if indices else 'excluded')
        result.append(item)
        records = [c for i in indices for c in by_line[i]]
        valid = [c for c in records if c['start'] is not None and c['end'] is not None
                 and 0 <= c['start'] < c['end'] <= duration]
        if not valid:
            if indices:
                warnings.append('미정렬 구간')
            continue
        if len(valid) != len(records) or len({c['line_index'] for c in valid}) < len(indices):
            warnings.append('미정렬 문자 또는 줄 포함')
        if any(c['status'] == 'low_score' for c in valid):
            warnings.append('낮은 신뢰도')
        first, last = valid[0]['start'], valid[-1]['end']
        item.update(first=first, last=last, start=max(0, first-lead), end=min(duration, last+tail))
        if first + .0005 < lead:
            warnings.append('원본 시작 경계 · 앞 여유 부족')
        if duration - last + .0005 < tail:
            warnings.append('원본 끝 경계 · 뒤 여유 부족')
        for key in ('start', 'end'):
            item[key] = round(item[key], 3)
        item['duration'] = round(item['end'] - item['start'], 3)
        if item['duration'] > 60:
            item['warnings'].append('60초 초과')
        item['warnings'] = list(dict.fromkeys(item['warnings']))
        item['status'] = 'review' if item['warnings'] else 'aligned'
    return result
