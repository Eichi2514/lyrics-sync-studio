"use strict";
// Loaded only in the isolated shorts dialog, after the existing editor script.
window.editShort = ({data, fields, crop, frames, firstFrame, part, videoUrl, titleUrl, layout, draft, batch, longform = false, dimensions, ratio = 16/9, previewOnly = false, initialTime = 0, fades}, apply) => {
    document.querySelectorAll(".header,.batch-panel,.editor-tabs,.batch-toolbar,.video-info").forEach(el => el.hidden = true);
    showTab(true);
    placeholder.hidden = true;
    video.hidden = false;
    video.controls = false;
    video.style.objectFit = longform ? "contain" : "cover";
    if (longform) {
        window.__renderDimensions = dimensions;
        stage.style.setProperty("--video-ratio", String(ratio));
    }
    updatePositionBounds();
    video.src = videoUrl;
    videoFormat.textContent = longform ? "롱폼 · 원본 화면 및 음원" : "9:16 · 원본 음원";
    byId("storage-status").textContent = longform ? "이 롱폼에만 적용" : "이 숏츠에만 적용";
    if (titleUrl && !longform) {
        const image = new Image();
        image.src = titleUrl;
        image.className = "shorts-title-art";
        for (const [key,value] of Object.entries(layout)) image.style.setProperty("--title-"+key, value);
        stage.append(image);
    }
    const toolbar = document.createElement("div");
    toolbar.className = "clip-tools";
    toolbar.innerHTML = `
        <button id="play-clip">재생</button>
        <input id="clip-seek" type="range" min="0" step=".001" value="0" aria-label="재생 위치">
        <output id="clip-time"></output>`;
    document.querySelector(".preview").append(toolbar);
    const panel = document.createElement("section");
    panel.className = "panel clip-text";
    panel.innerHTML = `
        <div class="panel-heading"><h2>가사와 글자 싱크</h2><button id="apply-text">가사 반영</button></div>
        <textarea id="clip-text" aria-label="숏츠 가사" maxlength="5000" rows="3"></textarea>
        <div class="clip-tools">
            <select id="cue" aria-label="싱크를 수정할 글자"></select>
            <label>시작(초) <input id="cue-time" type="number" min="0" step="0.001"></label>
            <button id="stamp">재생 위치로 설정</button>
            <button id="set-time">시간 반영</button>
        </div>
        <p class="hint">가사 수정 시 변경 범위의 글자 시간을 추정합니다. 글자 순서에 맞춰 시작 시간을 조정하세요.</p>
        <p id="clip-error" class="status error" role="alert"></p>`;
    const settings = document.querySelector(".settings");
    settings.prepend(panel);
    const save = document.createElement("button");
    save.className = "primary";
    save.textContent = longform ? "롱폼에 반영" : "이 숏츠에 반영";
    if (longform) panel.querySelector("textarea").setAttribute("aria-label", "롱폼 가사");
    settings.append(save);
    if (!previewOnly && !batch) {
        document.body.classList.add("individual-clip-editor");
        if (longform) document.body.classList.add("longform-clip-editor");
    }
    const css = document.createElement("style");
    css.textContent = `
        .editor { padding:6px; }
        .settings { overflow:auto; }
        .clip-tools { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:8px }
        .clip-tools button,.clip-text button,.clip-tools select { background:#303030; color:white; padding:6px; border:1px solid #555; border-radius:5px; cursor:pointer }
        .clip-text { flex:none }
        #clip-text { height:76px; min-height:60px; }
        #clip-seek { flex:1; accent-color:var(--accent); min-width:60px }
        #cue-time { width:82px }
        .style-pane { min-height:280px; }
        .style-options[open] { max-height:58% }
        .settings > .primary { flex:none; margin:0; position:sticky; bottom:0 }
    `;
    document.head.append(css);
    const text = byId("clip-text"), cue = byId("cue"), time = byId("cue-time");
    const error = byId("clip-error"), slider = byId("clip-seek");
    let duration = data.duration;
    slider.max = duration;
    for (const id of styleIds) byId(id).value = draft?.fields[id] ?? fields[id] ?? defaults[id];
    text.value = draft?.text ?? data.lyrics_text;
    let appliedText = text.value;
    exportClock = 0;
    function loadLyrics(item) {
        sync = parseSync(item.data);
        const saved = item.draft;
        if (!saved) {
            prepareEditor();
            return;
        }
        editChars = structuredClone(saved.chars);
        layoutAutomatic = saved.automatic;
        const delta = saved.origin - item.part.start;
        if (delta) for (const g of editChars) {
            if (Number.isFinite(g.start)) {
                g.start = Math.max(0, Math.min(item.data.duration-.001, g.start + delta));
                if (Number.isFinite(g.end)) g.end = Math.max(g.start, Math.min(item.data.duration, g.end + delta));
            }
        }
        if (longform && layoutAutomatic) autoLayout();
    }
    if (!batch) loadLyrics({data, draft, part});

    function refresh() {
        buildPicker();
        updateBaseStyle();
        rebuildPages();
        cue.replaceChildren();
        for (const [i,g] of editChars.entries()) {
            if (!g.space) cue.add(new Option((cue.length+1) + " · " + g.char, i));
        }
        choose();
    }

    const scenes = previewOnly || batch || longform ? null : createSceneEditor({panel, video, frames, crop, part, firstFrame, seek, play:playFrom});
    function draw(t) {
        exportClock = Math.max(0, Math.min(duration, t));
        slider.value = exportClock;
        byId("clip-time").textContent = exportClock.toFixed(3) + " / " + duration.toFixed(2);
        const stamp = Math.round((part.start + exportClock)*1e6);
        if (scenes) scenes.draw(stamp);
        else if (!longform) video.style.objectPosition = ((crop.findLast(s => s.start <= stamp)?.x ?? crop[0]?.x ?? .5) * 100) + "% center";
        if (fades && !longform) video.volume = Math.max(0, Math.min(1, +fades.in ? exportClock/+fades.in : 1, +fades.out ? (duration-exportClock)/+fades.out : 1));
        renderSync();
    }
    function seek(t, frameExact = false) {
        video.pause();
        draw(t);
        // Seek within the selected frame, not on its rounded PTS boundary.
        // Keep the displayed edit cursor on the exact source timestamp.
        let target = part.start + exportClock;
        if (frameExact && frames) {
            const stamp = Math.round(target*1e6);
            const next = frames.find(f => f > stamp) ?? Math.round(part.end*1e6);
            target = (stamp + (next-stamp)/2)/1e6;
        }
        video.currentTime = Math.max(part.start, Math.min(part.end-.000001, target));
    }
    function choose() {
        const g = editChars[Number(cue.value)];
        if (!g) return;
        time.value = g.start.toFixed(3);
        scenes?.clearLoop();
        seek(g.start);
    }
    window.seekEditedChar = index => {
        if (editChars[index]?.start == null) return;
        cue.value = String(index);
        choose();
    };
    slider.oninput = () => { scenes?.clearLoop(); seek(slider.valueAsNumber); };
    const play = byId("play-clip");
    async function playFrom(stamp) {
        if (stamp != null) {
            draw(stamp/1e6 - part.start);
            video.currentTime = (stamp+1)/1e6;
        }
        try { await video.play(); }
        catch (e) { if (e.name !== "AbortError") error.textContent = "구간을 재생할 수 없습니다."; }
    }
    play.onclick = () => {
        if (!video.paused) return video.pause();
        if (exportClock >= duration-.001) seek(0);
        playFrom();
    };
    let raf, callback;
    function follow() {
        const loop = scenes?.loop();
        if (!video.seeking && video.currentTime >= (loop ? loop.end/1e6 : part.end)) {
            if (loop) playFrom(loop.start);
            else { video.pause(); draw(duration); return; }
        } else if (!video.requestVideoFrameCallback) draw(video.currentTime-part.start);
        if (!video.paused) raf = requestAnimationFrame(follow);
    }
    function frameReady(_, metadata) {
        if (video.paused) return;
        const loop = scenes?.loop();
        const t = Math.round(metadata.mediaTime*1e6);
        if (!video.seeking && t < Math.round(part.end*1e6) && (!loop || t < loop.end)) draw(metadata.mediaTime-part.start);
        callback = video.requestVideoFrameCallback(frameReady);
    }
    video.addEventListener("play", () => {
        play.textContent = "정지";
        follow();
        callback = video.requestVideoFrameCallback?.(frameReady);
    });
    video.addEventListener("pause", () => {
        play.textContent = "재생";
        cancelAnimationFrame(raf);
        video.cancelVideoFrameCallback?.(callback);
    });
    video.addEventListener("ended", () => {
        const loop = scenes?.loop();
        if (loop) playFrom(loop.start);
    });
    video.addEventListener("seeked", () => { if (video.paused) draw(exportClock); });
    video.addEventListener("loadedmetadata", () => seek(exportClock, true), {once:true});
    if (previewOnly) {
        document.body.classList.add("live-only");
        settings.hidden = true;
        document.querySelector(".preview .panel-heading").hidden = true;
        css.textContent += `
            body.live-only { overflow:hidden; background:#111; }
            body.live-only .editor { display:block; padding:0; width:100%; height:100vh; max-width:none; }
            body.live-only .preview { height:100%; padding:0; background:transparent; border:0; border-radius:0; }
            body.live-only .preview-area { flex:1; height:auto; min-height:0; padding:0; }
            body.live-only .clip-tools { flex:none; padding:0 4px 4px; }
        `;
        window.pauseClipPreview = () => video.pause();
        window.clipPreviewTime = () => exportClock;
        syncVisible.checked = true;
        updateBaseStyle(); rebuildPages();
        seek(Math.min(duration,initialTime));
        return;
    }
    if (batch) {
        panel.hidden = true;
        const stylePane = byId("style-pane");
        stylePane.querySelector(".panel-heading").hidden = true;
        stylePane.querySelector(".lyric-workspace").hidden = true;
        stylePane.querySelector(".edit-footer").hidden = true;
        const options = stylePane.querySelector(".style-options");
        options.open = true;
        options.querySelector("summary").hidden = true;
        settings.classList.add("bulk-styles");
        const header = document.createElement("section");
        header.className = "panel bulk-target";
        header.innerHTML = `
            <label>미리보기 대상 <select id="preview-target"></select></label>
            <p class="hint">변경한 항목만 전체에 적용됩니다. 아래 항목을 눌러 변경을 취소할 수 있습니다.</p>
            <div id="bulk-changes"></div>`;
        document.querySelector(".preview").prepend(header);
        const selector = byId("preview-target");
        for (const item of batch) selector.add(new Option("숏츠 " + (item.index+1) + " · " + item.data.lyrics_text.split("\n")[0].slice(0,24), item.index));
        const changes = new Map();
        const fieldsById = new Map(styleIds.map(id => [id, byId(id)]));
        const art = stage.querySelector(".shorts-title-art");
        const layoutInputs = new Map();
        if (art) {
            const group = document.createElement("section");
            group.className = "edit-block bulk-title";
            group.innerHTML = '<h3>제목 이미지</h3>';
            for (const source of parent.document.querySelectorAll("#title-dialog .title-field")) {
                const field = document.importNode(source, true);
                const range = field.querySelector("[type=range]");
                const number = field.querySelector("[type=number]");
                const key = range.id.slice(6);
                fieldsById.set(number.id, number);
                layoutInputs.set(number.id, {range,key});
                range.oninput = () => {
                    number.value = range.value;
                    number.dispatchEvent(new Event("input"));
                };
                group.append(field);
            }
            options.querySelector(".style-options-body").append(group);
        }
        css.textContent += `
            .bulk-target { flex:none; padding:10px; margin-bottom:8px; }
            .bulk-target select { max-width:100%; padding:5px; margin-left:6px; }
            #bulk-changes { display:flex; gap:5px; flex-wrap:wrap; max-height:92px; overflow:auto; }
            #bulk-changes button { background:#412222; color:#fff; border:1px solid #884040; border-radius:5px; padding:4px 7px; cursor:pointer; }
            .bulk-styles .style-options[open] { border:none; margin:0; max-height:none; flex:1; }
            .bulk-styles .style-options-body { max-height:none; }
            .bulk-styles .edit-block:first-child { border:none; }
            .bulk-styles .bulk-title .title-field { margin:8px 0; }
            .bulk-styles .changed { outline:1px solid var(--accent); }
        `;
        let active = batch[0];
        function original(item, id) {
            const axis = layoutInputs.get(id);
            return axis ? String(item.layout[axis.key]) : item.draft?.fields[id] ?? item.fields[id] ?? defaults[id];
        }
        function loadItem(item) {
            for (const [id, field] of fieldsById) {
                field.value = changes.get(id)?.value ?? original(item,id);
                const axis = layoutInputs.get(id);
                if (axis) {
                    axis.range.value = field.value;
                    art.style.setProperty("--title-" + axis.key, field.value);
                }
            }
            loadLyrics(item);
            if (changes.has("char-color") || changes.has("char-size")) updateAutoColor();
            if (layoutAutomatic && ["base-font","base-size","char-size"].some(id => changes.has(id))) autoLayout();
        }
        function previewItem(item) {
            video.pause();
            active = item;
            part = item.part;
            crop = item.crop;
            fades = item.fades;
            duration = item.data.duration;
            slider.max = duration;
            loadItem(item);
            updateBaseStyle();
            rebuildPages();
            seek(Math.min(duration, (pages[0]?.start ?? 0) + .6));
        }
        function showChanges() {
            const list = byId("bulk-changes");
            list.replaceChildren();
            for (const [id, field] of fieldsById) {
                field.classList.toggle("changed", changes.has(id));
                if (!changes.has(id)) continue;
                const undo = document.createElement("button");
                undo.textContent = field.labels[0].firstChild.textContent.trim() + " ×";
                undo.onclick = () => {
                    changes.delete(id);
                    previewItem(active);
                    showChanges();
                };
                list.append(undo);
            }
            save.disabled = !changes.size;
            save.textContent = "숏츠 " + batch.length + "개 일괄 적용";
        }
        for (const [id, field] of fieldsById) {
            field.addEventListener("input", () => {
                if (!field.value || !field.validity.valid) return;
                const before = changes.get(id)?.before ?? original(active,id);
                if (field.value === before) changes.delete(id);
                else changes.set(id, {value:field.value, before});
                if (!changes.has(id)) {
                    // Removing a pending override restores the current preview's own setting.
                    previewItem(active);
                } else if (layoutInputs.has(id)) {
                    const {range,key} = layoutInputs.get(id);
                    range.value = field.value;
                    art.style.setProperty("--title-" + key, field.value);
                }
                showChanges();
            });
        }
        selector.onchange = () => previewItem(batch[selector.selectedIndex]);
        save.onclick = () => {
            for (const field of fieldsById.values()) {
                if (!field.reportValidity()) return;
            }
            const results = batch.map(item => {
                loadItem(item);
                const newLayout = {...item.layout};
                for (const [id,{key}] of layoutInputs) {
                    if (changes.has(id)) newLayout[key] = fieldsById.get(id).valueAsNumber;
                }
                const newFields = {...item.fields, ...item.draft?.fields};
                for (const id of styleIds) if (changes.has(id)) newFields[id] = byId(id).value;
                return {index:item.index, draft:{
                    fields:newFields, layout:newLayout, origin:item.part.start,
                    text:item.draft?.text ?? item.data.lyrics_text,
                    chars:editChars, automatic:layoutAutomatic, pages:collectPages()
                }};
            });
            apply(results);
        };
        previewItem(active);
        showChanges();
        return;
    }
    for (const event of ["click","contextmenu"]) {
        picker.addEventListener(event, e => {
            if (e.target.dataset.index != null) {
                cue.value = e.target.dataset.index;
                choose();
            }
        });
    }
    cue.onchange = choose;

    function setTime() {
        const i = Number(cue.value);
        const t = time.valueAsNumber;
        const previous = editChars.slice(0,i).reverse().find(g => !g.space);
        const next = editChars.slice(i+1).find(g => !g.space);
        if (!Number.isFinite(t) || t < (previous?.start ?? 0)-1e-6 || t >= duration || t > (next?.start ?? duration)+1e-6) {
            error.textContent = "앞뒤 글자 사이의 시간으로 입력해 주세요.";
            return false;
        }
        error.textContent = "";
        const glyph=editChars[i];
        const length=Number.isFinite(glyph.end) ? Math.max(0,glyph.end-glyph.start) : 0;
        glyph.start = t;
        glyph.end = Math.max(t,Math.min(t+length,next?.start ?? duration,duration));
        if (layoutAutomatic) autoLayout();
        updateSelection();
        rebuildPages();
        seek(t);
        return true;
    }
    byId("set-time").onclick = setTime;
    byId("stamp").onclick = () => { time.value = exportClock.toFixed(3); setTime(); };

    function applyText() {
        if (!text.value.trim()) {
            error.textContent = "가사를 입력해 주세요.";
            return false;
        }
        if (text.value === appliedText) return true;
        const old = editChars.filter(g => !g.space);
        const chars = [];
        text.value.split("\n").forEach((line,line_index) => Array.from(line).forEach((char,char_index) => {
            if (!/\s/u.test(char)) chars.push({char,line_index,char_index});
        }));
        let head = 0, tail = 0;
        const common = Math.min(chars.length, old.length);
        while (head < common && old[head].char === chars[head].char) head++;
        while (head+tail < common && old.at(-1-tail).char === chars.at(-1-tail).char) tail++;
        const count = chars.length-head-tail;
        const a = old[head]?.start ?? old.at(-1).start;
        const b = old[old.length-tail]?.start ?? Math.min(duration-.001, old.at(-1).start+.12);
        chars.forEach((c,i) => {
            const source = i < head ? old[i] : i >= chars.length-tail ? old[i+old.length-chars.length] : null;
            c.start = source?.start ?? (old.length === chars.length ? old[i].start : a+(b-a)*(i-head)/count);
            c.end = source ? Math.max(c.start,Math.min(duration,source.end ?? c.start)) : c.start;
        });
        sync = parseSync({lyrics_text:text.value, duration, chars});
        prepareEditor();
        appliedText = text.value;
        error.textContent = "";
        refresh();
        return true;
    }
    byId("apply-text").onclick = applyText;
    save.onclick = () => {
        const g = editChars[Number(cue.value)];
        if ((g && time.valueAsNumber !== Number(g.start.toFixed(3)) && !setTime()) || !applyText()) return;
        apply({...(scenes ? {crop:scenes.edited()} : {}), fields:Object.fromEntries(styleIds.map(id => [id,byId(id).value])),
            origin:part.start, text:appliedText, chars:editChars, automatic:layoutAutomatic, pages:collectPages()});
    };
    refresh();
    seek(0);
};
