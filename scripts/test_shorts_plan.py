import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import HTTPException, Request, UploadFile

import main
from scripts.shorts_plan import prepare, segments
from scripts.shorts_export import (audio_fades, central_target, edited_pages,
                                   relative_sync)


def char(line, start, end, status='aligned'):
    return dict(line_index=line, start=start, end=end, status=status)


class PlanTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(TemporaryDirectory())
        self.cache = Path(folder) / 'sync'
        self.enterContext(patch.object(main.sync_cache, 'CACHE_DIR', self.cache))

    @patch('main.inspect_video', return_value=(100, 100, 30, 10))
    @patch('scripts.sync_music_test.align_video')
    def test_sync_cache(self, align, inspect):
        request = Request(dict(type='http', headers=[(b'x-keep-source', b'1')], path='/', scheme='http'))
        self.enterContext(patch('main.shorts_scenes.analyze', return_value=dict(frames=[0], scenes=[[0, .5]])))
        def analyze(raw=b'video', lyrics='A\n\nB', name='test.mp4', lead=.5, force=False):
            upload = UploadFile(BytesIO(raw), filename=name)
            result = main.analyze_shorts(request, upload, lyrics, lead, .5, force=force)
            temp, _, _ = main.shorts_export.source(result['source'])
            main.shorts_export.release(result['source'])
            temp.cleanup()
            return result

        align.return_value = dict(chars=[char(0, 1, 2), char(2, 3, 4)])
        first = analyze()
        self.assertFalse(first['cache_hit'])
        self.assertTrue(first['cache_saved'])
        path, = self.cache.glob('*.json')
        self.assertNotIn(first['source'], path.read_text(encoding='utf8'))
        hit = analyze(lyrics='A\r\n\r\nB', lead=.9)
        self.assertTrue(hit['cache_hit'])
        self.assertEqual(hit['segments'][0]['start'], .1)
        self.assertNotEqual(hit['source'], first['source'])
        self.assertEqual(align.call_count, 1)

        for options in (dict(raw=b'other'), dict(name='other.mp4'), dict(lyrics='A\n\nC')):
            self.assertFalse(analyze(**options)['cache_hit'])
        with patch('scripts.sync_music_test.REVISION', 'future'):
            self.assertFalse(analyze()['cache_hit'])
        align.return_value = dict(chars=[char(0, 1.2, 2), char(2, 3, 4)])
        self.assertFalse(analyze(force=True)['cache_hit'])
        self.assertEqual(analyze()['segments'][0]['first'], 1.2)
        self.assertEqual(align.call_count, 6)
        path.write_text('{incomplete', encoding='utf8')
        with self.assertLogs(level='WARNING'):
            self.assertFalse(analyze()['cache_hit'])
        self.assertTrue(analyze()['cache_hit'])
        self.assertEqual(align.call_count, 7)

    @patch('main.inspect_video', return_value=(100, 100, 30, 10))
    @patch('scripts.sync_music_test.align_video')
    def test_cache_failure_is_nonfatal(self, align, inspect):
        request = Request(dict(type='http', headers=[], path='/', scheme='http'))
        align.return_value = dict(chars=[char(0, 1, 2)])
        with patch('scripts.sync_cache.NamedTemporaryFile', side_effect=OSError('read only')), self.assertLogs(level='WARNING'):
            result = main.analyze_shorts(request, UploadFile(BytesIO(b'abc'), filename='a.mp4'), 'A', .5, .5)
        self.assertFalse(result['cache_saved'])
        self.assertEqual(result['segments'][0]['first'], 1)

    def test_groups(self):
        for n in (1, 6, 7, 8, 9):
            for newline in ('\r\n', '\n'):
                lyrics = (newline + ' ' + newline * 2).join(['가사 Hello'] * n)
                self.assertEqual(prepare(lyrics)[1], [[3*i] for i in range(n)])
        self.assertEqual(prepare('[Intro]\n\n간주\n가사\n\nOutro')[1], [[], [3], []])

    def test_bounds(self):
        records = [char(0, .1, 61), char(2, None, None, 'unsupported'),
                   char(4, 61.2, 62, 'low_score'), char(4, None, None, 'unsupported')]
        a, b, c = segments([[0], [2], [4]], records, 62.2, .3, .8)
        self.assertIn('60초 초과', a['warnings'])
        self.assertEqual((a['start'], c['end']), (0, 62.2))
        self.assertEqual((a['end'], c['start']), (61.8, 60.7))
        self.assertIn('원본 시작 경계 · 앞 여유 부족', a['warnings'])
        self.assertIn('원본 끝 경계 · 뒤 여유 부족', c['warnings'])
        self.assertEqual(b['status'], 'unaligned')
        self.assertIn('낮은 신뢰도', c['warnings'])
        self.assertIn('미정렬 문자 또는 줄 포함', c['warnings'])

    def test_relative_sync(self):
        chars = [char(0, .3, .6), char(2, 2.2, 2.5), char(3, 3, 3.2)]
        result = dict(lyrics_text='가\r\n\r\n가\r\nB', chars=chars,
                      segments=segments([[0], [2, 3]], chars, 4, .3, .5))
        clip = relative_sync(result, 1, 2, 3.8, 4)
        self.assertEqual(clip['lyrics_text'], '가\nB')
        self.assertEqual([c['line_index'] for c in clip['chars']], [0, 1])
        self.assertEqual([c['start'] for c in clip['chars']], [.2, 1])
        self.assertEqual(chars[1]['start'], 2.2)
        overlap = relative_sync(result, 1, 0, 3.8, 4)
        self.assertEqual(len(overlap['chars']), 2)
        for start, end in ((2.3, 3.8), (2, 3.1), (2, 4.5)):
            with self.assertRaises(ValueError):
                relative_sync(result, 1, start, end, 4)

    def test_fades_stay_outside_vocals(self):
        sync = dict(chars=[char(0, .5, 1.2)], duration=2)
        self.assertEqual(audio_fades(sync, .3, .5),
                         'afade=t=in:st=0:d=0.300000,afade=t=out:st=1.500000:d=0.500000')
        self.assertEqual(audio_fades(sync, 0, 0), '')
        sync['chars'] = [char(0, .1, 1.8)]
        with self.assertRaisesRegex(ValueError, '페이드'):
            audio_fades(sync, .3, .5)
        sync['chars'] = [char(0, .3, 1.5)]
        self.assertIn('st=1.500000:d=0.500000', audio_fades(sync, .3, .5))

    def test_overlapping_clips(self):
        chars = [char(0, .5, 5.2), char(2, 5.3, 9.2)]
        parts = segments([[0], [2]], chars, 10, .5, .8)
        self.assertEqual([(p['start'],p['end']) for p in parts], [(0,6),(4.8,10)])
        result = dict(lyrics_text='A\n\nB', chars=chars, segments=parts)
        for i, part in enumerate(parts):
            clip = relative_sync(result, i, part['start'], part['end'], 10)
            self.assertEqual(clip['lyrics_text'], 'AB'[i])
            self.assertEqual(len(clip['chars']), 1)
            self.assertEqual(clip['chars'][0]['start'], .5)
            self.assertIn('st=5.500000:d=0.500000' if i == 0 else 'st=4.700000:d=0.500000',
                          audio_fades(clip, .3, .5))
        extended = segments([[0], [2]], chars, 11, .1, .1, .6, .9)
        self.assertEqual((extended[0]['end'], extended[1]['start']), (6.1, 4.7))

    def test_shared_defaults(self):
        from scripts.shorts_plan import DEFAULT_SECONDS, DEFAULT_TITLE
        from html.parser import HTMLParser
        values = {}

        class Inputs(HTMLParser):
            def handle_starttag(self, tag, attrs):
                a = dict(attrs)
                if tag == 'input' and 'value' in a:
                    values[a['id']] = float(a['value'])

        Inputs().feed(main.shorts().path.read_text(encoding='utf-8'))
        self.assertEqual(DEFAULT_SECONDS, .5)
        self.assertEqual(DEFAULT_TITLE, dict(size=70, top=96, x=0))
        for key in ('lead', 'tail', 'fade-in', 'fade-out'):
            self.assertEqual(values[key], DEFAULT_SECONDS)
        for key, value in DEFAULT_TITLE.items():
            self.assertEqual(values['title-'+key], value)
            self.assertEqual(values['title-'+key+'-number'], value)
        parts = segments([[0], [2]], [char(0, 1, 3), char(2, 3.2, 5)], 6)
        self.assertEqual([(p['start'], p['end']) for p in parts], [(.5, 3.5), (2.7, 5.5)])

    def test_center_and_multiple_candidates(self):
        import numpy as np
        frame = np.full((90,160,3), 150, np.uint8)
        self.assertEqual(central_target(frame), .5)
        for x in (55, 106):
            frame[15:32,x-8:x+8] = [231,176,132]
            frame[21:24,x-5:x-2] = frame[21:24,x+2:x+5] = 0
            if x == 55:
                self.assertLess(central_target(frame), .5)
        self.assertEqual(central_target(frame), .5)

    def test_edited_subtitle_rebase(self):
        def draft(a, b):
            return dict(origin=2, pages=[dict(start=a, rows=[[dict(char='가', start=a),
                                                              dict(char='B', start=b)]])])
        page = edited_pages(draft(.5, 1), 1.8, 2)[0]
        self.assertEqual(page['start'], .7)
        self.assertEqual(page['rows'][0][1]['start'], 1.2)
        for invalid in (draft(.5, .4), draft(0, 2)):
            with self.assertRaises(ValueError):
                edited_pages(invalid, 1.8, 2)

    def test_edited_subtitle_end_rebase(self):
        # Keep the actual vocal end aligned with the adjusted clip start.
        draft = dict(origin=2, pages=[dict(start=.5, rows=[[dict(char='A', start=.5, end=.8),
                                                           dict(char='B', start=1.5, end=1.9)]])])
        glyphs = edited_pages(draft, 1.8, 2)[0]['rows'][0]
        self.assertEqual((glyphs[0]['start'], glyphs[0]['end']), (.7, 1.0))
        self.assertEqual((glyphs[1]['start'], glyphs[1]['end']), (1.7, 2.0))

    @patch('main.inspect_video', return_value=(100, 100, 30, 10))
    def test_analysis_progress(self, inspect):
        request = Request(dict(type='http', headers=[(b'x-analysis-id', b'demo')], path='/', scheme='http'))
        def align(path, text, *, progress, max_seconds):
            progress('CTC', .9)
            self.assertEqual(main._progress['analysis:demo'], dict(stage='CTC', fraction=.9))
            return dict(chars=[char(0, 1, 2)])
        with patch('scripts.sync_music_test.align_video', side_effect=align):
            main.analyze_shorts(request, UploadFile(BytesIO(b'video'), filename='test.mp4'), 'A', .5, .8)
        self.assertNotIn('analysis:demo', main._progress)

    @patch('scripts.sync_music_test.align_video')
    @patch('main.inspect_video', return_value=(100, 100, 30, 78))
    def test_routes(self, inspect, align):
        for page in (main.index, main.shorts):
            self.assertTrue(page().path.is_file())
        request = Request(dict(type='http', headers=[], path='/', scheme='http'))
        def upload(size=5):
            return UploadFile(BytesIO(b'video'), filename='song.mp4', size=size)

        for handler, args, size in [(main.analyze, (), 920 * 1024**2),
                                     (main.analyze_shorts, (.3, .8), 8 * 1024**3 + 1)]:
            with self.assertRaises(HTTPException) as error:
                handler(request, upload(size), '가', *args)
            self.assertEqual(error.exception.status_code, 413)

        align.return_value = dict(chars=[char(0, 1, 2), char(2, 70, 71)])
        result = main.analyze_shorts(request, upload(920 * 1024**2), '가\n\n가', .3, .8)
        self.assertEqual(result['segments'][1]['first'], 70)
        self.assertEqual(align.call_count, 1)
        self.assertEqual(align.call_args.kwargs, dict(max_seconds=1200))
        main.analyze(request, upload(), '가')
        self.assertEqual(align.call_args.kwargs, {})
        self.assertEqual(inspect.call_args.kwargs, {})
        with self.assertRaises(HTTPException):
            main.analyze(request, upload(), ' ')


if __name__ == '__main__':
    unittest.main()
