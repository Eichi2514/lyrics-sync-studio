"""Exercise the real ASGI cancellation and spawn paths without loading the model."""
import asyncio
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import main
from scripts import shorts_jobs


def fake_alignment(pipe, path, lyrics, max_seconds, stop):
    pipe.send(('progress', ('running', .5)))
    if lyrics == 'slow':
        time.sleep(30)
    pipe.send(('result', dict(chars=[dict(line_index=0, start=1, end=2, status='aligned')])))
    pipe.close()


async def post(endpoint, job, receive, lyrics='slow'):
    headers = [(b'x-analysis-id', job.encode())]
    if endpoint == 'analyze':
        headers.append((b'content-type', b'multipart/form-data; boundary=test'))
        body = ('--test\r\nContent-Disposition: form-data; name="video"; filename="a.mp4"\r\n'
                'Content-Type: video/mp4\r\n\r\nvideo\r\n--test\r\n'
                'Content-Disposition: form-data; name="lyrics"\r\n\r\n' + lyrics + '\r\n--test--\r\n')
    else:
        headers.append((b'content-type', b'application/x-www-form-urlencoded'))
        body = 'job_id=' + job
    receive.put_nowait(dict(type='http.request', body=body.encode()))
    scope = dict(type='http', method='POST', path='/api/shorts/' + endpoint, headers=headers,
                 query_string=b'', scheme='http', server=('localhost', 80))
    messages = []

    async def send(message):
        messages.append(message)

    await main.app(scope, receive.get, send)
    return messages[0]['status']


class CancelTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.cache = Path(self.enterContext(TemporaryDirectory())) / 'sync'
        self.enterContext(patch.object(main.sync_cache, 'CACHE_DIR', self.cache))
        self.enterContext(patch('main.inspect_video', return_value=(320, 180, 24, 10)))
        self.enterContext(patch.object(shorts_jobs, '_align_worker', fake_alignment))
        self.job = uuid4().hex
        self.addCleanup(shorts_jobs._cancelled.discard, self.job)

    async def interrupt(self, disconnect):
        channel = asyncio.Queue()
        task = asyncio.create_task(post('analyze', self.job, channel))
        token = 'analysis:' + self.job

        async def started():
            while main._progress.get(token, {}).get('stage') != 'running':
                if task.done():
                    self.fail(f'Analysis ended early with status {task.result()}')
                await asyncio.sleep(.05)

        await asyncio.wait_for(started(), 15)
        if disconnect:
            channel.put_nowait(dict(type='http.disconnect'))
        else:
            self.assertEqual(await asyncio.wait_for(post('cancel', self.job, asyncio.Queue()), 5), 200)
        self.assertEqual(await asyncio.wait_for(task, 5), 409)
        self.assertFalse(main.analysis_lock.locked())
        self.assertNotIn(token, main._progress)
        self.assertNotIn(self.job, shorts_jobs._active)
        self.assertFalse(list(self.cache.glob('*.json')))

    async def test_cancel_and_retry(self):
        await self.interrupt(False)
        self.assertEqual(await post('analyze', uuid4().hex, asyncio.Queue(), 'A'), 200)
        self.assertEqual(len(list(self.cache.glob('*.json'))), 1)

    async def test_disconnect(self):
        await self.interrupt(True)

    async def test_cancel_before_upload_finishes(self):
        self.assertEqual(await post('cancel', self.job, asyncio.Queue()), 200)
        self.assertEqual(await post('analyze', self.job, asyncio.Queue(), 'A'), 409)
