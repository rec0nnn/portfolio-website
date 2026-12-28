// The background: a Peter de Jong attractor, a chaotic equation drawn as a cloud of points.
//
//   x' = sin(a y) - cos(b x)
//   y' = sin(c x) - cos(d y)
//
// The four numbers a, b, c, d decide the shape. The pointer nudges them, so the whole shape bends
// as it moves, and a click changes to another set. Points near the pointer are dragged along.
// The graphics card does the work, and it stops once the page has been left alone for a while.

(() => {
  const SHAPES = [
    [1.4, -2.3, 2.4, -2.1],
    [2.01, -2.53, 1.61, -0.33],
    [-2.24, 0.43, -0.65, -2.43],
    [-0.827, -1.637, 1.659, -0.943],
    [1.641, 1.902, 0.316, 1.525],
    [-2.7, -0.09, -0.86, -2.2],
    [0.97, -1.899, 1.381, -1.506],
  ];
  const MOST_POINTS = 400000; // per frame; slower computers get fewer
  const FEWEST_POINTS = 50000;
  const AWAKE = 20; // seconds it keeps drifting after the last movement
  const SETTLE_FRAMES = 90; // extra frames that smooth the picture before it stops
  const DRAG_PX = 6; // a press that moves further than this is a drag, not a click

  const canvas = document.getElementById('attractor');
  const main = document.querySelector('main');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'low-power' });
  if (!gl) return; // the page is fine on plain black

  const POINTS_VERTEX = `#version 300 es
    precision highp float;
    uniform uint frame;
    uniform vec4 shape;
    uniform vec2 size, centre, pointer, wind;
    uniform float zoom, reach, hold;

    uvec2 scramble(uvec2 v) { // pcg2d: random numbers from the point and frame number
      v = v * 1664525u + 1013904223u;
      v.x += v.y * 1664525u; v.y += v.x * 1664525u;
      v ^= v >> 16u;
      v.x += v.y * 1664525u; v.y += v.x * 1664525u;
      return v ^ (v >> 16u);
    }

    void main() {
      vec2 random = vec2(scramble(uvec2(uint(gl_VertexID), frame))) / 4294967295.0;
      vec2 p = random * 4.0 - 2.0;
      for (int i = 0; i < 14; i++) {
        p = vec2(sin(shape.x * p.y) - cos(shape.y * p.x), sin(shape.z * p.x) - cos(shape.w * p.y));
      }
      vec2 at = centre + p * zoom;
      vec2 away = at - pointer;
      float near = exp(-dot(away, away) / (reach * reach));
      at += wind * near * (0.35 + random.x) + away * near * hold;
      gl_Position = vec4(at / size * vec2(2, -2) + vec2(-1, 1), 0, 1);
      gl_PointSize = 1.0;
    }`;
  const POINTS_FRAGMENT = `#version 300 es
    precision mediump float;
    out vec4 colour;
    void main() { colour = vec4(1); }`;

  const SCREEN_VERTEX = `#version 300 es
    void main() { gl_Position = vec4(vec2[3](vec2(-1), vec2(3, -1), vec2(-1, 3))[gl_VertexID], 0, 1); }`;
  const SCREEN_FRAGMENT = `#version 300 es
    precision highp float;
    uniform sampler2D counts;
    uniform float exposure, textEdge, fade;
    out vec4 colour;
    void main() {
      float count = texelFetch(counts, ivec2(gl_FragCoord.xy), 0).r;
      float light = pow(1.0 - exp(-count * exposure), 0.8);
      // Behind the text the brightest grey is #676767, which keeps the words above 4.5:1 contrast.
      float brightest = mix(0.4, 0.78, smoothstep(textEdge, textEdge + fade, gl_FragCoord.x));
      colour = vec4(vec3(mix(0.0824, brightest, light)), 1);
    }`;

  // ---- Graphics setup ----

  let points, screen, texture, target;

  function program(vertex, fragment) {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const uniforms = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const { name } = gl.getActiveUniform(p, i);
      uniforms[name] = gl.getUniformLocation(p, name);
    }
    return { p, ...uniforms };
  }

  function setup() {
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return false;
    points = program(POINTS_VERTEX, POINTS_FRAGMENT);
    screen = program(SCREEN_VERTEX, SCREEN_FRAGMENT);
    texture = gl.createTexture();
    target = gl.createFramebuffer();
    gl.bindVertexArray(gl.createVertexArray());
    return true;
  }

  // ---- State ----

  let width = 0;
  let height = 0;
  let ratio = 1; // canvas pixels per page pixel
  let current = 0;
  let shape = [...SHAPES[current]];
  let middle = middleOf(shape); // the centre of the shape, which is kept in the same place
  let home = { ...middle };
  let lean = { x: 0, y: 0 }; // where the pointer is, -1 to 1, following it slowly
  let leanTo = { x: 0, y: 0 };
  let pointer = { x: -9999, y: -9999 };
  let wind = { x: 0, y: 0 };
  let hold = 0; // how strongly the pointer pushes points away, 0 to 1
  let drift = 0;
  let lastInput = 0;
  let total = 0; // points added so far, less the ones that have faded
  let amount = 200000;
  let frame = 0;
  let count = 0;
  let lastTime = 0;
  let settling = 0;
  let slowness = 1 / 60;

  /** The average position of the shape's points. */
  function middleOf([a, b, c, d]) {
    const steps = 4000;
    let [x, y, sumX, sumY] = [0.1, 0.1, 0, 0];
    for (let i = 0; i < steps; i++) {
      [x, y] = [Math.sin(a * y) - Math.cos(b * x), Math.sin(c * x) - Math.cos(d * y)];
      sumX += x;
      sumY += y;
    }
    return { x: sumX / steps, y: sumY / steps };
  }

  function layout() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(2.6e6 / (width * height)));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, canvas.width, canvas.height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    total = 0;
    if (reducedMotion.matches) drawStill();
    else wake();
  }

  // ---- Drawing ----

  /** Fades what is there by `keep`, adds a fresh batch of points and shows the result. */
  function render(keep) {
    const wide = width > 900;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.enable(gl.BLEND);

    if (keep < 1) {
      gl.useProgram(screen.p);
      gl.blendColor(0, 0, 0, keep);
      gl.blendFunc(gl.ZERO, gl.CONSTANT_ALPHA);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.useProgram(points.p);
    gl.blendFunc(gl.ONE, gl.ONE);
    const [a, b, c, d] = shape;
    gl.uniform1ui(points.frame, count++);
    gl.uniform4f(
      points.shape,
      a + 0.32 * lean.x + 0.1 * Math.sin(drift * 0.31),
      b + 0.32 * lean.y + 0.1 * Math.sin(drift * 0.23 + 1),
      c - 0.28 * lean.y + 0.1 * Math.sin(drift * 0.27 + 2),
      d + 0.28 * lean.x + 0.1 * Math.sin(drift * 0.19 + 3),
    );
    gl.uniform2f(points.size, width, height);
    const zoom = wide ? Math.max(height * 0.28, width * 0.165) : Math.max(height, width) * 0.27;
    gl.uniform2f(points.centre, width * (wide ? 0.72 : 0.5) - middle.x * zoom, height * 0.5 - middle.y * zoom);
    gl.uniform2f(points.pointer, pointer.x, pointer.y);
    gl.uniform2f(points.wind, wind.x, wind.y);
    gl.uniform1f(points.zoom, zoom);
    gl.uniform1f(points.reach, 150);
    gl.uniform1f(points.hold, hold * 0.45);
    gl.drawArrays(gl.POINTS, 0, amount);
    total = total * keep + amount;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND);
    gl.useProgram(screen.p);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1f(screen.exposure, (0.22 * canvas.width * canvas.height) / total);
    const edge = main.getBoundingClientRect().right;
    gl.uniform1f(screen.textEdge, edge * ratio);
    gl.uniform1f(screen.fade, 0.16 * width * ratio);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function drawStill() {
    amount = MOST_POINTS;
    for (let i = 0; i < 12; i++) render(i ? 1 : 0);
  }

  // ---- Movement ----

  function wake() {
    lastInput = performance.now();
    settling = 0;
    if (frame || !width) return;
    lastTime = 0;
    frame = requestAnimationFrame(step);
  }

  function step(now) {
    const seconds = lastTime ? Math.min((now - lastTime) / 1000, 0.1) : 1 / 60;
    lastTime = now;
    const ease = (time) => 1 - Math.exp(-seconds / time);

    // Fits the number of points to the speed of the computer.
    slowness += (seconds - slowness) * 0.05;
    if (slowness > 0.022) amount = Math.max(FEWEST_POINTS, Math.round(amount * 0.97));
    else if (slowness < 0.018) amount = Math.min(MOST_POINTS, Math.round(amount * 1.01));

    shape = shape.map((n, i) => n + (SHAPES[current][i] - n) * ease(0.55));
    middle.x += (home.x - middle.x) * ease(0.55);
    middle.y += (home.y - middle.y) * ease(0.55);
    lean.x += (leanTo.x - lean.x) * ease(0.35);
    lean.y += (leanTo.y - lean.y) * ease(0.35);
    wind.x -= wind.x * ease(0.28);
    wind.y -= wind.y * ease(0.28);
    hold += ((pointer.x > -9999 ? 1 : 0) - hold) * ease(0.3);

    const quiet = (now - lastInput) / 1000 - AWAKE;
    const awake = Math.max(0, Math.min(1, 1 - quiet / 3));
    drift += seconds * awake;

    if (awake > 0) {
      render(Math.exp(-seconds / 0.13));
      frame = requestAnimationFrame(step);
    } else {
      // Still now: pile up points without fading any, until the grain has gone.
      render(1);
      frame = settling++ < SETTLE_FRAMES ? requestAnimationFrame(step) : 0;
    }
  }

  // ---- Pointer ----

  let press = null;

  function follow(event) {
    if (reducedMotion.matches || !width) return;
    const to = { x: event.clientX, y: event.clientY };
    if (pointer.x > -9999) {
      const limit = (n) => Math.max(-170, Math.min(170, n));
      wind.x = limit(wind.x + (to.x - pointer.x) * 0.55);
      wind.y = limit(wind.y + (to.y - pointer.y) * 0.55);
    }
    pointer = to;
    leanTo = { x: (to.x / width) * 2 - 1, y: (to.y / height) * 2 - 1 };
    wake();
  }

  function letGo() {
    // Leaves the shape where it is, but stops pushing.
    pointer = { x: -9999, y: -9999 };
  }

  function onClick(event) {
    const dragged = press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_PX;
    if (dragged || event.target.closest('a') || !getSelection().isCollapsed) return;
    current = (current + 1 + Math.floor(Math.random() * (SHAPES.length - 1))) % SHAPES.length;
    home = middleOf(SHAPES[current]);
    if (reducedMotion.matches) {
      middle = { ...home };
      shape = [...SHAPES[current]];
      drawStill();
    } else wake();
  }

  // ---- Start ----

  if (!setup()) return;
  const passive = { passive: true };
  window.addEventListener('pointermove', follow, passive);
  window.addEventListener('pointerdown', (event) => {
    press = { x: event.clientX, y: event.clientY };
    follow(event);
  }, passive);
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, (event) => event.pointerType !== 'mouse' && letGo(), passive);
  }
  document.documentElement.addEventListener('pointerleave', letGo);
  document.addEventListener('click', onClick);
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    cancelAnimationFrame(frame);
    frame = 0;
  });
  canvas.addEventListener('webglcontextrestored', () => setup() && layout());
  new ResizeObserver(layout).observe(canvas);
})();
