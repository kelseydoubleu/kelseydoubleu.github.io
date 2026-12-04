/* Flipbook viewer.
 *
 * Pages are bending sheets drawn in WebGL: each leaf is a mesh whose cross
 * section is a circular arc, so a turning page curls, catches the light and
 * drops a shadow on the pages under it. Motion is a damped spring per leaf,
 * which is why you can drag a page, let go half way, or tap ahead several
 * pages without waiting for the last turn to finish.
 *
 * Page art comes from pre-rendered JPGs (see _src/build_book.py). If those are
 * missing or older than the PDF, the PDF is drawn in the browser instead.
 */
(() => {
  'use strict';

  const ROOT = new URL('.', document.currentScript.src).href;   // …/book/
  const PDF_URL = ROOT + 'portfoliofile.pdf';
  const PAGES_URL = ROOT + 'pages/';
  const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';

  const $ = id => document.getElementById(id);
  const stage = $('stage'), canvas = $('gl'), flat = $('flat');
  const nav = $('nav'), info = $('page-info'), prevBtn = $('prev-btn'), nextBtn = $('next-btn');
  const loading = $('loading'), hint = $('hint'), pdfLink = $('pdf-link');

  const EMBED = window.self !== window.top;
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const PI = Math.PI;

  // ── page sources ─────────────────────────────────────────────
  // A source hands back something a texture can be made from: tier 0 is a
  // small preview, tier 1 is the full page.
  class ImagePages {
    constructor(manifest) {
      this.count = manifest.pages;
      const s = manifest.sizes && manifest.sizes[0];
      this.aspect = s ? s[1] / s[0] : 1;
    }
    async load(n, tier) {
      const url = PAGES_URL + (tier ? '' : 's/') + String(n).padStart(3, '0') + '.jpg';
      if (window.createImageBitmap) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(url + ' ' + res.status);
        return createImageBitmap(await res.blob());
      }
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    }
  }

  class PdfPages {
    constructor(url) { this.url = url; this.chain = Promise.resolve(); }
    async open() {
      if (!window.pdfjsLib) {
        await new Promise((ok, bad) => {
          const s = document.createElement('script');
          s.src = PDFJS + 'pdf.min.js';
          s.onload = ok; s.onerror = bad;
          document.head.appendChild(s);
        });
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
      }
      this.doc = await window.pdfjsLib.getDocument(this.url).promise;
      this.count = this.doc.numPages;
      const vp = (await this.doc.getPage(1)).getViewport({ scale: 1 });
      this.aspect = vp.height / vp.width;
      return this;
    }
    load(n, tier) {
      // one page at a time: pdf.js draws on the main thread
      const job = this.chain.then(async () => {
        const page = await this.doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: (tier ? 1600 : 512) / Math.max(base.width, base.height) });
        const c = document.createElement('canvas');
        c.width = Math.round(vp.width); c.height = Math.round(vp.height);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        return c;
      });
      this.chain = job.catch(() => {});
      return job;
    }
  }

  async function pickSource() {
    const custom = new URLSearchParams(location.search).get('pdf');
    if (custom) return new PdfPages(custom).open();
    try {
      const manifest = await (await fetch(PAGES_URL + 'manifest.json', { cache: 'no-cache' })).json();
      if (!manifest.pages) throw new Error('empty manifest');
      // If the PDF was replaced without re-running the build script, the
      // images are out of date: draw the PDF itself instead.
      let stale = false;
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 2500);
        const head = await fetch(PDF_URL, { method: 'HEAD', signal: ctl.signal });
        clearTimeout(timer);
        const len = Number(head.headers.get('content-length'));
        const enc = head.headers.get('content-encoding');
        stale = head.ok && len > 0 && (!enc || enc === 'identity') && manifest.pdfBytes > 0 && len !== manifest.pdfBytes;
      } catch (e) { /* could not check: trust the images */ }
      if (stale) throw new Error('page images are older than the PDF');
      return new ImagePages(manifest);
    } catch (err) {
      console.info('[flipbook] drawing the PDF directly:', err.message);
      return new PdfPages(PDF_URL).open();
    }
  }

  // ── book state ───────────────────────────────────────────────
  let src = null;
  let N = 0;            // pages
  let L = 0;            // leaves: leaf i carries page 2i+1 on its front, 2i+2 on its back
  let maxTurned = 0;
  let ASPECT = 1;       // page height / width
  let turned = 0;       // how many leaves should be lying on the left
  let page = 1;         // page in view, used in single-page layout
  let single = false;   // one page at a time (phones held upright)
  let t = [], vel = [], skew = [];   // per leaf: turn 0 → 1, its velocity, corner lead

  const BEND = REDUCED ? 0.5 : 2.1;
  const SKEW = REDUCED ? 0 : 0.13;
  const GAP = 0.05;     // closest two leaves may follow each other
  const CAM_D = 4.6;    // camera distance, in page widths

  let W = 0, H = 0, DPR = 1, S = 100;       // css size, pixel ratio, css px per page width
  const cam = { x: 0, v: 0 };
  const zoom = { z: 1, x: 0, y: 0, tz: 1, tx: 0, ty: 0 };
  let leftExt = 0, rightExt = 1;            // how far the book reaches either side of the spine
  let drag = null, peek = null;

  // where a leaf's free edge is, for a given turn (mid-height row)
  function arcEdge(tt) {
    const c = BEND * Math.sin(PI * tt) * (1 - 1.6 * tt);
    const th = PI * tt - 0.5 * c;
    if (Math.abs(c) < 1e-3) return [Math.cos(th), Math.sin(th)];
    return [(Math.sin(th + c) - Math.sin(th)) / c, (Math.cos(th) - Math.cos(th + c)) / c];
  }

  function layout() {
    W = stage.clientWidth; H = stage.clientHeight;
    single = W < 720 || W < H * 1.05;
    DPR = Math.min(window.devicePixelRatio || 1, single ? 3 : 2);
    const availH = H - 156;
    if (single) {
      S = Math.floor(Math.min(W - 24, availH / ASPECT));
    } else {
      S = Math.floor(Math.min((W - 112) / 2, availH / ASPECT) * 0.92);
      S = Math.min(S, Math.floor((H - 24) / (ASPECT * CAM_D / (CAM_D - 1))));   // room for a page mid-air
    }
    S = Math.max(S, 80);
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    if (flat) flat.classList.toggle('single', single);
  }

  function setMode() {
    const was = single;
    layout();
    if (was === single) return;
    if (single) page = clamp(turned === 0 ? 1 : 2 * turned + 1, 1, N);
    else turned = clamp(Math.floor(page / 2), 0, maxTurned);
    cam.v = 0;
  }

  function step(dir) {
    if (!N) return;
    resetZoom();
    if (single) {
      page = clamp(page + dir, 1, N);
      turned = Math.floor(page / 2);
    } else {
      turned = clamp(turned + dir, 0, maxTurned);
    }
    changed();
  }

  function jump(toPage) {
    resetZoom();
    page = clamp(toPage, 1, N);
    turned = clamp(Math.floor(page / 2), 0, maxTurned);
    changed();
  }

  function label() {
    if (single) return `${page} / ${N}`;
    const l = 2 * turned, r = 2 * turned + 1;
    if (turned === 0) return `1 / ${N}`;
    if (r > N) return `${l} / ${N}`;
    return `${l}–${r} / ${N}`;
  }

  function changed() {
    info.textContent = label();
    const atStart = single ? page <= 1 : turned <= 0;
    const atEnd = single ? page >= N : turned >= maxTurned;
    prevBtn.disabled = atStart;
    nextBtn.disabled = atEnd;
    canvas.setAttribute('aria-label', `Portfolio book, showing ${label().replace('–', ' and ').replace(' / ', ' of ')}`);
    if (!EMBED) {
      const p = single ? page : (turned === 0 ? 1 : 2 * turned);
      try { history.replaceState(null, '', p > 1 ? '#p=' + p : location.pathname + location.search); } catch (e) {}
    }
    hint.classList.remove('on');
    view.changed();
    wake();
  }

  // ── motion ───────────────────────────────────────────────────
  function update(dt) {
    let moving = false;
    const K = REDUCED ? 500 : 62, C = REDUCED ? 45 : 13.2;

    for (let i = 0; i < L; i++) {
      let target = i < turned ? 1 : 0, k = K, c = C;
      if (drag && drag.leaf === i && drag.moved) { target = drag.t; k = 520; c = 46; }
      else if (peek && peek.leaf === i) { target = peek.t; k = 150; c = 24; }
      if (t[i] === target && vel[i] === 0) continue;
      vel[i] += (k * (target - t[i]) - c * vel[i]) * dt;
      t[i] += vel[i] * dt;
      if (t[i] <= 0 && target <= 0.001) { t[i] = 0; vel[i] = 0; }
      else if (t[i] >= 1 && target >= 0.999) { t[i] = 1; vel[i] = 0; }
      else if (Math.abs(target - t[i]) < 0.0004 && Math.abs(vel[i]) < 0.004) { t[i] = target; vel[i] = 0; }
      if (t[i] <= 0) { t[i] = 0; if (vel[i] < 0) vel[i] = 0; }
      if (t[i] >= 1) { t[i] = 1; if (vel[i] > 0) vel[i] = 0; }
      if (t[i] !== target) moving = true;
      if ((t[i] === 0 || t[i] === 1) && !(drag && drag.leaf === i)) skew[i] = SKEW;
    }

    // leaves keep their order: one can follow another, never pass through it
    for (let i = 0; i < L - 1; i++) {
      if (t[i] >= 1 || t[i + 1] <= 0) continue;
      const most = Math.max(0, t[i] - GAP);
      if (t[i + 1] <= most) continue;
      const back = i >= turned;                    // both heading back to the right
      if (back) { t[i] = Math.min(1, t[i + 1] + GAP); vel[i] = Math.max(vel[i], vel[i + 1]); }
      else { t[i + 1] = most; vel[i + 1] = Math.min(vel[i + 1], vel[i]); }
      moving = true;
    }

    // how far the book reaches on each side (drives camera and ground shadow)
    let l = 0, r = 0;
    for (let i = 0; i < L; i++) {
      if (t[i] >= 1) { l = 1; continue; }
      if (t[i] <= 0) { r = 1; break; }
      const xe = arcEdge(t[i])[0];
      if (xe < 0) l = Math.max(l, -xe); else r = Math.max(r, xe);
    }
    leftExt = l; rightExt = r;

    // camera
    if (single) {
      if (drag && drag.pan != null) { cam.x = drag.pan; cam.v = 0; moving = true; }
      else {
        const goal = page % 2 ? 0.5 : -0.5;
        const k = REDUCED ? 400 : 74, c = REDUCED ? 40 : 17;
        cam.v += (k * (goal - cam.x) - c * cam.v) * dt;
        cam.x += cam.v * dt;
        if (Math.abs(goal - cam.x) < 0.0005 && Math.abs(cam.v) < 0.003) { cam.x = goal; cam.v = 0; }
        else moving = true;
      }
    } else {
      cam.x = (rightExt - leftExt) / 2; cam.v = 0;
    }

    // zoom eases toward its target
    const f = 1 - Math.exp(-dt * 16);
    for (const [a, b] of [['z', 'tz'], ['x', 'tx'], ['y', 'ty']]) {
      const d = zoom[b] - zoom[a];
      if (Math.abs(d) > 0.0005) { zoom[a] += d * f; moving = true; } else zoom[a] = zoom[b];
    }
    canvas.classList.toggle('zoomed', zoom.tz > 1.02);
    return moving;
  }

  function resetZoom() { zoom.tz = 1; zoom.tx = 0; zoom.ty = 0; }

  function clampZoom() {
    zoom.tz = clamp(zoom.tz, 1, 4);
    const k = 1 - 1 / zoom.tz;
    zoom.tx = clamp(zoom.tx, (-leftExt - cam.x) * k, (rightExt - cam.x) * k);
    zoom.ty = clamp(zoom.ty, -ASPECT / 2 * k, ASPECT / 2 * k);
  }

  // css pixel → book space (page width = 1, spine at x = 0, y up)
  function toBook(px, py, z = zoom.z, zx = zoom.x, zy = zoom.y) {
    const s = S * z;
    return [(px - W / 2) / s + cam.x + zx, -(py - (H / 2 - CENTER_Y)) / s + zy];
  }
  const CENTER_Y = 8;   // book sits a touch above centre, clear of the controls

  // ── WebGL view ───────────────────────────────────────────────
  const VS = `
attribute vec2 aUV;
uniform vec4 uLeaf;     // turn, bend, corner lead, z offset
uniform vec4 uCam;      // x, y, device px per unit, distance
uniform vec4 uView;     // half width, half height (device px), centre offset (ndc)
uniform vec2 uShape;    // page height, width scale
varying vec2 vUV;
varying float vTheta;
const float PI = 3.14159265;
vec2 leafArc(float v, vec3 leaf) {
  float p = clamp(leaf.x + leaf.z * (v - 0.5) * sin(PI * leaf.x), 0.0, 1.0);
  float c = leaf.y * sin(PI * p) * (1.0 - 1.6 * p);
  return vec2(PI * p - 0.5 * c, c);
}
void main() {
  vec2 arc = leafArc(aUV.y, uLeaf.xyz);
  float u = aUV.x * uShape.y, th = arc.x, c = arc.y, x, z;
  if (abs(c) < 0.001) { x = u * cos(th); z = u * sin(th); }
  else { x = (sin(th + c * u) - sin(th)) / c; z = (cos(th) - cos(th + c * u)) / c; }
  z += uLeaf.w;
  float y = (0.5 - aUV.y) * uShape.x;
  float w = (uCam.w - z) / uCam.w;
  vec2 rel = (vec2(x, y) - uCam.xy) * uCam.z / uView.xy;
  gl_Position = vec4(rel + uView.zw * w, -z * 0.4 * w, w);
  vUV = aUV;
  vTheta = th + c * aUV.x;
}`;

  const FS = `
precision highp float;
uniform sampler2D uFront, uBack;
uniform vec4 uCast;     // leaf casting a shadow on this page: turn, bend, corner lead, strength
uniform vec4 uLook;     // one device px in page units, gutter, edge line, sheen
uniform vec2 uShape;
uniform float uSide;    // +1 resting right page, -1 resting left page, 0 in the air
varying vec2 vUV;
varying float vTheta;
const float PI = 3.14159265;
vec2 leafArc(float v, vec3 leaf) {
  float p = clamp(leaf.x + leaf.z * (v - 0.5) * sin(PI * leaf.x), 0.0, 1.0);
  float c = leaf.y * sin(PI * p) * (1.0 - 1.6 * p);
  return vec2(PI * p - 0.5 * c, c);
}
void main() {
  bool front = gl_FrontFacing;
  vec3 a = texture2D(uFront, vUV, -0.5).rgb;
  vec3 b = texture2D(uBack, vec2(1.0 - vUV.x, vUV.y), -0.5).rgb;
  vec3 col = front ? a : b;

  vec3 n = vec3(-sin(vTheta), 0.0, cos(vTheta));
  if (!front) n = -n;
  vec3 L = normalize(vec3(-0.20, 0.22, 1.0));
  float lit = min(0.72 + 0.28 * max(dot(n, L), 0.0) / L.z, 1.03);

  float u = vUV.x;
  float gutter = 1.0 - uLook.y * (0.17 * exp(-u / 0.016) + 0.07 * exp(-u / 0.09));

  float e = min(min(u, 1.0 - u), min(vUV.y, 1.0 - vUV.y) * uShape.x);
  float edge = 1.0 - uLook.z * (1.0 - smoothstep(0.0, 1.5 * uLook.x, e));

  float shadow = 0.0;
  if (uCast.w > 0.0 && uSide != 0.0) {
    vec2 arc = leafArc(vUV.y, uCast.xyz);
    float xe, ze;
    if (abs(arc.y) < 0.001) { xe = cos(arc.x); ze = sin(arc.x); }
    else { xe = (sin(arc.x + arc.y) - sin(arc.x)) / arc.y; ze = (cos(arc.x) - cos(arc.x + arc.y)) / arc.y; }
    float xs = xe + 0.22 * ze;                       // light comes from the upper left
    float dist = uSide > 0.0 ? u - xs : xs + u;
    float blur = 0.02 + 0.30 * ze;
    float amt = uCast.w * (0.12 + 0.88 * smoothstep(0.0, 0.3, ze));
    shadow = amt * (dist < 0.0 ? 1.0 : exp(-dist / blur));
  }

  vec3 r = reflect(-L, n);
  float sheen = (pow(max(r.z, 0.0), 26.0) - pow(L.z, 26.0)) * uLook.w;

  gl_FragColor = vec4(col * lit * gutter * edge * (1.0 - shadow) + sheen, 1.0);
}`;

  const GROUND_VS = `attribute vec2 aPos; void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;
  const GROUND_FS = `
