"""Local whole-song alignment cache. No uploaded media or session handles."""
import hashlib
import json
import logging
from pathlib import Path
from tempfile import NamedTemporaryFile

CACHE_DIR = Path(__file__).resolve().parent.parent / 'cache' / 'sync'
# Bump when the alignment pipeline changes independently of the model revision.
VERSION = 1


def digest(value):
    encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False,
                         separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()


def identity(filename, size, duration, video_hash, lyrics, prepared, model, revision):
    normalized = lyrics.replace('\r\n', '\n').replace('\r', '\n')
    return dict(version=VERSION, filename=Path(filename).name, size=size, duration=duration,
                video_sha256=video_hash, lyrics_sha256=digest(normalized),
                target_sha256=digest(prepared), model=model, revision=revision)


def read(key):
    path = CACHE_DIR / (digest(key) + '.json')
    try:
        record = json.loads(path.read_text(encoding='utf-8'))
        result = record['result']
        if (record['identity'] != key or record['checksum'] != digest(result)
                or not isinstance(result, dict) or not isinstance(result.get('chars'), list)
                or not result['chars']):
            raise ValueError('Invalid alignment cache')
        return result
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        logging.warning('Unreadable sync cache, realigning: %s', path.name)
        return None


def write(key, result):
    path = CACHE_DIR / (digest(key) + '.json')
    temp = None
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        record = dict(identity=key, checksum=digest(result), result=result)
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=CACHE_DIR, delete=False) as out:
            temp = Path(out.name)
            json.dump(record, out, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
        temp.replace(path)
        return True
    except (OSError, ValueError, TypeError):
        logging.warning('Cannot save sync cache: %s', path.name, exc_info=True)
        if temp is not None:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                logging.warning('Cannot clean up temporary sync cache')
        return False
