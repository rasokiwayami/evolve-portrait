(() => {
  "use strict";

  const OFFSPRING = 4;
  const EVALUATION_RATES = [1400, 3000, 6000, 12000, Infinity];
  const LIVE_DECAY_MS = 1400;
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

  function seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let n = Math.imul(state ^ (state >>> 15), state | 1);
      n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
      return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
    };
  }

  function backgroundColor(target) {
    const sums = [0, 0, 0];
    for (let i = 0; i < target.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) sums[channel] += target[i + channel];
    }
    return sums.map(sum => Math.round(sum / (target.length / 4)));
  }

  function drawTriangle(ctx, [ax, ay, bx, by, cx, cy, r, g, b, alpha]) {
    ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.lineTo(cx, cy);
    ctx.fill();
  }

  function drawIndividual(ctx, snapshot, width, height) {
    ctx.setTransform(width / snapshot.width, 0, 0, height / snapshot.height, 0, 0);
    ctx.fillStyle = `rgb(${snapshot.background.join(",")})`;
    ctx.fillRect(0, 0, snapshot.width, snapshot.height);
    for (const triangle of snapshot.triangles) {
      if (triangle) drawTriangle(ctx, triangle);
    }
    ctx.resetTransform();
  }

  function triangleBounds([ax, ay, bx, by, cx, cy], width, height) {
    return [
      clamp(Math.floor(Math.min(ax, bx, cx)) - 1, 0, width),
      clamp(Math.floor(Math.min(ay, by, cy)) - 1, 0, height),
      clamp(Math.ceil(Math.max(ax, bx, cx)) + 1, 0, width),
      clamp(Math.ceil(Math.max(ay, by, cy)) + 1, 0, height)
    ];
  }

  function union(a, b) {
    if (!a || a[0] === a[2] || a[1] === a[3]) return b;
    return [
      Math.min(a[0], b[0]), Math.min(a[1], b[1]),
      Math.max(a[2], b[2]), Math.max(a[3], b[3])
    ];
  }

  function paintWeights(weights, width, height, from, to) {
    const radius = Math.max(3, Math.min(width, height) * 0.087);
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 2));
    let marked = 0;
    for (let step = 1; step <= steps; step++) {
      const x = from.x + (to.x - from.x) * step / steps;
      const y = from.y + (to.y - from.y) * step / steps;
      for (let row = Math.max(0, Math.floor(y - radius)); row < Math.min(height, y + radius); row++) {
        for (let col = Math.max(0, Math.floor(x - radius)); col < Math.min(width, x + radius); col++) {
          const falloff = 1 - Math.hypot(col + 0.5 - x, row + 0.5 - y) / radius;
          if (falloff <= 0) continue;
          const index = row * width + col;
          if (weights[index] === 1) marked++;
          weights[index] = Math.max(weights[index], 1 + 11 * falloff ** 0.65);
        }
      }
    }
    return marked;
  }

  // Integrate horizontal pixel overlap at four heights per row for antialiased coverage.
  function rasterize(triangle, patch, coverage) {
    const [left, top, right, bottom] = patch;
    const stride = right - left;
    coverage.fill(0, 0, stride * (bottom - top));
    const vertices = [
      [triangle[0], triangle[1]], [triangle[2], triangle[3]], [triangle[4], triangle[5]]
    ].sort((a, b) => a[1] - b[1]);
    const [[ax, ay], [bx, by], [cx, cy]] = vertices;
    if (ay === cy) return;
    const longSlope = (cx - ax) / (cy - ay);
    const upperSlope = ay === by ? 0 : (bx - ax) / (by - ay);
    const lowerSlope = by === cy ? 0 : (cx - bx) / (cy - by);
    const start = Math.max(top, Math.floor(ay));
    const end = Math.min(bottom, Math.ceil(cy));
    for (let y = start; y < end; y++) {
      const row = (y - top) * stride - left;
      for (let sub = 0; sub < 4; sub++) {
        const height = y + (sub + 0.5) / 4;
        if (height < ay || height >= cy) continue;
        const a = ax + (height - ay) * longSlope;
        const b = height < by ? ax + (height - ay) * upperSlope : bx + (height - by) * lowerSlope;
        const from = Math.max(left, Math.min(a, b));
        const to = Math.min(right, Math.max(a, b));
        for (let x = Math.floor(from); x < Math.ceil(to); x++) {
          coverage[row + x] += (Math.min(to, x + 1) - Math.max(from, x)) * 0.25;
        }
      }
    }
  }

  class Evolution {
    constructor({ target, width, height, count, strength, weights, seed, runId }) {
      Object.assign(this, { runId, target, width, height, strength, count, weights });
      this.background = backgroundColor(target);
      this.random = seededRandom(seed);
      this.layers = [];
      this.bounds = [];
      this.pixelLayers = Array.from({ length: width * height }, () => []);
      this.pixels = new Float64Array(width * height * 3);
      this.residuals = new Float64Array(width * height);
      this.coverage = new Float64Array(width * height);
      this.generation = 0;
      this.evaluations = 0;
      this.error = 0;
      this.addAge = 0;
      this.addStall = 0;

      for (let i = 0; i < this.residuals.length; i++) {
        this.pixels.set(this.background, i * 3);
        const error = (target[i * 4] - this.background[0]) ** 2
          + (target[i * 4 + 1] - this.background[1]) ** 2
          + (target[i * 4 + 2] - this.background[2]) ** 2;
        this.residuals[i] = error;
        this.error += error;
      }
      this.baseline = this.error;
      this.liveBoost = 0;
      this.liveBoostAt = 0;
    }

    setLiveTarget(target, smoothing = true) {
      this.liveTarget ??= Float32Array.from(this.target);
      const { liveTarget, pixels, residuals } = this;
      let change = 0;
      for (let i = 0; i < target.length; i += 4) {
        change += (target[i] - liveTarget[i]) ** 2 + (target[i + 1] - liveTarget[i + 1]) ** 2
          + (target[i + 2] - liveTarget[i + 2]) ** 2;
      }
      const rms = Math.sqrt(change / pixels.length);
      const boost = clamp((rms - 5) / 15, 0, 1);
      const now = performance.now();
      this.updateLiveBoost(now);
      this.liveBoost = smoothing ? Math.max(this.liveBoost, boost) : 0;
      const blend = smoothing ? 0.28 + 0.52 * boost : 1;
      let error = 0;
      // The raster and layer stacks are unchanged. Only their error against the target changes.
      for (let i = 0, offset = 0; i < residuals.length; i++, offset += 4) {
        let residual = 0;
        for (let channel = 0; channel < 3; channel++) {
          const j = offset + channel;
          liveTarget[j] += (target[j] - liveTarget[j]) * blend;
          residual += (pixels[i * 3 + channel] - liveTarget[j]) ** 2;
        }
        residuals[i] = residual;
        error += residual;
      }
      this.target = liveTarget;
      this.error = error;
    }

    updateLiveBoost(now) {
      this.liveBoost *= Math.exp(-(now - this.liveBoostAt) / LIVE_DECAY_MS);
      if (this.liveBoost < 0.035) this.liveBoost = 0;
      this.liveBoostAt = now;
    }

    setWeights(weights) {
      this.weights = weights;
    }

    setCount(count) {
      if (count === this.count) return;
      const wasAtLimit = this.layers.length === this.count;
      const trimmed = this.layers.length > count;
      this.count = count;
      if (trimmed || wasAtLimit) {
        this.addAge = 0;
        this.addStall = 0;
      }
      if (trimmed) return this.trimLayers(count);
    }

    *trimLayers(count) {
      const remaining = this.layers.map((_, index) => ({ index, cost: 0 }));
      while (remaining.length > count) {
        for (const layer of remaining) {
          layer.cost = this.evaluate(layer.index, null, this.bounds[layer.index]);
          yield;
        }
        remaining.sort((a, b) => a.cost - b.cost || a.index - b.index);

        // Re-score in rounds because removing one layer changes the value of overlapping layers.
        const size = Math.min(remaining.length - count, Math.max(1, Math.floor(remaining.length / 8)));
        for (const { index } of remaining.splice(0, size)) {
          this.evaluate(index, null, this.bounds[index], true);
          yield;
        }
      }

      const indices = remaining.map(layer => layer.index).sort((a, b) => a - b);
      const newIndex = new Uint16Array(this.layers.length);
      indices.forEach((old, index) => { newIndex[old] = index; });
      this.layers = indices.map(index => this.layers[index]);
      this.bounds = indices.map(index => this.bounds[index]);
      for (const stack of this.pixelLayers) {
        for (let pos = 0; pos < stack.length; pos += 2) stack[pos] = newIndex[stack[pos]];
      }
    }

    pickResidualPixel() {
      const { random, residuals, weights } = this;
      let pixel = Math.floor(random() * residuals.length);
      for (let attempt = 0; attempt < 7; attempt++) {
        const candidate = Math.floor(random() * residuals.length);
        if (residuals[candidate] * weights[candidate] > residuals[pixel] * weights[pixel]) pixel = candidate;
      }
      return pixel;
    }

    proposeTriangle(pixel = this.pickResidualPixel()) {
      const { width, height, random } = this;
      const x = pixel % width + 0.5;
      const y = Math.floor(pixel / width) + 0.5;
      const scale = Math.max(width, height);
      const coarse = 1 / (1 + this.layers.length / 8) ** 0.78;
      const radius = (1.4 + scale * (0.018 + 0.58 * coarse) * random() ** 1.45)
        * this.strength * this.mutationMultiplier();
      const rotation = random() * Math.PI * 2;
      const stretch = 0.22 + 0.78 * random();
      const cos = Math.cos(rotation), sin = Math.sin(rotation);
      const triangle = [];
      for (let vertex = 0; vertex < 3; vertex++) {
        const angle = (vertex + random() * 0.48) * 2 * Math.PI / 3;
        const reach = radius * (0.65 + random() * 0.7);
        const u = Math.cos(angle) * reach;
        const v = Math.sin(angle) * reach * stretch;
        triangle.push(x + u * cos - v * sin, y + u * sin + v * cos);
      }
      triangle.push(0, 0, 0, 0.68 + random() * 0.32);
      return this.clampVertices(triangle);
    }

    clampVertices(triangle) {
      const { width, height } = this;
      const margin = Math.max(width, height) / 3;
      for (let i = 0; i < 6; i += 2) {
        triangle[i] = clamp(triangle[i], -margin, width + margin);
        triangle[i + 1] = clamp(triangle[i + 1], -margin, height + margin);
      }
      return triangle;
    }

    mutate(triangle, local, pixel) {
      const { random } = this;
      const strength = this.strength * this.mutationMultiplier();
      if (!triangle || (!local && random() < this.replacementChance())) return this.proposeTriangle(pixel);
      const child = triangle.slice();
      const w = Math.max(triangle[0], triangle[2], triangle[4]) - Math.min(triangle[0], triangle[2], triangle[4]);
      const h = Math.max(triangle[1], triangle[3], triangle[5]) - Math.min(triangle[1], triangle[3], triangle[5]);
      const change = random();
      if (change < 0.16) {
        child[9] = clamp(child[9] + (random() * 2 - 1) * 0.40 * strength, 0.15, 1);
        return child;
      }
      const span = local ? 0.25 + random() * 0.9 : 1 + Math.max(w, h) * random() ** 2 * 0.65;
      const dx = (random() * 2 - 1) * span * strength;
      const dy = (random() * 2 - 1) * span * strength;
      if (change < 0.28) {
        for (let i = 0; i < 6; i += 2) {
          child[i] += dx;
          child[i + 1] += dy;
        }
      } else {
        const vertex = Math.floor(random() * 3) * 2;
        child[vertex] += dx;
        child[vertex + 1] += dy;
      }
      return this.clampVertices(child);
    }

    replacementChance() {
      return 0.30 + 0.55 * this.liveBoost;
    }

    mutationMultiplier() {
      return 1 + 2.2 * this.liveBoost;
    }

    evaluate(index, triangle, patch, commit = false) {
      const { pixels, residuals, pixelLayers, layers, coverage, target, weights, width } = this;
      const [left, top, right, bottom] = patch;
      const triangleOpacity = triangle?.[9] ?? 0;
      if (triangle) rasterize(triangle, patch, coverage);
      let squaredGain = 0, redFit = 0, greenFit = 0, blueFit = 0, delta = 0;
      let sample = 0;
      for (let y = top; y < bottom; y++) {
        for (let i = y * width + left; i < y * width + right; i++, sample++) {
          const at = i * 3;
          const stack = pixelLayers[i];
          const alpha = coverage[sample] * triangleOpacity;
          let red = pixels[at], green = pixels[at + 1], blue = pixels[at + 2];
          let underRed = red, underGreen = green, underBlue = blue;
          let transmission = 1;
          let pos = stack.length;
          if (stack.length && stack[stack.length - 2] >= index) {
            underRed = this.background[0];
            underGreen = this.background[1];
            underBlue = this.background[2];
            pos = 0;
            for (; pos < stack.length && stack[pos] < index; pos += 2) {
              const color = layers[stack[pos]];
              const opacity = stack[pos + 1];
              underRed += opacity * (color[6] - underRed);
              underGreen += opacity * (color[7] - underGreen);
              underBlue += opacity * (color[8] - underBlue);
            }
            const occupied = stack[pos] === index;
            for (let j = pos + (occupied ? 2 : 0); j < stack.length; j += 2) {
              transmission *= 1 - stack[j + 1];
            }
            if (occupied) {
              const old = layers[index];
              const visible = transmission * stack[pos + 1];
              red -= visible * (old[6] - underRed);
              green -= visible * (old[7] - underGreen);
              blue -= visible * (old[8] - underBlue);
            } else if (!alpha) continue;
          } else if (!alpha) continue;

          // The color's coefficient is its coverage times the transmission of all layers above it.
          const gain = alpha * transmission;
          red -= underRed * gain + target[i * 4];
          green -= underGreen * gain + target[i * 4 + 1];
          blue -= underBlue * gain + target[i * 4 + 2];
          if (commit) {
            if (gain) {
              red += gain * triangle[6];
              green += gain * triangle[7];
              blue += gain * triangle[8];
            }
            pixels[at] = red + target[i * 4];
            pixels[at + 1] = green + target[i * 4 + 1];
            pixels[at + 2] = blue + target[i * 4 + 2];
            const error = red * red + green * green + blue * blue;
            this.error += error - residuals[i];
            residuals[i] = error;
            if (stack[pos] === index) {
              if (alpha) stack[pos + 1] = alpha;
              else stack.splice(pos, 2);
            } else if (alpha) {
              if (pos === stack.length) stack.push(index, alpha);
              else stack.splice(pos, 0, index, alpha);
            }
          } else {
            const weight = weights[i];
            const weightedGain = gain * weight;
            squaredGain += gain * weightedGain;
            redFit -= red * weightedGain;
            greenFit -= green * weightedGain;
            blueFit -= blue * weightedGain;
            delta += (red * red + green * green + blue * blue - residuals[i]) * weight;
          }
        }
      }
      if (commit) return;
      if (!triangle) return delta;
      if (squaredGain < 1e-9) return Infinity;
      const r = triangle[6] = clamp(Math.round(redFit / squaredGain), 0, 255);
      const g = triangle[7] = clamp(Math.round(greenFit / squaredGain), 0, 255);
      const b = triangle[8] = clamp(Math.round(blueFit / squaredGain), 0, 255);
      return delta + squaredGain * (r * r + g * g + b * b) - 2 * (r * redFit + g * greenFit + b * blueFit);
    }

    step() {
      const { layers, bounds, random, width, height } = this;
      const growing = this.addAge > 0 || layers.length < this.count;
      let index = growing
        ? layers.length - (this.addAge ? 1 : 0)
        : Math.floor(random() * layers.length);
      let pixel;
      if (!growing && this.liveBoost && random() < 0.78 * this.liveBoost) {
        const focus = this.pickResidualPixel();
        const stack = this.pixelLayers[focus];
        if (stack.length) {
          index = stack[stack.length - 2];
          pixel = focus;
        }
      }
      const parent = layers[index];
      let winner, winnerBounds, winnerPatch;
      let best = -0.0001;
      for (let i = 0; i < OFFSPRING; i++) {
        // Refit the color of an existing shape while the scene is changing.
        const child = this.liveBoost && parent && i === 3 ? parent.slice() : this.mutate(parent, i >= 2, pixel);
        const box = triangleBounds(child, width, height);
        const patch = union(bounds[index], box);
        const score = this.evaluate(index, child, patch);
        this.evaluations++;
        if (score >= best) continue;
        winner = child;
        winnerBounds = box;
        winnerPatch = patch;
        best = score;
      }
      if (winner) {
        this.evaluate(index, winner, winnerPatch, true);
        layers[index] = winner;
        bounds[index] = winnerBounds;
      }

      // Start the next layer after the current one stalls or exhausts its search budget.
      if (growing && layers[index]) {
        this.addAge++;
        this.addStall = winner ? 0 : this.addStall + 1;
        const coarse = layers.length < 25;
        if (this.addStall >= (coarse ? 26 : 11) || this.addAge >= (coarse ? 115 : 44)) {
          this.addStall = 0;
          this.addAge = 0;
        }
      }
      this.generation++;
    }

    snapshot() {
      const { runId, width, height, background, baseline, generation, evaluations, error } = this;
      return {
        runId, width, height, background, baseline, generation, evaluations, error: Math.max(0, error),
        triangles: this.layers.slice()
      };
    }
  }

  function createPSNRMeter(makeCanvas, { width, height, preview }) {
    // Downsample a larger vector render so small triangles are measured as they appear on screen.
    const render = makeCanvas(width * 3, height * 3);
    const canReuseCanvas = typeof HTMLCanvasElement === "function" && render instanceof HTMLCanvasElement;
    const renderCtx = render.getContext("2d", { alpha: false });
    const sample = makeCanvas(width, height).getContext("2d", { alpha: false, willReadFrequently: true });
    return (snapshot, target) => {
      drawIndividual(renderCtx, snapshot, render.width, render.height);
      sample.drawImage(render, 0, 0, width, height);
      const actual = sample.getImageData(0, 0, width, height).data;
      let error = 0;
      for (let i = 0; i < actual.length; i += 4) {
        error += (actual[i] - target[i]) ** 2 + (actual[i + 1] - target[i + 1]) ** 2
          + (actual[i + 2] - target[i + 2]) ** 2;
      }
      const mse = error / (3 * width * height);
      let frame;
      if (preview) frame = canReuseCanvas ? render : render.transferToImageBitmap?.();
      return {
        psnr: mse ? 10 * Math.log10(255 ** 2 / mse) : Infinity,
        preview: frame
      };
    };
  }

  function createRunner(makeCanvas, emit, frameBudget) {
    let engine;
    let measurePSNR;
    let running = false;
    let timer;
    let last = 0;
    let lastEvaluation = 0;
    let rate = 0;
    let limit = Infinity;
    let stepInterval = 0;
    let nextStepAt = 0;
    let trim;
    let pendingCount;
    let pendingWeights;
    let pendingTarget;

    function publish(trimmed = false) {
      const snapshot = engine.snapshot();
      emit({
        ...snapshot, rate, trimmed, mutationMultiplier: engine.mutationMultiplier(),
        replacementChance: engine.replacementChance(), ...measurePSNR(snapshot, engine.target)
      });
    }

    function pause() {
      running = false;
      clearTimeout(timer);
    }

    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(tick, 0);
    }

    function advanceTrim(deadline) {
      // Keep stepping and publishing suspended until the layer indices are compacted.
      while (performance.now() < deadline) {
        if (!trim.next().done) continue;
        if (pendingWeights) engine.setWeights(pendingWeights);
        trim = pendingCount === undefined ? undefined : engine.setCount(pendingCount);
        pendingCount = pendingWeights = undefined;
        if (!trim) {
          if (pendingTarget) engine.setLiveTarget(pendingTarget.target, pendingTarget.type === "live-target");
          pendingTarget = undefined;
          publish(true);
        }
        break;
      }
      if (trim || running) schedule();
    }

    function tick() {
      const started = performance.now();
      const deadline = started + frameBudget;
      if (trim) {
        advanceTrim(deadline);
        return;
      }
      if (engine.liveBoost) engine.updateLiveBoost(started);
      // Limit catch-up after the browser or another operation delays the timer.
      nextStepAt = Math.max(nextStepAt, started - frameBudget);
      while (engine.evaluations < limit && nextStepAt <= started && performance.now() < deadline) {
        engine.step();
        nextStepAt += stepInterval;
      }

      const now = performance.now();
      if (now - last >= (engine.evaluations < 2000 ? 100 : 180) || engine.evaluations >= limit) {
        rate = (engine.evaluations - lastEvaluation) * 1000 / Math.max(1, now - last);
        last = now;
        lastEvaluation = engine.evaluations;
        publish();
      }
      if (running && engine.evaluations < limit) {
        timer = setTimeout(tick, Math.max(0, Math.ceil(nextStepAt - performance.now())));
      } else {
        pause();
      }
    }

    return message => {
      if (message.type === "init") {
        pause();
        trim = pendingCount = pendingWeights = pendingTarget = undefined;
        engine = new Evolution(message);
        measurePSNR = createPSNRMeter(makeCanvas, message);
        stepInterval = OFFSPRING * 1000 / EVALUATION_RATES[message.speed ?? EVALUATION_RATES.length - 1];
        rate = 0;
        publish();
      } else if (message.type === "start" && !running) {
        limit = message.limit ?? Infinity;
        running = true;
        last = nextStepAt = performance.now();
        lastEvaluation = engine.evaluations;
        schedule();
      } else if (message.type === "pause") {
        pause();
        if (trim) schedule();
        else publish();
      } else if (message.type === "weights") {
        if (trim) pendingWeights = message.weights;
        else engine.setWeights(message.weights);
      } else if ((message.type === "live-target" || message.type === "end-live") && message.runId === engine.runId) {
        if (trim) pendingTarget = message;
        else {
          engine.setLiveTarget(message.target, message.type === "live-target");
          if (!running) publish();
        }
      } else if (message.type === "strength") {
        engine.strength = message.strength;
      } else if (message.type === "count") {
        if (trim) {
          pendingCount = message.count;
        } else {
          trim = engine.setCount(message.count);
          if (trim) schedule();
        }
      } else if (message.type === "speed") {
        stepInterval = OFFSPRING * 1000 / EVALUATION_RATES[message.speed];
        nextStepAt = performance.now();
        if (running) schedule();
      }
    };
  }

  globalThis.PortraitEvolution = { drawIndividual, createRunner, paintWeights };
})();
