"use strict";
importScripts("evolution.js");

const canRender = typeof OffscreenCanvas === "function"
  && new OffscreenCanvas(1, 1).getContext("2d");

if (canRender) {
  const run = PortraitEvolution.createRunner(
    (width, height) => new OffscreenCanvas(width, height),
    snapshot => postMessage({ type: "snapshot", snapshot }, snapshot.preview ? [snapshot.preview] : []),
    12
  );
  onmessage = event => run(event.data);
}

postMessage({ type: "ready", supported: Boolean(canRender) });
