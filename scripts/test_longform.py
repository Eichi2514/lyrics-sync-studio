import json
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import Request, UploadFile
from fastapi.testclient import TestClient

import main
from scripts.shorts_export import full_sync


class LongformTests(unittest.TestCase):
    def test_full_sync_preserves_absolute_times_and_line_indices(self):
        chars = [dict(line_index=2, char_index=0, char='A', start=1, end=2),
                 dict(line_index=5, char_index=0, char='B', start=64, end=65)]
        sync = full_sync(dict(lyrics_text='[Intro]\r\n\r\nA\r\n간주\r\n\r\nB', chars=chars), 70)
        self.assertEqual(sync['lyrics_text'], '\n\nA\n\n\nB')
        self.assertEqual(sync['duration'], 70)
        self.assertEqual(sync['chars'], chars)

    def test_render_uses_retained_original_and_longform_renderer(self):
        with TemporaryDirectory() as folder:
            source = Path(folder) / 'source.mp4'
            source.write_bytes(b'original')
            chars = [dict(line_index=0, char_index=0, char='A', start=64, end=65)]
            token = main.shorts_export.retain(source, dict(lyrics_text='A', chars=chars), 70)
            self.addCleanup(main.shorts_export.release, token)
            captured = []
            def fake_export(source, output, scene, base_url, folder, **kwargs):
                self.assertEqual(source.read_bytes(), b'original')
                captured.append((scene, kwargs))
                output.write_bytes(b'mp4')
            client = TestClient(main.app)
            with patch.object(main, 'export_video', side_effect=fake_export):
                response = client.post('/api/longform/render', data={'token': token, 'fields': json.dumps({'base-x':'5','base-color':'#ffffff'})})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.content, b'mp4')
                scene, options = captured[0]
                self.assertEqual(scene['fields'], {'base-size':'57.6','base-bottom':'10.8','base-left':'19.2','base-color':'#ffffff'})
                self.assertEqual(options['longform']['sync']['duration'], 70)
                self.assertNotIn('clip', options)
                self.assertNotIn('title', options['longform'])
                self.assertNotIn('fades', options['longform'])
                page = {'start':64, 'rows':[[{'char':'A','start':64}]]}
                response = client.post('/api/longform/render', data={'token':token, 'fields':'{"base-left":"2","base-size":"64.25"}', 'edit':json.dumps({'origin':0,'pages':[page]})})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(captured[1][1]['longform']['pages'], [page])
                self.assertEqual(captured[1][0]['fields']['base-left'], '2')
                self.assertEqual(captured[1][0]['fields']['base-size'], '64.25')
                self.assertEqual(client.post('/api/longform/render', data={'token':'expired'}).status_code, 410)
                self.assertFalse(main.export_lock.locked())

    @patch('main.inspect_video', return_value=(320,180,24,70))
    @patch('scripts.sync_music_test.align_video')
    @patch('main.shorts_scenes.analyze')
    def test_longform_only_skips_framing_and_reuses_alignment_cache(self, framing, align, inspect):
        with TemporaryDirectory() as folder, patch.object(main.sync_cache, 'CACHE_DIR', Path(folder)):
            align.return_value = {'chars':[dict(line_index=0,char_index=0,char='A',start=64,end=65,status='aligned')]}
            framing.return_value = dict(frames=[0],scenes=[[0,.5]])
            def analyze(skip):
                request = Request(dict(type='http', headers=[(b'x-keep-source',b'1'),(b'x-skip-framing',b'1' if skip else b'0')], path='/', scheme='http'))
                result = main.run_analysis(request, UploadFile(BytesIO(b'original'),filename='a.mp4'), 'A', padding=(.5,.5,.5,.5))
                main.shorts_export.release(result['source'])
                return result
            first = analyze(True)
            self.assertNotIn('framing', first)
            self.assertEqual(first['source_duration'], 70)
            self.assertEqual(first['alignment_text'], 'A')
            framing.assert_not_called()
            second = analyze(False)
            self.assertTrue(second['cache_hit'])
            self.assertIn('framing', second)
            self.assertEqual(align.call_count,1)
            framing.assert_called_once()