precision highp float;
uniform vec4 uCam;
uniform vec4 uView;
uniform vec4 uExt;      // reach left, reach right, half height, strength
void main() {
  vec2 ndc = gl_FragCoord.xy / uView.xy - 1.0 - uView.zw;
  vec2 p = ndc * uView.xy / uCam.z + uCam.xy;
  vec2 c = vec2((uExt.y - uExt.x) * 0.5 + 0.003, -0.006);
  vec2 q = abs(p - c) - vec2((uExt.x + uExt.y) * 0.5, uExt.z);
  float d = max(length(max(q, 0.0)) + min(max(q.x, q.y), 0.0), 0.0);
  float a = uExt.w * (0.10 * exp(-d / 0.006) + 0.10 * exp(-d / 0.030) + 0.035 * exp(-d / 0.11));
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}`;

  const NX = 48, NY = 10;

  class GLView {
    constructor(gl) { this.gl = gl; this.tex = new Map(); this.uploads = []; this.inflight = 0; this.init(); }

    init() {
      const gl = this.gl;
      this.gl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
      const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
      this.aniso = aniso ? [aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT))] : null;

      const prog = (vs, fs) => {
        const p = gl.createProgram();
        for (const [type, text] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
          const s = gl.createShader(type);
          gl.shaderSource(s, text); gl.compileShader(s);
          if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
          gl.attachShader(p, s);
        }
        gl.bindAttribLocation(p, 0, vs.includes('aUV') ? 'aUV' : 'aPos');
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        const u = {};
        const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < count; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
        return { p, u };
      };
      this.leaf = prog(VS, FS);
      this.ground = prog(GROUND_VS, GROUND_FS);

      const uv = new Float32Array((NX + 1) * (NY + 1) * 2);
      let k = 0;
      for (let j = 0; j <= NY; j++) for (let i = 0; i <= NX; i++) { uv[k++] = i / NX; uv[k++] = j / NY; }
      const idx = new Uint16Array(NX * NY * 6);
      k = 0;
      for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
        const tl = j * (NX + 1) + i, tr = tl + 1, bl = tl + NX + 1, br = bl + 1;
        idx[k++] = tl; idx[k++] = bl; idx[k++] = tr; idx[k++] = tr; idx[k++] = bl; idx[k++] = br;
      }
      this.uvBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
      this.idxBuf = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
      this.triBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.triBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

      this.blank = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.blank);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);

      gl.clearColor(1, 1, 1, 1);
      gl.depthFunc(gl.LEQUAL);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      const small = Math.min(window.innerWidth, window.innerHeight) < 720;
      this.maxHi = small ? 6 : 12;       // full-size pages kept on the GPU
      this.hiRadius = small ? 2.6 : 5.5; // how far ahead, in pages, to fetch them
    }

    // ── textures ──
    rec(n) {
      let r = this.tex.get(n);
      if (!r) { r = { t: [null, null], s: [0, 0] }; this.tex.set(n, r); }   // s: 0 none, 1 loading, 2 ready
      return r;
    }
    pageTex(n) {
      if (n < 1 || n > N) return this.blank;
      const r = this.tex.get(n);
      return (r && (r.t[1] || r.t[0])) || this.blank;
    }
    center() { return single ? page : 2 * turned + 0.5; }
    nextJob() {
      const c = this.center();
      let best = null, bestScore = 1e9;
      for (let n = 1; n <= N; n++) {
        const r = this.rec(n), d = Math.abs(n - c);
        if (r.s[0] === 0) { const sc = (d <= 4.5 ? 0 : 300) + d; if (sc < bestScore) { bestScore = sc; best = [n, 0]; } }
        if (r.s[1] === 0 && d <= this.hiRadius) { const sc = (d <= 1.6 ? 50 : 100) + d; if (sc < bestScore) { bestScore = sc; best = [n, 1]; } }
      }
      return best;
    }
    pump() {
      while (this.inflight < 4) {
        const job = this.nextJob();
        if (!job) return;
        const [n, tier] = job, r = this.rec(n), source = src;
        r.s[tier] = 1; this.inflight++;
        source.load(n, tier).then(
          img => { if (source === src) { this.uploads.push({ n, tier, img }); wake(); } },
          () => { setTimeout(() => { if (source === src) { r.s[tier] = 0; this.pump(); } }, 4000); }
        ).finally(() => { this.inflight--; this.pump(); });
      }
    }
    changed() { this.pump(); }
    upload(job) {
      const gl = this.gl, r = this.rec(job.n);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, job.img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const pot = v => (v & (v - 1)) === 0;
      if (this.gl2 || (pot(job.img.width) && pot(job.img.height))) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        if (this.aniso) gl.texParameterf(gl.TEXTURE_2D, this.aniso[0], this.aniso[1]);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
      if (job.img.close) job.img.close();
      if (r.t[job.tier]) gl.deleteTexture(r.t[job.tier]);
      r.t[job.tier] = tex; r.s[job.tier] = 2;
      if (job.tier === 1) this.evict();
    }
    evict() {
      const c = this.center();
      const hi = [...this.tex].filter(([, r]) => r.t[1]).sort((a, b) => Math.abs(b[0] - c) - Math.abs(a[0] - c));
      while (hi.length > this.maxHi) {
        const [n, r] = hi.shift();
        if (Math.abs(n - c) <= this.hiRadius) break;
        this.gl.deleteTexture(r.t[1]); r.t[1] = null; r.s[1] = 0;
      }
    }
    // Small previews go straight in. Full pages wait for a still moment (one
    // per frame) so a texture upload never lands in the middle of a turn.
    flushUploads(moving) {
      if (!this.uploads.length) return false;
      let small = 0, big = 0;
      const keep = [];
      for (const job of this.uploads) {
        const bare = !this.rec(job.n).t[0] && !this.rec(job.n).t[1];
        if (job.tier === 0 ? small < 4 : (big < 1 && (!moving || bare))) { this.upload(job); job.tier === 0 ? small++ : big++; }
        else keep.push(job);
      }
      this.uploads = keep;
      return true;
    }

    // ── drawing ──
    drawLeaf(i, turn, bend, lead, z, side, cast, gutter, edge, sheen, grow) {
      const gl = this.gl, u = this.leaf.u;
      gl.uniform4f(u.uLeaf, turn, bend, lead, z);
      gl.uniform2f(u.uShape, ASPECT, grow || 1);
      gl.uniform1f(u.uSide, side);
      if (cast) gl.uniform4f(u.uCast, cast[0], BEND, cast[1], 0.24); else gl.uniform4f(u.uCast, 0, 0, 0, 0);
      gl.uniform4f(u.uLook, this.px, gutter, edge, sheen);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, i < 0 ? this.blank : this.pageTex(2 * i + 1));
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, i < 0 ? this.blank : this.pageTex(2 * i + 2));
      gl.drawElements(gl.TRIANGLES, NX * NY * 6, gl.UNSIGNED_SHORT, 0);
    }

    render() {
      const gl = this.gl;
      const s = S * DPR * zoom.z;
      const cx = cam.x + zoom.x, cy = zoom.y;
      this.px = 1 / s;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const hw = canvas.width / 2, hh = canvas.height / 2, offY = CENTER_Y * DPR / hh;

      // soft shadow on the table
      gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
      gl.useProgram(this.ground.p);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.triBuf);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.uniform4f(this.ground.u.uCam, cx, cy, s, CAM_D);
      gl.uniform4f(this.ground.u.uView, hw, hh, 0, offY);
      gl.uniform4f(this.ground.u.uExt, leftExt, rightExt, ASPECT / 2, 1 / (zoom.z * zoom.z));   // fades out when zoomed in
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.enable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      gl.useProgram(this.leaf.p);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.uniform4f(this.leaf.u.uCam, cx, cy, s, CAM_D);
      gl.uniform4f(this.leaf.u.uView, hw, hh, 0, offY);
      gl.uniform1i(this.leaf.u.uFront, 0); gl.uniform1i(this.leaf.u.uBack, 1);

      let ls = -1, rs = L;
      while (ls + 1 < L && t[ls + 1] >= 1) ls++;
      while (rs - 1 > ls && t[rs - 1] <= 0) rs--;

      // the rest of the block, fanned a hair at the fore-edge
      const fan = (count, turn) => {
        const steps = Math.min(4, Math.ceil(count / Math.max(L, 1) * 4));
        for (let k = steps; k >= 1; k--) this.drawLeaf(-1, turn, 0, 0, -0.0006 * k, 0, null, 0, 0.16, 0, 1 + 0.003 * k);
      };
      if (rs < L) fan(L - 1 - rs, 0);
      if (ls >= 0) fan(ls, 1);

      const castR = rs - 1 > ls ? [t[rs - 1], skew[rs - 1]] : null;   // lowest leaf in the air over the right page
      const castL = ls + 1 < rs ? [t[ls + 1], skew[ls + 1]] : null;
      if (rs < L) this.drawLeaf(rs, 0, 0, 0, 0, 1, castR, leftExt, 0.07, 0);
      if (ls >= 0) this.drawLeaf(ls, 1, 0, 0, 0, -1, castL, rightExt, 0.07, 0);
      for (let i = ls + 1; i < rs; i++) this.drawLeaf(i, t[i], BEND, skew[i], 0.002, 0, null, 1, 0.07, REDUCED ? 0 : 0.11);
    }
  }

  // ── plain view, for browsers without WebGL ───────────────────
  class FlatView {
    constructor() {
      flat.hidden = false; canvas.hidden = true;
      this.cv = [...flat.querySelectorAll('canvas')];
      this.cache = new Map();
    }
    changed() { this.render(); }
    async paint(el, n) {
      if (n < 1 || n > N) { el.hidden = true; return; }
      el.hidden = false; el.dataset.n = n;
      let img = this.cache.get(n);
      if (!img) { img = await src.load(n, 1); this.cache.set(n, img); }
      if (el.dataset.n != n) return;
      el.width = img.width; el.height = img.height;
      el.getContext('2d').drawImage(img, 0, 0);
    }
    render() {
      if (single) { this.paint(this.cv[0], page); this.cv[1].hidden = true; }
      else { this.paint(this.cv[0], 2 * turned); this.paint(this.cv[1], 2 * turned + 1 > N ? 0 : 2 * turned + 1); }
    }
    flushUploads() { return false; }
    pump() {}
  }

  let view = null;

  // ── frame loop: runs only while something is moving ──────────
  let raf = 0, last = 0;
  function wake() { if (!raf && view) { last = performance.now(); raf = requestAnimationFrame(frame); } }
  function frame(now) {
    raf = 0;
    const dt = Math.min((now - last) / 1000, 0.1) || 1 / 60;
    last = now;
    let moving = false;
    if (view instanceof GLView) {
      // small fixed steps: the springs stay stable and keep real-time pace
      // even when a frame runs long
      const n = Math.max(1, Math.ceil(dt / 0.008));
      for (let i = 0; i < n; i++) moving = update(dt / n) || moving;
      const pending = view.flushUploads(moving);
      view.render();
      if (moving || pending || view.uploads.length) wake();
    }
  }

  // ── input ────────────────────────────────────────────────────
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));

  addEventListener('keydown', e => {
    if (!N || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape' && EMBED) { parent.postMessage('kw-close-pdf', '*'); return; }
    if (e.key === 'Escape') { resetZoom(); wake(); return; }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === ' ') { e.preventDefault(); step(1); }
    else if (e.key === 'Home') { e.preventDefault(); jump(1); }
    else if (e.key === 'End') { e.preventDefault(); jump(N); }
  });

  const pointers = new Map();
  let pinch = null, lastTap = null;

  // which leaf would a press at this point pick up
  function leafAt(bx, by) {
    if (Math.abs(by) > ASPECT / 2 * 1.08 || Math.abs(bx) > 1.06) return null;
    if (bx >= 0 && turned < maxTurned && turned < L) return { leaf: turned, side: 1 };
    if (bx < 0 && turned > 0) return { leaf: turned - 1, side: -1 };
    return null;
  }

  canvas.addEventListener('pointerdown', e => {
    if (!N || (e.pointerType === 'mouse' && e.button !== 0)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
    peek = null;

    if (pointers.size === 2) {                       // second finger: pinch
      const [a, b] = [...pointers.values()];
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom.tz, anchor: toBook(mx, my) };
      if (drag && drag.leaf != null) drag.moved = false;
      drag = null; wake();
      return;
    }
    if (pointers.size > 2) return;

    const [bx, by] = toBook(e.clientX, e.clientY);
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, bx, by, moved: false, touch: e.pointerType !== 'mouse', time: performance.now(), samples: [] };
    if (zoom.tz > 1.02) drag.kind = 'pan';
    else if (single) drag.kind = 'swipe';
    else {
      const hit = leafAt(bx, by);
      drag.kind = hit ? 'leaf' : 'none';
      if (hit) { drag.leaf = hit.leaf; drag.side = hit.side; drag.grip = clamp(Math.abs(bx), 0.35, 1); drag.t = t[hit.leaf]; }
    }
  });

  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (p) { p.x = e.clientX; p.y = e.clientY; }

    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const z = clamp(pinch.z * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d, 1, 4);
      zoom.tz = zoom.z = z;
      zoom.tx = pinch.anchor[0] - cam.x - (mx - W / 2) / (S * z);
      zoom.ty = pinch.anchor[1] + (my - (H / 2 - CENTER_Y)) / (S * z);
      clampZoom(); zoom.x = zoom.tx; zoom.y = zoom.ty;
      wake();
      return;
    }

    if (!drag || drag.id !== e.pointerId) { hover(e); return; }
    const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) > 6) { drag.moved = true; canvas.classList.add('grabbing'); }
    if (!drag.moved) return;
    drag.samples.push([performance.now(), e.clientX]);
    if (drag.samples.length > 6) drag.samples.shift();

    if (drag.kind === 'pan') {
      zoom.tx -= (e.clientX - drag.x) / (S * zoom.z);
      zoom.ty += (e.clientY - drag.y) / (S * zoom.z);
      clampZoom(); zoom.x = zoom.tx; zoom.y = zoom.ty;
    } else if (drag.kind === 'leaf') {
      const [bx, by] = toBook(e.clientX, e.clientY);
      drag.t = Math.acos(clamp(bx / drag.grip, -1, 1)) / PI;
      skew[drag.leaf] = clamp((0.5 - by / ASPECT - 0.5) * 0.7, -0.32, 0.32);
    } else if (drag.kind === 'swipe') {
      swipeMove(dx);
    }
    drag.x = e.clientX; drag.y = e.clientY;
    wake();
  });

  // Single-page layout: a step either turns a leaf (and the view follows it
  // across the spine) or just slides to the other half of the spread.
  function swipeMove(dx) {
    const dir = dx < 0 ? 1 : -1;
    if (drag.dir !== dir) {
      if (drag.leaf != null) drag.leaf = null;
      drag.dir = dir; drag.pan = null; drag.ok = false;
      const odd = page % 2 === 1;
      if (dir > 0 && page < N) { drag.ok = true; drag.from = odd ? 0.5 : -0.5; if (odd) { drag.leaf = (page - 1) / 2; drag.turns = true; } else drag.turns = false; }
      if (dir < 0 && page > 1) { drag.ok = true; drag.from = odd ? 0.5 : -0.5; if (!odd) { drag.leaf = page / 2 - 1; drag.turns = true; } else drag.turns = false; }
    }
    if (!drag.ok) { drag.q = 0; drag.pan = (page % 2 ? 0.5 : -0.5) - clamp(dx / S, -0.5, 0.5) * 0.25; return; }   // rubber band at the ends
    const q = clamp(Math.abs(dx) / (S * 0.85), 0, 1);
    drag.q = q;
    const ease = q * q * (3 - 2 * q);
    drag.pan = drag.from + (-drag.from - drag.from) * ease;
    if (drag.turns) { drag.t = dir > 0 ? q : 1 - q; }
  }

  function release(e) {
    pointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch (err) {}
    if (pinch) {
      if (pointers.size < 2) { pinch = null; if (zoom.tz < 1.08) resetZoom(); }
      wake();
      return;
    }
    if (!drag || drag.id !== e.pointerId) return;
    const d = drag;
    drag = null;
    canvas.classList.remove('grabbing');

    let flick = 0;                                  // px per second, recent
    if (d.samples.length > 1) {
      const a = d.samples[0], b = d.samples[d.samples.length - 1];
      if (b[0] > a[0]) flick = (b[1] - a[1]) / (b[0] - a[0]) * 1000;
    }

    if (!d.moved) {
      if (e.type === 'pointercancel') return;
      if (d.touch) {                                // double tap zooms
        const now = performance.now();
        if (lastTap && now - lastTap.time < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
          lastTap = null;
          if (zoom.tz > 1.05) resetZoom();
          else zoomAt(e.clientX, e.clientY, 2.6);
        } else lastTap = { time: now, x: e.clientX, y: e.clientY };
        wake();
      } else if (zoom.tz <= 1.02) {                 // click a page to turn it
        if (single) step(e.clientX > W / 2 ? 1 : -1);
        else if (d.kind === 'leaf') step(d.side);
      }
      return;
    }

    if (d.kind === 'leaf') {
      const done = d.t - flick / S * 0.12 > 0.5;
      vel[d.leaf] = clamp(-flick / S * 0.4, -4, 4);
      turned = clamp(done ? d.leaf + 1 : d.leaf, 0, maxTurned);
      changed();
    } else if (d.kind === 'swipe') {
      cam.x = d.pan != null ? d.pan : cam.x; cam.v = 0;
      const fast = Math.abs(flick) > 350 && Math.sign(-flick) === d.dir;
      if (d.ok && (d.q > 0.3 || fast)) step(d.dir);
      else wake();
    }
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  function zoomAt(px, py, z) {
    const [bx, by] = toBook(px, py);
    zoom.tz = z;
    zoom.tx = bx - cam.x - (px - W / 2) / (S * z);
    zoom.ty = by + (py - (H / 2 - CENTER_Y)) / (S * z);
    clampZoom();
  }

  // a page lifts its corner when the mouse comes near its outer edge
  function hover(e) {
    if (e.pointerType !== 'mouse' || single || REDUCED || zoom.tz > 1.02 || drag) return;
    const [bx, by] = toBook(e.clientX, e.clientY);
    const hit = leafAt(bx, by);
    canvas.classList.toggle('can-grab', !!hit);
    let next = null;
    if (hit && Math.abs(bx) > 0.8 && Math.abs(bx) < 1.03 && t.every((v, i) => v === (i < turned ? 1 : 0) || (peek && peek.leaf === i))) {
      next = { leaf: hit.leaf, t: hit.side > 0 ? 0.05 : 0.95 };
      skew[hit.leaf] = clamp((0.5 - by / ASPECT - 0.5) * 1.6, -0.9, 0.9) || SKEW;
    }
    if ((next && next.leaf) !== (peek && peek.leaf) || !!next !== !!peek) peek = next;
    else if (peek && next) peek.t = next.t;
    wake();
  }
  canvas.addEventListener('pointerleave', () => { if (peek) { peek = null; wake(); } canvas.classList.remove('can-grab'); });

  // trackpad: two-finger swipe turns a page, pinch (ctrl + wheel) zooms
  let wheelSum = 0, wheelLock = false, wheelTimer = 0;
  canvas.addEventListener('wheel', e => {
    if (!N) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      zoomAt(e.clientX, e.clientY, clamp(zoom.tz * Math.exp(-e.deltaY * 0.012), 1, 4));
      if (zoom.tz < 1.03) resetZoom();
      wake();
      return;
    }
    if (zoom.tz > 1.02) {
      zoom.tx += e.deltaX / (S * zoom.z); zoom.ty -= e.deltaY / (S * zoom.z);
      clampZoom(); wake();
      return;
    }
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelSum = 0; wheelLock = false; }, 160);
    if (wheelLock) return;
    wheelSum += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(wheelSum) > 50) { wheelLock = true; step(wheelSum > 0 ? 1 : -1); wheelSum = 0; }
  }, { passive: false });

  let resizeTimer = 0;
  addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (!N) return; setMode(); resetZoom(); changed(); }, 80);
  });

  // ── start ────────────────────────────────────────────────────
  async function start() {
    if (EMBED) document.documentElement.classList.add('embed');
    pdfLink.href = PDF_URL;
    try {
      src = await pickSource();
    } catch (err) {
      console.error('[flipbook] could not load the book', err);
      loading.classList.add('done');
      info.textContent = 'could not load the book';
      nav.classList.add('ready');
      prevBtn.hidden = nextBtn.hidden = true;
      return;
    }
    N = src.count; ASPECT = src.aspect || 1;
    L = Math.ceil(N / 2);
    maxTurned = N % 2 === 0 ? L : L - 1;
    t = new Array(L).fill(0); vel = new Array(L).fill(0); skew = new Array(L).fill(SKEW);

    let gl = null;
    try {
      const opts = { antialias: true, alpha: false, powerPreference: 'high-performance' };
      gl = canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts);
      if (gl) view = new GLView(gl);
    } catch (err) { console.warn('[flipbook] WebGL unavailable, using the plain view', err); view = null; }
    if (!view) view = new FlatView();

    layout();
    const m = /p=(\d+)/.exec(location.hash);
    if (m && !EMBED) {
      page = clamp(+m[1], 1, N);
      turned = clamp(Math.floor(page / 2), 0, maxTurned);
      for (let i = 0; i < turned; i++) t[i] = 1;
    }
    cam.x = single ? (page % 2 ? 0.5 : -0.5) : 0;
    changed();

    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); cancelAnimationFrame(raf); raf = 0; });
    canvas.addEventListener('webglcontextrestored', () => { view.tex.clear(); view.uploads = []; view.init(); view.pump(); wake(); });

    // reveal once the first page has something on it
    const shown = () => {
      loading.classList.add('done');
      stage.classList.add('ready');
      nav.classList.add('ready');
      hint.textContent = matchMedia('(pointer: coarse)').matches ? 'swipe to turn, double-tap to zoom' : 'drag a page, or press ← →';
      setTimeout(() => { if (turned === 0 && page === 1) hint.classList.add('on'); }, 900);
      setTimeout(() => hint.classList.remove('on'), 7000);
    };
    if (view instanceof GLView) {
      const first = single ? page : Math.max(1, 2 * turned);
      const began = performance.now();
      const wait = () => {
        const r = view.tex.get(first);
        if ((r && (r.t[0] || r.t[1])) || performance.now() - began > 6000) shown(); else setTimeout(wait, 30);
      };
      wait();
    } else shown();
  }

  start();
})();
