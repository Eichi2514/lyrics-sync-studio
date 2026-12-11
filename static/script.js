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
    if (!file) return;
    if (!/\.mp4$/i.test(file.name)) {
        syncFileInput();
        setStatus("MP4 파일을 선택해 주세요.", true);
        return;
    }
    releaseVideo();
    selectedFile = file;
    syncFileInput();
    objectUrl = URL.createObjectURL(file);
    videoName.textContent = file.name;
    setStatus("영상 정보를 불러오는 중입니다.");
    video.src = objectUrl;
    video.load();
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
});

video.addEventListener("durationchange", () => {
    if (objectUrl && video.src === objectUrl) videoDuration.textContent = formatTime(video.duration);
});

video.addEventListener("error", () => {
    if (!objectUrl || video.src !== objectUrl) return;
    releaseVideo();
    selectedFile = null;
    fileInput.value = "";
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
