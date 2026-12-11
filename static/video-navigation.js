"use strict";

if (!isRenderPage) {
    const previous = byId("previous-video");
    const next = byId("next-video");

    // Match the ordering in batchRefresh: completed jobs first, then registration order.
    const orderedJobs = () => [...jobs].sort((a, b) =>
        (a.order ?? Infinity) - (b.order ?? Infinity) || a.id - b.id);

    function refreshNavigation() {
        const ordered = orderedJobs();
        const index = ordered.indexOf(activeJob);
        previous.disabled = index <= 0;
        next.disabled = index < 0 || index >= ordered.length - 1;
    }

    function moveVideo(offset) {
        const ordered = orderedJobs();
        const index = ordered.indexOf(activeJob);
        const target = index < 0 ? null : ordered[index + offset];
        if (!target) return;
        // Navigation deliberately starts the target from the beginning.
        target.position = 0;
        selectJob(target);
        refreshNavigation();
        if (activeJob !== target || selectedFile !== target.file) return;
        const source = video.src;
        // Invoke play directly within the click gesture, before metadata finishes loading.
        video.play().catch(error => {
            if (activeJob !== target || video.src !== source || error.name === "AbortError") return;
            setStatus("자동 재생할 수 없습니다. 재생 버튼을 눌러 주세요.", true);
        });
    }

    previous.addEventListener("click", () => moveVideo(-1));
    next.addEventListener("click", () => moveVideo(1));
    // batchRefresh rebuilds the visible queue on selection, completion and removal.
    const observer = new MutationObserver(refreshNavigation);
    observer.observe(byId("job-list"), { childList: true });
    refreshNavigation();
}
