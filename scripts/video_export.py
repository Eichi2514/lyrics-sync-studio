"""Use the preview DOM renderer to composite subtitles into a real MP4."""
import json
import math
import os
import re
import subprocess
from fractions import Fraction
from pathlib import Path


def inspect_video(source):
    try:
        info = json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-show_format','-of','json',str(source)]))
        v = next(s for s in info['streams'] if s['codec_type']=='video' and not s.get('disposition',{}).get('attached_pic'))
        duration = float(info['format']['duration'])
        width,height = int(v['width']),int(v['height'])
        fps = Fraction(v.get('avg_frame_rate') or v['r_frame_rate'])
        if fps<=0: fps=Fraction(v['r_frame_rate'])
        rotation=next((x.get('rotation',0) for x in v.get('side_data_list',[]) if 'rotation' in x),0)
        if int(rotation)%180: width,height=height,width
    except (ValueError,KeyError,StopIteration,subprocess.CalledProcessError,ZeroDivisionError) as exc:
        raise ValueError('영상 정보를 읽을 수 없습니다.') from exc
    if not math.isfinite(duration) or not 0<duration<=60.05: raise ValueError('영상은 1분 이하여야 합니다.')
    if not 0<fps<=120 or min(width,height)<=0: raise ValueError('지원하지 않는 영상 정보입니다.')
    return width,height,fps,duration


def validate_scene(scene,duration):
    if not isinstance(scene,dict) or not isinstance(scene.get('fields'),dict) or not isinstance(scene.get('pages'),list): raise ValueError('잘못된 자막 설정입니다.')
    if not scene['pages'] or len(scene['pages'])>5000: raise ValueError('출력할 자막이 없습니다.')
    count=0
    for page in scene['pages']:
        if not isinstance(page,dict) or not isinstance(page.get('rows'),list): raise ValueError('잘못된 자막 구간입니다.')
        t=page.get('start')
        if not isinstance(t,(int,float)) or not math.isfinite(t) or not 0<=t<=duration+.15: raise ValueError('잘못된 자막 시간입니다.')
        for row in page['rows']:
            if not isinstance(row,list): raise ValueError('잘못된 자막 줄입니다.')
            for g in row:
                count+=1
                if not isinstance(g,dict) or not isinstance(g.get('char'),str) or len(g['char'])>4: raise ValueError('잘못된 자막 문자입니다.')
                t=g.get('start')
                if t is not None and (not isinstance(t,(int,float)) or not math.isfinite(t) or not 0<=t<=duration+.15): raise ValueError('잘못된 문자 시간입니다.')
                em=g.get('emphasis')
                if em is not None and (not isinstance(em,dict) or not re.fullmatch(r'#[0-9a-fA-F]{6}',str(em.get('color'))) or not isinstance(em.get('scale'),(int,float)) or not .5<=em['scale']<=2.5): raise ValueError('잘못된 강조 설정입니다.')
    if count>12000: raise ValueError('자막 글자 수가 너무 많습니다.')


def export_video(source:Path,output:Path,scene,base_url,folder:Path):
    from playwright.sync_api import sync_playwright
    width,height,fps,duration=inspect_video(source)
    validate_scene(scene,duration)
    frames=math.ceil(duration*fps)
    rate=f'{fps.numerator}/{fps.denominator}'
    command=['ffmpeg','-hide_banner','-loglevel','error','-y','-threads','2','-i',str(source),'-f','image2pipe','-framerate',rate,'-vcodec','png','-i','pipe:0','-filter_complex_threads','2','-filter_complex','[0:v][1:v]overlay=0:0:format=auto:shortest=0,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v]','-map','[v]','-map','0:a?','-c:v','libx264','-preset','veryfast','-crf','18','-threads','2','-c:a','copy','-t',str(duration),'-movflags','+faststart',str(output)]
    log_path=folder/'ffmpeg-export.log'
    with sync_playwright() as p:
        try:
            executable=os.environ.get('LYRICS_CHROME_PATH')
            browser=p.chromium.launch(headless=True,**({'executable_path':executable} if executable else {'channel':'chrome'}))
        except Exception:
            try: browser=p.chromium.launch(headless=True)
            except Exception as exc: raise RuntimeError('Chrome 실행 실패. python -m playwright install chromium을 실행하세요.') from exc
        try:
            page=browser.new_page(viewport={'width':width,'height':height},device_scale_factor=1)
            static=Path(__file__).resolve().parent.parent/'static'
            html=(static/'index.html').read_text(encoding='utf-8')
            html=re.sub(r'<script\b[^>]*src="/static/[^>]*></script>','',html)
            html=re.sub(r'<link\b[^>]*href="/static/[^>]*>','',html)
            page.set_content(html,wait_until='load')
            page.evaluate('window.__exportRender = true')
            page.add_style_tag(content=(static/'style.css').read_text(encoding='utf-8'))
            page.add_script_tag(content=(static/'script.js').read_text(encoding='utf-8'))
            page.add_script_tag(content=(static/'batch.js').read_text(encoding='utf-8'))
            page.evaluate('([scene,w,h]) => window.prepareExport(scene,w,h)',[scene,width,height])
            with log_path.open('wb') as log:
                process=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=log)
                try:
                    previous=None
                    png=None
                    for i in range(frames):
                        signature=page.evaluate('(t) => window.exportFrame(t)',float(i/fps))
                        if signature!=previous or png is None:
                            png=page.screenshot(omit_background=True,animations='disabled',timeout=30000)
                            previous=signature
                        process.stdin.write(png)
                        if i%max(1,round(float(fps)*5))==0: print(f'MP4 export: {i}/{frames} frames',flush=True)
                    process.stdin.close()
                    if process.wait()!=0: raise RuntimeError('FFmpeg export failed: '+log_path.read_text(errors='replace'))
                except BaseException:
                    if process.poll() is None: process.kill()
                    process.wait()
                    raise
        finally: browser.close()
