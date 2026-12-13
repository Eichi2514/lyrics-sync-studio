"use strict";
(() => {
    const byId = id => document.getElementById(id);
    const video = byId("longform-video");
    const titleImage = byId("shorts-title-image");
    const lyrics = byId("longform-lyrics");
    const edits = new Map();
    const cropEdits = new Map();
    const micros = t => Math.round(t * 1e6);
    function cropFor(index, part) {
        const lo = micros(part.start), hi = micros(part.end);
        const saved = cropEdits.get(index);
        if (saved && saved.start === lo && saved.end === hi) return saved.crop;
        const crop = [];
        for (const [start, auto] of analysis.framing.scenes) {
            if (start >= hi) break;
            if (start <= lo) crop.length = 0;
            crop.push({start:Math.max(start,lo), auto, x:part.position == null ? auto : Number(part.position)/100});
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
    function release(token) {
        if (token) navigator.sendBeacon("/api/shorts/release", new URLSearchParams({token}));
    }
    function resetOutput(index) {
        const entry = outputs.get(index);
        if (entry) {
            entry.card.remove();
            URL.revokeObjectURL(entry.url);
            outputs.delete(index);
        }
        editAll.hidden = saveAll.hidden = byId("jump-results").hidden = !outputs.size;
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
            <label>왼쪽 <input type="range" min="0" max="100" value="50" disabled> 오른쪽</label>
            <button type="button">이 구간 생성</button>`;
        const [start, end, auto, crop] = controls.querySelectorAll("input");
        start.value = part.start;
        end.value = part.end;
        auto.checked = part.position == null;
        crop.value = part.position ?? 50;
        crop.disabled = auto.checked;
        controls.oninput = event => {
            if (event.target === auto || event.target === crop) cropEdits.delete(index);
            resetOutput(index);
            part.start = start.valueAsNumber;
            part.end = end.valueAsNumber;
            crop.disabled = auto.checked;
            part.position = auto.checked ? null : crop.value;
            const span = item.querySelector("summary span");
            span.textContent = [start.value + " ~ " + end.value + "초", (part.end-part.start).toFixed(3) + "초",
                ...part.warnings.filter(w => w !== "60초 초과"), part.end-part.start > 60 ? "60초 초과" : ""].filter(Boolean).join(" · ");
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
        const {part, fields, layout} = outputs.get(index);
        const crop = cropFor(index, part);
        const original = analysis.lyrics_text.split(/\r\n?|\n/);
        const indices = new Map(part.line_indices.map((line, n) => [line,n]));
        const data = {
            lyrics_text:part.line_indices.map(line => original[line]).join("\n"),
            duration:part.end-part.start,
            chars:analysis.chars.filter(c => indices.has(c.line_index) && c.start != null)
                .map(c => ({...c,line_index:indices.get(c.line_index),start:c.start-part.start,end:c.end-part.start}))
        };
        return {index, data, fields, crop, part, layout, draft:edits.get(index)};
    }

    async function openEditor(index) {
        const bulk = index === null;
        if (dialog.open || (bulk ? rendering || !outputs.size : !outputs.has(index))) return;
        const items = (bulk ? [...outputs.keys()].sort((a,b)=>a-b) : [index]).map(editorItem);
        for (const item of items) outputs.get(item.index).card.querySelector("video").pause();
        byId("clip-heading").textContent = bulk ? "숏츠 일괄 수정" : "숏츠 " + (index+1) + " · 자막 및 장면 크롭";
        byId("close-editor").textContent = bulk ? "취소" : "닫기";
        dialog.showModal();
        try {
            // Reuse the editor markup and rendering functions in a separate document per clip.
            const response = await fetch("/static/index.html");
            if (!response.ok) throw await responseError(response);
            if (!dialog.open) return;
            const template = new DOMParser().parseFromString(await response.text(), "text/html");
            template.querySelectorAll("script").forEach(s => s.remove());
            const mode = template.createElement("script");
            mode.textContent = "window.__shortsEditor=true;";
            template.head.append(mode);
            for (const name of ["project-config", "script", "scene-editor", "shorts-editor"]) {
                const script = template.createElement("script");
                script.src = "/static/" + name + ".js?v=shorts6";
                script.defer = true;
                template.head.append(script);
            }
            frame.onload = () => {
                try {
                    const input = {...items[0], videoUrl, titleUrl, batch:bulk ? items : null};
                    if (!bulk) {
                        const {start,end} = input.part;
                        input.frames = [micros(start), ...analysis.framing.frames.filter(t => t > micros(start) && t < micros(end))];
                        // Keep the true source PTS for the clipped first frame.
                        input.firstFrame = analysis.framing.frames.findLast(t => t <= micros(start)) ?? micros(start);
                    }
                    frame.contentWindow.editShort(structuredClone(input), result => {
                        if (bulk) {
                            const targets = new Map();
                            for (const {index:i, draft} of structuredClone(result)) {
                                const output = outputs.get(i);
                                edits.set(i, draft);
                                targets.set(i, {part:output.part, fades:output.fades});
                            }
                            dialog.close();
                            generateClips(null, targets);
                        } else {
                            const draft = structuredClone(result);
                            if (draft.crop) {
                                cropEdits.set(index, {start:micros(input.part.start), end:micros(input.part.end), crop:draft.crop});
                                delete draft.crop;
                            }
                            draft.layout = edits.get(index)?.layout;
                            edits.set(index, draft);
                            dialog.close();
                            generateClips(index);
                        }
                    });
                } catch (e) {
                    dialog.close();
                    status("render-status", "자막 편집기 오류 · " + e.message, true);
                }
            };
            frame.srcdoc = "<!doctype html>" + template.documentElement.outerHTML;
        } catch (e) {
            dialog.close();
            status("render-status", e.message, true);
        }
    }

    function showResult(index, blob, settings) {
        resetOutput(index);
        const card = document.createElement("section");
        card.className = "shorts-result";
        const url = URL.createObjectURL(blob);
        const player = document.createElement("video");
        player.controls = true;
        player.preload = "metadata";
        player.src = url;
        const link = document.createElement("a");
        link.textContent = "숏츠 " + (index+1) + " · MP4 저장";
        link.download = "shorts-" + String(index+1).padStart(2,"0") + ".mp4";
        link.href = url;
        const edit = document.createElement("button");
        edit.textContent = "자막·크롭 수정";
        edit.onclick = () => openEditor(index);
        const retry = document.createElement("button");
        retry.textContent = "개별 재생성";
        retry.onclick = () => generateClips(index);
        card.style.order = index;
        card.append(player, link, edit, retry);
        byId("shorts-results").append(card);
        outputs.set(index, {card, url, blob, link, ...settings});
        editAll.hidden = saveAll.hidden = false;
        byId("jump-results").hidden = false;
    }

    function clock(ms) {
        const seconds = Math.floor(ms / 1000);
        return Math.floor(seconds/60) + ":" + String(seconds%60).padStart(2, "0");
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
        byId("progress-percent").textContent = Math.floor(ratio*100) + "%";
        byId("progress-stage").textContent = job.stage;
        byId("progress-count").textContent = (current != null ? "숏츠 " + (current+1) + "번 · " : "")
            + "완료 " + job.completed.size + " / " + (distinct || job.planned) + "개"
            + (total > distinct ? " · 재생성 " + (total-distinct) + "건 포함" : "");
        const work = job.done + job.fraction;
        const remaining = job.startedClips && work > .1
            ? clock(Math.max(1000, (now-job.startedClips) * Math.max(0, total-work) / work)) : "계산 중";
        byId("progress-time").textContent = "경과 " + clock(now-job.start) + " · 남은 시간 " + remaining;
    }

    async function pollProgress(job) {
        if (job.controller.signal.aborted || job.polling || !job.request) return;
        const request = job.request;
        job.polling = true;
        try {
            const response = await fetch("/api/shorts/progress", {
                method:"POST", signal:job.controller.signal, body:new URLSearchParams({token:job.startedClips ? analysis.source : "analysis:" + job.id})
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
        const timing = {lead, tail, fade_in:byId("fade-in").value, fade_out:byId("fade-out").value};
        const key = JSON.stringify(timing);
        const reuse = analysis && !job.force && !reconnect;
        if (reuse && analysis.padding === key) return;
        if (reuse) {
            const response = await fetch("/api/shorts/plan", {method:"POST", signal:job.controller.signal,
                body:new URLSearchParams({token:analysis.source, ...timing})});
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
            for (const [name,value] of Object.entries(timing)) form.append(name,value);
            job.request = form;
            const response = await fetch("/api/shorts/analyze", {method:"POST",
                headers:{"X-Keep-Source":"1","X-Analysis-ID":job.id}, body:form, signal:job.controller.signal});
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
                    data.segments.forEach((part,i) => part.position = analysis.segments[i]?.position);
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

    function savedFields() {
        if (!window.LYRICS_STORAGE_ENABLED) return {};
        try { return JSON.parse(localStorage.getItem("lyrics-sync-studio:settings:v2"))?.fields || {}; }
        catch { return {}; }
    }

    async function renderOne(job, i, retry = true) {
        const target = job.targets?.get(i);
        const part = target?.part ?? analysis.segments[i];
        if (!Number.isFinite(part.start) || !Number.isFinite(part.end) || part.start >= part.end)
            throw new Error("가사 정렬과 시작·끝 시간을 확인해 주세요.");
        if (part.end - part.start > 60.00001) throw new Error("60초 초과 · 구간을 조정해 주세요.");
        const draft = edits.get(i);
        const fields = {...savedFields(), ...draft?.fields};
        const clipLayout = {...job.layout, ...draft?.layout};
        const fades = target?.fades ?? {in:byId("fade-in").value, out:byId("fade-out").value};
        const form = new FormData();
        form.append("token", analysis.source);
        form.append("index", i);
        form.append("start", part.start);
        form.append("end", part.end);
        form.append("fade_in", fades.in);
        form.append("fade_out", fades.out);
        form.append("fields", JSON.stringify(fields));
        if (draft) form.append("edit", JSON.stringify({origin:draft.origin, pages:draft.pages}));
        const crop = cropFor(i, part);
        form.append("scenes", JSON.stringify(crop.map(({start,x}) => [start,x])));
        if (part.position != null) form.append("position", part.position);
        if (titleFile) {
            form.append("title", titleFile);
            for (const [name,value] of Object.entries(clipLayout)) form.append("title_" + name, value);
        }
        job.request = form;
        const response = await fetch("/api/shorts/render", {method:"POST", body:form,
            headers:{"X-Analysis-ID":job.id}, signal:job.controller.signal});
        if (response.status === 410 && retry) {
            job.stage = "원본 다시 연결";
            await ensurePlan(job, true);
            return renderOne(job, i, false);
        }
        if (!response.ok) throw await responseError(response);
        const blob = await response.blob();
        job.controller.signal.throwIfAborted();
        if (!blob.size) throw new Error("생성된 영상이 비어 있습니다.");
        if (job.version === revision) showResult(i, blob, {fields, crop, layout:clipLayout, fades, part:{...part}});
    }

    function cancelGeneration(leaving = false) {
        const job = rendering;
        if (!job || job.controller.signal.aborted) return;
        job.stage = "작업 취소 중";
        generate.textContent = "취소 중…";
        updateProgress(job);
        const url = "/api/shorts/cancel";
        const body = new URLSearchParams({job_id:job.id});
        job.controller.abort();
        if (leaving && navigator.sendBeacon(url, body)) return;
        job.stopping = fetch(url, {method:"POST", body, keepalive:true, signal:AbortSignal.timeout(15000)})
            .then(response => response.ok).catch(() => false);
    }

    generate.onclick = () => rendering ? cancelGeneration() : generateClips();
    forceSync.onclick = () => generateClips(undefined, null, true);
    async function generateClips(only, targets = null, force = false) {
        if (rendering) {
            if (rendering.controller.signal.aborted) return;
            if (only != null && !rendering.queue.slice(rendering.done+1).includes(only)) {
                rendering.queue.push(only);
                updateProgress(rendering);
            }
            return;
        }
        if (!videoFile || video.hidden || !lyrics.value.trim()) return status("render-status", "영상과 가사를 등록해 주세요.", true);
        if (videoFile.size > 8 * 1024 ** 3) return status("render-status", "영상 용량이 8GB를 초과했습니다.", true);
        if (video.duration > 1200) return status("render-status", "영상 길이가 20분을 초과했습니다.", true);
        if (Array.from(lyrics.value).length > 5000) return status("render-status", "가사가 5,000자를 초과했습니다.", true);
        if (!targets) for (const id of ["lead","tail","fade-in","fade-out"]) {
            if (!byId(id).reportValidity()) return;
        }
        const job = rendering = {controller:new AbortController(), force, targets, layout:{...layout}, id:crypto.getRandomValues(new Uint32Array(4)).join("-"), version:revision, start:performance.now(), queue:[], done:0,
            completed:new Set(), planned:only == null ? splitLyrics(lyrics.value).length : 1, fraction:0,
            analyzing:force || !analysis, stage:force ? "전체 싱크 재분석" : analysis ? "구간 준비" : "저장된 싱크 확인"};
        const errors = [];
        let count = 0;
        const locked = document.querySelectorAll("#longform-file, #shorts-title-file, #longform-lyrics, #shorts-title-clear, #lead, #tail, #fade-in, #fade-out");
        locked.forEach(el => el.disabled = true);
        forceSync.disabled = editAll.disabled = true;
        generate.classList.add("busy");
        generate.textContent = "취소";
        status("render-status");
        byId("shorts-progress").hidden = false;
        updateProgress(job);
        byId("shorts-progress").scrollIntoView({block:"nearest"});
        const timer = setInterval(() => { updateProgress(job); pollProgress(job); }, 800);
        try {
            if (!targets) await ensurePlan(job);
            job.controller.signal.throwIfAborted();
            job.request = null;
            job.fraction = 0;
            if (targets) job.queue.push(...targets.keys());
            else analysis.segments.forEach((part,i) => {
                if (part.status !== "excluded" && (only == null || only === i)) job.queue.push(i);
            });
            if (!job.queue.length) throw new Error("생성할 가사 구간이 없습니다.");
            job.startedClips = performance.now();
            while (!job.controller.signal.aborted && job.done < job.queue.length && job.version === revision) {
                const i = job.queue[job.done];
                job.stage = "화면 구도 계산";
                updateProgress(job);
                const controls = byId("shorts-list").children[i]?.querySelector(".shorts-controls");
                if (controls) controls.inert = true;
                try {
                    await renderOne(job, i);
                    count++;
                    job.completed.add(i);
                } catch (error) {
                    if (job.controller.signal.aborted) break;
                    errors.push("숏츠 " + (i+1) + " · " + error.message);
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
            const extra = count - job.completed.size;
            const cancelled = job.controller.signal.aborted;
            if (!acknowledged) errors.push("서버의 중단 여부를 확인하지 못했습니다.");
            const summary = (cancelled ? "작업 취소 · " : "") + job.completed.size + "개 생성 완료" + (extra ? " · 재생성 " + extra + "건" : "")
                + " · 경과 " + clock(performance.now()-job.start);
            status("render-status", [summary, ...errors].join(" / "), errors.length > 0);
        }
    }

    byId("jump-results").onclick = () => byId("shorts-results").scrollIntoView({block:"start"});
    saveAll.onclick = async () => {
        if (!window.showDirectoryPicker) {
            for (const {link} of outputs.values()) link.click();
            return;
        }
        const saved = [...outputs.values()];
        try {
            const root = await window.showDirectoryPicker({mode:"readwrite"});
            const folder = await root.getDirectoryHandle("Shorts-" + Date.now(), {create:true});
            for (const {blob, link} of saved) {
                const file = await folder.getFileHandle(link.download, {create:true});
                await blob.stream().pipeTo(await file.createWritable());
            }
            status("render-status", folder.name + " 폴더에 저장했습니다.");
        } catch (error) {
            if (error.name !== "AbortError") status("render-status", "폴더 저장 실패 · 개별 저장을 이용해 주세요.", true);
        }
    };
    function invalidate() {
        release(analysis?.source);
        resetOutputs();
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
        preview = part;
        video.currentTime = part.start;
        video.scrollIntoView({block: "center"});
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
    video.addEventListener("pause", () => { preview = null; });
    for (const id of ["lead","tail","fade-in","fade-out"]) {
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
        const total = Math.floor(video.duration);
        byId("longform-duration").textContent = `${Math.floor(total / 60)}:${String(total % 60).padStart(2,"0")}`;
        byId("longform-format").textContent = `${video.videoWidth} × ${video.videoHeight}`;
        byId("longform-stage").style.setProperty("--video-ratio", String(video.videoWidth / video.videoHeight));
        video.hidden = false;
        byId("longform-placeholder").hidden = true;
        status("longform-status", "영상 등록 완료");
    });
    video.addEventListener("error", () => {
        if (!videoUrl) return;
        clearVideo();
        status("longform-status", "브라우저에서 영상을 재생할 수 없습니다.", true);
    });
    const titleDialog = byId("title-dialog");
    const layoutKey = "lyrics-sync-studio:shorts:title-layout:v1";
    const layout = {};
    function readLayout() {
        if (!window.LYRICS_STORAGE_ENABLED) return {};
        const saved = JSON.parse(localStorage.getItem(layoutKey) ?? "{}");
        if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw Error();
        return saved;
    }
    function setupLayout() {
        let saved = {};
        try { saved = readLayout(); }
        catch { status("title-saved", "배치 설정을 읽을 수 없습니다.", true); }
        for (const key of ["size","top","x"]) {
            const slider = byId("title-" + key);
            if (Number.isFinite(saved[key]) && saved[key] >= +slider.min && saved[key] <= +slider.max)
                slider.value = saved[key];
            const number = byId(slider.id + "-number");
            function update(save = false) {
                layout[key] = slider.valueAsNumber;
                titleImage.style.setProperty("--title-" + key, layout[key]);
                if (!save) return;
                // A new common placement overrides only that axis of past bulk edits.
                for (const draft of edits.values()) if (draft.layout) delete draft.layout[key];
                if (!window.LYRICS_STORAGE_ENABLED) {
                    status("title-saved", "현재 페이지에서 다음 생성부터 적용");
                    return;
                }
                try {
                    localStorage.setItem(layoutKey, JSON.stringify({...readLayout(), [key]:layout[key]}));
                    status("title-saved", "자동 저장됨 · 다음 생성부터 적용");
                } catch { status("title-saved", "배치 설정을 저장하지 못했습니다.", true); }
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
            const response = await fetch("/api/shorts/title-crop", {method:"POST", body,
                headers:{"X-Analysis-ID":crypto.getRandomValues(new Uint32Array(4)).join("-")}, signal:controller.signal});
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
            if (part.start == null || !(part.start <= time && time <= part.end) || part.end-part.start > 60.00001) return;
            const gap = Math.max(part.first-time, time-part.last, 0);
            if (gap < distance) { index = i; distance = gap; }
        });
        if (index >= 0) {
            const part = analysis.segments[index];
            const scene = cropFor(index, part).findLast(s => s.start <= micros(time));
            return {x:scene?.x ?? .5, label:"숏츠 " + (index+1) + " · 장면 크롭"};
        }
        const scenes = analysis?.framing.scenes ?? titleScenes;
        if (!scenes && !pendingCrop) loadTitleScenes();
        const x = scenes?.findLast(([t]) => t <= micros(time))?.[1] ?? .5;
        const label = !scenes ? "전체 장면 분석 중…" : scenes.length ? "원본 장면 크롭" : "크롭 계산 실패 · 중앙 표시";
        return {x, label};
    }

    function updateTitlePlayer(frameTime) {
        if (!titleDialog.open || !Number.isFinite(titleVideo.duration) || !titleVideo.duration) return;
        const time = typeof frameTime === "number" ? frameTime : titleVideo.currentTime;
        timeline.max = titleVideo.duration;
        timeline.value = time;
        byId("title-time").textContent = clock(time*1000) + " / " + clock(titleVideo.duration*1000);
        const region = cropRegion(time);
        if (byId("title-crop-status").textContent !== region.label) status("title-crop-status", region.label);
        const x = region.x;
        titleVideo.style.objectPosition = (100*x) + "% center";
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
            video.pause();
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
    });
    byId("close-title").onclick = () => titleDialog.close();
    function clearTitle() {
        resetOutputs();
        titleFile = null;
        titleImage.removeAttribute("src");
        if (titleUrl) URL.revokeObjectURL(titleUrl);
        titleUrl = null;
        byId("shorts-title-actions").hidden = true;
        byId("shorts-title-name").textContent = "";
        status("shorts-title-status");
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
        const warnings = analysis?.segments.flatMap((part,i) => part.warnings
            .filter(w => w.startsWith("원본 ")).map(w => "숏츠 " + (i+1) + " · " + w)) ?? [];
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
        if (videoUrl) URL.revokeObjectURL(videoUrl);
        if (titleUrl) URL.revokeObjectURL(titleUrl);
    });
    renderPlan();
})();
