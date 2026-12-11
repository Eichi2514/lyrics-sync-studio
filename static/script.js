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

const syncClock = document.getElementById("sync-clock");
const syncWarnings = document.getElementById("sync-warnings");
const overlay = document.getElementById("subtitle-overlay");
let sync = null, currentLine = null, glyphs = [], readVersion = 0;

function clearSync(message = "") {
    readVersion++;
    sync = null;
    resetEditor();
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
    syncStatus.textContent = mismatch ? "영상과 분석 파일의 길이가 다릅니다. 음원과 영상의 길이를 확인해 주세요." : loaded ? "분석 완료 · 첫 글자 강조 및 자막 자동 분할 적용." : "분석 결과 로드 완료.";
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
        initEditor();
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

// Presentation data is independent of the acoustic alignment records.
const byId = id => document.getElementById(id);
const tabInput = byId("tab-input"), tabStyle = byId("tab-style");
const picker = byId("char-picker");
let editChars = [], pages = [], selection = [], anchor = null;
let pickerNodes = [], pickerLayout = null;
let layoutAutomatic = true;
const AUTO_COLOR = "#e6b422";
const AUTO_SCALE = 1.10;
const measureContext = document.createElement("canvas").getContext("2d");
const defaults = { "base-font":"Malgun Gothic", "base-size":"5.2", "base-color":"#ffffff", "outline-color":"#000000", "outline-width":"3", "base-bottom":"23", "effect-kind":"fade", "effect-duration":"120", "effect-strength":"100", "char-color":AUTO_COLOR, "char-size":"110" };
const styleIds = Object.keys(defaults);
const SETTINGS_KEY = "lyrics-sync-studio:settings:v1";
const toolNames = {"tool-select":"선택 / 이동", "break-line":"줄바꿈", "break-page":"자막 전환", "break-none":"분리 해제", "apply-emphasis":"강조", "clear-emphasis":"강조 해제"};
let activeTool = "tool-select";
function loadStored(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); byId("storage-status").textContent="설정 자동 저장됨"; }
    catch { byId("storage-status").textContent="설정 저장 실패 (브라우저 저장 공간/권한 확인)"; }
}
function saveSettings() {
    const fields = Object.fromEntries(styleIds.map(id => [id,byId(id).value]));
    store(SETTINGS_KEY,{fields, visible:syncVisible.checked, tool:activeTool, volume:video.volume, muted:video.muted});
}
function restoreSettings() {
    const saved=loadStored(SETTINGS_KEY);
    if (!saved) return;
    for (const id of styleIds) {
        const val=saved.fields?.[id];
        if (typeof val!=="string") continue;
        const el=byId(id); el.value=val;
        if (!el.value) el.value=defaults[id];
    }
    if (typeof saved.visible==="boolean") syncVisible.checked=saved.visible;
    if (Object.hasOwn(toolNames,saved.tool)) activeTool=saved.tool;
    if (typeof saved.volume==="number" && saved.volume>=0 && saved.volume<=1) video.volume=saved.volume;
    if (typeof saved.muted==="boolean") video.muted=saved.muted;
}
function projectIdentity() {
    if (!selectedFile || !sync) return null;
    return JSON.stringify([selectedFile.name,selectedFile.size,selectedFile.lastModified,sync.text]);
}
function projectKey(identity) {
    let hash=2166136261;
    for (let i=0;i<identity.length;i++) hash=Math.imul(hash^identity.charCodeAt(i),16777619);
    return `lyrics-sync-studio:edits:v1:${(hash>>>0).toString(16)}`;
}
function saveProjectEdits() {
    const identity=projectIdentity(); if (!identity) return;
    const emphasis=editChars.flatMap((g,i)=>Object.hasOwn(g,"manualEmphasis")?[[i,g.manualEmphasis]]:[]);
    const breaks=layoutAutomatic?null:editChars.map(g=>g.breakBefore);
    store(projectKey(identity),{identity,emphasis,breaks});
}
function restoreProjectEdits() {
    const identity=projectIdentity(); if (!identity) return;
    const saved=loadStored(projectKey(identity)); if(saved?.identity!==identity) return;
    for (const [i,em] of (Array.isArray(saved.emphasis)?saved.emphasis:[])) {
        const g=editChars[i]; if(!g || g.space) continue;
        if(em!==null && (!/^#[0-9a-f]{6}$/i.test(em?.color || "") || !Number.isFinite(em?.scale) || em.scale<.5 || em.scale>2.5)) continue;
        g.manualEmphasis=em; g.emphasis=em;
    }
    if(Array.isArray(saved.breaks) && saved.breaks.length===editChars.length && saved.breaks.every(b=>["","line","page"].includes(b))) {
        layoutAutomatic=false; editChars.forEach((g,i)=>g.breakBefore=saved.breaks[i]);
    } else autoLayout();
}
function fontFamily() {
    const name=byId("base-font").value.trim() || defaults["base-font"];
    const generic=["sans-serif","serif","monospace","system-ui","cursive","fantasy"].includes(name);
    return (generic?name:JSON.stringify(name))+', "Malgun Gothic", sans-serif';
}
async function loadFonts() {
    const button=byId("refresh-fonts"), status=byId("font-status");
    button.disabled=true; status.textContent="조회 중…";
    try {
        const response=await fetch("/api/fonts",{cache:"no-store"});
        if(!response.ok) throw Error("조회 실패");
        const data=await response.json();
        if(!Array.isArray(data.fonts)) throw Error("잘못된 응답");
        const fonts=[...new Set([...data.fonts,"Malgun Gothic","Arial","sans-serif","serif"])];
        byId("font-list").replaceChildren(...fonts.map(font=>{const opt=document.createElement("option");opt.value=font;return opt;}));
        status.textContent=`설치 글꼴 ${data.fonts.length}개`;
    } catch { status.textContent="조회 실패 · 직접 입력 가능"; }
    finally { button.disabled=false; }
}
byId("refresh-fonts").addEventListener("click",loadFonts);
restoreSettings();
loadFonts();
function showTab(edit) {
    byId("input-pane").hidden = edit;
    byId("style-pane").hidden = !edit;
    tabInput.setAttribute("aria-pressed", String(!edit));
    tabStyle.setAttribute("aria-pressed", String(edit));
}
tabInput.addEventListener("click", () => showTab(false));
tabStyle.addEventListener("click", () => showTab(true));
function resetEditor() {
    editChars = []; pages = []; selection = []; anchor = null; layoutAutomatic = true;
    picker.replaceChildren(); pickerNodes = []; pickerLayout = null; tabStyle.disabled = true; showTab(false);
    updateSelection();
}
function initEditor() {
    editChars = []; selection = []; anchor = null; layoutAutomatic = true;
    for (const [lineIndex, line] of sync.lines.entries()) {
        let prior = line.start, first = true;
        for (const [i, char] of line.text.entries()) {
            const space = /\s/u.test(char), r = line.records.get(i);
            if (r && r.start !== null) prior = r.start;
            if (space && first) continue;
            editChars.push({char, space, lineIndex, start: r ? r.start : prior, end: r ? r.end : prior, initialBreak: first ? "page" : "", breakBefore: first ? "page" : "", emphasis:null});
            first = false;
        }
        // Joining two original subtitle groups must preserve a word separator.
        editChars.push({char:" ",space:true,lineIndex,start:prior,initialBreak:"",breakBefore:"",emphasis:null});
    }
    tabStyle.disabled = false;
    applyAutomaticStyle();
    restoreProjectEdits();
    buildPicker(); rebuildPages(); updateSelection();
}
// Only the first letter of each ORIGINAL input line is emphasized.
// Automatically inserted display rows/pages never create extra acrostic initials.
function applyAutomaticStyle() {
    const emphasizedLines = new Set();
    for (const g of editChars) {
        delete g.manualEmphasis;
        g.emphasis = null;
        if (!g.space && /[\p{L}\p{N}]/u.test(g.char) && !emphasizedLines.has(g.lineIndex)) {
            g.emphasis = {color: byId("char-color").value, scale: AUTO_SCALE};
            emphasizedLines.add(g.lineIndex);
        }
    }
    layoutAutomatic = true;
    autoLayout();
}

// Measure the chosen font at a normalized video width, so resizing the browser
// does not change where a subtitle breaks. Use a safety margin for text stroke.
function autoLayout() {
    const fontSize = 1000 * num("base-size",1,15,5.2) / 100;
    const maxWidth = 850;
    const maxRows = 2;
    const maxPageSeconds = 5;
    const pauseSeconds = .8;
    const font = fontFamily();
    function width(g) {
        measureContext.font = `700 ${fontSize * (g.emphasis?.scale || 1)}px ${font}`;
        return measureContext.measureText(g.char).width;
    }
    for (const g of editChars) g.breakBefore = "";
    const groups = new Map();
    for (const g of editChars) {
        if (!groups.has(g.lineIndex)) groups.set(g.lineIndex, []);
        groups.get(g.lineIndex).push(g);
    }
    for (const chars of groups.values()) {
        // Keep words intact, preserving whitespace and all original characters.
        const words = [];
        let word = [], spaces = [];
        for (const g of chars) {
            if (g.space) {
                if (word.length) { words.push(word); word = []; }
                spaces.push(g);
            } else {
                if (!word.length) { word = spaces; spaces = []; }
                word.push(g);
            }
        }
        if (word.length) words.push(word);
        let rowWidth = 0, rowCount = 1, pageStart = null, previousEnd = null;
        let first = true;
        let priorWordText = "";
        const wordText = unit => unit.filter(g => !g.space).map(g => g.char).join("");
        const isEnglish = text => /[a-z]/i.test(text) && !/[^a-z'’.,!?;:\-]/i.test(text);
        for (const [wordIndex, unit] of words.entries()) {
            const letters = unit.filter(g => !g.space);
            if (!letters.length) continue;
            const firstLetter = letters[0];
            const timed = letters.filter(g => Number.isFinite(g.start));
            const start = timed.length ? timed[0].start : null;
            const end = timed.length ? (timed.at(-1).end ?? timed.at(-1).start) : null;
            const wordWidth = letters.reduce((sum,g) => sum + width(g), 0);
            const spacesWidth = unit.filter(g => g.space).reduce((sum,g) => sum + width(g), 0);
            const text = wordText(unit);
            const durationCut = pageStart !== null && start !== null && start-pageStart >= maxPageSeconds && wordIndex < words.length-1;
            // A switch from Korean to a multiword English phrase is a useful
            // boundary; do not cut isolated mixed-language words like Carol이.
            const languageCut = pageStart !== null && start !== null && start-pageStart >= 1.5 && /[가-힣]/u.test(priorWordText) && isEnglish(text) && wordIndex+1 < words.length && isEnglish(wordText(words[wordIndex+1]));
            const pauseCut = pageStart !== null && start !== null && previousEnd !== null && start-previousEnd >= pauseSeconds && previousEnd-pageStart >= 1.5;
            if (first || durationCut || pauseCut || languageCut) {
                firstLetter.breakBefore = "page";
                rowWidth = 0; rowCount = 1; pageStart = start;
            } else if (rowWidth && rowWidth + spacesWidth + wordWidth > maxWidth) {
                firstLetter.breakBefore = rowCount >= maxRows ? "page" : "line";
                if (firstLetter.breakBefore === "page") { rowCount = 1; pageStart = start; }
                else rowCount++;
                rowWidth = 0;
            }
            if (rowWidth) rowWidth += spacesWidth;
            // A single oversized word is the only case where we split within it.
            for (const g of letters) {
                const w = width(g);
                if (rowWidth && rowWidth + w > maxWidth) {
                    g.breakBefore = rowCount >= maxRows ? "page" : "line";
                    if (g.breakBefore === "page") { rowCount = 1; pageStart = g.start; }
                    else rowCount++;
                    rowWidth = 0;
                }
                rowWidth += w;
            }
            if (pageStart === null && start !== null) pageStart = start;
            if (end !== null) previousEnd = end;
            priorWordText = text;
            first = false;
        }
    }
    // Keep the existing subtitle-page boundaries, but balance two display rows.
    // A word boundary is preferred; an oversized word keeps its existing split
    // if no valid whole-word solution exists. Timing and emphasis are untouched.
    let pageChars = [];
    function balancePage() {
        if (!pageChars.some(g => g.breakBefore === "line")) return;
        const chars = pageChars;
        const prefix = [0];
        for (const g of chars) prefix.push(prefix.at(-1) + width(g));
        function trimmedWidth(a, b) {
            while (a < b && chars[a].space) a++;
            while (b > a && chars[b-1].space) b--;
            return prefix[b] - prefix[a];
        }
        let best = null;
        for (let i = 1; i < chars.length; i++) {
            if (chars[i].space || !chars[i-1].space) continue;
            const left = trimmedWidth(0, i), right = trimmedWidth(i, chars.length);
            if (left <= 0 || right <= 0 || left > maxWidth || right > maxWidth) continue;
            const difference = Math.abs(left-right);
            if (!best || difference < best.difference) best = {i, difference};
        }
        if (!best) return;
        for (const g of chars) if (g.breakBefore === "line") g.breakBefore = "";
        chars[best.i].breakBefore = "line";
    }
    for (const g of editChars) {
        if (g.breakBefore === "page") { balancePage(); pageChars = []; }
        pageChars.push(g);
    }
    balancePage();
}
byId("apply-auto-style").addEventListener("click", () => {
    if (!sync) return;
    applyAutomaticStyle(); updateSelection(); rebuildPages(); saveProjectEdits();
});
function buildPicker() {
    pickerNodes = []; pickerLayout = null;
    for (const [i, g] of editChars.entries()) {
        if (g.space) {
            const gap = document.createElement("span"); gap.className="char-space"; pickerNodes.push(gap); continue;
        }
        const btn = document.createElement("button"); btn.type="button"; btn.className="char-chip"; btn.textContent=g.char; btn.dataset.index=i;
        btn.title = g.start === null ? "미정렬" : `${g.start.toFixed(3)}초`;
        btn.addEventListener("click", event => {
            const rangeAllowed = ["tool-select","apply-emphasis","clear-emphasis"].includes(activeTool);
            if (event.shiftKey && anchor !== null && rangeAllowed) selection = editChars.map((_, j) => j).filter(j => j >= Math.min(i,anchor) && j <= Math.max(i,anchor) && !editChars[j].space);
            else { anchor=i; selection=[i]; }
            applyTool(i);
            updateSelection();
            if (g.start !== null) { video.pause(); video.currentTime = Math.min(video.duration, g.start + .02); renderSync(); }
        });
        pickerNodes.push(btn);
    }
    updateSelection();
}
// The picker follows the actual subtitle boundaries, not the input lines or
// the available panel width. Reuse the chips so their click handlers survive.
function reflowPicker() {
    if (pickerNodes.length !== editChars.length) return;
    const layout = editChars.map(g => g.breakBefore === "page" ? "P" : g.breakBefore === "line" ? "L" : "-").join("");
    if (layout === pickerLayout) return;
    pickerLayout = layout;
    const top = picker.scrollTop, left = picker.scrollLeft;
    const focused = picker.contains(document.activeElement) ? document.activeElement : null;
    const fragment = document.createDocumentFragment();
    let row = null;
    function trimRow() {
        while (row?.lastElementChild?.classList.contains("char-space")) row.lastElementChild.remove();
    }
    for (const [i, g] of editChars.entries()) {
        if (!row || g.breakBefore === "line" || g.breakBefore === "page") {
            trimRow();
            row = document.createElement("div"); row.className = "char-picker-row";
            row.dataset.start = g.breakBefore || "line";
            fragment.append(row);
        }
        if (g.space && !row.childElementCount) continue;
        row.append(pickerNodes[i]);
    }
    trimRow();
    picker.replaceChildren(fragment);
    if (focused && picker.contains(focused)) focused.focus({preventScroll:true});
    picker.scrollTop = top; picker.scrollLeft = left;
}
function updateSelection() {
    reflowPicker();
    for (const btn of picker.querySelectorAll("button")) {
        const i=Number(btn.dataset.index), g=editChars[i];
        btn.setAttribute("aria-pressed",String(selection.includes(i)));
        btn.dataset.break=g.breakBefore;
        btn.classList.toggle("emphasized",Boolean(g.emphasis));
        btn.style.color=g.emphasis?.color || "";
    }
    byId("selection-status").textContent = `${toolNames[activeTool]}${selection.length ? " · " + selection.map(i=>editChars[i].char).join("") : ""}`;
    for (const id of Object.keys(toolNames)) byId(id).setAttribute("aria-pressed",String(id===activeTool));
}
function rebuildPages() {
    pages=[];
    let page=null, row=null;
    for (const g of editChars) {
        if (!page || g.breakBefore === "page") { page={rows:[],start:Infinity}; pages.push(page); row=null; }
        if (!row || g.breakBefore === "line") { row=[]; page.rows.push(row); }
        if (g.space && !row.length) continue;
        row.push(g);
        if (!g.space && g.start !== null) page.start=Math.min(page.start,g.start);
    }
    for (const p of pages) {
        for (const r of p.rows) while (r.length && r.at(-1).space) r.pop();
        p.rows=p.rows.filter(r=>r.length);
    }
    pages=pages.filter(p=>Number.isFinite(p.start) && p.rows.length);
    currentLine=null; renderSync();
}
for (const id of Object.keys(toolNames)) byId(id).addEventListener("click", () => {
    activeTool=id; selection=[]; anchor=null; updateSelection(); saveSettings();
});
function num(id,min,max,fallback) { const el=byId(id), v=el.valueAsNumber; return Number.isFinite(v) ? Math.max(min,Math.min(max,v)) : fallback; }
function applyTool(index) {
    if (activeTool==="tool-select") return;
    if (["break-line","break-page","break-none"].includes(activeTool)) {
        if(index===0) return;
        layoutAutomatic=false;
        editChars[index].breakBefore={"break-line":"line","break-page":"page","break-none":""}[activeTool];
    } else {
        for (const i of selection) {
            const em=activeTool==="apply-emphasis"?{color:byId("char-color").value,scale:num("char-size",50,250,110)/100}:null;
            editChars[i].manualEmphasis=em; editChars[i].emphasis=em;
        }
        if(layoutAutomatic) autoLayout();
    }
    rebuildPages(); saveProjectEdits();
}
function updateAutoColor() {
    const seen=new Set();
    for (const g of editChars) {
        if(g.space || !/[\p{L}\p{N}]/u.test(g.char) || seen.has(g.lineIndex)) continue;
        seen.add(g.lineIndex);
        if(!Object.hasOwn(g,"manualEmphasis")) g.emphasis={color:byId("char-color").value,scale:AUTO_SCALE};
    }
}
byId("reset-style").addEventListener("click", () => {
    for (const id of styleIds) byId(id).value=defaults[id];
    activeTool="tool-select"; selection=[]; anchor=null; syncVisible.checked=true;
    applyAutomaticStyle();
    updateSelection(); updateBaseStyle(); rebuildPages(); saveSettings(); saveProjectEdits();
});
function updateBaseStyle() {
    overlay.style.setProperty("--subtitle-size", `${stage.clientWidth * num("base-size",1,15,5.2)/100}px`);
    overlay.style.fontFamily=fontFamily();
    overlay.style.color=byId("base-color").value;
    overlay.style.bottom=`${num("base-bottom",0,90,23)}%`;
    overlay.style.webkitTextStroke=`${stage.clientWidth/1080*num("outline-width",0,15,3)}px ${byId("outline-color").value}`;
    overlay.style.textShadow="none";
    renderSync();
}
for (const id of styleIds) byId(id).addEventListener("input", () => {
    if(id==="char-color") updateAutoColor();
    updateBaseStyle();
    if (sync && (id === "base-font" || id === "base-size" || id === "char-color")) {
        if(layoutAutomatic) autoLayout();
        updateSelection(); rebuildPages();
    }
    saveSettings();
});
function setSubtitleLine(page) {
    currentLine=page; overlay.replaceChildren(); glyphs=[];
    if (!page) return;
    for (const row of page.rows) {
        const rowEl=document.createElement("div"); rowEl.className="subtitle-row"; overlay.append(rowEl);
        let word=null;
        for (const g of row) {
            if (g.space) { word=null; rowEl.append(document.createTextNode(g.char)); continue; }
            if (!word) { word=document.createElement("span"); word.className="subtitle-word"; rowEl.append(word); }
            const span=document.createElement("span"); span.className="subtitle-char"; span.textContent=g.char;
            if(g.emphasis) { span.style.color=g.emphasis.color; span.style.fontSize=`${g.emphasis.scale}em`; }
            word.append(span); glyphs.push({span,start:g.start});
        }
    }
}
function renderSync() {
    const t=video.currentTime || 0;
    syncClock.textContent=`${t.toFixed(3)}초`;
    if (!sync || video.hidden || !syncVisible.checked || !Number.isFinite(video.duration) || Math.abs(video.duration-sync.duration)>.15) { overlay.hidden=true; return; }
    let page=null;
    for (const candidate of pages) { if(candidate.start>t) break; page=candidate; }
    if(page!==currentLine) setSubtitleLine(page);
    overlay.hidden=!page;
    const effect=byId("effect-kind").value, duration=num("effect-duration",0,2000,120)/1000, strength=num("effect-strength",0,200,100)/100;
    for (const g of glyphs) {
        const visible=g.start!==null && t>=g.start;
        const p=visible ? (duration && effect!=="none" ? Math.min(1,(t-g.start)/duration):1):0;
        let opacity=visible?1:0, transform="none", filter="none", clip="none";
        if(visible && p<1) {
            const q=1-p;
            switch(effect) {
                case "fade": opacity=p; break;
                case "pop": opacity=p; transform=`scale(${Math.max(.05,1-.65*q*strength)})`; break;
                case "slide-up": opacity=p; transform=`translateY(${q*.7*strength}em)`; break;
                case "slide-left": opacity=p; transform=`translateX(${-q*.7*strength}em)`; break;
                case "bounce": opacity=Math.min(1,p*4); transform=`translateY(${-Math.abs(Math.sin(p*Math.PI*2))*q*.9*strength}em)`; break;
                case "rotate": opacity=p; transform=`rotate(${-q*65*strength}deg)`; break;
                case "blur": opacity=p; filter=`blur(${q*.35*strength}em)`; break;
                case "zoom-out": opacity=p; transform=`scale(${1+q*.8*strength})`; break;
                case "reveal": clip=`inset(-50% ${q*100}% -50% -50%)`; break;
            }
        }
        g.span.style.opacity=String(opacity); g.span.style.transform=transform; g.span.style.filter=filter; g.span.style.clipPath=clip;
    }
}
for (const event of ["timeupdate","seeking","seeked","pause","ended"]) video.addEventListener(event,renderSync);
syncVisible.addEventListener("change",()=>{renderSync();saveSettings();});
video.addEventListener("volumechange",saveSettings);
updateSelection();
let animationFrame = 0;
function tick() { renderSync(); if (!video.paused && !video.ended) animationFrame = requestAnimationFrame(tick); }
video.addEventListener("play", () => { cancelAnimationFrame(animationFrame); tick(); });
video.addEventListener("pause", () => cancelAnimationFrame(animationFrame));
new ResizeObserver(updateBaseStyle).observe(stage);
