import json
import math
import subprocess
from pathlib import Path

import torch
from whisperx.alignment import align, load_align_model
from whisperx.audio import load_audio

BASE_DIR = Path(__file__).resolve().parent.parent
VIDEO_PATH = BASE_DIR / 'test_data' / 'input.mp4'
LYRICS_PATH = BASE_DIR / 'test_data' / 'lyrics.txt'
OUTPUT_DIR = BASE_DIR / 'test_output'
AUDIO_PATH = OUTPUT_DIR / 'input_audio.wav'
RESULT_PATH = OUTPUT_DIR / 'sync_result.json'
MODEL_DIR = BASE_DIR / 'models'
MODEL_NAME = 'kresnik/wav2vec2-large-xlsr-korean'


def number_or_none(value):
    if value is None:
        return None
    value = float(value)
    return round(value, 4) if math.isfinite(value) and value >= 0 else None


def main():
    if not torch.cuda.is_available():
        raise RuntimeError('CUDA GPU를 사용할 수 없습니다.')
    for path in (VIDEO_PATH, LYRICS_PATH):
        if not path.is_file():
            raise FileNotFoundError(path)
    lyrics = LYRICS_PATH.read_text(encoding='utf-8-sig')
    # 분석용 텍스트만 정규화하고 표시용 원문과 원문 인덱스는 보존한다.
    indices = [i for i, char in enumerate(lyrics) if char.isalnum()]
    text = ' '.join(''.join(c if c.isalnum() else ' ' for c in lyrics).split())
    if not indices:
        raise ValueError('가사를 입력해 주세요.')
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    print('1. 오디오 추출', flush=True)
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', str(VIDEO_PATH), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(AUDIO_PATH)], check=True)
    audio = load_audio(str(AUDIO_PATH))
    duration = len(audio) / 16000
    print(f'2. 한국어 정렬 모델 로드 ({duration:.2f}초 영상)', flush=True)
    model, metadata = load_align_model('ko', 'cuda', model_name=MODEL_NAME, model_dir=str(MODEL_DIR))
    model.eval()
    print('3. 입력 가사 원문 강제 정렬', flush=True)
    result = align([{'start': 0.0, 'end': duration, 'text': text}], model, metadata, audio, 'cuda', return_char_alignments=True)
    detected = [item for segment in result['segments'] for item in (segment.get('chars') or []) if item.get('char', '').isalnum()]
    expected = ''.join(lyrics[i] for i in indices)
    actual = ''.join(item['char'] for item in detected)
    if actual != expected:
        raise RuntimeError(f'정렬 결과가 입력 문자 순서와 일치하지 않습니다. 입력={expected!r}, 반환={actual!r}')
    dictionary = metadata['dictionary']
    chars = []
    for i, item in zip(indices, detected):
        char = lyrics[i]
        supported = char.lower() in dictionary
        start = number_or_none(item.get('start')) if supported else None
        end = number_or_none(item.get('end')) if supported else None
        score = number_or_none(item.get('score')) if supported else None
        chars.append({'char': char, 'index': i, 'line_index': lyrics.count('\n', 0, i), 'start': start, 'end': end, 'score': score, 'status': 'aligned' if start is not None and end is not None else ('unsupported' if not supported else 'unaligned')})
    count = sum(c['status'] == 'aligned' for c in chars)
    output = {'model': MODEL_NAME, 'duration': duration, 'lyrics_text': lyrics, 'alignment_text': text, 'char_count': len(chars), 'aligned_count': count, 'chars': chars}
    RESULT_PATH.write_text(json.dumps(output, ensure_ascii=False, indent=2, allow_nan=False), encoding='utf-8')
    print(f'4. 타임스탬프 생성: {count}/{len(chars)}개 (정확도와 별개)', flush=True)
    for item in chars:
        print(f"{item['char']}  {item['start']} ~ {item['end']}  score={item['score']}  {item['status']}")
    print(f'완료: {RESULT_PATH}')


if __name__ == '__main__':
    main()
