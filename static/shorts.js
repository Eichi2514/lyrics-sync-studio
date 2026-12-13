"use strict";
(() => {
    const byId = id => document.getElementById(id);
    const video = byId("longform-video");
    // Keep the original player and its metadata independent of generated clips.
    const liveFrame = byId("live-preview");
    let previewRequest = 0, templatePromise;
    const titleImage = byId("shorts-title-image");
    const lyrics = byId("longform-lyrics");
    const edits = new Map();
    const cropEdits = new Map();
    const micros = t => Math.round(t * 1e6);
    const cropTravel = () => Math.max(0, video.videoWidth - video.videoHeight * 9 / 16);
    const cropPixels = x => (x * cropTravel()).toFixed(1);

    function cropFor(index, part) {
        const lo = micros(part.start), hi = micros(part.end);
        const saved = cropEdits.get(index);
        if (saved && saved.start === lo && saved.end === hi) return saved.crop;
        const crop = [];
        for (const [start, auto] of analysis.framing.scenes) {
            if (start >= hi) break;
            if (start <= lo) crop.length = 0;
            crop.push({ start: Math.max(start, lo), auto, x: part.position == null ? auto : Number(part.position) / 100 });
        }
        return crop;
    }
    let videoFile, titleFile, analysis, preview, revision = 0;
    const generate = byId("generate-shorts");
    const forceSync = byId("force-sync");
    const cacheHint = byId("cache-status").textContent;
    const saveAll = byId("download-shorts");
    const outputs = new Map();
    const editAll = byId("edit-all-shorts");
    editAll.onclick = () => openEditor(null);
    let rendering = null;
    let longformOutput = null, longformDraft = null;
    const LONGFORM = -1;
    const includeLongform = byId("include-longform"), generateLongform = byId("generate-longform");
    let selectedPreview = null, lastResult = null;
    const originalButton = byId("preview-original"), completedButton = byId("preview-completed");
    const resultFor = index => index === LONGFORM ? longformOutput : outputs.get(index);
    const resultLabel = index => index === LONGFORM ? "롱폼" : "숏츠 " + String(index + 1).padStart(2, "0");
    const originalReady = () => !!videoFile && Number.isFinite(video.duration) && video.videoWidth > 0 && video.videoHeight > 0;
    const firstResult = () => longformOutput ? LONGFORM : [...outputs.keys()].sort((a, b) => a - b)[0] ?? null;
    function pausePreview() {
        video.pause();
        liveFrame.contentWindow?.pauseClipPreview?.();
        preview = null;
    }
    function showPreviewMetadata(player) {
        if (!player.videoWidth || !player.videoHeight || !Number.isFinite(player.duration)) return;
        byId("longform-format").textContent = `${player.videoWidth} × ${player.videoHeight}`;
        byId("longform-duration").textContent = clock(player.duration * 1000);
        byId("longform-stage").style.setProperty("--video-ratio", String(player.videoWidth / player.videoHeight));
    }
    function refreshResultButtons() {
        editAll.hidden = !outputs.size;
        saveAll.hidden = byId("jump-results").hidden = !outputs.size && !longformOutput;
        originalButton.disabled = !originalReady();
        completedButton.disabled = !outputs.size && !longformOutput;
        originalButton.setAttribute("aria-pressed", String(selectedPreview === null));
        completedButton.setAttribute("aria-pressed", String(selectedPreview !== null));
        for (const [index, entry] of [...outputs, ...(longformOutput ? [[LONGFORM, longformOutput]] : [])]) {
            entry.previewButton.setAttribute("aria-pressed", String(index === selectedPreview));
        }
    }
    function editorTemplate(longform) {
        templatePromise ??= fetch("/static/index.html").then(async response => {
            if (!response.ok) throw await responseError(response);
            return response.text();
        }).catch(error => { templatePromise = null; throw error; });
        return templatePromise.then(html => {
            const template = new DOMParser().parseFromString(html, "text/html");
            template.querySelectorAll("script").forEach(s => s.remove());
            const mode = template.createElement("script");
            mode.textContent = "window.__shortsEditor=true;window.__longform=" + longform + ";";
            template.head.append(mode);
            for (const name of ["script", "scene-editor", "shorts-editor"]) {
                const script = template.createElement("script");
                script.src = "/static/" + name + ".js?v=modes2";
                script.defer = true;
                template.head.append(script);
            }
            return "<!doctype html>" + template.documentElement.outerHTML;
        });
    }
    function longformItem() {
        return {
            index: LONGFORM, data: { lyrics_text: analysis.alignment_text, chars: analysis.chars, duration: analysis.source_duration ?? video.duration },
            fields: longformOutput.fields, part: { start: 0, end: analysis.source_duration ?? video.duration }, draft: longformDraft
        };
    }
    function editorInput(index) {
        const longform = index === LONGFORM;
        return {
            ...(longform ? longformItem() : editorItem(index)), videoUrl, titleUrl: longform ? null : titleUrl,
            longform, dimensions: [video.videoWidth, video.videoHeight], ratio: video.videoWidth / video.videoHeight
        };
    }
    async function selectPreview(index = null, manual = false, keepTime = false) {
        const entry = index === null ? null : resultFor(index);
        if (index !== null && !entry) return;
        if (manual && rendering) rendering.previewChanged = true;
        const position = keepTime && selectedPreview === index ? liveFrame.contentWindow?.clipPreviewTime?.() ?? 0 : 0;
        pausePreview();
        const request = ++previewRequest;
        liveFrame.onload = null;
        liveFrame.removeAttribute("srcdoc");
        selectedPreview = index;
        const stage = byId("longform-stage");
        stage.hidden = !!entry;
        liveFrame.hidden = !entry;
        if (entry) {
            lastResult = index;
            byId("longform-format").textContent = index === LONGFORM ? `${video.videoWidth} × ${video.videoHeight}` : "1080 × 1920";
            byId("longform-duration").textContent = clock((index === LONGFORM ? analysis.source_duration ?? video.duration : entry.part.end - entry.part.start) * 1000);
            byId("longform-name").textContent = resultLabel(index) + " · 실시간 미리보기";
            try {
                const html = await editorTemplate(index === LONGFORM);
                if (request !== previewRequest) return;
                liveFrame.onload = () => {
                    if (request !== previewRequest || typeof liveFrame.contentWindow?.editShort !== "function") return;
                    try { liveFrame.contentWindow.editShort(structuredClone({ ...editorInput(index), previewOnly: true, initialTime: position }), () => { }); }
                    catch (error) { status("render-status", "미리보기 오류 · " + error.message, true); }
                };
                liveFrame.srcdoc = html;
            } catch (error) { if (request === previewRequest) status("render-status", error.message, true); }
        } else {
            video.hidden = !originalReady();
            byId("longform-placeholder").hidden = !video.hidden;
            byId("longform-name").textContent = videoFile?.name ?? "선택된 영상 없음";
            if (originalReady()) showPreviewMetadata(video);
        }
        refreshResultButtons();
    }
    originalButton.onclick = () => selectPreview(null, true);
    completedButton.onclick = () => selectPreview(resultFor(lastResult) ? lastResult : firstResult(), true);
    function resultPreviewButton(index) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "미리보기";
        button.setAttribute("aria-label", resultLabel(index) + " 미리보기");
        button.setAttribute("aria-pressed", "false");
        button.onclick = () => {
            selectPreview(index, true);
            byId("longform-preview-drop").scrollIntoView({ block: "nearest" });
        };
        return button;
    }
    function resetLongform() {
        if (longformOutput) {
            if (selectedPreview === LONGFORM) selectPreview(null);
            longformOutput.card.remove();
            longformOutput = null;
            if (lastResult === LONGFORM) lastResult = null;
        }
        refreshResultButtons();
    }
    function showLongform(fields) {
        resetLongform();
        longformOutput = makeResult(LONGFORM, { fields });
        refreshResultButtons();
    }
    function release(token) {
        if (token) navigator.sendBeacon("/api/shorts/release", new URLSearchParams({ token }));
    }
    function resetOutput(index) {
        const entry = outputs.get(index);
        if (entry) {
            if (selectedPreview === index) selectPreview(null);
            entry.card.remove();
            outputs.delete(index);
            if (lastResult === index) lastResult = null;
        }
        refreshResultButtons();
    }
    function resetOutputs() {
        for (const index of outputs.keys()) resetOutput(index);
    }
    function addControls(item, part, index) {
        const controls = document.createElement("div");
        controls.className = "shorts-controls";
        controls.innerHTML = `
            <label>시작(초) <input type="number" min="0" step="0.001" required></label>
            <label>끝(초) <input type="number" min="0" step="0.001" required></label>
            <label><input type="checkbox" checked> 자동 크롭</label>
            <label>크롭 왼쪽 (px) <input type="range" min="0" max="${cropTravel()}" step="any" disabled><output></output></label>
            <button type="button">이 구간 생성</button>`;
        const [start, end, auto, crop] = controls.querySelectorAll("input");
        start.value = part.start;
        end.value = part.end;
        auto.checked = part.position == null;
        crop.value = (part.position ?? 50) / 100 * cropTravel();
        const cropLabel = controls.querySelector("output");
        cropLabel.textContent = cropPixels((part.position ?? 50) / 100) + " px";
        crop.disabled = auto.checked;
        controls.oninput = event => {
            if (rendering?.exporting) return;
            const cropOnly = event.target === auto || event.target === crop;
            if (cropOnly) cropEdits.delete(index);
            else resetOutput(index);
            part.start = start.valueAsNumber;
            part.end = end.valueAsNumber;
            crop.disabled = auto.checked;
            part.position = auto.checked ? null : (cropTravel() ? crop.valueAsNumber / cropTravel() * 100 : 50);
            cropLabel.textContent = cropPixels((part.position ?? 50) / 100) + " px";
            if (cropOnly && outputs.has(index)) {
                const entry = outputs.get(index);
                entry.part.position = part.position;
                entry.crop = cropFor(index, entry.part);
                if (selectedPreview === index) selectPreview(index, true, true);
            }
            const span = item.querySelector("summary span");
            span.textContent = [start.value + " ~ " + end.value + "초", (part.end - part.start).toFixed(3) + "초",
            ...part.warnings.filter(w => w !== "60초 초과"), part.end - part.start > 60 ? "60초 초과" : ""].filter(Boolean).join(" · ");
        };
        controls.querySelector("button").onclick = () => generateClips(index);
        item.append(controls);
    }

    const dialog = byId("clip-editor");
    const frame = dialog.querySelector("iframe");
    byId("close-editor").onclick = () => dialog.close();
    dialog.addEventListener("close", () => {
        frame.onload = null;
        frame.removeAttribute("srcdoc");
    });

    function editorItem(index) {
        const { part, fields, layout, fades } = outputs.get(index);
        const crop = cropFor(index, part);
        const original = analysis.lyrics_text.split(/\r\n?|\n/);
        const indices = new Map(part.line_indices.map((line, n) => [line, n]));
        const data = {
            lyrics_text: part.line_indices.map(line => original[line]).join("\n"),
            duration: part.end - part.start,
            chars: analysis.chars.filter(c => indices.has(c.line_index) && c.start != null)
                .map(c => ({ ...c, line_index: indices.get(c.line_index), start: c.start - part.start, end: c.end - part.start }))
        };
        return { index, data, fields, crop, part, layout, fades, draft: edits.get(index) };
    }

    async function openEditor(index) {
        const bulk = index === null, longform = index === LONGFORM;
        if (dialog.open || rendering || (longform ? !longformOutput : bulk ? !outputs.size : !outputs.has(index))) return;
        const items = longform ? [longformItem()] : (bulk ? [...outputs.keys()].sort((a, b) => a - b) : [index]).map(editorItem);
        pausePreview();
        byId("clip-heading").textContent = longform ? "롱폼 · 자막 수정" : bulk ? "숏츠 일괄 수정" : "숏츠 " + (index + 1) + " · 자막 및 장면 크롭";
        byId("close-editor").textContent = bulk ? "취소" : "닫기";
        dialog.classList.toggle("wide-lyrics", !bulk);
        dialog.showModal();
        try {
            const html = await editorTemplate(longform);
            if (!dialog.open) return;
            frame.onload = () => {
                try {
                    const input = {
                        ...items[0], videoUrl, titleUrl: longform ? null : titleUrl,
                        longform, dimensions: [video.videoWidth, video.videoHeight], ratio: video.videoWidth / video.videoHeight, batch: bulk ? items : null
                    };
                    if (!bulk && !longform) {
                        const { start, end } = input.part;
                        input.frames = [micros(start), ...analysis.framing.frames.filter(t => t > micros(start) && t < micros(end))];
                        // Keep the true source PTS for the clipped first frame.
                        input.firstFrame = analysis.framing.frames.findLast(t => t <= micros(start)) ?? micros(start);
                    }
                    frame.contentWindow.editShort(structuredClone(input), result => {
                        if (longform) {
                            longformDraft = structuredClone(result);
                            dialog.close();
                            longformOutput.fields = { ...longformDraft.fields };
                            selectPreview(LONGFORM, true, true);
                            status("render-status", "롱폼 수정 반영 완료 · MP4 저장 시 인코딩합니다.");
                        } else if (bulk) {
                            for (const { index: i, draft } of structuredClone(result)) {
                                const output = outputs.get(i);
                                edits.set(i, draft);
                                output.fields = { ...draft.fields };
                                output.layout = { ...layout, ...draft.layout };
                            }
                            dialog.close();
                            selectPreview(outputs.has(selectedPreview) ? selectedPreview : items[0].index, true, true);
                            status("render-status", "일괄 수정 반영 완료 · MP4 저장 시 인코딩합니다.");
                        } else {
                            const draft = structuredClone(result);
                            if (draft.crop) {
                                cropEdits.set(index, { start: micros(input.part.start), end: micros(input.part.end), crop: draft.crop });
                                delete draft.crop;
                            }
                            draft.layout = edits.get(index)?.layout;
                            edits.set(index, draft);
                            dialog.close();
                            outputs.get(index).fields = { ...draft.fields };
                            selectPreview(index, true, true);
                            status("render-status", "숏츠 수정 반영 완료 · MP4 저장 시 인코딩합니다.");
                        }
                    });
                } catch (e) {
                    dialog.close();
                    status("render-status", "자막 편집기 오류 · " + e.message, true);
                }
            };
            frame.srcdoc = html;
        } catch (e) {
            dialog.close();
            status("render-status", e.message, true);
        }
    }

    function makeResult(index, settings) {
        const card = document.createElement("section");
        card.className = "shorts-result";
        const label = document.createElement("strong");
        label.textContent = resultLabel(index);
        const previewButton = resultPreviewButton(index);
        const save = document.createElement("button");
        save.type = "button";
        save.textContent = "MP4 저장";
        save.setAttribute("aria-label", resultLabel(index) + " MP4 저장");
        save.onclick = () => saveResults([index]);
        const edit = document.createElement("button");
        edit.textContent = index === LONGFORM ? "자막 수정" : "자막·크롭 수정";
        edit.onclick = () => openEditor(index);
        const actions = document.createElement("div");
        actions.className = "result-actions";
        actions.append(previewButton, edit, save);
        card.append(label, actions);
        card.style.order = index;
        byId(index === LONGFORM ? "longform-result" : "shorts-results").append(card);
        return { card, save, edit, ...settings, previewButton };
    }
    function showResult(index, settings) {
        resetOutput(index);
        outputs.set(index, makeResult(index, settings));
        refreshResultButtons();
    }
    function prepareResult(job, i) {
        if (i === LONGFORM) {
            showLongform({ "base-size": "57.6", "base-bottom": "10.8", "base-left": "19.2", ...longformDraft?.fields });
            return;
        }
        const part = analysis.segments[i];
        if (!Number.isFinite(part.start) || !Number.isFinite(part.end) || part.start < 0 || part.end > (analysis.source_duration ?? video.duration) + .0005 || part.start >= part.end)
            throw new Error("가사 정렬과 시작·끝 시간을 확인해 주세요.");
        if (part.end - part.start > 60.00001) throw new Error("60초 초과 · 구간을 조정해 주세요.");
        if (part.start > part.first || part.end < part.last) throw new Error("구간 안에 첫 글자와 마지막 글자가 모두 포함되어야 합니다.");
        const records = analysis.chars.filter(c => part.line_indices.includes(c.line_index) && c.start != null);
        if (new Set(records.map(c => c.line_index)).size !== part.line_indices.length || !records.length)
            throw new Error("시간을 찾지 못한 가사 줄이 있습니다. 가사를 확인해 주세요.");
        if (records.some(c => c.start < part.start || c.end > part.end))
            throw new Error("문자 시간이 선택 구간을 벗어났습니다.");
        const fades = { in: byId("fade-in").value, out: byId("fade-out").value };
        if (+fades.in > part.first - part.start + 1e-6 || +fades.out > part.end - part.last + 1e-6)
            throw new Error("발음과 페이드가 겹칩니다. 구간 경계와 페이드 시간을 확인해 주세요.");
        showResult(i, { fields: { ...edits.get(i)?.fields }, crop: cropFor(i, part), layout: { ...job.layout, ...edits.get(i)?.layout }, fades, part: { ...part } });
    }
    function clock(ms) {
        const seconds = Math.floor(ms / 1000);
        return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    }

    function updateProgress(job) {
        const now = performance.now();
        const meter = byId("shorts-meter");
        const total = job.queue.length;
        const distinct = new Set(job.queue).size;
        const current = job.queue[job.done];
        const analysisWeight = job.analyzing ? 1 : 0;
        const units = (total || job.planned) + analysisWeight;
        const completed = job.done + (job.startedClips ? analysisWeight : 0) + job.fraction;
        const ratio = Math.min(1, completed / Math.max(1, units));
        if (job.startedClips || job.fraction) meter.value = ratio;
        else meter.removeAttribute("value");
        byId("progress-percent").textContent = Math.floor(ratio * 100) + "%";
        byId("progress-stage").textContent = job.stage;
        byId("progress-count").textContent = (current === LONGFORM ? "롱폼 · " : current != null ? "숏츠 " + (current + 1) + "번 · " : "")
            + "완료 " + job.completed.size + " / " + (distinct || job.planned) + "개"
            + (total > distinct ? " · 재생성 " + (total - distinct) + "건 포함" : "");
        const work = job.done + job.fraction;
        const remaining = job.startedClips && work > .1
            ? clock(Math.max(1000, (now - job.startedClips) * Math.max(0, total - work) / work)) : "계산 중";
        byId("progress-time").textContent = "경과 " + clock(now - job.start) + " · 남은 시간 " + remaining;
    }

    async function pollProgress(job) {
        if (job.controller.signal.aborted || job.polling || !job.request) return;
        const request = job.request;
        job.polling = true;
        try {
            const response = await fetch("/api/shorts/progress", {
                method: "POST", signal: job.controller.signal, body: new URLSearchParams({ token: job.startedClips ? analysis.source : "analysis:" + job.id })
            });
            if (!response.ok) return;
            const data = await response.json();
            if (!job.controller.signal.aborted && job.request === request && data.index === job.queue[job.done] && Number.isFinite(data.fraction)) {
                job.fraction = data.fraction;
                job.stage = data.stage;
            }
        } catch {
            // The render response remains authoritative if a status check fails.
        } finally { job.polling = false; }
    }

    async function responseError(response) {
        const data = await response.json().catch(() => null);
        return new Error(typeof data?.detail === "string" ? data.detail : "요청 실패 (HTTP " + response.status + ")");
    }

    async function ensurePlan(job, reconnect = false) {
        const lead = byId("lead").value, tail = byId("tail").value;
        const timing = job.longOnly ? (analysis?.padding ? JSON.parse(analysis.padding) : { lead: .5, tail: .5, fade_in: .5, fade_out: .5 }) :
            { lead, tail, fade_in: byId("fade-in").value, fade_out: byId("fade-out").value };
        const key = JSON.stringify(timing);
        const reuse = analysis && !job.force && !reconnect && (job.longOnly || analysis.framing);
        if (reuse && analysis.padding === key) return;
        if (reuse) {
            const response = await fetch("/api/shorts/plan", {
                method: "POST", signal: job.controller.signal,
                body: new URLSearchParams({ token: analysis.source, ...timing })
            });
            if (response.status === 410) return ensurePlan(job, true);
            if (!response.ok) throw await responseError(response);
            const parts = await response.json();
            job.controller.signal.throwIfAborted();
            parts.forEach((p, i) => p.position = analysis.segments[i].position);
            analysis.segments = parts;
        } else {
            const version = revision;
            const form = new FormData();
            if (job.force && !reconnect) form.append("force", "true");
            status("cache-status", reconnect ? "원본 다시 연결 중…" : job.force ? "저장된 싱크를 무시하고 재분석 중…" : "저장된 싱크 확인 중…");
            form.append("video", videoFile);
            form.append("lyrics", lyrics.value);
            for (const [name, value] of Object.entries(timing)) form.append(name, value);
            job.request = form;
            const response = await fetch("/api/shorts/analyze", {
                method: "POST",
                headers: { "X-Keep-Source": "1", "X-Analysis-ID": job.id, "X-Skip-Framing": job.longOnly && !analysis?.framing ? "1" : "0" }, body: form, signal: job.controller.signal
            });
            if (!response.ok) throw await responseError(response);
            const data = await response.json();
            if (version !== revision || job.controller.signal.aborted) {
                release(data.source);
                throw new Error("입력이 변경되었습니다.");
            }
            if (!data.source) throw new Error("원본 임시 보관에 실패했습니다. 서버 버전을 확인해 주세요.");
            if (analysis) {
                if (reconnect && data.cache_hit && analysis.padding === key) {
                    data.segments = analysis.segments;
                } else {
                    data.segments.forEach((part, i) => part.position = analysis.segments[i]?.position);
                }
                release(analysis.source);
            }
            analysis = data;
            status("cache-status", data.cache_hit ? "저장된 싱크를 불러왔습니다."
                : data.cache_saved === false ? "싱크 분석 완료 · 캐시 저장 실패"
                    : "새 싱크를 저장했습니다.", data.cache_saved === false);
        }
        analysis.padding = key;
        renderPlan();
    }

    async function renderLongform(job, retry = true) {
        // Share typeface/animation/emphasis, never the shorts placement.
        const fields = { ...longformOutput.fields };
        delete fields["base-x"];
        const form = new FormData();
        form.append("token", analysis.source);
        form.append("fields", JSON.stringify(fields));
        if (longformDraft) form.append("edit", JSON.stringify({ origin: 0, pages: longformDraft.pages }));
        job.request = form;
        const response = await fetch("/api/longform/render", {
            method: "POST", body: form,
            headers: { "X-Analysis-ID": job.id }, signal: job.controller.signal
        });
        if (response.status === 410 && retry) {
            await ensurePlan(job, true);
            return renderLongform(job, false);
        }
        if (!response.ok) throw await responseError(response);
        const blob = await response.blob();
        job.controller.signal.throwIfAborted();
        if (!blob.size) throw new Error("생성된 영상이 비어 있습니다.");
        return blob;
    }

    async function renderOne(job, i, retry = true) {
        if (i === LONGFORM) return renderLongform(job, retry);
        const target = outputs.get(i);
        const part = target.part;
        if (!Number.isFinite(part.start) || !Number.isFinite(part.end) || part.start >= part.end)
            throw new Error("가사 정렬과 시작·끝 시간을 확인해 주세요.");
        if (part.end - part.start > 60.00001) throw new Error("60초 초과 · 구간을 조정해 주세요.");
        const draft = edits.get(i);
        const fields = target.fields;
        const clipLayout = target.layout;
        const fades = target.fades;
        const form = new FormData();
        form.append("token", analysis.source);
        form.append("index", i);
        form.append("start", part.start);
        form.append("end", part.end);
        form.append("fade_in", fades.in);
        form.append("fade_out", fades.out);
        form.append("fields", JSON.stringify(fields));
        if (draft) form.append("edit", JSON.stringify({ origin: draft.origin, pages: draft.pages }));
        const crop = cropFor(i, part);
        form.append("scenes", JSON.stringify(crop.map(({ start, x }) => [start, x])));
        if (part.position != null) form.append("position", part.position);
        if (titleFile) {
            form.append("title", titleFile);
            for (const [name, value] of Object.entries(clipLayout)) form.append("title_" + name, value);
        }
        job.request = form;
        const response = await fetch("/api/shorts/render", {
            method: "POST", body: form,
            headers: { "X-Analysis-ID": job.id }, signal: job.controller.signal
        });
        if (response.status === 410 && retry) {
            job.stage = "원본 다시 연결";
            await ensurePlan(job, true);
            return renderOne(job, i, false);
        }
        if (!response.ok) throw await responseError(response);
        const blob = await response.blob();
        job.controller.signal.throwIfAborted();
        if (!blob.size) throw new Error("생성된 영상이 비어 있습니다.");
        return blob;
    }

    function cancelGeneration(leaving = false) {
        const job = rendering;
        if (!job || job.controller.signal.aborted) return;
        job.stage = "작업 취소 중";
        generate.textContent = "취소 중…";
        updateProgress(job);
        const url = "/api/shorts/cancel";
        const body = new URLSearchParams({ job_id: job.id });
        job.controller.abort();
        if (leaving && navigator.sendBeacon(url, body)) return;
        job.stopping = fetch(url, { method: "POST", body, keepalive: true, signal: AbortSignal.timeout(15000) })
            .then(response => response.ok).catch(() => false);
    }

    generate.onclick = () => rendering ? cancelGeneration() : generateClips();
    forceSync.onclick = () => generateClips(undefined, null, true);
    generateLongform.onclick = () => generateClips(LONGFORM);
    async function generateClips(only, targets = null, force = false) {
        if (rendering) {
            if (rendering.controller.signal.aborted || rendering.longOnly || rendering.exporting) return;
            if (only != null && !rendering.queue.slice(rendering.done + 1).includes(only)) {
                rendering.queue.push(only);
                updateProgress(rendering);
            }
            return;
        }
        if (!originalReady() || !lyrics.value.trim()) return status("render-status", "영상과 가사를 등록해 주세요.", true);
        if (videoFile.size > 8 * 1024 ** 3) return status("render-status", "영상 용량이 8GB를 초과했습니다.", true);
        if (video.duration > 1200) return status("render-status", "영상 길이가 20분을 초과했습니다.", true);
        if (Array.from(lyrics.value).length > 5000) return status("render-status", "가사가 5,000자를 초과했습니다.", true);
        if (!targets && only !== LONGFORM) for (const id of ["lead", "tail", "fade-in", "fade-out"]) {
            if (!byId(id).reportValidity()) return;
        }
        const job = rendering = {
            controller: new AbortController(), force, targets, longOnly: only === LONGFORM, layout: { ...layout }, id: crypto.getRandomValues(new Uint32Array(4)).join("-"), version: revision, start: performance.now(), queue: [], done: 0,
            completed: new Set(), planned: only == null ? splitLyrics(lyrics.value).length + (!targets && includeLongform.checked ? 1 : 0) : 1, fraction: 0,
            analyzing: force || !analysis || (only !== LONGFORM && !analysis.framing), stage: force ? "전체 싱크 재분석" : analysis ? "구간 준비" : "저장된 싱크 확인"
        };
        const errors = [];
        let count = 0;
        const locked = document.querySelectorAll("#longform-file, #shorts-title-file, #longform-lyrics, #shorts-title-clear, #lead, #tail, #fade-in, #fade-out, #include-longform, #generate-longform, #open-title, #download-shorts");
        locked.forEach(el => el.disabled = true);
        forceSync.disabled = editAll.disabled = true;
        generate.classList.add("busy");
        generate.textContent = "취소";
        status("render-status");
        byId("shorts-progress").hidden = false;
        updateProgress(job);
        byId("shorts-progress").scrollIntoView({ block: "nearest" });
        const timer = setInterval(() => { updateProgress(job); pollProgress(job); }, 800);
        try {
            if (!targets) await ensurePlan(job);
            job.controller.signal.throwIfAborted();
            job.request = null;
            job.fraction = 0;
            if (targets) job.queue.push(...targets.keys());
            else {
                if (only !== LONGFORM) analysis.segments.forEach((part, i) => {
                    if (part.status !== "excluded" && (only == null || only === i)) job.queue.push(i);
                });
                if (only === LONGFORM || (only == null && includeLongform.checked)) job.queue.push(LONGFORM);
            }
            if (!job.queue.length) throw new Error("생성할 가사 구간이 없습니다.");
            job.startedClips = performance.now();
            while (!job.controller.signal.aborted && job.done < job.queue.length && job.version === revision) {
                const i = job.queue[job.done];
                job.stage = i === LONGFORM ? "롱폼 자막 준비" : "숏츠 미리보기 준비";
                updateProgress(job);
                const controls = byId("shorts-list").children[i]?.querySelector(".shorts-controls");
                if (controls) controls.inert = true;
                try {
                    prepareResult(job, i);
                    count++;
                    job.completed.add(i);
                } catch (error) {
                    if (job.controller.signal.aborted) break;
                    errors.push((i === LONGFORM ? "롱폼" : "숏츠 " + (i + 1)) + " · " + error.message);
                    status("render-status", errors.join(" / "), true);
                } finally {
                    if (controls) controls.inert = false;
                    job.request = null;
                    job.fraction = 0;
                    job.done++;
                }
            }
        } catch (error) {
            if (!job.controller.signal.aborted) errors.push(error.message);
        } finally {
            clearInterval(timer);
            const acknowledged = job.stopping ? await job.stopping : true;
            locked.forEach(el => el.disabled = false);
            rendering = null;
            forceSync.disabled = editAll.disabled = generate.disabled = false;
            if (byId("cache-status").textContent.endsWith("중…")) status("cache-status", cacheHint);
            generate.classList.remove("busy");
            generate.textContent = "숏츠 자동 생성";
            byId("shorts-progress").hidden = true;
            // Prefer the newly completed longform, then the first completed short.
            // Do not override a preview the user explicitly selected during generation.
            if (!job.previewChanged && job.completed.size) {
                const target = job.completed.has(LONGFORM) ? LONGFORM : job.completed.has(selectedPreview) ? selectedPreview : [...job.completed].sort((a, b) => a - b)[0];
                selectPreview(target);
            }
            const extra = count - job.completed.size;
            const cancelled = job.controller.signal.aborted;
            if (!acknowledged) errors.push("서버의 중단 여부를 확인하지 못했습니다.");
            const summary = (cancelled ? "작업 취소 · " : "") + job.completed.size + "개 미리보기 준비 완료" + (extra ? " · 재생성 " + extra + "건" : "")
                + " · 경과 " + clock(performance.now() - job.start);
            status("render-status", [summary, ...errors].join(" / "), errors.length > 0);
        }
    }

    byId("jump-results").onclick = () => byId(longformOutput ? "longform-result" : "shorts-results").scrollIntoView({ block: "start" });
    function downloadBlob(blob, name) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url; link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    function getInitial(char) {
        const initials = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
        const code = char.codePointAt(0);

        if (code >= 0xAC00 && code <= 0xD7A3) {
            return initials[Math.floor((code - 0xAC00) / 588)];
        }

        if (code >= 0x1100 && code <= 0x1112) {
            return initials[code - 0x1100];
        }

        return char;
    }

    function resultFileName(index) {
        if (index === LONGFORM) return "@" + videoFile.name;

        const originalName = videoFile.name.replace(/\.[^.]+$/, "");
        const title = originalName.match(/「([^」]+)」/u)?.[1] ?? originalName;
        const draft = edits.get(index);

        const emphasized = draft
            ? draft.chars
                .filter(g => !g.space && g.emphasis)
                .map(g => g.char)
            : editorItem(index).data.lyrics_text
                .split(/\r\n?|\n/)
                .map(line => Array.from(line)
                    .find(char => /[\p{L}\p{N}]/u.test(char)))
                .filter(Boolean);

        const initials = emphasized.map(getInitial).join("");
        const prefix = initials ? initials + "의 노래" : "";
        const name = `@${index + 1}${prefix}「${title}」`;

        return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_") + ".mp4";
    }

    let choosingFolder = false;
    async function saveResults(indices, bulk = false) {
        if (rendering || choosingFolder || dialog.open || !indices.length) return;
        let folder;
        if (bulk && window.showDirectoryPicker) {
            choosingFolder = true;
            try {
                const root = await window.showDirectoryPicker({ mode: "readwrite" });
                folder = await root.getDirectoryHandle("Shorts-" + Date.now(), { create: true });
            } catch (error) {
                if (error.name !== "AbortError") status("render-status", "폴더 선택 실패 · 개별 저장을 이용해 주세요.", true);
                return;
            } finally { choosingFolder = false; }
        }
        if (rendering || !indices.every(i => resultFor(i))) return;
        const job = rendering = {
            controller: new AbortController(), force: false, longOnly: indices.every(i => i === LONGFORM),
            id: crypto.getRandomValues(new Uint32Array(4)).join("-"), version: revision, start: performance.now(), startedClips: performance.now(),
            queue: indices, done: 0, completed: new Set(), planned: indices.length, fraction: 0, stage: "MP4 인코딩 준비", exporting: true
        };
        const locked = document.querySelectorAll("#longform-file,#shorts-title-file,#longform-lyrics,#shorts-title-clear,#lead,#tail,#fade-in,#fade-out,#include-longform,#generate-longform,#force-sync,#edit-all-shorts,#download-shorts,#open-title,.shorts-controls input,.shorts-controls button,.shorts-result button:not([aria-pressed])");
        const previous = Array.from(locked, el => [el, el.disabled]);
        locked.forEach(el => el.disabled = true);
        generate.classList.add("busy"); generate.textContent = "취소";
        byId("shorts-progress").hidden = false;
        status("render-status"); updateProgress(job);
        const timer = setInterval(() => { updateProgress(job); pollProgress(job); }, 800);
        const errors = [];
        try {
            for (const i of indices) {
                job.controller.signal.throwIfAborted();
                job.stage = "MP4 인코딩 중"; updateProgress(job);
                try {
                    const blob = await renderOne(job, i);
                    job.controller.signal.throwIfAborted();
                    const name = resultFileName(i);
                    if (folder) {
                        const file = await folder.getFileHandle(name, { create: true });
                        await blob.stream().pipeTo(await file.createWritable());
                    } else downloadBlob(blob, name);
                    job.completed.add(i);
                } catch (error) {
                    if (job.controller.signal.aborted) break;
                    errors.push(resultLabel(i) + " · " + error.message);
                } finally { job.done++; job.fraction = 0; job.request = null; }
            }
        } catch (error) { if (!job.controller.signal.aborted) errors.push(error.message); }
        finally {
            clearInterval(timer);
            const acknowledged = job.stopping ? await job.stopping : true;
            previous.forEach(([el, value]) => el.disabled = value);
            rendering = null;
            generate.classList.remove("busy"); generate.textContent = "숏츠 자동 생성";
            byId("shorts-progress").hidden = true;
            if (!acknowledged) errors.push("서버의 중단 여부를 확인하지 못했습니다.");
            status("render-status", [(job.controller.signal.aborted ? "저장 취소 · " : "") + job.completed.size + "개 MP4 저장 완료", ...errors].join(" / "), !!errors.length);
        }
    }
    saveAll.onclick = () => saveResults([...outputs.keys()].sort((a, b) => a - b).concat(longformOutput ? [LONGFORM] : []), true);
    function invalidate() {
        release(analysis?.source);
        resetOutputs();
        resetLongform();
        longformDraft = null;
        revision++;
        analysis = null;
        status("cache-status", cacheHint);
        if (preview) video.pause();
        preview = null;
        edits.clear();
        cropEdits.clear();
        status("render-status");
        status("analysis-status");
        renderPlan();
    }
    async function playSegment(part) {
        if (!Number.isFinite(part.start) || !(part.end > part.start)) return status("analysis-status", "시작과 끝 시간을 확인해 주세요.", true);
        if (selectedPreview !== null) selectPreview(null, true);
        else if (rendering) rendering.previewChanged = true;
        preview = part;
        video.currentTime = part.start;
        video.scrollIntoView({ block: "center" });
        try {
            await video.play();
            function check() {
                if (preview !== part || video.paused) return;
                if (video.currentTime >= part.end) video.pause();
                else requestAnimationFrame(check);
            }
            check();
        } catch {
            if (preview === part) status("analysis-status", "구간 재생에 실패했습니다.", true);
        }
    }
    video.addEventListener("pause", () => { if (video.paused) preview = null; });
    for (const id of ["lead", "tail", "fade-in", "fade-out"]) {
        byId(id).addEventListener("input", () => {
            if (analysis) status("render-status", "설정은 다음 생성부터 반영됩니다. 기존 싱크를 재사용합니다.");
        });
    }
    let videoUrl = null;
    let titleUrl = null;

    function status(id, message = "", error = false) {
        const el = byId(id);
        el.textContent = message;
        el.classList.toggle("error", error);
    }
    function bindFiles(inputId, dropIds, handler) {
        const input = byId(inputId);
        const acceptFiles = files => {
            if (!rendering && files.length) handler(files[0]);
        };
        input.addEventListener("change", () => {
            acceptFiles(input.files);
            input.value = ""; // Allow selecting the same file again.
        });
        for (const id of dropIds) {
            const target = byId(id);
            target.addEventListener("dragover", e => {
                if (!Array.from(e.dataTransfer.types).includes("Files")) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                target.classList.add("drag-active");
            });
            target.addEventListener("dragleave", e => {
                if (!e.relatedTarget || !target.contains(e.relatedTarget)) target.classList.remove("drag-active");
            });
            target.addEventListener("drop", e => {
                e.preventDefault();
                e.stopPropagation();
                target.classList.remove("drag-active");
                acceptFiles(e.dataTransfer.files);
            });
        }
    }
    // Prevent the browser from navigating to accidentally dropped local files.
    for (const type of ["dragover", "drop"]) {
        window.addEventListener(type, e => {
            if (Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
        });
    }
    function clearVideo() {
        videoFile = null;
        invalidate();
        video.pause();
        video.removeAttribute("src");
        video.load();
        if (videoUrl) URL.revokeObjectURL(videoUrl);
        videoUrl = null;
        video.hidden = true;
        byId("longform-placeholder").hidden = false;
        byId("longform-name").textContent = "선택된 영상 없음";
        byId("longform-duration").textContent = "--:--";
        byId("longform-format").textContent = "16:9";
        byId("longform-stage").style.setProperty("--video-ratio", "1.7777777778");
        refreshResultButtons();
    }
    function setVideo(file) {
        if (!/\.mp4$/i.test(file.name) || !file.size) {
            status("longform-status", "비어 있지 않은 MP4 파일을 선택해 주세요.", true);
            return;
        }
        if (videoFile === file) return;
        clearVideo();
        videoFile = file;
        videoUrl = URL.createObjectURL(file);
        video.src = videoUrl;
        byId("longform-name").textContent = file.name;
        status("longform-status", "영상 정보를 읽는 중입니다.");
    }
    video.addEventListener("loadedmetadata", () => {
        if (!videoUrl) return;
        if (!Number.isFinite(video.duration) || !video.videoWidth || !video.videoHeight) {
            clearVideo();
            status("longform-status", "영상 정보를 읽을 수 없습니다.", true);
            return;
        }
        if (selectedPreview === null) {
            showPreviewMetadata(video);
            video.hidden = false;
            byId("longform-placeholder").hidden = true;
        }
        refreshResultButtons();
        status("longform-status", "영상 등록 완료");
    });
    video.addEventListener("error", () => {
        if (!videoUrl) return;
        clearVideo();
        status("longform-status", "브라우저에서 영상을 재생할 수 없습니다.", true);
    });
    const titleDialog = byId("title-dialog");
    const layout = {};
    function setupLayout() {
        for (const key of ["size", "top", "x"]) {
            const slider = byId("title-" + key);
            const number = byId(slider.id + "-number");
            function update(save = false) {
                layout[key] = slider.valueAsNumber;
                titleImage.style.setProperty("--title-" + key, layout[key]);
                if (!save) return;
                // A new common placement overrides only that axis of past bulk edits.
                for (const draft of edits.values()) if (draft.layout) delete draft.layout[key];
                for (const entry of outputs.values()) entry.layout[key] = layout[key];
                status("title-saved", "미리보기에 적용됩니다.");
            }
            number.value = slider.value;
            update();
            slider.oninput = () => {
                number.value = slider.value;
                update(true);
            };
            number.oninput = () => {
                // Leave incomplete input such as a minus sign alone while typing.
                if (!number.validity.valid) return;
                slider.value = number.value;
                update(true);
            };
            number.onblur = () => {
                const value = number.valueAsNumber;
                if (Number.isFinite(value) && !number.validity.valid) {
                    slider.value = value.toFixed(1);
                    update(true);
                }
                number.value = slider.value;
            };
        }
    }
    setupLayout();
    const titleVideo = byId("title-background");
    const timeline = byId("title-timeline");
    const titlePlay = byId("title-play");
    let previewSource, animation, titleFrame, pendingCrop, titleScenes;
    async function loadTitleScenes() {
        const controller = pendingCrop = new AbortController();
        try {
            const body = new FormData();
            body.append("video", videoFile);
            const response = await fetch("/api/shorts/title-crop", {
                method: "POST", body,
                headers: { "X-Analysis-ID": crypto.getRandomValues(new Uint32Array(4)).join("-") }, signal: controller.signal
            });
            if (!response.ok) throw await responseError(response);
            const scenes = await response.json();
            if (!controller.signal.aborted) titleScenes = scenes;
        } catch {
            if (!controller.signal.aborted) titleScenes = [];
        } finally {
            if (pendingCrop === controller) {
                pendingCrop = null;
                updateTitlePlayer();
            }
        }
    }

    function cropRegion(time) {
        // At overlapping margins prioritize the clip whose singing is closest.
        let index = -1, distance = Infinity;
        analysis?.segments.forEach((part, i) => {
            if (part.start == null || !(part.start <= time && time <= part.end) || part.end - part.start > 60.00001) return;
            const gap = Math.max(part.first - time, time - part.last, 0);
            if (gap < distance) { index = i; distance = gap; }
        });
        if (index >= 0) {
            const part = analysis.segments[index];
            const scene = cropFor(index, part).findLast(s => s.start <= micros(time));
            return { x: scene?.x ?? .5, label: "숏츠 " + (index + 1) + " · 장면 크롭" };
        }
        const scenes = analysis?.framing.scenes ?? titleScenes;
        if (!scenes && !pendingCrop) loadTitleScenes();
        const x = scenes?.findLast(([t]) => t <= micros(time))?.[1] ?? .5;
        const label = !scenes ? "전체 장면 분석 중…" : scenes.length ? "원본 장면 크롭" : "크롭 계산 실패 · 중앙 표시";
        return { x, label };
    }

    function updateTitlePlayer(frameTime) {
        if (!titleDialog.open || !Number.isFinite(titleVideo.duration) || !titleVideo.duration) return;
        const time = typeof frameTime === "number" ? frameTime : titleVideo.currentTime;
        timeline.max = titleVideo.duration;
        timeline.value = time;
        byId("title-time").textContent = clock(time * 1000) + " / " + clock(titleVideo.duration * 1000);
        const region = cropRegion(time);
        if (byId("title-crop-status").textContent !== region.label) status("title-crop-status", region.label);
        const x = region.x;
        titleVideo.style.objectPosition = (100 * x) + "% center";
    }

    function stopTitleFrames() {
        cancelAnimationFrame(animation);
        if (titleFrame != null) titleVideo.cancelVideoFrameCallback?.(titleFrame);
        titleFrame = null;
    }
    function tickTitlePlayer() {
        if (titleVideo.paused || !titleDialog.open) return;
        if (titleVideo.requestVideoFrameCallback) {
            titleFrame = titleVideo.requestVideoFrameCallback((_, metadata) => {
                if (!titleVideo.seeking) updateTitlePlayer(metadata.mediaTime);
                tickTitlePlayer();
            });
        } else {
            updateTitlePlayer();
            animation = requestAnimationFrame(tickTitlePlayer);
        }
    }
    titleVideo.addEventListener("loadedmetadata", () => {
        titleVideo.currentTime = Math.min(video.currentTime, titleVideo.duration);
        timeline.disabled = titlePlay.disabled = false;
        updateTitlePlayer();
    });
    titleVideo.addEventListener("seeked", updateTitlePlayer);
    titleVideo.addEventListener("play", () => {
        titlePlay.textContent = "일시정지";
        stopTitleFrames();
        tickTitlePlayer();
    });
    titleVideo.addEventListener("pause", () => {
        titlePlay.textContent = "재생";
        stopTitleFrames();
        updateTitlePlayer();
    });
    titleVideo.addEventListener("error", () => {
        if (titleDialog.open) status("title-crop-status", "원본 영상을 재생할 수 없습니다.", true);
    });
    titlePlay.onclick = async () => {
        if (!titleVideo.paused) return titleVideo.pause();
        try { await titleVideo.play(); }
        catch { if (titleDialog.open) status("title-crop-status", "재생할 수 없습니다.", true); }
    };
    timeline.oninput = () => {
        titleVideo.currentTime = timeline.valueAsNumber;
        updateTitlePlayer();
    };
    byId("open-title").onclick = () => {
        const available = !!videoUrl;
        titleVideo.hidden = byId("title-transport").hidden = !available;
        if (available) {
            pausePreview();
            if (previewSource !== videoUrl || !titleScenes?.length) titleScenes = null;
            previewSource = videoUrl;
            timeline.disabled = titlePlay.disabled = true;
            timeline.value = 0;
            titlePlay.textContent = "재생";
            byId("title-time").textContent = "0:00 / 0:00";
            status("title-crop-status");
            titleVideo.src = videoUrl;
        }
        titleDialog.showModal();
    };
    titleDialog.addEventListener("close", () => {
        titleVideo.pause();
        stopTitleFrames();
        pendingCrop?.abort();
        pendingCrop = null;
        titleVideo.removeAttribute("src");
        titleVideo.load();
        if (selectedPreview !== null && selectedPreview !== LONGFORM) selectPreview(selectedPreview, false, true);
    });
    byId("close-title").onclick = () => titleDialog.close();
    function clearTitle() {
        titleFile = null;
        titleImage.removeAttribute("src");
        if (titleUrl) URL.revokeObjectURL(titleUrl);
        titleUrl = null;
        byId("shorts-title-actions").hidden = true;
        byId("shorts-title-name").textContent = "";
        status("shorts-title-status");
        if (selectedPreview !== null && selectedPreview !== LONGFORM) selectPreview(selectedPreview, false, true);
    }
    function setTitle(file) {
        if (!/\.(png|jpe?g|webp)$/i.test(file.name) || !file.size) {
            status("shorts-title-status", "PNG, JPG 또는 WebP 이미지 파일을 선택해 주세요.", true);
            return;
        }
        clearTitle();
        titleFile = file;
        titleUrl = URL.createObjectURL(titleFile);
        byId("shorts-title-name").textContent = file.name;
        titleImage.src = titleUrl;
        status("shorts-title-status", "이미지를 읽는 중입니다.");
    }
    titleImage.addEventListener("load", () => {
        if (!titleUrl) return;
        byId("shorts-title-actions").hidden = false;
        status("shorts-title-status");
        if (selectedPreview !== null && selectedPreview !== LONGFORM) selectPreview(selectedPreview, false, true);
    });
    titleImage.addEventListener("error", () => {
        if (!titleUrl) return;
        clearTitle();
        status("shorts-title-status", "이미지를 읽을 수 없습니다.", true);
    });
    byId("shorts-title-clear").addEventListener("click", clearTitle);

    // Same blank-line grouping rule as the existing bulk lyrics editor.
    function splitLyrics(text) {
        return text.replace(/\r\n?/g, "\n").trim()
            .split(/\n[^\S\n]*\n(?:[^\S\n]*\n)*/u)
            .map(block => block.trim()).filter(Boolean);
    }
    function renderPlan() {
        const text = lyrics.value.trim();
        const blocks = splitLyrics(text);
        const lines = text ? text.split(/\r\n?|\n/).filter(line => line.trim()).length : 0;
        byId("longform-lyrics-count").textContent = `${lines}줄 · ${Array.from(text.replace(/\s/g, "")).length}글자`;
        byId("shorts-count").textContent = `${blocks.length}개`;
        byId("shorts-plan-hint").textContent = blocks.length ? "" : "빈 줄로 구간을 나눠 주세요.";
        const warnings = analysis?.segments.flatMap((part, i) => part.warnings
            .filter(w => w.startsWith("원본 ")).map(w => "숏츠 " + (i + 1) + " · " + w)) ?? [];
        status("boundary-warning", warnings.join(" / "), true);
        if (analysis) {
            const count = analysis.segments.filter(part => part.start !== null).length;
            byId("shorts-count").textContent = count + "개 후보";
            byId("shorts-plan-hint").textContent = count === blocks.length ? "" : "전체 " + blocks.length + "묶음 중 " + count + "개 정렬";
        }
        const list = byId("shorts-list");
        list.replaceChildren();
        blocks.forEach((block, i) => {
            const item = document.createElement("details");
            const summary = document.createElement("summary");
            const first = block.split("\n")[0];
            const chars = Array.from(first);
            summary.textContent = `숏츠 ${String(i + 1).padStart(2, "0")} · ${chars.slice(0, 40).join("")}${chars.length > 40 ? "…" : ""}`;
            const body = document.createElement("pre");
            body.textContent = block;
            item.append(summary, body);
            const part = analysis?.segments[i];
            if (part) {
                const label = document.createElement("span");
                label.style.display = "block";
                label.textContent = part.status === "excluded" ? "연주 구간 제외" : part.warnings.join(" · ") || "정렬 완료";
                if (part.start !== null) {
                    label.textContent = part.start.toFixed(3) + " ~ " + part.end.toFixed(3) + "초 (" + part.duration.toFixed(3) + "초) · " + label.textContent;
                    const play = document.createElement("button");
                    play.textContent = "원본 구간 재생";
                    play.onclick = () => playSegment(part);
                    item.append(play);
                    addControls(item, part, i);
                }
                summary.append(label);
            }
            list.append(item);
        });
    }
    lyrics.addEventListener("input", () => { if (analysis?.lyrics_text !== lyrics.value) invalidate(); });
    bindFiles("longform-file", ["longform-drop", "longform-preview-drop"], setVideo);
    bindFiles("shorts-title-file", ["shorts-title-drop", "shorts-title-preview"], setTitle);
    window.addEventListener("pagehide", e => {
        cancelGeneration(true);
        if (e.persisted) return;
        release(analysis?.source);
        resetOutputs();
        resetLongform();
        if (videoUrl) URL.revokeObjectURL(videoUrl);
        if (titleUrl) URL.revokeObjectURL(titleUrl);
    });
    renderPlan();
})();
