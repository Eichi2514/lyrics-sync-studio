"use strict";

const fileInput = document.getElementById("video-file");
const video = document.getElementById("video");
const stage = document.getElementById("video-stage");
const placeholder = document.getElementById("placeholder");
const videoName = document.getElementById("video-name");
const videoFormat = document.getElementById("video-format");
const videoDuration = document.getElementById("video-duration");
const videoStatus = document.getElementById("video-status");
const lyrics = document.getElementById("lyrics");
const lyricsCount = document.getElementById("lyrics-count");
let objectUrl = null;

function setStatus(message, isError = false) {
    videoStatus.textContent = message;
    videoStatus.classList.toggle("error", isError);
}

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
    const total = Math.floor(seconds);
    const minutes = Math.floor(total / 60);
    return `${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function releaseVideo() {
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    video.hidden = true;
    placeholder.hidden = false;
    stage.style.setProperty("--video-ratio", "0.5625");
    videoName.textContent = "선택된 영상 없음";
    videoFormat.textContent = "9:16 · 기본";
    videoDuration.textContent = "--:--";
}

let selectedFile = null;

function syncFileInput() {
    if (!selectedFile) {
        fileInput.value = "";
        return;
    }
    const transfer = new DataTransfer();
    transfer.items.add(selectedFile);
    fileInput.files = transfer.files;
}

function loadVideo(file) {
    if (busy) { syncFileInput(); return; }
    if (!file) return;
    if (!/\.mp4$/i.test(file.name)) {
        syncFileInput();
        setStatus("MP4 파일을 선택해 주세요.", true);
        return;
    }
    if (selectedFile && selectedFile !== file) clearSync("영상이 변경됐습니다. 다시 분석해 주세요.");
    releaseVideo();
    selectedFile = file;
    syncFileInput();
    objectUrl = URL.createObjectURL(file);
    videoName.textContent = file.name;
    setStatus("영상 정보를 불러오는 중입니다.");
    video.src = objectUrl;
    video.load();
    updateAnalyzeButton();
}

fileInput.addEventListener("change", () => loadVideo(fileInput.files[0]));

const dropTargets = [document.getElementById("file-drop"), document.getElementById("preview-drop")];
const dragDepth = new Map(dropTargets.map(target => [target, 0]));
const isFileDrag = event => Array.from(event.dataTransfer?.types || []).includes("Files");

function resetDragTargets() {
    for (const target of dropTargets) {
        dragDepth.set(target, 0);
        target.classList.remove("drag-active");
    }
}

for (const target of dropTargets) {
    target.addEventListener("dragenter", event => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        dragDepth.set(target, dragDepth.get(target) + 1);
        target.classList.add("drag-active");
    });
    target.addEventListener("dragover", event => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        target.classList.add("drag-active");
    });
    target.addEventListener("dragleave", event => {
        if (!isFileDrag(event)) return;
        const depth = Math.max(0, dragDepth.get(target) - 1);
        dragDepth.set(target, depth);
        if (depth === 0) target.classList.remove("drag-active");
    });
    target.addEventListener("drop", event => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        resetDragTargets();
        const files = event.dataTransfer.files;
        if (files.length !== 1) {
            setStatus("MP4 영상은 한 번에 하나만 첨부해 주세요.", true);
            return;
        }
        loadVideo(files[0]);
    });
}

// 첨부 영역 밖으로 파일을 놓아도 브라우저가 영상 파일로 이동하지 않도록 방지합니다.
window.addEventListener("dragover", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (!dropTargets.some(target => target.contains(event.target))) event.dataTransfer.dropEffect = "none";
});
window.addEventListener("drop", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    resetDragTargets();
});
window.addEventListener("dragend", resetDragTargets);

video.addEventListener("loadedmetadata", () => {
    if (!objectUrl || video.src !== objectUrl || !video.videoWidth || !video.videoHeight) return;
    const width = video.videoWidth;
    const height = video.videoHeight;
    stage.style.setProperty("--video-ratio", String(width / height));
    videoFormat.textContent = `${width} × ${height}`;
    videoDuration.textContent = formatTime(video.duration);
    video.hidden = false;
    placeholder.hidden = true;
    setStatus("영상 로드 완료. 미리보기에서 재생할 수 있습니다.");
    refreshSyncStatus();
    updateAnalyzeButton();
    renderSync();
});

video.addEventListener("durationchange", () => {
    if (objectUrl && video.src === objectUrl) videoDuration.textContent = formatTime(video.duration);
});

video.addEventListener("error", () => {
    if (!objectUrl || video.src !== objectUrl) return;
    releaseVideo();
    selectedFile = null;
    clearSync("영상 로드에 실패했습니다.");
    fileInput.value = "";
    updateAnalyzeButton();
    setStatus("영상을 재생할 수 없습니다. 파일 손상 여부와 브라우저의 코덱 지원 여부를 확인해 주세요.", true);
});

function updateLyricsCount() {
    const value = lyrics.value;
    const lines = value ? value.split("\n").filter(line => line.trim()).length : 0;
    const characters = Array.from(value.replace(/\s/gu, "")).length;
    lyricsCount.textContent = `${lines}줄 · ${characters}글자`;
}

lyrics.addEventListener("input", updateLyricsCount);
updateLyricsCount();


// Submit the selected video and exact lyrics to the local analysis API.
const analyzeButton = document.getElementById("analyze");
const progress = document.getElementById("analysis-progress");
const warningLabel = document.getElementById("warning-label");
let busy = false;
const syncStatus = document.getElementById("sync-status");
const syncCount = document.getElementById("sync-count");
const syncVisible = document.getElementById("sync-visible");
const syncFade = document.getElementById("sync-fade");
const syncClock = document.getElementById("sync-clock");
const syncWarnings = document.getElementById("sync-warnings");
const overlay = document.getElementById("subtitle-overlay");
let sync = null, currentLine = null, glyphs = [], readVersion = 0;

function clearSync(message = "") {
    readVersion++;
    sync = null;
    currentLine = null;
    glyphs = [];
    overlay.replaceChildren();
    overlay.hidden = true;
    warningLabel.hidden = true;
    syncCount.textContent = "";
    syncWarnings.replaceChildren();
    syncStatus.classList.remove("error");
    syncStatus.textContent = message;
}

function parseSync(data) {
    if (typeof data.lyrics_text !== "string" || !Array.isArray(data.chars) || !Number.isFinite(data.duration) || data.duration <= 0) throw Error("분석 JSON 형식이 올바르지 않습니다.");
    const lines = data.lyrics_text.split(/\r\n|\n|\r/).map(text => ({ text: Array.from(text), records: new Map(), start: Infinity }));
    let lastStart = -Infinity, timed = 0;
    const warnings = [];
    for (const r of data.chars) {
        const line = lines[r.line_index];
        if (!line || !Number.isInteger(r.char_index) || line.text[r.char_index] !== r.char || line.records.has(r.char_index)) throw Error("가사 원문과 문자 인덱스가 일치하지 않습니다.");
        if (r.start !== null) {
            if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.start < 0 || r.start < lastStart || r.end < r.start || r.end > data.duration + .05) throw Error("잘못된 문자 시간 정보입니다.");
            lastStart = r.start;
            line.start = Math.min(line.start, r.start);
            timed++;
        }
        if (r.start === null || r.status === "low_score") warnings.push(r);
        line.records.set(r.char_index, r);
    }
    if (!timed) throw Error("재생 가능한 타임스탬프가 없습니다.");
    return { lines: lines.filter(l => Number.isFinite(l.start)), duration: data.duration, timed, total: data.chars.length, warnings, text: data.lyrics_text };
}

function refreshSyncStatus() {
    if (!sync) return;
    const loaded = Number.isFinite(video.duration) && !video.hidden;
    const mismatch = loaded && Math.abs(video.duration - sync.duration) > .15;
    syncStatus.classList.toggle("error", mismatch);
    syncStatus.textContent = mismatch ? "영상과 분석 파일의 길이가 다릅니다. 음원과 영상의 길이를 확인해 주세요." : loaded ? "분석 완료. 영상을 재생해 싱크를 확인하세요." : "분석 결과 로드 완료.";
    for (const b of syncWarnings.querySelectorAll("button")) b.disabled = !loaded || mismatch || b.dataset.seek === "";
}

function updateAnalyzeButton() {
    analyzeButton.disabled = busy || !selectedFile || video.hidden || !Number.isFinite(video.duration) || !lyrics.value.trim();
}

analyzeButton.addEventListener("click", async () => {
    if (busy || !selectedFile || video.hidden || !lyrics.value.trim()) return;
    if (video.duration > 30.05 || selectedFile.size > 250 * 1024 * 1024) {
        syncStatus.classList.add("error");
        syncStatus.textContent = "현재는 30초 이하, 250MB 이하 영상만 분석할 수 있습니다.";
        return;
    }
    clearSync();
    const version = readVersion;
    busy = true;
    fileInput.disabled = true;
    lyrics.disabled = true;
    updateAnalyzeButton();
    progress.hidden = false;
    analyzeButton.textContent = "분석 중…";
    syncStatus.textContent = "로컬 GPU에서 자동 싱크 분석 중입니다.";
    video.pause();
    try {
        const form = new FormData();
        form.append("video", selectedFile);
        form.append("lyrics", lyrics.value);
        const response = await fetch("/api/sync", { method: "POST", body: form });
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw Error(typeof body.detail === "string" ? body.detail : `서버 오류 (${response.status})`);
        }
        const parsed = parseSync(await response.json());
        if (version !== readVersion) return;
        sync = parsed;
        currentLine = null;
        overlay.replaceChildren();
        syncCount.textContent = `${sync.timed}/${sync.total}자 · 확인 ${sync.warnings.length}자`;
        syncWarnings.replaceChildren();
        warningLabel.hidden = !sync.warnings.length;
        for (const r of sync.warnings) {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = `${r.char} · ${r.start === null ? "미정렬" : r.start.toFixed(2) + "초"}`;
            b.dataset.seek = r.start === null ? "" : String(Math.max(0, r.start - .35));
            b.addEventListener("click", () => { video.pause(); video.currentTime = Number(b.dataset.seek); });
            syncWarnings.append(b);
        }
        video.currentTime = 0;
        refreshSyncStatus();
        renderSync();
    } catch (error) {
        if (version !== readVersion) return;
        clearSync();
        syncStatus.classList.add("error");
        syncStatus.textContent = `분석 실패: ${error.message}`;
    } finally {
        busy = false;
        fileInput.disabled = false;
        lyrics.disabled = false;
        progress.hidden = true;
        analyzeButton.textContent = "자동 싱크 분석";
        updateAnalyzeButton();
    }
});
lyrics.addEventListener("input", () => {
    if (sync) clearSync("가사가 수정됐습니다. 변경된 가사로 다시 분석해 주세요.");
    updateAnalyzeButton();
});
updateAnalyzeButton();

function setSubtitleLine(line) {
    currentLine = line;
    overlay.replaceChildren();
    glyphs = [];
    if (!line) return;
    let word = null;
    let previousStart = line.start;
    for (let i = 0; i < line.text.length; i++) {
        const char = line.text[i];
        if (/\s/u.test(char)) { word = null; overlay.append(document.createTextNode(char)); continue; }
        if (!word) { word = document.createElement("span"); word.className = "subtitle-word"; overlay.append(word); }
        const r = line.records.get(i);
        const span = document.createElement("span");
        span.className = "subtitle-char";
        span.textContent = char;
        word.append(span);
        // Untimed punctuation follows the preceding timed glyph; unsupported recorded characters stay hidden.
        if (r && r.start !== null) previousStart = r.start;
        glyphs.push({ span, start: r ? r.start : previousStart });
    }
}

function renderSync() {
    const t = video.currentTime || 0;
    syncClock.textContent = `${t.toFixed(3)}초`;
    if (!sync || video.hidden || !syncVisible.checked || !Number.isFinite(video.duration) || Math.abs(video.duration - sync.duration) > .15) { overlay.hidden = true; return; }
    let line = null;
    for (const candidate of sync.lines) { if (candidate.start > t) break; line = candidate; }
    if (line !== currentLine) setSubtitleLine(line);
    overlay.hidden = !line;
    const fade = syncFade.checked ? .12 : 0;
    for (const g of glyphs) {
        const opacity = g.start === null || t < g.start ? 0 : fade ? Math.min(1, (t - g.start) / fade) : 1;
        g.span.style.opacity = String(opacity);
    }
}
for (const event of ["timeupdate", "seeking", "seeked", "pause", "ended"]) video.addEventListener(event, renderSync);
syncVisible.addEventListener("change", renderSync);
syncFade.addEventListener("change", renderSync);
let animationFrame = 0;
function tick() { renderSync(); if (!video.paused && !video.ended) animationFrame = requestAnimationFrame(tick); }
video.addEventListener("play", () => { cancelAnimationFrame(animationFrame); tick(); });
video.addEventListener("pause", () => cancelAnimationFrame(animationFrame));
new ResizeObserver(() => { overlay.style.setProperty("--subtitle-size", `${Math.max(12, stage.clientWidth * .052)}px`); }).observe(stage);
