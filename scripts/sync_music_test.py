"""Experimental known-lyrics alignment for local videos; no audio upload."""
import json
import subprocess
import time
import unicodedata as ud
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MODEL_ID = 'mrfakename/w2v-bert-2.0-music-lyrics-ctc'
REVISION = '1be9145'
CACHE = ROOT / 'models' / 'huggingface'


def build_target(text, vocab):
    ids = [vocab['|']]
    records = []
    pending_space = False
    for line_idx, line in enumerate(text.splitlines()):
        for col, char in enumerate(line):
            if char.isspace():
                pending_space = True
                continue
            normalized = ud.normalize('NFKC', char).lower().replace('’', "'")
            normalized = ''.join(ud.normalize('NFD', c) if '\uac00' <= c <= '\ud7a3' else c for c in normalized)
            if not normalized or all(ud.category(c)[0] in 'PS' for c in normalized):
                if normalized != "'" or not (col > 0 and col + 1 < len(line) and line[col-1].isalnum() and line[col+1].isalnum()):
                    continue
            r = {'char': char, 'line_index': line_idx, 'char_index': col, 'tokens': list(normalized), 'start': None, 'end': None, 'score': None, 'status': 'unsupported'}
            records.append(r)
            if not normalized or any(c not in vocab or vocab[c] in (0, 1, 2) for c in normalized):
                continue
            if pending_space and ids[-1] != vocab['|']:
                ids.append(vocab['|'])
            pending_space = False
            r['target_start'] = len(ids)
            ids.extend(vocab[c] for c in normalized)
            r['target_end'] = len(ids)
        pending_space = True
    if ids[-1] != vocab['|']:
        ids.append(vocab['|'])
    return ids, records


def ctc_align(logp, target, blank=0):
    """Viterbi on alternating blank/token states. Return actual token-frame spans."""
    target = np.asarray(target, dtype=np.int64)
    frames, classes = logp.shape
    if len(target) == 0 or frames < len(target) + np.sum(target[1:] == target[:-1]):
        raise ValueError('Too few emission frames for target.')
    states = np.full(2 * len(target) + 1, blank, dtype=np.int64)
    states[1::2] = target
    n = len(states)
    skip_ok = np.zeros(n, dtype=bool)
    skip_ok[2:] = (states[2:] != blank) & (states[2:] != states[:-2])
    dp = np.full(n, -np.inf, dtype=np.float64)
    dp[0] = logp[0, blank]
    dp[1] = logp[0, states[1]]
    back = np.zeros((frames, n), dtype=np.uint8)
    for t in range(1, frames):
        step = np.full(n, -np.inf)
        step[1:] = dp[:-1]
        skip = np.full(n, -np.inf)
        skip[2:] = dp[:-2]
        skip[~skip_ok] = -np.inf
        candidates = np.stack((dp, step, skip))
        choice = np.argmax(candidates, axis=0)
        back[t] = choice
        dp = candidates[choice, np.arange(n)] + logp[t, states]
    s = n - 1 if dp[-1] >= dp[-2] else n - 2
    if not np.isfinite(dp[s]):
        raise ValueError('No valid alignment path.')
    path = np.empty(frames, dtype=np.int64)
    for t in range(frames - 1, -1, -1):
        path[t] = s
        if t:
            s -= int(back[t, s])
    spans = []
    for i, tok in enumerate(target):
        positions = np.flatnonzero(path == 2 * i + 1)
        if len(positions) == 0:
            raise RuntimeError('Target token missing from CTC path.')
        spans.append((int(positions[0]), int(positions[-1]) + 1, float(np.exp(logp[positions, tok]).mean())))
    return spans


def chunked_emissions(audio, infer):
    hop, core, overlap = 320, 24 * 50, 2 * 50
    total = (len(audio) + hop - 1) // hop
    parts = []
    for start in range(0, total, core):
        end = min(total, start + core)
        left = max(0, start - overlap)
        right = min(total, end + overlap)
        emission = infer(audio[left * hop:right * hop])
        a = start - left
        b = end - left
        if end < total and len(emission) < b:
            raise ValueError('음원 분할 분석의 프레임 수가 맞지 않습니다.')
        part = emission[a:b]
        if not len(part):
            raise ValueError('빈 음원 분석 구간입니다.')
        parts.append(part)
    return np.concatenate(parts, axis=0)


