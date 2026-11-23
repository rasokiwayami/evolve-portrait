(() => {
  "use strict";

  const byId = id => document.getElementById(id);
  const result = byId("result");
  const source = byId("source");
  const overlay = byId("weights");
  const graph = byId("graph");
  const start = byId("start");
  const history = byId("history");
  const camera = byId("camera");
  const live = byId("live");
  const liveVideo = byId("live-video");
  const count = byId("count");
  const speed = byId("speed");
  const speedLabels = ["最遅", "遅い", "標準", "速い", "最大"];
  const number = new Intl.NumberFormat("ja-JP");
  const shortNumber = new Intl.NumberFormat("ja-JP", { notation: "compact", maximumFractionDigits: 1 });
  const compact = { format: (value) => (value < 1e6 ? number : shortNumber).format(value) };
  const seedParam = new URLSearchParams(location.search).get("seed");
  const paintColor = [179, 233, 120];
  const sampleLongEdge = 320;
  const canvasLimit = 2400;
  const archiveInterval = 280;
  const liveInterval = 250;
  const maxHistory = 100;

  let send;
  let photo;
  let target;
  let weights;
  let marked = 0;
  let snapshot;
  let livePreview;
  let currentView;
  let viewingHistory = false;
  let running = false;
  let timeline = [];
  let errors = [];
  let snapshotAt = -Infinity;
  let archiveStride = archiveInterval;
  let replayFrame = 0;
  let photoRequest = 0;
  let cameraSession;
  let liveSession;
  let stroke;
  let scheduledWeights = 0;

  function makeCanvas(width, height) {
    return Object.assign(document.createElement("canvas"), { width, height });
  }

  function connectEngine() {
    const local = () => PortraitEvolution.createRunner(makeCanvas, onSnapshot, 5);
    if (typeof Worker !== "function" || location.protocol === "file:") {
      return Promise.resolve(local());
    }

    return new Promise(resolve => {
      let worker;
      let connected = false;
      const fallback = () => {
        clearTimeout(timeout);
        worker?.terminate();
        if (connected) {
          send = local();
          resetEvolution();
          notice("評価をメインスレッドに切り替えました。「開始」で再開できます。");
        } else {
          resolve(local());
        }
      };
      const timeout = setTimeout(fallback, 2200);
      try {
        worker = new Worker("worker.js");
        worker.addEventListener("error", event => {
          event.preventDefault();
          fallback();
        }, { once: true });
        worker.addEventListener("message", ({ data }) => {
          if (data.type === "ready") {
            clearTimeout(timeout);
            if (data.supported) {
              connected = true;
              resolve(message => worker.postMessage(message));
            } else {
              fallback();
            }
          } else if (data.type === "snapshot") {
            onSnapshot(data.snapshot);
          }
        });
      } catch {
        fallback();
      }
    });
  }

  function status(label, state = "ready") {
    const element = byId("run-status");
    element.dataset.state = state;
    element.lastElementChild.textContent = label;
  }

  function notice(text = "") {
    const element = byId("notice");
    element.textContent = text;
    element.hidden = !text;
  }

  function syncButtons() {
    start.disabled = !snapshot;
    start.textContent = running ? "一時停止" : "開始";
    byId("reset").disabled = !target;
    byId("replay").disabled = timeline.length < 2;
    history.disabled = timeline.length < 2;
    byId("export").disabled = !snapshot;
    byId("clear-weights").disabled = !marked;
  }

  function onSnapshot({ preview, ...next }) {
    if (next.runId !== runId) {
      preview?.close?.();
      return;
    }
    livePreview?.close?.();
    livePreview = preview;
    // History retains the vectors. Only the current frame owns a bitmap.
    snapshot = next;
    if (!viewingHistory) currentView = next;

    if (next.trimmed || errors.at(-1)?.generation !== next.generation) {
      errors.push({ generation: next.generation, ratio: next.baseline ? next.error / next.baseline : 0 });
      if (errors.length > 480) errors = errors.filter((_, i) => i % 2 === 0 || i === errors.length - 1);
    }

    const now = performance.now();
    if (next.trimmed || (next.evaluations !== timeline.at(-1)?.evaluations
      && (now - snapshotAt >= archiveStride || !running))) {
      const selectedFrame = timeline[Number(history.value)];
      timeline.push(next);
      snapshotAt = now;
      if (timeline.length > maxHistory) {
        timeline = timeline.filter((_, i) => i % 2 === 0 || i === timeline.length - 1);
        archiveStride *= 2;
      }
      history.max = timeline.length - 1;
      if (!viewingHistory) history.value = history.max;
      else if (selectedFrame) history.value = Math.max(0, timeline.indexOf(selectedFrame));
    }

    byId("generation").textContent = compact.format(next.generation);
    byId("layer-count").textContent = `現在 ${number.format(next.triangles.length)}枚`;
    byId("evaluations").textContent = compact.format(next.evaluations);
    byId("rate").textContent = compact.format(running ? Math.round(next.rate) : 0);
    byId("psnr").textContent = Number.isFinite(next.psnr) ? next.psnr.toFixed(1) : "∞";
    if (liveSession?.sampler) {
      byId("live-boost").value = next.mutationMultiplier;
      byId("live-adjustment").value =
        `${next.mutationMultiplier.toFixed(2)}倍 · 置換候補 ${Math.round(next.replacementChance * 100)}%`;
    }
    syncButtons();
    renderResult();
    renderChart();
  }

  function fit(surface, aspect) {
    const width = Math.min(surface.clientWidth, surface.clientHeight * aspect);
    return [width, width / aspect];
  }

  function sizeCanvas(canvas, width, height, resolution = window.devicePixelRatio || 1) {
    const pixelWidth = Math.max(1, Math.round(width * resolution));
    const pixelHeight = Math.max(1, Math.round(height * resolution));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
  }

  function renderResult() {
    if (!currentView) return;
    const [width, height] = fit(byId("result-surface"), photo.width / photo.height);
    result.style.width = `${width}px`;
    result.style.height = `${height}px`;
    sizeCanvas(result, width, height);
    const ctx = result.getContext("2d");
    if (currentView === snapshot && livePreview) {
      ctx.drawImage(livePreview, 0, 0, result.width, result.height);
    } else {
      PortraitEvolution.drawIndividual(ctx, currentView, result.width, result.height);
    }
  }

  function renderSource() {
    if (!photo) return;
    const [width, height] = fit(byId("source-surface"), photo.width / photo.height);
    const frame = byId("source-frame");
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    if (liveSession?.sampler) return;
    sizeCanvas(source, width, height);
    const ctx = source.getContext("2d");
    ctx.fillStyle = "#101012";
    ctx.fillRect(0, 0, source.width, source.height);
    ctx.drawImage(photo, 0, 0, source.width, source.height);
  }

  function renderChart() {
    sizeCanvas(graph, graph.clientWidth, graph.clientHeight);
    const ctx = graph.getContext("2d");
    const { width, height } = graph;
    const scale = window.devicePixelRatio || 1;
    const top = 6 * scale;
    const bottom = height - 7 * scale;
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = "#34343a";
    ctx.lineWidth = scale;
    for (const fraction of [0, 0.5, 1]) {
      const y = top + (bottom - top) * fraction;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }

    if (!errors.length) return;
    const last = Math.max(1, errors.at(-1).generation);
    const ceiling = Math.max(1, ...errors.map(point => point.ratio));
    ctx.strokeStyle = "#b3e978";
    ctx.fillStyle = "#b3e978";
    ctx.lineWidth = 1.5 * scale;
    ctx.beginPath();
    for (const { generation, ratio } of errors) {
      ctx.lineTo(2 * scale + generation / last * (width - 4 * scale),
        bottom - (bottom - top) * ratio / ceiling);
    }
    ctx.stroke();
    const end = errors.at(-1);
    const x = 2 * scale + end.generation / last * (width - 4 * scale);
    const y = bottom - (bottom - top) * end.ratio / ceiling;
    ctx.beginPath();
    ctx.arc(x, y, 2 * scale, 0, Math.PI * 2);
    ctx.fill();
  }

  function paintOverlay() {
    const ctx = overlay.getContext("2d");
    const glow = ctx.createImageData(overlay.width, overlay.height);
    for (let i = 0; i < weights.length; i++) {
      const offset = i * 4;
      glow.data.set(paintColor, offset);
      glow.data[offset + 3] = (weights[i] - 1) * 14;
    }
    ctx.putImageData(glow, 0, 0);
  }

  function queueWeights() {
    cancelAnimationFrame(scheduledWeights);
    scheduledWeights = requestAnimationFrame(() => {
      send({ type: "weights", weights });
      scheduledWeights = 0;
      paintOverlay();
      syncButtons();
    });
  }

  function strokeTo(event) {
    const box = overlay.getBoundingClientRect();
    const x = (event.clientX - box.left) * overlay.width / box.width;
    const y = (event.clientY - box.top) * overlay.height / box.height;
    const point = { x, y };
    marked += PortraitEvolution.paintWeights(weights, overlay.width, overlay.height,
      stroke.point ?? point, point);
    stroke.point = point;
    queueWeights();
  }

  overlay.addEventListener("pointerdown", event => {
    if (!target || !event.isPrimary || event.button !== 0) return;
    stroke = { id: event.pointerId };
    overlay.setPointerCapture(event.pointerId);
    strokeTo(event);
  });

  overlay.addEventListener("pointermove", event => {
    if (stroke?.id === event.pointerId) strokeTo(event);
  });

  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    overlay.addEventListener(type, event => {
      if (stroke?.id === event.pointerId) stroke = undefined;
    });
  }

  byId("clear-weights").addEventListener("click", () => {
    weights.fill(1);
    marked = 0;
    queueWeights();
  });

  function stopReplay() {
    cancelAnimationFrame(replayFrame);
    replayFrame = 0;
  }

  let runId = 0;
  function resetEvolution() {
    if (!target) return;
    stopReplay();
    running = false;
    viewingHistory = false;
    snapshot = undefined;
    livePreview?.close?.();
    livePreview = undefined;
    currentView = undefined;
    timeline = [];
    errors = [];
    snapshotAt = -Infinity;
    archiveStride = archiveInterval;
    history.max = "0";
    history.value = "0";
    status("待機中");
    syncButtons();
    send({
      type: "init", runId: ++runId, target, width: overlay.width, height: overlay.height,
      count: Number(count.value), speed: Number(speed.value), strength: Number(byId("strength").value),
      seed: seedParam === null ? crypto.getRandomValues(new Uint32Array(1))[0] : Number(seedParam),
      weights, preview: true
    });
  }

  function createSampler(width, height) {
    const scale = sampleLongEdge / Math.max(width, height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    return makeCanvas(width, height).getContext("2d", { willReadFrequently: true });
  }

  function sampleSource(sampler, image) {
    const { width, height } = sampler.canvas;
    sampler.fillStyle = "#101012";
    sampler.fillRect(0, 0, width, height);
    sampler.drawImage(image, 0, 0, width, height);
    return sampler.getImageData(0, 0, width, height).data;
  }

  function setSource(image, sampler, geometry, name, keepIndividual = false) {
    photo = geometry;
    const { width, height } = sampler.canvas;
    target = sampleSource(sampler, image);
    byId("source-name").textContent = name;
    notice();
    renderSource();
    if (keepIndividual && snapshot && overlay.width === width && overlay.height === height) {
      send({ type: "live-target", runId, target });
      renderResult();
      return;
    }
    cancelAnimationFrame(scheduledWeights);
    scheduledWeights = 0;
    overlay.width = width;
    overlay.height = height;
    weights = new Float32Array(width * height).fill(1);
    marked = 0;
    stroke = undefined;
    resetEvolution();
  }

  function setPhoto(image, name) {
    setSource(image, createSampler(image.width, image.height), image, name);
  }

  async function loadPhoto(url, name) {
    const request = ++photoRequest;
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (request === photoRequest) setPhoto(image, name);
    } catch {
      if (request === photoRequest) notice("画像を開けませんでした。別の画像を選んでください。");
    }
  }

  function selectFile(file) {
    if (!file) return;
    if (file.type.startsWith("video/")) return startLive(file);
    closeCamera();
    stopLive();
    const url = URL.createObjectURL(file);
    loadPhoto(url, file.name).finally(() => URL.revokeObjectURL(url));
  }

  function loadSample() {
    closeCamera();
    stopLive();
    if (location.protocol === "file:") {
      notice("サンプルを見るには、画像を選ぶボタンから assets/portrait.jpg を開いてください。");
      if (!photo) status("画像を選択");
      return;
    }
    return loadPhoto("assets/portrait.jpg", "サンプル");
  }

  function closeCamera() {
    if (!cameraSession) return;
    cameraSession.stream?.getTracks().forEach(track => track.stop());
    cameraSession = undefined;
    byId("camera-video").srcObject = null;
    byId("camera-view").hidden = true;
    camera.textContent = "カメラで撮る";
  }

  function stopLive(freeze = true) {
    const session = liveSession;
    if (!session) return;
    liveSession = undefined;
    clearInterval(session.timer);
    if (freeze && session.sampler) {
      const image = makeCanvas(photo.width, photo.height);
      const frame = liveVideo.readyState >= 2 ? liveVideo : session.sampler.canvas;
      image.getContext("2d").drawImage(frame, 0, 0, image.width, image.height);
      photo = image;
      target = sampleSource(session.sampler, image);
      send({ type: "end-live", runId, target });
      pause();
      byId("source-name").textContent = session.file?.name ?? "カメラ";
      renderSource();
    }
    session.stream?.getTracks().forEach(track => track.stop());
    liveVideo.pause();
    liveVideo.srcObject = null;
    liveVideo.removeAttribute("src");
    liveVideo.load();
    if (session.url) URL.revokeObjectURL(session.url);
    liveVideo.hidden = true;
    source.hidden = false;
    byId("source-label").textContent = "元の写真";
    byId("live-meter").hidden = true;
    live.textContent = "ライブカメラ";
  }

  async function startLive(file) {
    stopLive();
    closeCamera();
    photoRequest++;
    const session = { file };
    liveSession = session;
    live.textContent = "ライブを終了";
    notice();
    try {
      if (file) {
        session.url = URL.createObjectURL(file);
        liveVideo.src = session.url;
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false, video: { facingMode: "user" }
        });
        if (session !== liveSession) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        session.stream = stream;
        liveVideo.srcObject = stream;
        for (const track of stream.getVideoTracks()) {
          track.addEventListener("ended", () => {
            if (session !== liveSession) return;
            stopLive();
            notice("カメラの映像が途切れました。ライブカメラか動画を選んで再開できます。");
          }, { once: true });
        }
      }
      await liveVideo.play();
      if (session !== liveSession) return;
      const { videoWidth: width, videoHeight: height } = liveVideo;
      if (!width || !height) throw new Error("Live frame is unavailable");

      session.sampler = createSampler(width, height);
      liveVideo.hidden = false;
      source.hidden = true;
      byId("source-label").textContent = "ライブ映像";
      byId("live-meter").hidden = false;
      setSource(liveVideo, session.sampler, { width, height }, file?.name ?? "カメラ", true);
      resume();
      let lastFrameTime = liveVideo.currentTime;
      session.timer = setInterval(() => {
        if (liveVideo.readyState < 2 || liveVideo.currentTime === lastFrameTime) return;
        lastFrameTime = liveVideo.currentTime;
        target = sampleSource(session.sampler, liveVideo);
        send({ type: "live-target", runId, target });
      }, liveInterval);
    } catch {
      if (session !== liveSession) return;
      stopLive();
      notice(file ? "動画を開けませんでした。別の動画を選んでください。"
        : "カメラが使えません。「動画を選ぶ」からライブを試せます。");
    }
  }

  async function takePhoto() {
    if (cameraSession) {
      closeCamera();
      return;
    }
    stopLive();
    const session = {};
    cameraSession = session;
    camera.textContent = "撮影を中止";
    notice();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: "user" }
      });
      if (session !== cameraSession) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      session.stream = stream;
      const video = byId("camera-video");
      video.srcObject = stream;
      await video.play();
      if (session !== cameraSession) return;
      byId("camera-view").hidden = false;
      for (let i = 3; i > 0; i--) {
        byId("countdown").textContent = i;
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (session !== cameraSession) return;
      }
      const image = makeCanvas(video.videoWidth, video.videoHeight);
      if (!image.width || !image.height) throw new Error("Camera image is unavailable");
      image.getContext("2d").drawImage(video, 0, 0);
      photoRequest++;
      setPhoto(image, "カメラ");
      closeCamera();
    } catch {
      if (session !== cameraSession) return;
      closeCamera();
      notice("カメラが使えません。「画像を選ぶ」から写真を読み込めます。");
    }
  }

  function pause() {
    if (!running) return;
    running = false;
    send({ type: "pause" });
    status("一時停止中");
    syncButtons();
  }

  function resume() {
    stopReplay();
    currentView = snapshot;
    viewingHistory = false;
    if (running) return;
    running = true;
    send({ type: "start" });
    status("進化中", "running");
    syncButtons();
    renderResult();
  }

  start.addEventListener("click", () => {
    if (running) pause();
    else resume();
  });

  byId("reset").addEventListener("click", resetEvolution);
  count.addEventListener("input", () => {
    byId("count-value").value = `${number.format(Number(count.value))}枚`;
  });
  count.addEventListener("change", () => {
    if (target) send({ type: "count", count: Number(count.value) });
  });
  speed.addEventListener("input", () => {
    const level = Number(speed.value);
    byId("speed-value").value = speedLabels[level];
    speed.setAttribute("aria-valuetext", speedLabels[level]);
    if (target) send({ type: "speed", speed: level });
  });
  byId("strength").addEventListener("input", event => {
    const strength = Number(event.target.value);
    byId("strength-value").value = strength.toFixed(2);
    if (target) send({ type: "strength", strength });
  });

  byId("replay").addEventListener("click", () => {
    viewingHistory = true;
    pause();
    stopReplay();
    const started = performance.now();
    const frames = [...timeline];
    status("再生中", "running");
    function advance(now) {
      const progress = Math.min(1, (now - started) / 4200);
      const index = Math.min(frames.length - 1, Math.floor(progress ** 2 * frames.length));
      if (currentView !== frames[index]) {
        currentView = frames[index];
        history.value = index;
        renderResult();
      }
      if (progress < 1) replayFrame = requestAnimationFrame(advance);
      else {
        replayFrame = 0;
        status("一時停止中");
      }
    }
    replayFrame = requestAnimationFrame(advance);
  });

  history.addEventListener("input", () => {
    viewingHistory = true;
    pause();
    stopReplay();
    currentView = timeline[Number(history.value)];
    status("履歴を表示中");
    renderResult();
  });

  byId("export").addEventListener("click", () => {
    const scale = canvasLimit / Math.max(photo.width, photo.height);
    const canvas = makeCanvas(
      Math.max(1, Math.round(photo.width * scale)),
      Math.max(1, Math.round(photo.height * scale))
    );
    PortraitEvolution.drawIndividual(canvas.getContext("2d"), snapshot, canvas.width, canvas.height);
    canvas.toBlob(blob => {
      if (!blob) {
        notice("PNGを作成できませんでした。");
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "evolve-portrait.png";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    }, "image/png");
  });

  camera.addEventListener("click", takePhoto);
  live.addEventListener("click", () => {
    if (liveSession) stopLive();
    else startLive();
  });
  liveVideo.addEventListener("error", () => {
    if (!liveSession?.sampler) return;
    stopLive();
    notice("映像が途切れました。ライブカメラか動画を選んで再開できます。");
  });
  byId("video-button").addEventListener("click", () => byId("video-file").click());
  byId("video-file").addEventListener("change", event => {
    const file = event.target.files[0];
    if (file) startLive(file);
    event.target.value = "";
  });
  byId("sample").addEventListener("click", loadSample);
  byId("file-button").addEventListener("click", () => byId("file").click());
  byId("file").addEventListener("change", event => {
    selectFile(event.target.files[0]);
    event.target.value = "";
  });

  const dropSurface = byId("source-surface");
  const containsFile = event => Array.from(event.dataTransfer.types).includes("Files");
  document.addEventListener("dragover", event => {
    if (!containsFile(event)) return;
    event.preventDefault();
    dropSurface.classList.add("is-dragging");
  });
  document.addEventListener("dragleave", event => {
    if (!event.relatedTarget) dropSurface.classList.remove("is-dragging");
  });
  document.addEventListener("drop", event => {
    if (!containsFile(event)) return;
    event.preventDefault();
    dropSurface.classList.remove("is-dragging");
    selectFile(event.dataTransfer.files[0]);
  });
  window.addEventListener("pagehide", event => {
    closeCamera();
    stopLive(event.persisted);
  });

  const resize = new ResizeObserver(() => {
    renderResult();
    renderSource();
    renderChart();
  });
  for (const id of ["result-surface", "source-surface", "graph"]) resize.observe(byId(id));

  const sourceButtons = ["camera", "sample", "file-button", "live", "video-button"];
  for (const id of sourceButtons) byId(id).disabled = true;
  connectEngine().then(run => {
    send = run;
    for (const id of sourceButtons) byId(id).disabled = false;
    return loadSample();
  });
})();
