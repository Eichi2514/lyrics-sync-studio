"use strict";
// Queue state is independent of the preview/editor. One GPU request in flight.
const jobs = [];
let activeJob = null, nextJobId = 1, batchRunning = false, saving = false, completionOrder = 0;
const isRenderPage = !!window.__exportRender || new URLSearchParams(location.search).has("render");
const maxBytes = 512 * 1024 * 1024;
const statusNames = { draft: "가사 입력", ready: "대기", queued: "분석 대기", analyzing: "분석 중", done: "분석 완료", error: "실패" };
function batchRefresh() {
    if (isRenderPage) return;
    const available = jobs.filter(j => ["ready", "error"].includes(j.state) && j.text.trim());
    analyzeButton.disabled = batchRunning || !available.length;
    analyzeButton.textContent = batchRunning ? "일괄 분석 진행 중…" : `일괄 자동 싱크 분석${available.length ? ` (${available.length}개)` : ""}`;
    byId("batch-count").textContent = `${jobs.filter(j => j.state === "done").length}/${jobs.length} 완료`;
    byId("save-video").disabled = saving || activeJob?.state !== "done" || !sync || video.hidden || Math.abs(video.duration - sync.duration) > .15;
    byId("save-all").disabled = saving || !jobs.some(j => j.state === "done");
    const list = byId("job-list"); list.replaceChildren();
    const ordered = [...jobs].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id - b.id);
    for (const j of ordered) {
        const row = document.createElement("div"); row.className = "job-row";
        const button = document.createElement("button"); button.type = "button"; button.className = "job-select";
        button.setAttribute("aria-pressed", String(j === activeJob));
        const name = document.createElement("span"); name.className = "job-name"; name.textContent = j.file.name; name.title = j.file.name;
        const state = document.createElement("span"); state.className = "job-state"; state.dataset.state = j.state;
        state.textContent = j.exporting ? "저장 중" : j.saved ? (j.saved === "directory" ? "저장 완료" : "다운로드 요청") : statusNames[j.state];
        if (j.error) button.title = j.error;
        button.append(name, state); button.addEventListener("click", () => selectJob(j)); row.append(button);
        const remove = document.createElement("button"); remove.type = "button"; remove.className = "job-remove"; remove.textContent = "×"; remove.title = "목록에서 제거";
        remove.disabled = ["queued", "analyzing"].includes(j.state) || j.exporting || saving;
        remove.addEventListener("click", () => removeJob(j)); row.append(remove); list.append(row);
    }
    if (!jobs.length) { const p = document.createElement("span"); p.className = "muted"; p.textContent = "MP4 영상을 첨부하세요."; list.append(p); }
    lyrics.disabled = !!activeJob && ["queued", "analyzing"].includes(activeJob.state);
    progress.hidden = !(activeJob && ["queued", "analyzing"].includes(activeJob.state));
}
function addVideos(files) {
    let added = 0, rejected = 0, first = null;
    for (const file of files) {
        if (!/\.mp4$/i.test(file.name) || file.size === 0 || file.size > maxBytes) { rejected++; continue; }
        if (jobs.some(j => j.file.name === file.name && j.file.size === file.size && j.file.lastModified === file.lastModified)) continue;
        const j = { id: nextJobId++, file, text: "", state: "draft", result: null, error: null, position: 0 };
        if (!jobs.length && lyrics.value.trim()) { j.text = lyrics.value; j.state = "ready"; }
        jobs.push(j); if (!first) first = j; added++;
    }
    fileInput.value = "";
    if (first && !activeJob) selectJob(first);
    if (rejected) setStatus(`${rejected}개 제외: MP4 · 512MB 이하만 등록할 수 있습니다.`, true);
    else if (added) setStatus(`${added}개 영상 등록 · 작업 목록에서 각각의 가사를 입력하세요.`);
    batchRefresh();
}
function selectJob(job) {
    if (job === activeJob) return;
    if (activeJob) activeJob.position = video.currentTime || 0;
    activeJob = job;
    clearSync();
    if (!job) { releaseVideo(); selectedFile = null; lyrics.value = ""; updateLyricsCount(); batchRefresh(); return; }
    lyrics.value = job.text; updateLyricsCount();
    loadVideo(job.file);
    if (job.result) { try { loadAnalysis(job.result); } catch (e) { job.state = "error"; job.error = e.message; job.result = null; clearSync(e.message); } }
    else syncStatus.textContent = job.error || ({ queued: "분석 대기 중", analyzing: "로컬 GPU에서 분석 중" }[job.state] || "");
    batchRefresh();
}
function onVideoReady() {
    if (!activeJob || activeJob.file !== selectedFile) return;
    if (video.duration > 60.05) setStatus("영상은 1분 이하여야 합니다.", true);
    if (activeJob.position) video.currentTime = Math.min(activeJob.position, video.duration);
    updateBaseStyle(); batchRefresh();
}
function onLyricsChange() {
    if (!activeJob) return;
    activeJob.text = lyrics.value;
    activeJob.result = null; activeJob.error = null; activeJob.order = null; activeJob.saved = false;
    activeJob.state = lyrics.value.trim() ? "ready" : "draft";
    batchRefresh();
}
function removeJob(job) {
    const idx = jobs.indexOf(job); if (idx < 0) return;
    jobs.splice(idx, 1);
    if (activeJob === job) selectJob(jobs[Math.min(idx, jobs.length - 1)] || null);
    batchRefresh();
}
async function runBatch() {
    if (batchRunning) return;
    const queue = jobs.filter(j => ["ready", "error"].includes(j.state) && j.text.trim());
    if (!queue.length) return;
    batchRunning = true;
    for (const j of queue) { j.state = "queued"; j.error = null; j.saved = false; }
    batchRefresh();
    try {
        for (const j of queue) {
            j.state = "analyzing";
            if (activeJob === j) syncStatus.textContent = "로컬 GPU에서 자동 싱크 분석 중…";
            batchRefresh();
            try {
                const form = new FormData(); form.append("video", j.file); form.append("lyrics", j.text);
                const response = await fetch("/api/sync", { method: "POST", body: form });
                if (!response.ok) { const body = await response.json().catch(() => ({})); throw Error(typeof body.detail === "string" ? body.detail : `서버 오류 (${response.status})`); }
                const data = await response.json(); parseSync(data);
                j.result = data; j.state = "done"; j.order = ++completionOrder;
                if (activeJob === j) loadAnalysis(data);
                else if (activeJob?.state !== "done" && document.activeElement !== lyrics) selectJob(j);
            } catch (e) {
                j.result = null; j.state = "error"; j.error = e.message;
                if (activeJob === j) { clearSync(); syncStatus.textContent = `분석 실패: ${e.message}`; syncStatus.classList.add("error"); }
            }
            batchRefresh();
        }
    } finally { batchRunning = false; batchRefresh(); }
}
function sceneFor(job) {
    let selectedPages;
    if (job === activeJob && sync) selectedPages = pages;
    else {
        // Use the same layout code without changing the visible editor.
        const old = { selectedFile, sync, editChars, layoutAutomatic };
        try { selectedFile = job.file; sync = parseSync(job.result); prepareEditor(); selectedPages = collectPages(); }
        finally { ({ selectedFile, sync, editChars, layoutAutomatic } = old); }
    }
    return { fields: Object.fromEntries(styleIds.map(id => [id, byId(id).value])), visible: true, pages: selectedPages.map(p => ({ start: p.start, rows: p.rows.map(r => r.map(g => ({ char: g.char, space: g.space, start: g.start, end: g.end, emphasis: g.emphasis }))) })) };
}
async function availableName(directory, name) {
    const stem = name.replace(/\.mp4$/i, "");
    for (let n = 0; n < 10000; n++) {
        const candidate = n ? `${stem} (${n}).mp4` : name;
        try { await directory.getFileHandle(candidate); }
        catch (e) { if (e.name === "NotFoundError") return candidate; if (e.name !== "TypeMismatchError") throw e; }
    }
    throw Error("저장할 파일명을 만들 수 없습니다.");
}
async function saveJobs(list) {
    if (saving || !list.length) return;
    let directory = null;
    saving = true; batchRefresh();
    const status = byId("export-status"); let count = 0, failures = 0;
    try {
        const tasks = list.map(j => ({ j, scene: sceneFor(j) }));
        for (const { j, scene } of tasks) {
            j.exporting = true; status.textContent = `MP4 출력 ${count + failures + 1}/${tasks.length} · ${j.file.name}`; batchRefresh();
            try {
                const form = new FormData(); form.append("video", j.file); form.append("scene", JSON.stringify(scene));
                const response = await fetch("/api/export", { method: "POST", body: form });
                if (!response.ok) { const data = await response.json().catch(() => ({})); throw Error(typeof data.detail === "string" ? data.detail : `서버 오류 (${response.status})`); }
                const name = "@" + j.file.name;
                if (directory) { const safeName = await availableName(directory, name); const handle = await directory.getFileHandle(safeName, { create: true }); const stream = await handle.createWritable(); try { if (response.body) await response.body.pipeTo(stream); else { await stream.write(await response.blob()); await stream.close(); } } catch (e) { await stream.abort().catch(() => { }); throw e; } }
                else { const blob = await response.blob(); const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
                j.saved = directory ? "directory" : "download"; count++;
            } catch (e) { j.error = `저장 실패: ${e.message}`; failures++; status.textContent = j.error; }
            finally { j.exporting = false; batchRefresh(); }
        }
        status.textContent = `${directory ? "저장 완료" : "다운로드 요청"} ${count}개${failures ? ` · 실패 ${failures}개 (목록에서 확인)` : ""}`;
    } catch (e) { status.textContent = `저장 실패: ${e.message}`; }
    finally { saving = false; batchRefresh(); }
}
// Headless output uses exactly the preview's DOM glyph animation code.
window.prepareExport = async (scene, width, height) => {
    window.__renderDimensions = [width,height];
    document.body.classList.add("render-only");
    stage.style.width = `${width}px`; stage.style.height = `${height}px`; stage.style.maxHeight = "none";
    stage.style.setProperty("--video-ratio", String(width / height));
    for (const id of styleIds) { if (typeof scene.fields[id] === "string") byId(id).value = scene.fields[id]; }
    syncVisible.checked = scene.visible; sync = { duration: 0 }; pages = scene.pages;
    exportClock = 0; currentLine = null;
    await document.fonts.load(`700 32px ${fontFamily()}`, scene.pages.flatMap(p => p.rows.flatMap(r => r.map(g => g.char))).join("")).catch(() => { });
    await document.fonts.ready;
    updateBaseStyle(); renderSync();
};
window.exportFrame = time => {
    exportClock = time; renderSync();
    // Reuse the previous transparent image when every visible glyph is identical.
    return JSON.stringify([pages.indexOf(currentLine), overlay.hidden, glyphs.map(g => g.span.style.cssText)]);
};
if (!isRenderPage) {
    analyzeButton.addEventListener("click", runBatch);
    byId("save-video").addEventListener("click", () => saveJobs(activeJob ? [activeJob] : []));
    byId("save-all").addEventListener("click", () => saveJobs(jobs.filter(j => j.state === "done").sort((a, b) => a.order - b.order)));
    batchRefresh();
}
