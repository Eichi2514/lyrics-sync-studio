"use strict";
// The parent supplies a private copy. Every interval ends at the next start.
window.createSceneEditor = ({panel, video, frames, crop, part, firstFrame, seek, play}) => {
    const end = Math.round(part.end * 1e6);
    const origin = frames[0];
    const root = document.createElement("details");
    root.className = "panel scene-editor";
    root.innerHTML = `
        <summary>장면별 크롭 <span></span></summary>
        <div class="scenes" aria-label="장면 목록"></div>
        <div class="scene-image">
            <canvas width="800" height="450"></canvas><div class="scene-box"></div>
        </div>
        <div class="clip-tools">
            <label for="scene-x">좌우</label>
            <input id="scene-x" type="range" min="0" max="0" step="any">
            <input id="scene-value" aria-label="원본 기준 크롭 왼쪽 위치 (px)" type="number" min="0" max="0" step="any"> px
            <button id="scene-reset">자동 위치</button>
        </div>
        <div class="clip-tools">
            <button id="scene-back">−1 프레임</button><button id="scene-forward">+1 프레임</button>
            <button id="scene-split">여기서 분할</button><button id="scene-merge">다음과 병합</button>
        </div>
        <div class="clip-tools">
            <button id="scene-earlier">시작 −1 프레임</button><button id="scene-later">시작 +1 프레임</button>
        </div>
        <div class="clip-tools">
            <button id="scene-loop" aria-pressed="false">장면 반복</button>
            <button id="scene-all">숏츠 전체 재생</button>
            <span class="hint" id="scene-frame"></span>
        </div>
        <style>
            .scene-editor { flex:none; min-width:0 }
            .scene-editor summary { font-weight:bold; cursor:pointer }
            .scene-editor summary span { color:var(--muted); font-size:12px; margin-left:5px }
            .scenes { position:relative; display:flex; gap:6px; padding:9px 0; overflow-x:auto }
            .scenes button { background:#171717; border:1px solid #484848; border-radius:6px; color:#eee; padding:5px; cursor:pointer; font:12px/1.45 sans-serif; white-space:nowrap; text-align:left }
            .scenes canvas { display:block; width:100%; height:60px; object-fit:cover; margin-bottom:3px }
            .scenes button[aria-current=true], #scene-loop[aria-pressed=true] { border-color:var(--accent); background:#52201e }
            .scene-image { position:relative; overflow:hidden; cursor:ew-resize; touch-action:none; border-radius:5px; background:#111 }
            .scene-image canvas { width:100%; display:block }
            .scene-box { position:absolute; inset-block:0; border:2px solid white; box-shadow:0 0 0 1000px #0009; pointer-events:none }
            #scene-x { min-width:65px; flex:1; accent-color:var(--accent) }
            #scene-value { width:72px }
            .scene-editor button:disabled { opacity:.45; cursor:default }
        </style>`;
    panel.before(root);
    const el = id => root.querySelector("#scene-"+id);
    const list = root.querySelector(".scenes");
    const image = root.querySelector(".scene-image");
    const canvas = image.querySelector("canvas"), box = image.querySelector("div");
    const ctx = canvas.getContext("2d");
    const range = el("x"), number = el("value");
    const thumbs = new Map();
    let active = 0, time = origin, looping = null, dirty = false, probe, loading = false;
    const stop = i => crop[i+1]?.start ?? end;
    const seconds = stamp => ((stamp-origin)/1e6).toFixed(3);
    const frameIndex = t => Math.max(0, frames.findLastIndex(f => f <= t));
    const go = stamp => seek((stamp-origin)/1e6, true);
    const frameMid = t => (t + ((frames.find(f => f > t) ?? end)-t)/2)/1e6;

    // A single muted decoder supplies small thumbnails. No MP4 or image uploads.
    async function thumbnails() {
        if (loading || !root.open) return;
        loading = true;
        try {
            if (!probe) {
                probe = document.createElement("video");
                probe.muted = true;
                await new Promise((resolve,reject) => {
                    probe.onloadedmetadata = resolve;
                    probe.onerror = reject;
                    probe.src = video.src;
                });
            }
            for (const [t, thumb] of thumbs) {
                if (!root.open) break;
                if (thumb.dataset.ready) continue;
                const target = frameMid(t);
                if (probe.readyState < 2 || Math.abs(probe.currentTime-target) > .000001) {
                    await new Promise((resolve,reject) => {
                        probe.onseeked = resolve;
                        probe.onerror = reject;
                        probe.currentTime = target;
                    });
                }
                thumb.getContext("2d").drawImage(probe,0,0,thumb.width,thumb.height);
                thumb.dataset.ready = "1";
            }
        } catch {
            el("frame").textContent = "썸네일을 불러오지 못했습니다.";
        } finally {
            loading = false;
        }
    }

    const travel = () => Math.max(0, video.videoWidth-video.videoHeight*9/16);
    function position() {
        const x = crop[active].x;
        const max = travel();
        range.max = number.max = max;
        range.disabled = number.disabled = !max;
        range.value = x*max;
        number.value = Math.min(max, Math.round(x*max*10)/10);
        const width = Math.min(1, 9/16*(video.videoHeight/video.videoWidth || canvas.height/canvas.width));
        box.style.width = width*100 + "%";
        box.style.left = x*(1-width)*100 + "%";
        video.style.objectPosition = x*100 + "% center";
    }
    function controls() {
        for (const [i, button] of Array.from(list.children).entries()) {
            button.setAttribute("aria-current", String(i === active));
        }
        const button = list.children[active];
        if (root.open && button) {
            if (button.offsetLeft < list.scrollLeft || button.offsetLeft + button.offsetWidth > list.scrollLeft+list.clientWidth)
                list.scrollLeft = button.offsetLeft - (list.clientWidth-button.offsetWidth)/2;
        }
        el("merge").disabled = active+1 === crop.length;
        const f = frameIndex(crop[active].start);
        el("earlier").disabled = !active || !(frames[f-1] > crop[active-1].start);
        el("later").disabled = !active || !(frames[f+1] < stop(active));
        position();
    }
    function rebuild() {
        root.querySelector("summary span").textContent = crop.length + "개";
        list.replaceChildren();
        for (const [i,scene] of crop.entries()) {
            const t = scene.start;
            const row = document.createElement("button");
            let thumb = thumbs.get(t);
            if (!thumb) {
                thumb = document.createElement("canvas");
                thumb.width = 192;
                thumb.height = 108;
                thumbs.set(t,thumb);
            }
            row.append(thumb, "장면 " + (i+1) + " · " + ((stop(i)-t)/1e6).toFixed(3)+"초",
                document.createElement("br"), seconds(t)+" ~ "+seconds(stop(i)));
            row.onclick = () => { setLoop(false); go(t); };
            list.append(row);
        }
        controls();
        thumbnails();
    }
    function draw(stamp) {
        time = Math.max(origin, Math.min(end-1,stamp));
        const index = crop.findLastIndex(s => s.start <= time);
        if (active !== index) {
            active = index;
            controls();
        }
        if (!root.open) return;
        const f = frameIndex(time);
        el("back").disabled = !f;
        el("forward").disabled = f === frames.length-1;
        el("split").disabled = frames[f] <= crop[active].start;
        const pts = f === 0 ? (firstFrame ?? origin) : frames[f];
        el("frame").textContent = (f+1) + " / " + frames.length + " 프레임 · 원본 " + (pts/1e6).toFixed(6)+"초";
        if (video.readyState >= 2 && !video.seeking) {
            const height = Math.round(canvas.width*video.videoHeight/video.videoWidth);
            if (height > 0 && canvas.height !== height) { canvas.height = height; position(); }
            ctx.drawImage(video,0,0,canvas.width,canvas.height);
        }
    }
    video.addEventListener("loadedmetadata", position);
    root.ontoggle = () => {
        if (!root.open) { setLoop(false); return; }
        canvas.height = Math.round(canvas.width*(video.videoHeight/video.videoWidth || 9/16));
        controls();
        draw(time);
        thumbnails();
    };
    function setX(value, typing = false) {
        if (!Number.isFinite(value)) return;
        // Do not let playback switch the edit target while dragging or typing.
        if (!looping && !video.paused) video.pause();
        dirty = true;
        crop[active].x = Math.max(0,Math.min(1,value));
        const raw = number.value;
        position();
        if (typing) number.value = raw;
    }
    range.oninput = () => { if (travel()) setX(range.valueAsNumber/travel()); };
    number.oninput = () => { if (travel()) setX(number.valueAsNumber/travel(),true); };
    number.onchange = position;
    el("reset").onclick = () => setX(crop[active].auto);
    let offset = 0;
    function drag(e) {
        const rect = image.getBoundingClientRect();
        const free = rect.width-box.getBoundingClientRect().width;
        if (free > 0 && travel()) setX(Math.round((e.clientX-rect.left-offset)/free*travel()*10)/10/travel());
    }
    image.onpointerdown = e => {
        image.setPointerCapture(e.pointerId);
        const rect = box.getBoundingClientRect();
        offset = e.clientX >= rect.left && e.clientX <= rect.right ? e.clientX-rect.left : rect.width/2;
        drag(e);
    };
    image.onpointermove = e => { if (image.hasPointerCapture(e.pointerId)) drag(e); };
    function step(n) {
        setLoop(false);
        const stamp = frames[frameIndex(time)+n];
        if (stamp != null) go(stamp);
    }
    el("back").onclick = () => step(-1);
    el("forward").onclick = () => step(1);
    function moveBoundary(delta) {
        if (!active) return;
        const scene = crop[active];
        const t = frames[frameIndex(scene.start)+delta];
        if (!(t > crop[active-1].start && t < stop(active))) return;
        setLoop(false);
        dirty = true;
        thumbs.delete(scene.start);
        scene.start = t;
        rebuild();
        go(t);
    }
    el("earlier").onclick = () => moveBoundary(-1);
    el("later").onclick = () => moveBoundary(1);
    el("split").onclick = () => {
        const t = frames[frameIndex(time)];
        if (t <= crop[active].start || t >= stop(active)) return;
        dirty = true;
        setLoop(false);
        crop.splice(active+1,0,{...crop[active],start:t});
        rebuild();
        go(t);
    };
    el("merge").onclick = () => {
        if (active+1 >= crop.length) return;
        setLoop(false);
        dirty = true;
        const [removed] = crop.splice(active+1,1);
        thumbs.delete(removed.start);
        rebuild();
        go(crop[active].start);
    };
    function setLoop(value) {
        looping = value ? {start:crop[active].start, end:stop(active)} : null;
        el("loop").setAttribute("aria-pressed",String(value));
        el("loop").textContent = value ? "반복 해제" : "장면 반복";
    }
    el("loop").onclick = () => {
        setLoop(!looping);
        if (looping) play(crop[active].start);
    };
    el("all").onclick = () => { setLoop(false); play(origin); };
    rebuild();
    return {
        draw,
        loop: () => looping,
        clearLoop: () => setLoop(false),
        edited: () => dirty ? crop : null
    };
};
