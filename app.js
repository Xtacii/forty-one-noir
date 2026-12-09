(function () {
  "use strict";

  const SPEED_OPTIONS = [
    { val: 0.7, label: "0.7x 慢速拆解" },
    { val: 0.8, label: "0.8x 较慢" },
    { val: 0.9, label: "0.9x 微慢跟读" },
    { val: 1.0, label: "1.0x 美剧原速" },
    { val: 1.1, label: "1.1x 微快" },
    { val: 1.2, label: "1.2x 进阶语感" },
    { val: 1.3, label: "1.3x 冲刺" },
  ];

  const LOOP_OPTIONS = [
    { val: "off", short: "顺序连播", label: "顺序连播 (不循环)" },
    { val: "inf", short: "单句无限 ∞", label: "单句无限循环 ∞" },
    { val: "2", short: "每句 2 遍", label: "每句自动精听 2 遍" },
    { val: "3", short: "每句 3 遍", label: "每句自动精听 3 遍" },
    { val: "5", short: "每句 5 遍", label: "每句自动精听 5 遍" },
  ];

  const PAUSE_OPTIONS = [
    { val: "off", short: "不留白", label: "不留白 (同步影子跟读)" },
    { val: "1.0x", short: "1.0x 等句长", label: "1.0x 等句长智能留白" },
    { val: "1.3x", short: "1.3x 宽裕", label: "1.3x 句长宽裕留白" },
    { val: "2s", short: "停 2 秒", label: "固定停顿 2 秒" },
    { val: "3s", short: "停 3 秒", label: "固定停顿 3 秒" },
    { val: "5s", short: "停 5 秒", label: "固定停顿 5 秒" },
  ];

  const LEGACY_IELTS_KEY = "ielts_shadowing_state_v1";
  const STORAGE_KEY = "lizzie_borden_shadowing_v1";

  const state = {
    data: window.SHADOW_DATA || window.IELTS_DATA || { tests: [] },
    currentTestId: null,
    currentSectionId: null,
    currentSection: null,
    activeIdx: 0,
    repeatCount: 1,
    maskMode: "bilingual", // 'blind' | 'en' | 'bilingual'
    peekedSet: new Set(),
    speed: 1.0,
    loopMode: "off",
    pauseMode: "off",
    skipMeta: true,
    autoScroll: true,
    userScrolledAway: false,
    theme: "dark",
    sidebarTab: "courses",
    searchQuery: "",
    favorites: {},
    progress: {},
    expandedTests: new Set(),
    // Pause timer state
    inShadowPause: false,
    pauseTotalMs: 0,
    pauseRemainMs: 0,
    pauseLastTick: 0,
    pauseCallback: null,
    pauseRafId: null,
    // Playback watcher
    rafId: null,
    handledEndForIdx: -1,
    isSeekingSlider: false,
    programmaticScrollTs: 0,
    serverOnline: false,
    deferredPwaPrompt: null,
    // Local microphone recorder state
    isRecording: false,
    mediaRecorder: null,
    recordStream: null,
    recordChunks: [],
    recordedBlobUrl: null,
    recordedForIdx: -1,
    comparingPlayback: false,
  };

  const audio = document.getElementById("audioPlayer");
  const recAudio = document.getElementById("recordPlayer");
  const streamEl = document.getElementById("sentenceStream");
  const sliderEl = document.getElementById("seekSlider");

  function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) return "00:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function makeUid(sectionId, idx) {
    return `${sectionId}#${idx}`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function applyPitchPreservation() {
    if (!audio) return;
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
    audio.playbackRate = state.speed;
  }

  function loadLocalState() {
    try {
      // Purge any legacy IELTS cache completely
      localStorage.removeItem(LEGACY_IELTS_KEY);
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.favorites) state.favorites = saved.favorites;
        if (saved.progress) state.progress = saved.progress;
        if (saved.settings) {
          const st = saved.settings;
          if (st.maskMode) state.maskMode = st.maskMode;
          if (st.speed) state.speed = Number(st.speed) || 1.0;
          if (st.loopMode) state.loopMode = st.loopMode;
          if (st.pauseMode) state.pauseMode = st.pauseMode;
          if (typeof st.skipMeta === "boolean") state.skipMeta = st.skipMeta;
          if (st.theme) state.theme = st.theme;
          if (st.lastSectionId) state.currentSectionId = st.lastSectionId;
        }
      }
    } catch (e) {
      console.warn("Failed to load local state", e);
    }
  }

  function persistState() {
    const payload = {
      favorites: state.favorites,
      progress: state.progress,
      settings: {
        maskMode: state.maskMode,
        speed: state.speed,
        loopMode: state.loopMode,
        pauseMode: state.pauseMode,
        skipMeta: state.skipMeta,
        theme: state.theme,
        lastSectionId: state.currentSectionId,
      },
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {}

    if (location.protocol.startsWith("http") && !state.data.offlineSingleFile && (location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.hostname.startsWith("192.168.") || location.hostname.startsWith("10."))) {
      fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).catch(() => {});
    }
  }

  async function syncServerState() {
    const isLocalHost = location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.hostname.startsWith("192.168.") || location.hostname.startsWith("10.");
    if (!location.protocol.startsWith("http") || !isLocalHost || state.data.offlineSingleFile) return;
    try {
      const resp = await fetch("/api/state");
      if (!resp.ok) return;
      state.serverOnline = true;
      const remote = await resp.json();
      if (remote.favorites && Object.keys(remote.favorites).length > 0) {
        // Only merge favorites that belong to ep* sections (ignore any stale IDs)
        const validFavs = {};
        for (const [k, v] of Object.entries(remote.favorites)) {
          if (k.startsWith("ep")) validFavs[k] = v;
        }
        state.favorites = Object.assign({}, validFavs, state.favorites);
      }
      if (remote.progress) {
        const validProg = {};
        for (const [k, v] of Object.entries(remote.progress)) {
          if (k.startsWith("ep")) validProg[k] = v;
        }
        state.progress = Object.assign({}, validProg, state.progress);
      }
      updateFavBadge();
      renderCourseSidebar();
    } catch (e) {}
  }

  function findSectionById(sectionId) {
    for (const t of state.data.tests || []) {
      for (const s of t.sections || []) {
        if (s.id === sectionId) return { test: t, section: s };
      }
    }
    return null;
  }

  function findNextSection(sectionId) {
    const all = [];
    for (const t of state.data.tests || []) {
      for (const s of t.sections || []) {
        all.push({ test: t, section: s });
      }
    }
    const idx = all.findIndex((x) => x.section.id === sectionId);
    return idx >= 0 && idx + 1 < all.length ? all[idx + 1] : null;
  }

  function init() {
    loadLocalState();
    applyTheme(state.theme);
    buildRhythmOptionGrids();

    const tests = state.data.tests || [];
    if (tests.length === 0) {
      streamEl.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-secondary)">暂无剧集台词数据...</div>`;
      return;
    }

    let target = state.currentSectionId ? findSectionById(state.currentSectionId) : null;
    if (!target) {
      target = { test: tests[0], section: tests[0].sections[0] };
    }
    state.expandedTests.add(target.test.id);

    updateMaskUI();
    updateRhythmPillsUI();
    updateSkipMetaUI();
    updateFavBadge();
    renderCourseSidebar();
    selectSection(target.section.id, false);

    bindEvents();
    registerPwaServiceWorker();
    syncServerState();
  }

  function registerPwaServiceWorker() {
    if ("serviceWorker" in navigator && location.protocol.startsWith("http") && !state.data.offlineSingleFile) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredPwaPrompt = e;
      const box = document.getElementById("pwaInstallBox");
      if (box) box.classList.remove("hidden");
    });
  }

  async function installPwaNow() {
    if (!state.deferredPwaPrompt) return;
    state.deferredPwaPrompt.prompt();
    try {
      await state.deferredPwaPrompt.userChoice;
    } catch (e) {}
    state.deferredPwaPrompt = null;
    const box = document.getElementById("pwaInstallBox");
    if (box) box.classList.add("hidden");
  }

  function bindEvents() {
    audio.addEventListener("loadedmetadata", () => {
      applyPitchPreservation();
      document.getElementById("timeTotal").textContent = formatTime(audio.duration);
      sliderEl.max = audio.duration || 100;
    });

    audio.addEventListener("play", () => {
      applyPitchPreservation();
      setPlayIcon(true);
      startPlaybackLoop();
    });

    audio.addEventListener("pause", () => {
      if (!state.inShadowPause) {
        setPlayIcon(false);
      }
    });

    audio.addEventListener("ended", () => {
      setPlayIcon(false);
      stopPlaybackLoop();
    });

    sliderEl.addEventListener("input", () => {
      state.isSeekingSlider = true;
      document.getElementById("timeCurrent").textContent = formatTime(Number(sliderEl.value));
    });

    sliderEl.addEventListener("change", () => {
      cancelShadowPause();
      const t = Number(sliderEl.value);
      audio.currentTime = t;
      state.isSeekingSlider = false;
      const idx = findSentenceAtTime(t);
      if (idx !== -1) {
        setActiveSentence(idx, true);
      }
    });

    streamEl.addEventListener("scroll", () => {
      if (Date.now() - state.programmaticScrollTs < 650) return;
      if (!state.autoScroll) return;
      state.userScrolledAway = true;
      document.getElementById("btnFollowNow").classList.remove("hidden");
    });

    // PC Keyboard Shortcuts
    window.addEventListener("keydown", (e) => {
      if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.code === "ArrowLeft" || e.key === "a" || e.key === "A") {
        e.preventDefault();
        prevSentence();
      } else if (e.code === "ArrowRight" || e.key === "d" || e.key === "D") {
        e.preventDefault();
        nextSentence();
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        replayCurrentSentence();
      } else if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        cycleLoopQuick();
      } else if (e.key === "v" || e.key === "V") {
        e.preventDefault();
        peekActiveSentence();
      } else if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        toggleVoiceRecord();
      } else if (e.key === "1") {
        setMaskMode("blind");
      } else if (e.key === "2") {
        setMaskMode("en");
      } else if (e.key === "3") {
        setMaskMode("bilingual");
      } else if (e.key === "[") {
        stepSpeed(-1);
      } else if (e.key === "]") {
        stepSpeed(1);
      }
    });

    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.setActionHandler("play", () => togglePlay());
        navigator.mediaSession.setActionHandler("pause", () => togglePlay());
        navigator.mediaSession.setActionHandler("previoustrack", () => prevSentence());
        navigator.mediaSession.setActionHandler("nexttrack", () => nextSentence());
      } catch (e) {}
    }
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator) || !state.currentSection) return;
    try {
      const found = findSectionById(state.currentSectionId);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${found ? found.test.title : ""} · ${state.currentSection.topicZh || state.currentSection.shortTitle}`,
        artist: "怪物：丽兹·波顿的故事 · 影子跟读",
      });
    } catch (e) {}
  }

  function selectSection(sectionId, autoPlay = false, jumpIdx = null) {
    const found = findSectionById(sectionId);
    if (!found) return;
    cancelShadowPause();
    stopVoiceRecordingIfActive();
    audio.pause();

    state.currentTestId = found.test.id;
    state.currentSectionId = found.section.id;
    state.currentSection = found.section;
    state.expandedTests.add(found.test.id);
    state.peekedSet.clear();
    updateResetPeekBtn();

    const savedIdx = jumpIdx !== null ? jumpIdx : (state.progress[sectionId] || 0);
    const sentences = found.section.sentences || [];
    let startIdx = Math.min(Math.max(0, savedIdx), Math.max(0, sentences.length - 1));
    if (jumpIdx === null && savedIdx === 0 && state.skipMeta) {
      const firstReal = findNextPlayableIndex(0);
      if (firstReal !== -1) startIdx = firstReal;
    }

    state.activeIdx = startIdx;
    state.repeatCount = 1;
    state.handledEndForIdx = -1;
    state.userScrolledAway = false;
    document.getElementById("btnFollowNow").classList.add("hidden");

    // Set header
    document.getElementById("headerTestBadge").textContent = `${found.test.title} · ${found.section.shortTitle}`;
    const topicDisplay = found.section.topicZh
      ? `${found.section.topicZh} · ${found.section.topicEn}`
      : found.section.topicEn;
    document.getElementById("headerTopicTitle").textContent = topicDisplay;

    const rawAudio = found.section.audioDataUrl || found.section.audio;
    audio.src =
      !found.section.audioDataUrl && window.CLOUD_AUDIO_BASE && !/^(https?:|data:|blob:)/i.test(rawAudio)
        ? window.CLOUD_AUDIO_BASE + rawAudio
        : rawAudio;
    audio.load();
    applyPitchPreservation();

    renderCourseSidebar();
    renderSentences();
    updateSentenceCounter();
    updateMediaSession();
    persistState();
    closeSidebar();

    const setInitialTime = () => {
      if (sentences[startIdx]) {
        audio.currentTime = Math.max(0, sentences[startIdx].start);
        document.getElementById("timeCurrent").textContent = formatTime(audio.currentTime);
        sliderEl.value = audio.currentTime;
      }
      scrollToActive(true);
      if (autoPlay) {
        audio.play().catch(() => {});
      }
    };

    if (audio.readyState >= 1) {
      setInitialTime();
    } else {
      audio.addEventListener("loadedmetadata", setInitialTime, { once: true });
    }
  }

  function renderCourseSidebar() {
    const container = document.getElementById("courseListContainer");
    const tests = state.data.tests || [];
    let html = "";
    for (const t of tests) {
      const expanded = state.expandedTests.has(t.id);
      html += `<div class="test-group">
        <div class="test-group-header" onclick="App.toggleTestGroup('${t.id}')">
          <div style="min-width:0;padding-right:6px">
            <div>🎬 ${escapeHtml(t.title)}</div>
            ${t.subtitle ? `<div class="ep-header-sub">${escapeHtml(t.subtitle)}</div>` : ""}
          </div>
          <span style="color:var(--text-muted);font-size:12px;flex-shrink:0">${expanded ? "▾" : "▸"}</span>
        </div>
        <div class="test-sections ${expanded ? "" : "hidden"}">`;
      for (const s of t.sections) {
        const isActive = s.id === state.currentSectionId;
        const totalSents = (s.sentences || []).length;
        const doneIdx = state.progress[s.id] || 0;
        const pct = totalSents > 0 && doneIdx > 0 ? Math.min(100, Math.round(((doneIdx + 1) / totalSents) * 100)) : 0;
        const topic = s.topicZh || s.topicEn || s.shortTitle;
        html += `<div class="section-item ${isActive ? "active" : ""}" onclick="App.selectSection('${s.id}', false)">
          <div class="sec-left">
            <div class="sec-part-tag">${escapeHtml(s.shortTitle)}</div>
            <div class="sec-topic">${escapeHtml(topic)}</div>
          </div>
          <div class="sec-meta">
            <div>${formatTime(s.duration)}</div>
            <div style="color:${pct > 0 ? "var(--emerald)" : "var(--text-muted)"}">${pct > 0 ? pct + "%" : totalSents + "句"}</div>
          </div>
        </div>`;
      }
      html += `</div></div>`;
    }
    container.innerHTML = html;
    renderFavList();
  }

  function renderFavList() {
    const container = document.getElementById("favListContainer");
    const items = Object.entries(state.favorites);
    if (items.length === 0) {
      container.innerHTML = `<div style="padding:28px 14px;text-align:center;color:var(--text-muted);font-size:13px;line-height:1.6">
        还没有收藏台词。<br>跟读遇到地道表达、精彩对白或连读弱读卡壳时，点句子右上角的 <strong>☆</strong> 即可收藏进这里反复打磨！
      </div>`;
      return;
    }
    let html = `<div style="display:flex;flex-direction:column;gap:8px">`;
    for (const [uid, fav] of items.reverse()) {
      html += `<div class="sentence-card" style="padding:10px 12px" onclick="App.jumpToFav('${fav.sectionId}', ${fav.idx})">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
          <span class="test-pill">${escapeHtml(fav.label)}</span>
          <button class="card-act-btn starred" onclick="event.stopPropagation();App.toggleFav('${fav.sectionId}', ${fav.idx})" title="取消收藏">★</button>
        </div>
        <div style="font-size:13.5px;font-weight:600;line-height:1.45">${escapeHtml(fav.en)}</div>
        ${fav.zh ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${escapeHtml(fav.zh)}</div>` : ""}
      </div>`;
    }
    html += `</div>`;
    container.innerHTML = html;
  }

  // Full-series Dialogue Search
  function onSearchInput(val) {
    const q = String(val || "").trim();
    state.searchQuery = q;
    const searchEl = document.getElementById("searchListContainer");
    const coursesEl = document.getElementById("courseListContainer");
    const favsEl = document.getElementById("favListContainer");

    if (!q) {
      searchEl.classList.add("hidden");
      switchSidebarTab(state.sidebarTab);
      return;
    }

    coursesEl.classList.add("hidden");
    favsEl.classList.add("hidden");
    searchEl.classList.remove("hidden");

    const qLow = q.toLowerCase();
    const matches = [];
    for (const t of state.data.tests || []) {
      for (const s of t.sections || []) {
        const sents = s.sentences || [];
        for (let i = 0; i < sents.length; i++) {
          const item = sents[i];
          if (
            (item.en && item.en.toLowerCase().includes(qLow)) ||
            (item.zh && item.zh.toLowerCase().includes(qLow))
          ) {
            matches.push({ test: t, section: s, idx: i, sent: item });
            if (matches.length >= 60) break;
          }
        }
        if (matches.length >= 60) break;
      }
      if (matches.length >= 60) break;
    }

    if (matches.length === 0) {
      searchEl.innerHTML = `<div style="padding:24px 12px;text-align:center;color:var(--text-muted);font-size:13px">未找到包含「${escapeHtml(q)}」的台词</div>`;
      return;
    }

    const hl = (txt) => {
      const safe = escapeHtml(txt);
      const safeQ = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return safe.replace(new RegExp(`(${safeQ})`, "gi"), `<span class="search-hl">$1</span>`);
    };

    let html = `<div style="font-size:11.5px;color:var(--text-muted);margin-bottom:8px">找到 ${matches.length}${matches.length >= 60 ? "+" : ""} 句匹配台词（点击即跳播）：</div>`;
    html += `<div style="display:flex;flex-direction:column;gap:8px">`;
    for (const m of matches) {
      const label = `EP${String(m.test.num).padStart(2, "0")} · 第${m.section.part}幕 ${m.sent.epTime ? "(" + m.sent.epTime + ")" : ""}`;
      html += `<div class="sentence-card" style="padding:10px 12px" onclick="App.jumpToFav('${m.section.id}', ${m.idx})">
        <div style="margin-bottom:4px"><span class="test-pill">${escapeHtml(label)}</span></div>
        <div style="font-size:13.5px;font-weight:600;line-height:1.45">${hl(m.sent.en)}</div>
        ${m.sent.zh ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${hl(m.sent.zh)}</div>` : ""}
      </div>`;
    }
    html += `</div>`;
    searchEl.innerHTML = html;
  }

  function renderSentences() {
    if (!state.currentSection) return;
    const sentences = state.currentSection.sentences || [];
    let html = `<div class="sentence-list-inner">`;
    for (let i = 0; i < sentences.length; i++) {
      html += buildSentenceCardInner(i, sentences[i]);
    }
    const nxt = findNextSection(state.currentSectionId);
    if (nxt) {
      html += `<div class="next-scene-card" onclick="App.selectSection('${nxt.section.id}', true, 0)">
        <div>
          <div style="font-size:12px;color:var(--accent);font-weight:700">⏭ 本幕结束 · 继续下一幕</div>
          <div style="font-size:14px;font-weight:700;margin-top:2px">${escapeHtml(nxt.test.title)} · ${escapeHtml(nxt.section.shortTitle)} — ${escapeHtml(nxt.section.topicZh || nxt.section.topicEn)}</div>
        </div>
        <span style="font-size:18px;color:var(--accent)">▶</span>
      </div>`;
    }
    html += `</div>`;
    streamEl.innerHTML = html;
  }

  function buildSentenceCardInner(i, s) {
    const isActive = i === state.activeIdx;
    const uid = makeUid(state.currentSectionId, i);
    const isPeeked = state.peekedSet.has(uid);
    const isStarred = Boolean(state.favorites[uid]);
    const isSingleLoopOnActive = isActive && state.loopMode === "inf";

    let bodyHtml = "";
    if (state.maskMode === "blind" && !isPeeked) {
      bodyHtml = `<div class="masked-box" onclick="event.stopPropagation();App.togglePeek(${i})">
        <span>🙈 盲听遮罩中 · 先听原声模仿语调</span>
        <span style="color:var(--accent);font-weight:700">👁 点此偷看</span>
      </div>`;
    } else if (state.maskMode === "en" && !isPeeked) {
      bodyHtml = `<div class="en-line">${escapeHtml(s.en)}</div>
        ${s.zh ? `<div class="peek-chip" onclick="event.stopPropagation();App.togglePeek(${i})">译 · 点按查看中文台词</div>` : ""}`;
    } else {
      const rehideHint = isPeeked && state.maskMode !== "bilingual"
        ? `<span class="peek-chip" style="margin-left:8px" onclick="event.stopPropagation();App.togglePeek(${i})">🙈 收起偷看</span>`
        : "";
      bodyHtml = `<div class="en-line">${escapeHtml(s.en)}${rehideHint}</div>
        ${s.zh ? `<div class="zh-line">${escapeHtml(s.zh)}</div>` : ""}`;
    }

    const repeatBadge =
      isActive && (state.loopMode === "inf" || Number(state.loopMode) > 1)
        ? `<span class="loop-count-badge">🔁 第 ${state.repeatCount}${state.loopMode === "inf" ? "" : "/" + state.loopMode} 遍</span>`
        : "";

    const metaLabel = s.metaTag || (s.isMeta ? "插曲/环境音" : "");

    return `<div id="sent-card-${i}" class="sentence-card ${isActive ? "active" : ""} ${s.isMeta ? "is-meta" : ""}" onclick="App.playSentence(${i})">
      <div class="card-top-row">
        <div class="card-badges">
          <span class="idx-badge">#${i + 1}</span>
          <span class="time-badge">${formatTime(s.start)}</span>
          ${s.epTime ? `<span class="ep-time-badge" title="对应正片视频时间轴">🎬 正片 ${escapeHtml(s.epTime)}</span>` : ""}
          ${metaLabel ? `<span class="meta-badge">${escapeHtml(metaLabel)}</span>` : ""}
          ${repeatBadge}
        </div>
        <div class="card-actions" onclick="event.stopPropagation()">
          <button class="card-act-btn ${isSingleLoopOnActive ? "looping" : ""}" onclick="App.loopThisSentence(${i})" title="单句无限循环本句">🔁</button>
          <button class="card-act-btn ${isStarred ? "starred" : ""}" onclick="App.toggleFav('${state.currentSectionId}', ${i})" title="收藏精彩/难句">${isStarred ? "★" : "☆"}</button>
        </div>
      </div>
      ${bodyHtml}
    </div>`;
  }

  function refreshSingleCard(i) {
    if (!state.currentSection) return;
    const s = state.currentSection.sentences[i];
    const el = document.getElementById(`sent-card-${i}`);
    if (!s || !el) return;
    const temp = document.createElement("div");
    temp.innerHTML = buildSentenceCardInner(i, s);
    el.replaceWith(temp.firstElementChild);
  }

  function setActiveSentence(idx, scroll = true) {
    if (!state.currentSection) return;
    const sentences = state.currentSection.sentences || [];
    if (idx < 0 || idx >= sentences.length) return;
    const prevIdx = state.activeIdx;
    state.activeIdx = idx;
    state.repeatCount = 1;
    state.handledEndForIdx = -1;

    state.progress[state.currentSectionId] = idx;
    updateSentenceCounter();

    if (prevIdx !== idx) refreshSingleCard(prevIdx);
    refreshSingleCard(idx);

    if (scroll && state.autoScroll && !state.userScrolledAway) {
      scrollToActive(false);
    }
    persistState();
  }

  function scrollToActive(force = false) {
    if (force) {
      state.userScrolledAway = false;
      document.getElementById("btnFollowNow").classList.add("hidden");
    }
    const el = document.getElementById(`sent-card-${state.activeIdx}`);
    if (!el) return;
    state.programmaticScrollTs = Date.now();
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function updateSentenceCounter() {
    const total = state.currentSection ? state.currentSection.sentences.length : 0;
    document.getElementById("sentenceCounter").textContent = `第 ${total ? state.activeIdx + 1 : 0} / ${total} 句`;
  }

  function playSentence(idx, onEndOnce = null) {
    if (!state.currentSection) return;
    const s = state.currentSection.sentences[idx];
    if (!s) return;
    state.comparingPlayback = Boolean(onEndOnce);
    state.compareCallback = onEndOnce;
    cancelShadowPause();
    setActiveSentence(idx, true);
    audio.currentTime = Math.max(0, s.start);
    applyPitchPreservation();
    audio.play().catch((err) => console.warn("Play interrupted:", err));
  }

  function loopThisSentence(idx) {
    if (state.activeIdx === idx && state.loopMode === "inf") {
      state.loopMode = "off";
      updateRhythmPillsUI();
      refreshSingleCard(idx);
      persistState();
    } else {
      state.loopMode = "inf";
      updateRhythmPillsUI();
      playSentence(idx);
      persistState();
    }
  }

  function replayCurrentSentence() {
    playSentence(state.activeIdx);
  }

  function findNextPlayableIndex(fromIdx) {
    if (!state.currentSection) return -1;
    const sentences = state.currentSection.sentences || [];
    for (let i = fromIdx; i < sentences.length; i++) {
      if (state.skipMeta && sentences[i].isMeta) continue;
      return i;
    }
    return -1;
  }

  function findPrevPlayableIndex(fromIdx) {
    if (!state.currentSection) return -1;
    const sentences = state.currentSection.sentences || [];
    for (let i = fromIdx; i >= 0; i--) {
      if (state.skipMeta && sentences[i].isMeta) continue;
      return i;
    }
    return fromIdx >= 0 ? fromIdx : 0;
  }

  function prevSentence() {
    const prev = findPrevPlayableIndex(state.activeIdx - 1);
    if (prev !== -1) playSentence(prev);
  }

  function nextSentence() {
    const nxt = findNextPlayableIndex(state.activeIdx + 1);
    if (nxt !== -1) {
      playSentence(nxt);
    } else if (state.currentSection && state.activeIdx + 1 < state.currentSection.sentences.length) {
      playSentence(state.activeIdx + 1);
    } else {
      const nextSec = findNextSection(state.currentSectionId);
      if (nextSec) selectSection(nextSec.section.id, true, 0);
    }
  }

  function togglePlay() {
    if (state.inShadowPause) {
      skipPauseNow();
      return;
    }
    if (audio.paused) {
      applyPitchPreservation();
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  }

  function setPlayIcon(playing) {
    document.getElementById("iconPlay").classList.toggle("hidden", playing);
    document.getElementById("iconPause").classList.toggle("hidden", !playing);
  }

  function computePauseDurationMs(sentence) {
    if (state.pauseMode === "off") return 0;
    const rawDur = Math.max(1.2, (sentence.end - sentence.start) / state.speed);
    if (state.pauseMode === "2s") return 2000;
    if (state.pauseMode === "3s") return 3000;
    if (state.pauseMode === "5s") return 5000;
    if (state.pauseMode === "1.0x") return Math.min(14000, Math.max(1800, Math.round(rawDur * 1000)));
    if (state.pauseMode === "1.3x") return Math.min(18000, Math.max(2200, Math.round(rawDur * 1300)));
    return 0;
  }

  function startShadowPause(durationMs, onComplete) {
    cancelShadowPause();
    audio.pause();
    state.inShadowPause = true;
    state.pauseTotalMs = durationMs;
    state.pauseRemainMs = durationMs;
    state.pauseLastTick = performance.now();
    state.pauseCallback = onComplete;
    setPlayIcon(true);

    const banner = document.getElementById("pauseBanner");
    const statusTxt = document.getElementById("pauseStatusText");
    const bar = document.getElementById("pauseProgressBar");
    banner.classList.remove("hidden");

    function tick(now) {
      if (!state.inShadowPause) return;
      const dt = now - state.pauseLastTick;
      state.pauseLastTick = now;
      state.pauseRemainMs = Math.max(0, state.pauseRemainMs - dt);

      const secLeft = (state.pauseRemainMs / 1000).toFixed(1);
      statusTxt.textContent = `🎙️ 开口模仿跟读 · 剩余 ${secLeft}s`;
      const pct = state.pauseTotalMs > 0 ? (state.pauseRemainMs / state.pauseTotalMs) * 100 : 0;
      bar.style.width = `${pct}%`;

      if (state.pauseRemainMs <= 0) {
        const cb = state.pauseCallback;
        cancelShadowPause();
        if (cb) cb();
        return;
      }
      state.pauseRafId = requestAnimationFrame(tick);
    }
    state.pauseRafId = requestAnimationFrame(tick);
  }

  function extendPause(extraSec) {
    if (!state.inShadowPause) return;
    state.pauseRemainMs += extraSec * 1000;
    state.pauseTotalMs += extraSec * 1000;
  }

  function skipPauseNow() {
    if (!state.inShadowPause) return;
    const cb = state.pauseCallback;
    cancelShadowPause();
    if (cb) cb();
  }

  function cancelShadowPause() {
    if (state.pauseRafId) cancelAnimationFrame(state.pauseRafId);
    state.pauseRafId = null;
    state.inShadowPause = false;
    state.pauseCallback = null;
    document.getElementById("pauseBanner").classList.add("hidden");
  }

  function findSentenceAtTime(t) {
    if (!state.currentSection) return -1;
    const sents = state.currentSection.sentences || [];
    for (let i = 0; i < sents.length; i++) {
      if (t >= sents[i].start - 0.12 && t <= sents[i].end + 0.15) {
        return i;
      }
    }
    for (let i = sents.length - 1; i >= 0; i--) {
      if (t >= sents[i].start) return i;
    }
    return 0;
  }

  function startPlaybackLoop() {
    stopPlaybackLoop();
    function checkFrame() {
      if (!audio.paused && state.currentSection) {
        const t = audio.currentTime;
        if (!state.isSeekingSlider) {
          sliderEl.value = t;
          document.getElementById("timeCurrent").textContent = formatTime(t);
        }

        const sents = state.currentSection.sentences || [];
        const cur = sents[state.activeIdx];
        if (cur) {
          if (t >= cur.end - 0.02 && state.handledEndForIdx !== state.activeIdx) {
            if (state.comparingPlayback) {
              state.handledEndForIdx = state.activeIdx;
              state.comparingPlayback = false;
              const cb = state.compareCallback;
              state.compareCallback = null;
              audio.pause();
              setPlayIcon(false);
              if (cb) cb();
              return;
            }

            const needMoreRepeats =
              state.loopMode === "inf" ||
              (Number(state.loopMode) > 1 && state.repeatCount < Number(state.loopMode));

            if (needMoreRepeats) {
              state.handledEndForIdx = state.activeIdx;
              const pauseMs = computePauseDurationMs(cur) || 350;
              startShadowPause(pauseMs, () => {
                state.repeatCount += 1;
                state.handledEndForIdx = -1;
                refreshSingleCard(state.activeIdx);
                audio.currentTime = Math.max(0, cur.start);
                audio.play().catch(() => {});
              });
              return;
            }

            const nextIdx = findNextPlayableIndex(state.activeIdx + 1);
            const pauseMs = computePauseDurationMs(cur);

            if (pauseMs > 0) {
              state.handledEndForIdx = state.activeIdx;
              startShadowPause(pauseMs, () => {
                if (nextIdx !== -1) {
                  playSentence(nextIdx);
                } else {
                  const nextSec = findNextSection(state.currentSectionId);
                  if (nextSec) {
                    selectSection(nextSec.section.id, true, 0);
                  } else {
                    audio.pause();
                    setPlayIcon(false);
                  }
                }
              });
              return;
            }

            // Continuous mode: jump over skipped songs/interjections or silent dramatic camera shots (> 2.0s)
            if (nextIdx !== -1) {
              const nextSent = sents[nextIdx];
              const gap = nextSent.start - cur.end;
              if (nextIdx !== state.activeIdx + 1 || (state.skipMeta && gap > 2.0)) {
                state.handledEndForIdx = state.activeIdx;
                setActiveSentence(nextIdx, true);
                audio.currentTime = Math.max(0, nextSent.start);
              } else if (t >= nextSent.start) {
                setActiveSentence(nextIdx, true);
              }
            } else {
              // End of playable dialogue in this scene -> auto-advance to next scene!
              state.handledEndForIdx = state.activeIdx;
              const nextSec = findNextSection(state.currentSectionId);
              if (nextSec) {
                selectSection(nextSec.section.id, true, 0);
              } else {
                audio.pause();
                setPlayIcon(false);
              }
              return;
            }
          } else {
            const nextPlain = sents[state.activeIdx + 1];
            if (nextPlain && (!state.skipMeta || !nextPlain.isMeta) && t >= nextPlain.start && state.loopMode === "off" && state.pauseMode === "off" && !state.comparingPlayback) {
              setActiveSentence(state.activeIdx + 1, true);
            }
          }
        }
        state.rafId = requestAnimationFrame(checkFrame);
      }
    }
    state.rafId = requestAnimationFrame(checkFrame);
  }

  function stopPlaybackLoop() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }

  // Local Microphone Recording & Side-by-Side Comparison
  async function toggleVoiceRecord() {
    if (state.isRecording) {
      stopVoiceRecordingIfActive();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("当前浏览器环境不支持麦克风录音（需 localhost 或 HTTPS 环境）。");
      return;
    }
    try {
      cancelShadowPause();
      audio.pause();
      recAudio.pause();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.recordStream = stream;
      state.recordChunks = [];
      const mr = new MediaRecorder(stream);
      state.mediaRecorder = mr;
      state.recordedForIdx = state.activeIdx;

      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) state.recordChunks.push(ev.data);
      };

      mr.onstop = () => {
        if (state.recordStream) {
          state.recordStream.getTracks().forEach((tr) => tr.stop());
          state.recordStream = null;
        }
        state.isRecording = false;
        document.getElementById("btnRecord").classList.remove("recording");
        document.getElementById("lblRecordHint").textContent = "录音自测";

        if (state.recordChunks.length > 0) {
          if (state.recordedBlobUrl) URL.revokeObjectURL(state.recordedBlobUrl);
          const blob = new Blob(state.recordChunks, { type: mr.mimeType || "audio/webm" });
          state.recordedBlobUrl = URL.createObjectURL(blob);
          recAudio.src = state.recordedBlobUrl;
          document.getElementById("recordStatusText").textContent = `🎤 已录下第 #${state.recordedForIdx + 1} 句跟读`;
          document.getElementById("recordBanner").classList.remove("hidden");
        }
      };

      mr.start();
      state.isRecording = true;
      document.getElementById("btnRecord").classList.add("recording");
      document.getElementById("lblRecordHint").textContent = "点击停录";
    } catch (err) {
      alert("无法打开麦克风，请检查系统或浏览器的麦克风权限。");
    }
  }

  function stopVoiceRecordingIfActive() {
    if (state.isRecording && state.mediaRecorder && state.mediaRecorder.state !== "inactive") {
      try {
        state.mediaRecorder.stop();
      } catch (e) {}
    }
  }

  function playMyRecording() {
    if (!state.recordedBlobUrl) return;
    cancelShadowPause();
    audio.pause();
    recAudio.currentTime = 0;
    recAudio.play().catch(() => {});
  }

  function compareOrigAndMine() {
    if (!state.recordedBlobUrl) return;
    const targetIdx = state.recordedForIdx >= 0 ? state.recordedForIdx : state.activeIdx;
    recAudio.pause();
    playSentence(targetIdx, () => {
      setTimeout(() => {
        recAudio.currentTime = 0;
        recAudio.play().catch(() => {});
      }, 320);
    });
  }

  function closeRecordBanner() {
    recAudio.pause();
    document.getElementById("recordBanner").classList.add("hidden");
  }

  // Mask & Peek Controls
  function setMaskMode(mode) {
    state.maskMode = mode;
    state.peekedSet.clear();
    updateMaskUI();
    updateResetPeekBtn();
    renderSentences();
    scrollToActive(false);
    persistState();
  }

  function updateMaskUI() {
    document.getElementById("maskBlind").classList.toggle("active", state.maskMode === "blind");
    document.getElementById("maskEn").classList.toggle("active", state.maskMode === "en");
    document.getElementById("maskBi").classList.toggle("active", state.maskMode === "bilingual");
  }

  function togglePeek(idx) {
    const uid = makeUid(state.currentSectionId, idx);
    if (state.peekedSet.has(uid)) {
      state.peekedSet.delete(uid);
    } else {
      state.peekedSet.add(uid);
    }
    updateResetPeekBtn();
    refreshSingleCard(idx);
  }

  function peekActiveSentence() {
    if (state.maskMode === "bilingual") {
      setMaskMode("blind");
      return;
    }
    togglePeek(state.activeIdx);
  }

  function clearPeeks() {
    state.peekedSet.clear();
    updateResetPeekBtn();
    renderSentences();
  }

  function updateResetPeekBtn() {
    const show = state.peekedSet.size > 0 && state.maskMode !== "bilingual";
    document.getElementById("btnResetPeeks").classList.toggle("hidden", !show);
  }

  // Rhythm Controls
  function buildRhythmOptionGrids() {
    const spEl = document.getElementById("speedOptions");
    spEl.innerHTML = SPEED_OPTIONS.map(
      (o) => `<button class="opt-btn ${Math.abs(state.speed - o.val) < 0.01 ? "selected" : ""}" onclick="App.setSpeed(${o.val})">${o.label}</button>`
    ).join("");

    const lpEl = document.getElementById("loopOptions");
    lpEl.innerHTML = LOOP_OPTIONS.map(
      (o) => `<button class="opt-btn ${state.loopMode === o.val ? "selected" : ""}" onclick="App.setLoopMode('${o.val}')">${o.label}</button>`
    ).join("");

    const psEl = document.getElementById("pauseOptions");
    psEl.innerHTML = PAUSE_OPTIONS.map(
      (o) => `<button class="opt-btn ${state.pauseMode === o.val ? "selected" : ""}" onclick="App.setPauseMode('${o.val}')">${o.label}</button>`
    ).join("");
  }

  function setSpeed(val) {
    state.speed = Number(val);
    applyPitchPreservation();
    updateRhythmPillsUI();
    buildRhythmOptionGrids();
    persistState();
  }

  function stepSpeed(dir) {
    const idx = SPEED_OPTIONS.findIndex((o) => Math.abs(o.val - state.speed) < 0.02);
    const nextIdx = Math.min(SPEED_OPTIONS.length - 1, Math.max(0, (idx === -1 ? 3 : idx) + dir));
    setSpeed(SPEED_OPTIONS[nextIdx].val);
  }

  function setLoopMode(val) {
    state.loopMode = val;
    state.repeatCount = 1;
    state.handledEndForIdx = -1;
    updateRhythmPillsUI();
    buildRhythmOptionGrids();
    refreshSingleCard(state.activeIdx);
    persistState();
  }

  function cycleLoopQuick() {
    const order = ["off", "inf", "2", "3"];
    const cur = order.indexOf(state.loopMode);
    setLoopMode(order[(cur + 1) % order.length]);
  }

  function setPauseMode(val) {
    state.pauseMode = val;
    if (val === "off") cancelShadowPause();
    updateRhythmPillsUI();
    buildRhythmOptionGrids();
    persistState();
  }

  function updateRhythmPillsUI() {
    document.getElementById("lblSpeed").textContent = `${state.speed.toFixed(1)}x`;
    document.getElementById("pillSpeed").classList.toggle("active-pill", Math.abs(state.speed - 1.0) > 0.01);

    const lp = LOOP_OPTIONS.find((o) => o.val === state.loopMode) || LOOP_OPTIONS[0];
    document.getElementById("lblLoop").textContent = lp.short;
    document.getElementById("pillLoop").classList.toggle("active-pill", state.loopMode !== "off");

    const ps = PAUSE_OPTIONS.find((o) => o.val === state.pauseMode) || PAUSE_OPTIONS[0];
    document.getElementById("lblPause").textContent = ps.short;
    document.getElementById("pillPause").classList.toggle("active-pill", state.pauseMode !== "off");
  }

  function toggleSkipMeta(val) {
    state.skipMeta = typeof val === "boolean" ? val : !state.skipMeta;
    updateSkipMetaUI();
    persistState();
  }

  function updateSkipMetaUI() {
    document.getElementById("btnSkipMeta").classList.toggle("active", state.skipMeta);
    document.getElementById("chkSkipMetaMobile").checked = state.skipMeta;
  }

  function toggleAutoScroll(val) {
    state.autoScroll = Boolean(val);
    if (state.autoScroll) scrollToActive(true);
  }

  // Favorites
  function toggleFav(sectionId, idx) {
    const found = findSectionById(sectionId);
    if (!found) return;
    const s = found.section.sentences[idx];
    if (!s) return;
    const uid = makeUid(sectionId, idx);
    if (state.favorites[uid]) {
      delete state.favorites[uid];
    } else {
      state.favorites[uid] = {
        testId: found.test.id,
        sectionId: sectionId,
        idx: idx,
        en: s.en,
        zh: s.zh || "",
        label: `EP${String(found.test.num).padStart(2, "0")} · 第${found.section.part}幕 #${idx + 1}`,
      };
    }
    updateFavBadge();
    if (sectionId === state.currentSectionId) refreshSingleCard(idx);
    renderFavList();
    persistState();
  }

  function updateFavBadge() {
    document.getElementById("favCountBadge").textContent = Object.keys(state.favorites).length;
  }

  function jumpToFav(sectionId, idx) {
    selectSection(sectionId, true, idx);
  }

  // Sidebar & Modals
  function openSidebar() {
    document.getElementById("sidebar").classList.add("open");
    document.getElementById("sidebarBackdrop").classList.remove("hidden");
  }

  function closeSidebar() {
    document.getElementById("sidebar").classList.remove("open");
    document.getElementById("sidebarBackdrop").classList.add("hidden");
  }

  function switchSidebarTab(tab) {
    state.sidebarTab = tab;
    const searchInput = document.getElementById("searchInput");
    if (searchInput && searchInput.value) {
      searchInput.value = "";
      state.searchQuery = "";
    }
    document.getElementById("searchListContainer").classList.add("hidden");
    const isCourses = tab === "courses";
    document.getElementById("tabCourses").classList.toggle("active", isCourses);
    document.getElementById("tabFavs").classList.toggle("active", !isCourses);
    document.getElementById("courseListContainer").classList.toggle("hidden", !isCourses);
    document.getElementById("favListContainer").classList.toggle("hidden", isCourses);
  }

  function toggleTestGroup(testId) {
    if (state.expandedTests.has(testId)) {
      state.expandedTests.delete(testId);
    } else {
      state.expandedTests.add(testId);
    }
    renderCourseSidebar();
  }

  function openRhythmSheet() {
    buildRhythmOptionGrids();
    document.getElementById("rhythmModal").classList.remove("hidden");
  }

  function closeRhythmSheet() {
    document.getElementById("rhythmModal").classList.add("hidden");
  }

  async function openMobileModal() {
    document.getElementById("mobileModal").classList.remove("hidden");
    const dlBox = document.getElementById("offlineDownloadList");
    const curSceneBox = document.getElementById("currentSceneExportBox");
    const qrBox = document.getElementById("qrListBox");

    if (location.protocol.startsWith("http") && !state.data.offlineSingleFile && (location.hostname === "localhost" || location.hostname === "127.0.0.1" || location.hostname.startsWith("192.168.") || location.hostname.startsWith("10."))) {
      const found = findSectionById(state.currentSectionId);
      if (found) {
        curSceneBox.innerHTML = `<a class="dl-card-btn highlight-dl" href="/api/offline-bundle?test=${encodeURIComponent(found.test.id)}&section=${encodeURIComponent(found.section.id)}" download>⚡ 仅导出当前幕轻量离线包：${escapeHtml(found.test.title)} · 第 ${found.section.part} 幕（微信秒传推荐）</a>`;
      }
      const tests = state.data.tests || [];
      dlBox.innerHTML = tests
        .map(
          (t) =>
            `<a class="dl-card-btn" href="/api/offline-bundle?test=${encodeURIComponent(t.id)}" download>📥 ${escapeHtml(t.title)} 整集离线版</a>`
        )
        .join("");

      try {
        const resp = await fetch("/api/info");
        const info = await resp.json();
        if (info.qrs && info.qrs.length > 0) {
          qrBox.innerHTML = info.qrs
            .map(
              (item) => `<div class="qr-card">
                ${item.qr ? `<img src="${item.qr}" alt="QR Code">` : ""}
                <div class="qr-url">${escapeHtml(item.url)}</div>
              </div>`
            )
            .join("");
        }
      } catch (e) {
        qrBox.innerHTML = `<div class="muted-text">未能连接本地服务，请双击运行目录中的 <code>启动影子跟读系统.bat</code> 获取扫码地址。</div>`;
      }
    } else {
      curSceneBox.innerHTML = "";
      const isCloud = location.hostname.endsWith("github.io");
      qrBox.innerHTML = `<div class="muted-text">${isCloud ? "当前已处于专属云端剧场模式，可直接在手机浏览器菜单选择「添加到主屏幕 / 安装应用」。" : "当前处于纯离线单文件模式。"}</div>`;
      dlBox.innerHTML = `<div class="muted-text">${isCloud ? "云端模式已自动缓存全部 3774 句双语台词与界面，音频按幕极速流式加载！" : "全 8 集离线包已预生成在电脑项目文件夹的 <code>手机离线单文件版/</code> 目录中。"}</div>`;
    }
  }

  function closeMobileModal() {
    document.getElementById("mobileModal").classList.add("hidden");
  }

  function loadManualAudioFile(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    audio.src = url;
    audio.load();
    applyPitchPreservation();
    closeMobileModal();
  }

  function applyTheme(theme) {
    state.theme = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", state.theme);
    const btn = document.getElementById("btnTheme");
    if (btn) btn.textContent = state.theme === "dark" ? "☀️" : "🌙";
  }

  function toggleTheme() {
    applyTheme(state.theme === "dark" ? "light" : "dark");
    persistState();
  }

  window.App = {
    selectSection,
    toggleTestGroup,
    switchSidebarTab,
    onSearchInput,
    openSidebar,
    closeSidebar,
    setMaskMode,
    togglePeek,
    peekActiveSentence,
    clearPeeks,
    playSentence,
    loopThisSentence,
    replayCurrentSentence,
    prevSentence,
    nextSentence,
    togglePlay,
    setSpeed,
    setLoopMode,
    cycleLoopQuick,
    setPauseMode,
    openRhythmSheet,
    closeRhythmSheet,
    toggleSkipMeta,
    toggleAutoScroll,
    scrollToActive,
    extendPause,
    skipPauseNow,
    toggleFav,
    jumpToFav,
    openMobileModal,
    closeMobileModal,
    installPwaNow,
    loadManualAudioFile,
    toggleTheme,
    toggleVoiceRecord,
    playMyRecording,
    compareOrigAndMine,
    closeRecordBanner,
  };

  document.addEventListener("DOMContentLoaded", init);
})();
