"use strict";
// A blank line separates videos; a single newline remains part of the lyric.
function splitBulkLyrics(text) {
    return text.replace(/\r\n?/g, "\n").trim()
        .split(/\n[^\S\n]*\n(?:[^\S\n]*\n)*/u)
        .map(block => block.trim()).filter(Boolean);
}
function bulkLyricsStatus(message, error = false) {
    const status = byId("bulk-lyrics-status");
    status.textContent = message;
    status.classList.toggle("error", error);
}
function assignBulkLyrics(text) {
    const blocks = splitBulkLyrics(text);
    // The visible list is sorted by completion; registration order is stable.
    const ordered = [...jobs].sort((a, b) => a.id - b.id);
    if (ordered.length < 2) {
        bulkLyricsStatus("영상 2개 이상을 먼저 등록하세요.", true);
        return false;
    }
    if (batchRunning || saving || ordered.some(j => ["queued", "analyzing"].includes(j.state) || j.exporting)) {
        bulkLyricsStatus("분석 또는 저장 완료 후 배정하세요.", true);
        return false;
    }
    if (blocks.length !== ordered.length) {
        bulkLyricsStatus(`영상 ${ordered.length}개 / 가사 ${blocks.length}묶음 · 개수가 일치해야 합니다.`, true);
        return false;
    }
    const changes = ordered.map((job, i) => ({job, text: blocks[i]}))
        .filter(item => item.job.text !== item.text);
    if (changes.some(({job}) => job.state === "done")) {
        if (!window.confirm("변경되는 영상의 기존 싱크 결과를 초기화하고 가사를 배정할까요?")) {
            bulkLyricsStatus("배정을 취소했습니다.");
            return false;
        }
    }
    for (const {job, text} of changes) {
        job.text = text;
        job.state = "ready";
        job.result = null;
        job.error = null;
        job.order = null;
        job.saved = false;
    }
    if (activeJob) {
        if (changes.some(({job}) => job === activeJob)) clearSync();
        lyrics.value = activeJob.text;
        updateLyricsCount();
    }
    batchRefresh();
    bulkLyricsStatus(`${blocks.length}개 영상에 가사 배정 완료`);
    return true;
}
if (!isRenderPage) {
    byId("bulk-lyrics-apply").addEventListener("click", () => assignBulkLyrics(lyrics.value));
    lyrics.addEventListener("paste", event => {
        if (jobs.length < 2 || !event.clipboardData) return;
        const text = event.clipboardData.getData("text/plain");
        if (splitBulkLyrics(text).length < 2) return;
        // Do not let the ordinary input listener assign the entire song to one job.
        event.preventDefault();
        assignBulkLyrics(text);
    });
}
