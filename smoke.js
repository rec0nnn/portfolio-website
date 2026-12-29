// Smoke made of card suits. A small fluid simulation runs on the graphics chip and is drawn as a
// halftone: where the smoke is thicker, the suits are bigger and brighter. It all comes from the
// pointer, apart from one wisp when the page opens. A click lets off a puff. Freshly stirred smoke
// shows the colours of the suits, then fades to grey. It drifts away when nobody is using the page.
(() => {
  const CELL = 11; // pixels between suits
  const ROWS = 160; // height of the simulation; the smoke itself is kept in twice the detail
  const FINE = 2;
  const LINGER = 10; // seconds without any interaction before the smoke starts to clear
  const CLEAR = 12; // seconds it then has to drift away before everything stops

  // Colours of a four-colour deck. Smoke at rest is all the grey of the spades. `quiet` is used behind the text, where each one is dark enough
  // to leave the text at least 4.5:1 contrast.
  const COLOURS = {
    spades: { bright: '#a3a3a3', quiet: '#666666' },
    hearts: { bright: '#cf4a44', quiet: '#b03c37' },
    diamonds: { bright: '#4f7fdc', quiet: '#3a63b8' },
    clubs: { bright: '#3d9c5c', quiet: '#2f7445' },
  };
  const PATHS = {
    spades: 'M50 4C58 21 95 38 95 61C95 74 85 82 75 82C66 82 59 78 54.5 71C55 82 59 90 66 96H34C41 90 45 82 45.5 71C41 78 34 82 25 82C15 82 5 74 5 61C5 38 42 21 50 4Z',
    hearts: 'M50 93C22 69 4 51 4 31C4 16 15 6 28 6C38 6 46 12 50 21C54 12 62 6 72 6C85 6 96 16 96 31C96 51 78 69 50 93Z',
    diamonds: 'M50 2L88 50L50 98L12 50Z',
    clubs: 'M50 4A22 22 0 0 1 67 40A22 22 0 1 1 55 67C56 80 60 89 67 96H33C40 89 44 80 45 67A22 22 0 1 1 33 40A22 22 0 0 1 50 4Z',
  };

  const canvas = document.getElementById('smoke');
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'low-power' });
  if (!gl) return;
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  const VERTEX = `#version 300 es
    out vec2 uv;
    void main() { uv = vec2[3](vec2(0), vec2(2, 0), vec2(0, 2))[gl_VertexID]; gl_Position = vec4(uv * 2.0 - 1.0, 0, 1); }`;
  const head = `#version 300 es
  precision highp float; in vec2 uv; out vec4 c; uniform vec2 cell;`;
  // The simulation has two grids. `flow` is the speed of the air, in cells per second. `smoke` holds
  // the smoke, how recently it was stirred, and its heat. Beyond the screen the air is still and clear.

  // Carries `what` along with the air. Reads between the cells with a sharp (Catmull-Rom) curve,
  // because plain blending would blur the swirls away within seconds.
  const ADVECT = `${head} uniform sampler2D what, flow; uniform float dt; uniform vec3 keep;
    vec4 weigh(float t) { return 0.5 * vec4(t * (-1.0 + t * (2.0 - t)), 2.0 + t * t * (3.0 * t - 5.0), t * (1.0 + t * (4.0 - 3.0 * t)), t * t * (t - 1.0)); }
    void main() {
      vec2 halfway = uv - 0.5 * dt * texture(flow, uv).xy * cell;
      vec2 from = uv - dt * texture(flow, halfway).xy * cell;
      ivec2 size = textureSize(what, 0);
      vec2 g = from * vec2(size) - 0.5;
      ivec2 base = ivec2(floor(g));
      vec4 wx = weigh(fract(g.x)), wy = weigh(fract(g.y));
      vec3 sum = vec3(0), low = vec3(1e5), high = vec3(-1e5);
      for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
        vec3 v = texelFetch(what, clamp(base + ivec2(x, y) - 1, ivec2(0), size - 1), 0).xyz;
        sum += v * wx[x] * wy[y];
        if ((x == 1 || x == 2) && (y == 1 || y == 2)) { low = min(low, v); high = max(high, v); }
      }
      bool outside = any(lessThan(from, vec2(0))) || any(greaterThan(from, vec2(1)));
      c = vec4(outside ? vec3(0) : clamp(sum, low, high) * keep, 1);
    }`;
  // Along the line from a to b: takes away the share `hold` of what is there, then adds `add`.
  const SPLAT = `${head} uniform sampler2D what; uniform vec2 a, b, aspect; uniform vec3 add; uniform float radius, hold, most;
    void main() {
      vec2 p = (uv - a) * aspect, line = (b - a) * aspect;
      vec2 d = p - line * clamp(dot(p, line) / (dot(line, line) + 1e-9), 0.0, 1.0);
      float near = exp(-dot(d, d) / radius);
      c = vec4(min(texture(what, uv).xyz * (1.0 - hold * near) + add * near, most), 1);
    }`;
  // Hot smoke rises and thick cold smoke sinks. Also strengthens small swirls that the grid is too coarse to keep.
  const FORCES = `${head} uniform sampler2D what, flow; uniform float dt;
    float w(vec2 p) { return texture(flow, p + vec2(cell.x, 0)).y - texture(flow, p - vec2(cell.x, 0)).y - texture(flow, p + vec2(0, cell.y)).x + texture(flow, p - vec2(0, cell.y)).x; }
    void main() {
      float here = w(uv);
      vec2 g = vec2(abs(w(uv + vec2(0, cell.y))) - abs(w(uv - vec2(0, cell.y))), abs(w(uv - vec2(cell.x, 0))) - abs(w(uv + vec2(cell.x, 0))));
      vec3 s = texture(what, uv).xyz;
      vec2 v = texture(flow, uv).xy;
      v += g / (length(g) + 0.5) * clamp(here, -50.0, 50.0) * 2.2 * dt; // limited, so swirls cannot feed on themselves
      v.y += (30.0 * s.z - 2.0 * min(s.x, 2.0)) * dt;
      c = vec4(v * min(1.0, 300.0 / (length(v) + 1e-4)), 0, 1);
    }`;
  // Air cannot be squashed, so find the pressure that cancels any squashing and let it push the air.
  // A puff is the exception: there, air is really being added.
  const DIVERGE = `${head} uniform sampler2D flow; uniform vec2 a, aspect; uniform float burst;
    void main() {
      vec2 d = (uv - a) * aspect;
      c = vec4(0.5 * (texture(flow, uv + vec2(cell.x, 0)).x - texture(flow, uv - vec2(cell.x, 0)).x + texture(flow, uv + vec2(0, cell.y)).y - texture(flow, uv - vec2(0, cell.y)).y) - burst * exp(-dot(d, d) / 0.0016));
    }`;
  const sides = `
    float at(vec2 p) { return any(lessThan(p, vec2(0))) || any(greaterThan(p, vec2(1))) ? 0.0 : texture(what, p).x; }
    vec4 sides() { return vec4(at(uv + vec2(cell.x, 0)), at(uv - vec2(cell.x, 0)), at(uv + vec2(0, cell.y)), at(uv - vec2(0, cell.y))); }`;
  const PRESSURE = `${head} uniform sampler2D what, flow; ${sides}
    void main() { c = vec4((dot(sides(), vec4(1)) - texture(flow, uv).x) * 0.25); }`;
  const SETTLE = `${head} uniform sampler2D what, flow; ${sides}
    void main() { vec4 p = sides(); c = vec4(texture(flow, uv).xy - 0.5 * vec2(p.x - p.y, p.z - p.w), 0, 1); }`;
  const list = (kind) => Object.values(COLOURS).map((colour) => {
    const n = parseInt(colour[kind].slice(1), 16);
    return `vec3(${[n >> 16, (n >> 8) & 255, n & 255].map((v) => (v / 255).toFixed(4))})`;
  });
  const SHOW = `${head} uniform sampler2D what, flow; uniform vec2 size; uniform float textEdge, fade, calm;
    const vec3 bright[4] = vec3[4](${list('bright')});
    const vec3 quiet[4] = vec3[4](${list('quiet')});
    void main() {
      vec2 g = uv * size / ${CELL}.0;
      vec2 id = floor(g);
      vec2 here = vec2(0); // smoke, and how recently it was stirred, averaged over the suit's square
      for (int i = 0; i < 4; i++) here += 0.25 * texture(what, (id + vec2(i & 1, i >> 1) * 0.5 + 0.25) * ${CELL}.0 / size).xy;
      float thick = 1.0 - exp(-here.x * 1.25);
      thick = smoothstep(0.03, 0.95, thick);
      int suit = int(fract(sin(dot(id, vec2(12.99, 78.23))) * 43758.5) * 3.999);
      vec2 at = (fract(g) - 0.5) / mix(0.2, 1.15, thick) + 0.5;
      float ink = all(lessThan(abs(at - 0.5), vec2(0.5))) ? texture(flow, vec2((float(suit) + at.x) / 4.0, 1.0 - at.y)).r : 0.0;
      float clear = smoothstep(textEdge, textEdge + fade, gl_FragCoord.x); // 0 behind the text, 1 beside it
      float stirred = smoothstep(0.06, 0.5, here.y);
      vec3 colour = mix(mix(quiet[0], quiet[suit], stirred), mix(bright[0], bright[suit], stirred), clear);
      ink *= mix(0.14, 1.0, thick) * min(1.0, thick * 200.0) * mix(calm, 1.0, clear);
      c = vec4(mix(vec3(0.0824), colour, ink), 1);
    }`;

  function program(fragment) {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const at = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name;
      at[name] = gl.getUniformLocation(p, name);
    }
    return { p, at };
  }

  let passes, glyphs, flow, smoke, press, spread;
  let W = 0, H = 0, width = 0, height = 0, ratio = 1;
  let time = 0, frame = 0, last = 0;
  let idle = 0, feed = 1; // seconds since the last interaction, and how strongly a resting pointer smokes
  const pointer = { x: 0, y: 0, on: false };
  let before = null, pressed = null, burst = null;
  let opening = -0.4; // the opening wisp: waits a moment, runs from 0 to 1, then null

  const buffer = (fine = 1) => {
    const b = { texture: gl.createTexture(), target: gl.createFramebuffer(), w: W * fine, h: H * fine };
    gl.bindTexture(gl.TEXTURE_2D, b.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, b.w, b.h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    for (const k of ['MIN_FILTER', 'MAG_FILTER']) gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${k}`], gl.LINEAR);
    for (const k of ['WRAP_S', 'WRAP_T']) gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${k}`], gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, b.texture, 0);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return b;
  };

  /** Runs one shader over the whole of `to`, or over the screen if `to` is null. */
  function pass(name, to, { what, flow: f, ...numbers }) {
    const { p, at } = passes[name];
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.target : null);
    gl.viewport(0, 0, to ? to.w : canvas.width, to ? to.h : canvas.height);
    [['what', what], ['flow', f]].forEach(([k, t], i) => {
      if (!t || !at[k]) return;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t.texture);
      gl.uniform1i(at[k], i);
    });
    gl.activeTexture(gl.TEXTURE0);
    if (at.cell) gl.uniform2f(at.cell, 1 / W, 1 / H);
    for (const [k, v] of Object.entries(numbers)) {
      if (!at[k]) continue;
      if (Array.isArray(v)) gl[`uniform${v.length}f`](at[k], ...v);
      else gl.uniform1f(at[k], v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Paints a soft line into `flow` (speed x, y) or `smoke` (smoke, colour, heat). See SPLAT. */
  const splat = (which, from, to, add, radius, hold = 0) => {
    const at = (q) => [q.x / width, 1 - q.y / height];
    pass('SPLAT', which[1], { what: which[0], a: at(from), b: at(to), aspect: [width / height, 1], add, radius, hold, most: which === smoke ? 2 : 1e4 });
    which.reverse();
  };

  function setUp() {
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return false;
    gl.bindVertexArray(gl.createVertexArray());
    passes = Object.fromEntries(Object.entries({ ADVECT, SPLAT, FORCES, DIVERGE, PRESSURE, SETTLE, SHOW }).map(([k, f]) => [k, program(f)]));
    const sheet = Object.assign(document.createElement('canvas'), { width: 256, height: 64 });
    const x = sheet.getContext('2d');
    x.fillRect(0, 0, 256, 64);
    x.fillStyle = '#fff';
    Object.keys(COLOURS).forEach((suit, i) => { x.setTransform(0.56, 0, 0, 0.56, i * 64 + 4, 4); x.fill(new Path2D(PATHS[suit])); });
    glyphs = { texture: gl.createTexture() };
    gl.bindTexture(gl.TEXTURE_2D, glyphs.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sheet);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    flow = null;
    return true;
  }

  function layout() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height || gl.isContextLost()) return;
    ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(2.6e6 / (width * height)));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const old = flow && [...flow, ...smoke, ...press, spread];
    const kept = flow && [flow[0], smoke[0]];
    H = ROWS;
    W = Math.max(1, Math.round((H * width) / height));
    flow = [buffer(), buffer()];
    smoke = [buffer(FINE), buffer(FINE)];
    press = [buffer(), buffer()];
    spread = buffer();
    if (old) { // resized: carry the smoke over
      [flow, smoke].forEach((pair, i) => pass('ADVECT', pair[0], { what: kept[i], flow: kept[0], dt: 0, keep: [1, 1, 1] }));
      for (const b of old) { gl.deleteTexture(b.texture); gl.deleteFramebuffer(b.target); }
      wake();
    } else if (opening !== null) {
      wake();
      idle = LINGER - 5; // the opening wisp clears sooner
    }
    draw();
  }

  /** Drags the air from one place to another at the speed of the movement, like a hand, leaving smoke behind. */
  function stroke(from, to, dt, size = 1) {
    const dx = to.x - from.x, dy = to.y - from.y, far = Math.hypot(dx, dy);
    if (!far || !dt) return;
    const speed = Math.min((far * ROWS) / height / dt, 260), share = 1 - Math.exp(-dt * 40);
    splat(flow, from, to, [(dx / far) * speed * share, (-dy / far) * speed * share, 0], 0.0026 * size, share);
    const some = Math.min(1, far / 25);
    splat(smoke, from, to, [0.75 * some, 0, 0.16 * some * size], 0.0014 * size);
    splat(smoke, from, to, [0, 0.8 * some, 0], 0.006 * size); // colours the smoke around it too
  }

  /** Where the opening wisp is, from 0 to 1 along its way up beside the text (behind it on phones). */
  const wisp = (t) => {
    const wide = width > 900, along = 1 - (1 - t) ** 2; // quick at first, so that it rolls up into a swirl
    return {
      x: width * ((wide ? 0.69 : 0.42) + (wide ? 0.09 : 0.16) * Math.sin(along * 2.4)),
      y: height * (0.98 - 0.5 * along),
    };
  };

  function move(dt) {
    if (opening !== null) {
      const next = opening + dt / 0.9;
      if (opening >= 0) stroke(wisp(opening), wisp(Math.min(1, next)), dt, 1.9);
      opening = next < 1 && !pointer.on ? next : null;
    }

    // At rest, the pointer gives off a thin warm wisp that sways as it rises.
    if (pointer.on) {
      splat(smoke, pointer, pointer, [9 * feed * dt, 0, 6 * feed * dt], 0.0007);
      const sway = Math.sin(time * 1.9) + 0.6 * Math.sin(time * 4.3 + 1);
      splat(flow, pointer, pointer, [70 * sway * feed * dt, 60 * feed * dt, 0], 0.0012);
    }

    if (pointer.on && before) stroke(before, pointer, dt);
    before = pointer.on ? { x: pointer.x, y: pointer.y } : null;

    pass('FORCES', flow[1], { what: smoke[0], flow: flow[0], dt });
    flow.reverse();
    pass('DIVERGE', spread, {
      flow: flow[0], aspect: [width / height, 1],
      a: burst ? [burst.x / width, 1 - burst.y / height] : [0, 0], burst: burst ? 130 * burst.left : 0,
    });
    if (burst && (burst.left -= dt) <= 0) burst = null;
    for (let i = 0; i < 26; i++) { pass('PRESSURE', press[1], { what: press[0], flow: spread }); press.reverse(); }
    pass('SETTLE', flow[1], { what: press[0], flow: flow[0] });
    flow.reverse();
    const fade = (rate) => Math.exp(-dt * rate);
    pass('ADVECT', smoke[1], { what: smoke[0], flow: flow[0], dt, keep: [fade(0.24 + 0.5 * (1 - feed)), fade(1.1), fade(0.45)] });
    smoke.reverse();
    pass('ADVECT', flow[1], { what: flow[0], flow: flow[0], dt, keep: [fade(0.3), fade(0.3), 1] });
    flow.reverse();
  }

  const draw = () => pass('SHOW', null, {
    what: smoke[0], flow: glyphs, size: [width, height],
    textEdge: document.querySelector('main').getBoundingClientRect().right * ratio, fade: 0.16 * width * ratio,
    calm: width > 900 ? 0.8 : 0.5, // on phones the text covers everything, so the smoke is fainter
  });

  function wake() {
    idle = 0;
    if (frame || !flow || still.matches) return;
    last = 0;
    frame = requestAnimationFrame(step);
  }

  function step(now) {
    frame = 0;
    if (gl.isContextLost()) return;
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 1 / 60;
    last = now;
    idle += dt; // counted in frames shown, so time spent in another tab does not count
    feed += ((idle < LINGER ? 1 : 0) - feed) * (1 - Math.exp(-dt / 0.9));
    time += dt;
    const parts = dt > 1 / 45 ? 2 : 1; // smaller steps on slow screens
    for (let i = 0; i < parts; i++) move(dt / parts);
    draw();
    if (idle < LINGER + CLEAR) frame = requestAnimationFrame(step);
  }

  function puff(px, py, size = 1) {
    if (!flow || gl.isContextLost()) return;
    const at = { x: px, y: py };
    splat(smoke, at, at, [2, 2, 0.9], 0.003 * size);
    burst = { x: px, y: py, left: 0.25 * Math.sqrt(size) }; // seconds of expanding air
    if (still.matches) { // no movement: show only where the puff ends up
      for (let i = 0; i < 40; i++) { time += 0.05; move(0.05); }
      draw();
    }
    wake();
  }

  if (!setUp()) return;
  const follow = (e) => {
    if (still.matches) return;
    Object.assign(pointer, { x: e.clientX, y: e.clientY, on: true });
    wake();
  };
  const letGo = () => { pointer.on = false; };
  addEventListener('keydown', wake);
  addEventListener('puff', (e) => puff(e.detail.x, e.detail.y, 2.5)); // a big one, asked for by the page
  addEventListener('pointermove', follow, { passive: true });
  addEventListener('pointerdown', (e) => { pressed = { x: e.clientX, y: e.clientY }; follow(e); }, { passive: true });
  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, (e) => { if (e.pointerType !== 'mouse') letGo(); });
  document.documentElement.addEventListener('pointerleave', letGo);
  document.addEventListener('click', (e) => {
    const dragged = pressed && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > 6;
    if (!dragged && !e.target.closest('a, button') && getSelection().isCollapsed) puff(e.clientX, e.clientY);
  });
  still.addEventListener('change', () => { cancelAnimationFrame(frame); frame = 0; letGo(); wake(); });
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); cancelAnimationFrame(frame); frame = 0; flow = null; });
  canvas.addEventListener('webglcontextrestored', () => { if (setUp()) layout(); });
  new ResizeObserver(layout).observe(canvas);
})();