def align_video(video: Path, lyrics: str, *, max_seconds=60.05, progress=None, read_audio=subprocess.check_output):
    """Run the validated music alignment pipeline for an uploaded local clip."""
    import torch
    from huggingface_hub import hf_hub_download
    from transformers import AutoFeatureExtractor, Wav2Vec2BertForCTC

    start_time = time.perf_counter()
    if not lyrics.strip():
        raise ValueError('가사를 입력해 주세요.')
    if not torch.cuda.is_available():
        raise RuntimeError('CUDA unavailable: check the GPU PyTorch installation.')
    if progress:
        progress('음원 추출', .1)
    print('1. Audio extraction (local FFmpeg)', flush=True)
    raw = read_audio(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-i', str(video), '-map', '0:a:0', '-vn', '-t', str(int(max_seconds) + 1), '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'])
    audio = np.frombuffer(raw, dtype='<f4').copy()
    duration = len(audio) / 16000
    if not 0 < duration <= max_seconds:
        raise ValueError(f'{int(max_seconds)}초 이하 영상만 지원합니다. (음원: {duration:.2f}초)')
    if progress:
        progress('싱크 모델 준비', .2)
    print(f'2. Load music model ({duration:.2f}s)', flush=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    opts = {'cache_dir': str(CACHE), 'revision': REVISION}
    vocab = json.loads(Path(hf_hub_download(MODEL_ID, 'vocab.json', **opts)).read_text(encoding='utf-8'))
    target, records = build_target(lyrics, vocab)
    if not any('target_start' in r for r in records):
        raise ValueError('정렬할 수 있는 가사 문자가 없습니다.' if max_seconds > 60.05 else 'No supported lyrics.')
    extractor = AutoFeatureExtractor.from_pretrained(MODEL_ID, **opts)
    model = Wav2Vec2BertForCTC.from_pretrained(MODEL_ID, use_safetensors=True, **opts).eval().to('cuda')
    print(f'3. Music inference on {torch.cuda.get_device_name(0)}', flush=True)
    window = 0
    windows = 1 if duration <= 30 else (len(audio) + 24*16000 - 1) // (24*16000)
    def infer(samples):
        nonlocal window
        if progress:
            progress(f'전체 싱크 분석 · 음원 {window+1}/{windows}', .3 + .6*window/windows)
            window += 1
        inputs = extractor(samples, sampling_rate=16000, return_tensors='pt')
        with torch.inference_mode():
            logits = model(**{k: v.to('cuda') for k, v in inputs.items()}).logits[0]
            return logits.float().log_softmax(dim=-1).cpu().numpy()

    if duration <= 30:
        logp = infer(audio)
    else:
        # Preserve the validated short-clip path. For longer clips, overlap
        # acoustic windows and retain the center of each before global CTC.
        logp = chunked_emissions(audio, infer)
    del model
    torch.cuda.empty_cache()
    if progress:
        progress('전체 가사 시간 정렬', .9)
    print(f'4. CTC forced alignment: {len(logp)} frames / {len(target)} tokens', flush=True)
    if max_seconds > 60.05 and len(logp) * (2 * len(target) + 1) > 256 * 1024**2:
        raise ValueError('영상 길이와 가사량이 정렬 메모리 한도를 초과합니다.')
    spans = ctc_align(logp, target, blank=vocab['<blank>'])
    for r in records:
        if 'target_start' not in r:
            continue
        selected = spans[r.pop('target_start'):r.pop('target_end')]
        r['start'] = round(min(duration, selected[0][0] * 0.02), 3)
        r['end'] = round(min(duration, selected[-1][1] * 0.02), 3)
        r['score'] = round(min(x[2] for x in selected), 5)
        r['status'] = 'low_score' if r['score'] < 0.1 else 'aligned'
    timed = sum(r['start'] is not None for r in records)
    low = sum(r['status'] == 'low_score' for r in records)
    result = {'model': MODEL_ID, 'revision': REVISION, 'duration': duration, 'frame_seconds': 0.02, 'lyrics_text': lyrics, 'char_count': len(records), 'timed_count': timed, 'low_score_count': low, 'score_note': 'Minimum mean token posterior per character; heuristic, not calibrated timing accuracy. End times are token-frame ends, not reliable vocal offsets.', 'chars': records, 'elapsed_seconds': round(time.perf_counter()-start_time, 2)}
    return result


def main():
    video = ROOT / 'test_data' / 'input.mp4'
    lyrics = (ROOT / 'test_data' / 'lyrics.txt').read_text(encoding='utf-8-sig')
    output = ROOT / 'test_output' / 'sync_music_result.json'
    result = align_video(video, lyrics)
    records = result['chars']
    timed = result['timed_count']
    low = result['low_score_count']
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'5. Timed: {timed}/{len(records)}, low-score: {low}', flush=True)
    for r in records:
        print(f"{r['char']}  {r['start']} ~ {r['end']}  score={r['score']}  {r['status']}")
    print(f'Output: {output}', flush=True)


if __name__ == '__main__':
    main()
