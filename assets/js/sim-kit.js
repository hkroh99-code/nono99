/* CERN 탐구 교실 — 3D 모의실험 공통 도구 (SimKit)
   필요: assets/vendor/three/three.min.js, OrbitControls.js 를 먼저 불러올 것.
   모든 모의실험은 이 파일의 API만 사용해 일관된 조작감·기록 방식을 유지합니다.

   주요 API
     SimKit.create({stage, cameraPos, target, fov, background, grid}) → sim
       sim.scene / sim.camera / sim.renderer / sim.controls
       sim.onFrame(fn(dt, t))  dt: 실제 경과 초(최대 0.05) × sim.timeScale
       sim.start() / sim.stop() / sim.toggle() / sim.running / sim.resetCamera()
     SimKit.label(text, {color, size, bg, height}) → THREE.Sprite
     SimKit.Trail(scene, {max, color, opacity}) → {push(v3), clear(), line}
     SimKit.arrow(origin, dir, length, color) → THREE.ArrowHelper
     SimKit.ui.section / slider / select / toggle / button / readouts
     SimKit.Recorder(container, {id, columns}) → {add(obj), clear(), rows}
     SimKit.Mission(container, {id, steps}) → {complete(i), reset()}
     SimKit.plot.hist(canvas, opts) / SimKit.plot.xy(canvas, opts)
     SimKit.data.load(name, root) → Promise<rows>   (data/js/<name>.js 를 script 태그로 불러옴: file:// 에서도 동작)
     SimKit.data.parseCSV(text) → rows(객체 배열, 숫자는 Number)
     SimKit.toast(msg) / SimKit.fmt(x, digits) / SimKit.C (물리 상수) / SimKit.COLORS (입자 색)

   v1.2 실사 렌더링 (assets/vendor/three/examples/postfx.js 를 sim-kit.js 앞에 불러올 것)
     create 옵션 추가: sceneSize(그림자 범위), floor:false, shadows:false, bloom(번짐 세기), envIntensity, intro:false, flatBackground
     sim.flyTo(pos, target, 초) — 부드러운 카메라 이동 / sim.setView 는 버튼에서 부르면 자동으로 부드럽게 이동
     sim.stats() → {triangles, calls, quality} 한 프레임(그림자·후처리 포함) 합계
     sim.keyLight / rimLight / hemiLight / floor / grid / setQuality('high'|'medium'|'low') / setExposure / setBloom
     물체에 userData.noShadow = true 를 주면 그림자를 만들지도 받지도 않음, noCastShadow = true 면 받기만 함
     grid 옵션 추가: color1, color2(격자선 색), opacity(기본 0.55)
     SimKit.mat.*, glowSprite, GlowTube, burst, ease, lerp, damp — 아래 '실사 재질·효과 도우미' 참고 */
(function () {
  "use strict";
  var THREE = window.THREE;

  /* ---------- 물리 상수(SI) ---------- */
  var C = {
    c: 2.99792458e8, e: 1.602176634e-19, me: 9.1093837e-31, mp: 1.67262192e-27,
    mmu: 1.883531627e-28, eps0: 8.8541878128e-12, k: 8.9875517923e9,
    MeV: 1.602176634e-13, GeV: 1.602176634e-10,
    me_MeV: 0.51099895, mp_MeV: 938.272, mmu_MeV: 105.658, tau_mu: 2.1969811e-6,
    mZ: 91.1876, mW: 80.377, mH: 125.1, mJpsi: 3.0969, mUps: 9.4603
  };

  /* 입자 색: 모든 모의실험에서 같은 입자는 같은 색 */
  var COLORS = {
    electron: 0x3fb6ff, positron: 0x8fd6ff, muon: 0xff5d8f, photon: 0xffd23f,
    hadron: 0xff9f43, jet: 0xff9f43, neutrino: 0xb9bfd3, proton: 0xff6b6b, neutron: 0xa0a8c0,
    alpha: 0xffb347, quark_u: 0xff6b6b, quark_d: 0x4dabf7, gluon: 0x9ae66e, field: 0x7f9cff, track: 0xf0a35e,
    detector: 0x3a4670, ok: 0x5fd08a
  };

  function fmt(x, d) {
    if (x === null || x === undefined || isNaN(x)) return "–";
    d = d === undefined ? 3 : d;
    var a = Math.abs(x);
    if (a !== 0 && (a >= 1e5 || a < 1e-3)) {
      var p = Math.floor(Math.log10(a)); var m = x / Math.pow(10, p);
      return m.toFixed(Math.max(0, d - 1)) + "×10" + sup(p);
    }
    return Number(x.toPrecision(d)).toLocaleString("ko-KR", { maximumFractionDigits: 6 });
  }
  function sup(n) {
    var map = { "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹" };
    return String(n).split("").map(function (ch) { return map[ch] || ch; }).join("");
  }

  /* ---------- 실사 렌더링 준비 (v1.2) ----------
     · 색 관리: 16진 색을 sRGB로 해석 → 선형 공간에서 조명 계산 → ACES 필름 톤매핑 → sRGB 출력
     · Phong/Lambert 재질은 자동으로 물리 기반(MeshStandardMaterial) 재질로 바뀜 (금속·유리 반사)
     · 실험실 환경광(반사 맵), 부드러운 그림자, 빛 번짐(블룸), 비네트
     · 화질 3단계(고화질/보통/절약) + 느린 컴퓨터는 자동으로 화질을 낮춤 */
  if (THREE && THREE.ColorManagement) THREE.ColorManagement.legacyMode = false;
  var _Std = THREE && THREE.MeshStandardMaterial;
  if (THREE && !THREE.__simkitPatched) {
    THREE.__simkitPatched = true;
    var stripLegacy = function (p) {
      p = Object.assign({}, p || {});
      ["shininess", "specular", "reflectivity", "refractionRatio", "combine", "specularMap"].forEach(function (k) { delete p[k]; });
      return p;
    };
    var Phong = function (p) {
      var sh = p && p.shininess !== undefined ? p.shininess : 30;
      var q = stripLegacy(p);
      if (q.roughness === undefined) q.roughness = Math.max(0.14, Math.min(0.85, Math.sqrt(2 / (sh + 2)) * 1.6));
      if (q.metalness === undefined) q.metalness = 0.12;
      var m = new _Std(q); m.userData.fromPhong = true; return m;
    };
    Phong.prototype = _Std.prototype;
    var Lambert = function (p) {
      var q = stripLegacy(p);
      if (q.roughness === undefined) q.roughness = 0.82;
      if (q.metalness === undefined) q.metalness = 0.0;
      var m = new _Std(q); m.userData.fromLambert = true; return m;
    };
    Lambert.prototype = _Std.prototype;
    THREE.MeshPhongMaterial = Phong;
    THREE.MeshLambertMaterial = Lambert;
  }

  var Q_KEY = "cern-sim:quality";
  var Q_LABEL = { high: "고화질", medium: "보통", low: "절약" };
  function savedQuality() { try { return localStorage.getItem(Q_KEY); } catch (e) { return null; } }
  function reducedMotion() { return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; }

  /* 실험실 환경(반사용): 어두운 방 + 천장 조명 띠 + 푸른 보조광 */
  function labEnvironment(renderer) {
    var env = new THREE.Scene();
    var box = new THREE.BoxGeometry(1, 1, 1);
    var room = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ color: 0x1a2030, side: THREE.BackSide }));
    room.scale.set(40, 20, 40); room.position.y = 6; env.add(room);
    function panel(x, y, z, sx, sy, sz, col, k) {
      var m = new THREE.MeshBasicMaterial({ color: new THREE.Color(col).multiplyScalar(k) });
      var p = new THREE.Mesh(box, m); p.position.set(x, y, z); p.scale.set(sx, sy, sz); env.add(p);
    }
    for (var i = -2; i <= 2; i++) panel(i * 6, 15.5, 0, 1.2, 0.2, 26, 0xffffff, 7);     // 천장 조명 띠
    panel(-19.5, 6, 0, 0.2, 5, 18, 0x9fc2ff, 2.2);                                     // 왼쪽 푸른 벽면광
    panel(19.5, 4, -6, 0.2, 3, 10, 0xffd6a0, 1.6);                                      // 오른쪽 따뜻한 보조광
    panel(0, 5, -19.5, 24, 4, 0.2, 0x6f8cff, 0.9);                                      // 뒷벽
    var floor = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ color: 0x0b0e15 }));
    floor.scale.set(40, 0.2, 40); floor.position.y = -3.9; env.add(floor);
    var pm = new THREE.PMREMGenerator(renderer);
    var rt = pm.fromScene(env, 0.035);
    pm.dispose();
    env.traverse(function (o) { if (o.material) o.material.dispose(); });
    box.dispose();
    return rt.texture;
  }

  /* 배경: 위는 밝고 아래는 어두운 세로 그라디언트 */
  function gradientBackground(hex) {
    var c = new THREE.Color(hex);
    var top = c.clone().lerp(new THREE.Color(0x2a3a66), 0.35), bot = c.clone().multiplyScalar(0.45);
    var cv = document.createElement("canvas"); cv.width = 4; cv.height = 256;
    var g = cv.getContext("2d"), gr = g.createLinearGradient(0, 0, 0, 256);
    gr.addColorStop(0, "#" + top.getHexString()); gr.addColorStop(0.55, "#" + c.getHexString()); gr.addColorStop(1, "#" + bot.getHexString());
    g.fillStyle = gr; g.fillRect(0, 0, 4, 256);
    var t = new THREE.CanvasTexture(cv); t.encoding = THREE.sRGBEncoding; return t;
  }

  /* 바닥: 가장자리로 갈수록 투명해지는 광택 바닥 + 은은한 격자 */
  function radialAlpha() {
    var cv = document.createElement("canvas"); cv.width = cv.height = 256;
    var g = cv.getContext("2d"), gr = g.createRadialGradient(128, 128, 10, 128, 128, 128);
    gr.addColorStop(0, "#fff"); gr.addColorStop(0.55, "#bbb"); gr.addColorStop(1, "#000");
    g.fillStyle = gr; g.fillRect(0, 0, 256, 256);
    return new THREE.CanvasTexture(cv);
  }

  /* 최종 화면: ACES 톤매핑 + sRGB + 비네트 + 미세 입자감 */
  var FinalShader = {
    uniforms: { tDiffuse: { value: null }, exposure: { value: 1.12 }, vignette: { value: 0.32 }, grain: { value: 0.9 }, time: { value: 0 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
    fragmentShader: [
      "uniform sampler2D tDiffuse; uniform float exposure; uniform float vignette; uniform float grain; uniform float time; varying vec2 vUv;",
      "vec3 skRRTFit(vec3 v){ vec3 a = v*(v+0.0245786)-0.000090537; vec3 b = v*(0.983729*v+0.4329510)+0.238081; return a/b; }",
      "vec3 skAces(vec3 color){ const mat3 IN = mat3(vec3(0.59719,0.07600,0.02840), vec3(0.35458,0.90834,0.13383), vec3(0.04823,0.01566,0.83777));",
      "  const mat3 OUT = mat3(vec3(1.60475,-0.10208,-0.00327), vec3(-0.53108,1.10813,-0.07276), vec3(-0.07367,-0.00605,1.07602));",
      "  color *= exposure/0.6; color = IN*color; color = skRRTFit(color); color = OUT*color; return clamp(color,0.0,1.0); }",
      "vec3 skSRGB(vec3 c){ return mix(c*12.92, 1.055*pow(c, vec3(0.41666))-0.055, step(vec3(0.0031308), c)); }",
      "void main(){ vec4 t = texture2D(tDiffuse, vUv); vec3 col = skAces(t.rgb);",
      "  float d = distance(vUv, vec2(0.5)); col *= mix(1.0, smoothstep(0.95, 0.25, d), vignette);",
      "  col = skSRGB(col);",
      "  float n = fract(sin(dot(vUv*vec2(1733.1,947.7)+time, vec2(12.9898,78.233)))*43758.5453);",
      "  col += (n-0.5)*grain/255.0; gl_FragColor = vec4(col, 1.0); }"
    ].join("\n")
  };

  var ClampShader = {
    uniforms: { tDiffuse: { value: null }, maxV: { value: 24.0 } },
    vertexShader: FinalShader.vertexShader,
    fragmentShader: "uniform sampler2D tDiffuse; uniform float maxV; varying vec2 vUv; void main(){ vec4 c = texture2D(tDiffuse, vUv);" +
      " vec3 v = c.rgb; if (!(v.r == v.r) || !(v.g == v.g) || !(v.b == v.b)) v = vec3(0.0); gl_FragColor = vec4(clamp(v, 0.0, maxV), c.a); }"
  };

  function ease(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }

  /* ---------- 장면 만들기 ---------- */
  function create(opts) {
    opts = opts || {};
    var stage = opts.stage;
    if (!THREE) { stage.innerHTML = '<p style="padding:1rem">3D 엔진(three.js)을 불러오지 못했습니다. 파일 위치를 확인하세요.</p>'; throw new Error("THREE missing"); }
    var renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: !!opts.preserve, powerPreference: "high-performance" });
    } catch (e) {
      stage.innerHTML = '<p style="padding:1rem;color:#ffb4a8">이 기기에서는 3D(WebGL)를 사용할 수 없습니다. 다른 브라우저(크롬·엣지·사파리 최신판)로 열어 주세요.</p>';
      throw e;
    }
    var hasFX = !!(THREE.EffectComposer && THREE.UnrealBloomPass);
    var userQ = savedQuality();
    var quality = userQ || (hasFX ? "high" : "low");
    if (!hasFX && quality !== "low") quality = "low";
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    stage.appendChild(renderer.domElement);

    var scene = new THREE.Scene();
    var bgHex = opts.background !== undefined ? opts.background : 0x070b16;
    scene.background = opts.flatBackground ? new THREE.Color(bgHex) : gradientBackground(bgHex);
    try { scene.environment = labEnvironment(renderer); } catch (e) { scene.environment = null; }
    var envIntensity = opts.envIntensity !== undefined ? opts.envIntensity : 0.9;

    var camera = new THREE.PerspectiveCamera(opts.fov || 50, 1, opts.near || 0.1, opts.far || 5000);
    var camPos = opts.cameraPos || [8, 6, 10];
    var target = opts.target || [0, 0, 0];
    camera.position.set(camPos[0], camPos[1], camPos[2]);
    camera.layers.enable(0);
    var controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.target.set(target[0], target[1], target[2]);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.update();

    /* 조명: 하늘/바닥 반구광 + 그림자 주광 + 뒤쪽 윤곽광 */
    var size = opts.sceneSize || (opts.grid && opts.grid.size) || 20;
    var hemi = new THREE.HemisphereLight(0xcfe0ff, 0x1a1e2a, 0.55);
    scene.add(hemi);
    var dl = new THREE.DirectionalLight(0xfff4e6, 1.15);
    var tv = new THREE.Vector3(target[0], target[1], target[2]);
    dl.position.set(tv.x + size * 0.35, tv.y + size * 0.8, tv.z + size * 0.5);
    dl.target.position.copy(tv); scene.add(dl.target);
    var sc = dl.shadow.camera, half = size * 0.65;
    sc.left = -half; sc.right = half; sc.top = half; sc.bottom = -half; sc.near = 0.1; sc.far = size * 3;
    dl.shadow.bias = -0.0005; dl.shadow.normalBias = size * 0.002; dl.shadow.radius = 4;
    scene.add(dl);
    var rim = new THREE.DirectionalLight(0x8fb4ff, 0.55);
    rim.position.set(tv.x - size * 0.5, tv.y + size * 0.3, tv.z - size * 0.6);
    scene.add(rim);

    var floor = null, grid = null;
    if (opts.grid !== false) {
      var g = opts.grid || {};
      var gs = g.size || 20;
      grid = new THREE.GridHelper(gs, g.divisions || 20, g.color1 !== undefined ? g.color1 : 0x3a4878, g.color2 !== undefined ? g.color2 : 0x1c2440);
      grid.material.transparent = true; grid.material.opacity = g.opacity !== undefined ? g.opacity : 0.55; grid.material.depthWrite = false;
      grid.position.y = (g.y || 0) + 0.002;
      scene.add(grid);
      if (opts.floor !== false) {
        floor = new THREE.Mesh(new THREE.CircleGeometry(gs * 0.75, 64),
          new THREE.MeshStandardMaterial({ color: 0x0b101c, roughness: 0.62, metalness: 0.2, alphaMap: radialAlpha(), transparent: true, depthWrite: false }));
        floor.material.envMapIntensity = 0.28; floor.material.userData.envSet = true;
        floor.rotation.x = -Math.PI / 2; floor.position.y = g.y || 0; floor.receiveShadow = true; floor.renderOrder = -1;
        floor.userData.simkitFloor = true;
        scene.add(floor);
      }
    }

    /* 후처리 */
    var composer = null, bloom = null, finalPass = null;
    function buildComposer() {
      if (!hasFX) return;
      var isGL2 = renderer.capabilities.isWebGL2;
      var rt = new THREE.WebGLRenderTarget(4, 4, {
        type: isGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType,
        samples: isGL2 && quality === "high" ? 4 : 0
      });
      composer = new THREE.EffectComposer(renderer, rt);
      composer.addPass(new THREE.RenderPass(scene, camera));
      composer.addPass(new THREE.ShaderPass(ClampShader));   /* 반사점 과포화(HalfFloat 넘침) 때 생기는 네모 얼룩 방지 */
      bloom = new THREE.UnrealBloomPass(new THREE.Vector2(256, 256), opts.bloom !== undefined ? opts.bloom : 0.62, 0.42, 0.78);
      composer.addPass(bloom);
      finalPass = new THREE.ShaderPass(FinalShader);
      composer.addPass(finalPass);
    }

    var frameFns = [];
    var fly = null, inFrame = false;
    var sim = {
      THREE: THREE, scene: scene, camera: camera, renderer: renderer, controls: controls, stage: stage,
      keyLight: dl, rimLight: rim, hemiLight: hemi, floor: floor, grid: grid,
      running: opts.autostart !== false, timeScale: 1, time: 0,
      get quality() { return quality; },
      onFrame: function (fn) { frameFns.push(fn); return sim; },
      start: function () { sim.running = true; return sim; },
      stop: function () { sim.running = false; return sim; },
      toggle: function () { sim.running = !sim.running; return sim.running; },
      resetCamera: function () { sim.flyTo(camPos, target); },
      /* 프레임 함수 안에서 부르면 즉시 이동(카메라 따라가기용), 버튼 등에서 부르면 부드럽게 날아감 */
      setView: function (pos, tgt, o) {
        if (inFrame || (o && o.instant) || reducedMotion()) {
          fly = null;
          camera.position.set(pos[0], pos[1], pos[2]);
          if (tgt) controls.target.set(tgt[0], tgt[1], tgt[2]);
          controls.update();
        } else sim.flyTo(pos, tgt, o && o.duration);
      },
      flyTo: function (pos, tgt, dur) {
        var toT = tgt ? new THREE.Vector3(tgt[0], tgt[1], tgt[2]) : controls.target.clone();
        fly = { t: 0, d: dur || 0.9, p0: camera.position.clone(), p1: new THREE.Vector3(pos[0], pos[1], pos[2]), t0: controls.target.clone(), t1: toT };
        if (reducedMotion()) fly.t = fly.d;
      },
      setQuality: setQuality,
      setExposure: function (x) { renderer.toneMappingExposure = x; FinalShader.uniforms.exposure.value = x; if (finalPass) finalPass.uniforms.exposure.value = x; },
      setBloom: function (s) { if (bloom) bloom.strength = s; },
      resize: resize
    };

    function applyShadowFlags() {
      var on = quality !== "low" && opts.shadows !== false;
      renderer.shadowMap.enabled = on;
      dl.castShadow = on;
      var ms = quality === "high" ? 2048 : 1024;
      if (dl.shadow.mapSize.x !== ms) { dl.shadow.mapSize.set(ms, ms); if (dl.shadow.map) { dl.shadow.map.dispose(); dl.shadow.map = null; } }
      scene.traverse(function (o) { if (o.material) o.material.needsUpdate = true; });
    }
    function setQuality(q, manual) {
      if (!hasFX) q = "low";
      quality = q;
      if (manual) { try { localStorage.setItem(Q_KEY, q); } catch (e) {} userQ = q; }
      if (composer) { composer.renderTarget1.dispose(); composer.renderTarget2.dispose(); composer = null; }
      if (q !== "low") buildComposer();
      camera.layers.set(0);
      if (q === "low") camera.layers.enable(1);
      applyShadowFlags();
      resize();
      if (qBtn) qBtn.textContent = "화질: " + Q_LABEL[q];
    }

    function pixelRatio() {
      var dpr = window.devicePixelRatio || 1;
      return quality === "high" ? Math.min(dpr, 2) : quality === "medium" ? Math.min(dpr, 1.25) : 1;
    }
    function resize() {
      var w = stage.clientWidth || 300, h = stage.clientHeight || 300;
      var pr = pixelRatio();
      renderer.setPixelRatio(pr);
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = "100%"; renderer.domElement.style.height = "100%";
      camera.aspect = w / h; camera.updateProjectionMatrix();
      if (composer) { composer.setPixelRatio(pr); composer.setSize(w, h); }
    }

    /* 새로 추가된 물체 정리: 그림자 · 환경 반사 세기 · 글자 레이어 */
    var tagged = new WeakSet();
    function sweep() {
      scene.traverse(function (o) {
        if (tagged.has(o)) return;
        tagged.add(o);
        if (o.isSprite && o.userData.simkitLabel) { o.layers.set(1); return; }
        var m = o.material;
        if (!m || Array.isArray(m)) return;
        if (m.isMeshStandardMaterial && !m.userData.envSet) {
          m.userData.envSet = true;
          if (m.envMapIntensity === 1) m.envMapIntensity = envIntensity;
        }
        if (o.isMesh && !o.userData.simkitFloor && m.isMeshStandardMaterial && opts.shadows !== false) {
          if ((!m.transparent || m.opacity > 0.9) && m.side !== THREE.BackSide) { if (o.castShadow === false && !o.userData.noShadow && !o.userData.noCastShadow) o.castShadow = true; }
          if (!o.userData.noShadow) o.receiveShadow = true;
        }
      });
    }

    /* 화질 버튼 */
    var qBtn = null;
    if (hasFX && opts.qualityButton !== false) {
      qBtn = document.createElement("button");
      qBtn.type = "button"; qBtn.className = "sim-quality";
      qBtn.title = "3D 화질 바꾸기 (느리면 '절약'을 고르세요)";
      qBtn.addEventListener("click", function () {
        var order = ["high", "medium", "low"];
        setQuality(order[(order.indexOf(quality) + 1) % 3], true);
        toast("3D 화질: " + Q_LABEL[quality]);
      });
      stage.appendChild(qBtn);
      stage.classList.add("has-quality");
    }

    setQuality(quality, false);
    if (window.ResizeObserver) new ResizeObserver(resize).observe(stage);
    else window.addEventListener("resize", resize);

    /* 시작 연출: 카메라가 살짝 먼 곳에서 다가옴 (조작하면 즉시 멈춤) */
    if (opts.intro !== false && !reducedMotion()) {
      var cp = new THREE.Vector3(camPos[0], camPos[1], camPos[2]);
      var off = cp.clone().sub(tv);
      var startPos = tv.clone().add(off.clone().multiplyScalar(1.35).applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.35));
      camera.position.copy(startPos);
      fly = { t: 0, d: 2.0, p0: startPos, p1: cp, t0: tv.clone(), t1: tv.clone() };
    }
    controls.addEventListener("start", function () { fly = null; });

    renderer.info.autoReset = false;
    var stats = { triangles: 0, calls: 0 };
    sim.stats = function () { return { triangles: stats.triangles, calls: stats.calls, quality: quality }; };
    var last = performance.now(), frameNo = 0;
    var perf = { acc: 0, n: 0, slow: 0, since: 0 };
    function loop(now) {
      var real = Math.min(0.05, (now - last) / 1000); last = now;
      var dt = sim.running ? real * sim.timeScale : 0;
      if (sim.running) sim.time += dt;
      inFrame = true;
      for (var i = 0; i < frameFns.length; i++) {
        try { frameFns[i](dt, sim.time, real); } catch (err) { console.error(err); frameFns.splice(i, 1); i--; }
      }
      inFrame = false;
      if (fly) {
        fly.t += real;
        var k = ease(Math.min(1, fly.t / fly.d));
        camera.position.lerpVectors(fly.p0, fly.p1, k);
        controls.target.lerpVectors(fly.t0, fly.t1, k);
        if (fly.t >= fly.d) fly = null;
      }
      controls.update();
      if (frameNo++ % 30 === 0) sweep();
      renderer.info.reset();
      if (composer) {
        finalPass.uniforms.time.value = (now / 1000) % 100;
        composer.render(real);
        stats.triangles = renderer.info.render.triangles; stats.calls = renderer.info.render.calls;
        /* 글자(라벨)는 번짐 없이 선명하게 마지막에 덧그림 */
        var bg = scene.background, fog = scene.fog;
        scene.background = null; scene.fog = null;
        var su = renderer.shadowMap.autoUpdate;
        renderer.autoClear = false; renderer.shadowMap.autoUpdate = false; camera.layers.set(1);
        renderer.render(scene, camera);
        camera.layers.set(0); renderer.autoClear = true; renderer.shadowMap.autoUpdate = su;
        scene.background = bg; scene.fog = fog;
      } else {
        renderer.render(scene, camera);
        stats.triangles = renderer.info.render.triangles; stats.calls = renderer.info.render.calls;
      }
      /* 느린 컴퓨터 자동 감지: 4초 평균 20fps 미만이면 한 단계 낮춤 (직접 고른 경우 제외) */
      if (!userQ && quality !== "low" && document.visibilityState === "visible") {
        perf.since += real;
        if (perf.since > 3) {
          perf.acc += real; perf.n++;
          if (perf.acc > 4) {
            var fps = perf.n / perf.acc;
            if (fps < 20) { setQuality(quality === "high" ? "medium" : "low", false); toast("컴퓨터 속도에 맞춰 3D 화질을 '" + Q_LABEL[quality] + "'(으)로 낮췄어요."); perf.since = 0; }
            perf.acc = 0; perf.n = 0;
          }
        }
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
    return sim;
  }

  /* ---------- 글자 스프라이트 ---------- */
  function label(text, o) {
    o = o || {};
    var size = o.size || 48, pad = size * 0.35;
    var cv = document.createElement("canvas"); var ctx = cv.getContext("2d");
    var font = (o.weight || "600") + " " + size + "px " + (o.font || '"IBM Plex Sans KR", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif');
    ctx.font = font;
    var lines = String(text).split("\n");
    var w = 0; lines.forEach(function (l) { w = Math.max(w, ctx.measureText(l).width); });
    cv.width = Math.ceil(w + pad * 2); cv.height = Math.ceil(lines.length * size * 1.25 + pad * 1.2);
    ctx.font = font;
    if (o.bg !== false) {
      ctx.fillStyle = o.bg || "rgba(10,15,30,0.78)";
      var r = size * 0.3; roundRect(ctx, 0, 0, cv.width, cv.height, r); ctx.fill();
    }
    ctx.fillStyle = o.color || "#e6e9f4"; ctx.textBaseline = "top";
    lines.forEach(function (l, i) { ctx.fillText(l, pad, pad * 0.6 + i * size * 1.25); });
    var tex = new THREE.CanvasTexture(cv);
    tex.minFilter = THREE.LinearFilter;
    tex.encoding = THREE.sRGBEncoding;
    var depthTest = o.depthTest !== undefined ? o.depthTest : false;
    var mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: depthTest, toneMapped: false });
    var sp = new THREE.Sprite(mat);
    var hgt = o.height || 0.6;
    sp.scale.set(hgt * cv.width / cv.height, hgt, 1);
    sp.renderOrder = 10;
    /* 깊이 검사 없는 글자는 빛 번짐 없이 맨 위에 선명하게 그림 */
    if (!depthTest) { sp.userData.simkitLabel = true; sp.layers.set(1); }
    return sp;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  /* ---------- 궤적 (빛나는 선) ----------
     o.glow: 밝기 배수(기본 2.2, 1이면 원래 색 그대로) · o.fade: true면 꼬리 쪽이 서서히 어두워짐
     o.additive: 겹치면 더 밝아짐(기본 true) */
  function Trail(scene, o) {
    o = o || {};
    var max = o.max || 2000;
    var glowK = o.glow !== undefined ? o.glow : 2.2;
    var pos = new Float32Array(max * 3);
    var geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    var cols = null;
    if (o.fade && !o.dashed) { cols = new Float32Array(max * 3); geo.setAttribute("color", new THREE.BufferAttribute(cols, 3)); }
    geo.setDrawRange(0, 0);
    var base = new THREE.Color(o.color !== undefined ? o.color : COLORS.track);
    var common = { transparent: true, opacity: o.opacity || 1, depthWrite: false, blending: o.additive === false ? THREE.NormalBlending : THREE.AdditiveBlending };
    var mat = o.dashed
      ? new THREE.LineDashedMaterial(Object.assign({ dashSize: o.dashSize || 0.2, gapSize: o.gapSize || 0.12 }, common))
      : new THREE.LineBasicMaterial(Object.assign({ vertexColors: !!cols }, common));
    function paint() { mat.color.copy(base).multiplyScalar(cols ? 1 : glowK); }
    paint();
    var line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    line.renderOrder = 2;
    scene.add(line);
    var n = 0;
    function recolor() {
      if (!cols) return;
      for (var i = 0; i < n; i++) {
        var f = 0.18 + 0.82 * Math.pow((i + 1) / n, 1.6);
        cols[i * 3] = base.r * glowK * f; cols[i * 3 + 1] = base.g * glowK * f; cols[i * 3 + 2] = base.b * glowK * f;
      }
      geo.attributes.color.needsUpdate = true;
    }
    return {
      line: line,
      push: function (v) {
        if (n >= max) { pos.copyWithin(0, 3); n = max - 1; }
        pos[n * 3] = v.x; pos[n * 3 + 1] = v.y; pos[n * 3 + 2] = v.z; n++;
        geo.attributes.position.needsUpdate = true; geo.setDrawRange(0, n);
        if (o.dashed) line.computeLineDistances();
        recolor();
      },
      clear: function () { n = 0; geo.setDrawRange(0, 0); },
      setColor: function (c) { base.set(c); paint(); recolor(); },
      dispose: function () { scene.remove(line); geo.dispose(); mat.dispose(); },
      get count() { return n; }
    };
  }

  function arrow(origin, dir, len, color) {
    var d = dir.clone().normalize();
    return new THREE.ArrowHelper(d, origin, len, color || 0xffffff, Math.min(len * 0.25, 0.6), Math.min(len * 0.12, 0.3));
  }

  /* ---------- 실사 재질·효과 도우미 ----------
     SimKit.mat.steel() / iron() / copper() / aluminum() / gold() / carbon() / concrete() / glass() / scintillator(color)
     SimKit.mat.paint(color) / plastic(color) / glow(color, 세기) — glow는 빛 번짐이 생기는 자체 발광 재질
     SimKit.glowSprite(color, 크기, 세기) → 부드러운 빛 덩어리(입자·충돌점 강조)
     SimKit.GlowTube(scene, points, {color, radius, glow}) → 굵고 빛나는 고정 궤적
     SimKit.burst(scene, pos, {color, count, speed, life}) → 불꽃처럼 퍼지는 입자 효과 (sim.onFrame에서 .update(dt))
     SimKit.ease(t) / SimKit.lerp(a, b, t) / SimKit.damp(cur, target, rate, dt) → 부드러운 애니메이션 */
  var texCache = {};
  function noiseTexture(kind) {
    if (texCache[kind]) return texCache[kind];
    var s = 256, cv = document.createElement("canvas"); cv.width = cv.height = s;
    var g = cv.getContext("2d"), img = g.createImageData(s, s), d = img.data;
    var seed = 1337;
    function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    var row = new Float32Array(s);
    for (var y = 0; y < s; y++) {
      var rv = rnd();
      for (var x = 0; x < s; x++) {
        var v;
        if (kind === "brushed") { row[x] = row[x] * 0.92 + rnd() * 0.08; v = 150 + (rnd() - 0.5) * 40 + rv * 50 - 25; }
        else if (kind === "rough") v = 128 + (rnd() - 0.5) * 90;
        else v = 128 + (rnd() - 0.5) * 30;
        var i = (y * s + x) * 4; d[i] = d[i + 1] = d[i + 2] = Math.max(0, Math.min(255, v)); d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    var t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(kind === "brushed" ? 1 : 3, kind === "brushed" ? 6 : 3);
    texCache[kind] = t; return t;
  }
  function std(p, extra) { var m = new THREE.MeshStandardMaterial(p); if (extra) Object.assign(m, extra); return m; }
  var mat = {
    steel: function (o) { o = o || {}; return std({ color: o.color || 0xb8bec8, metalness: 0.92, roughness: o.roughness !== undefined ? o.roughness : 0.32, roughnessMap: noiseTexture("brushed"), bumpMap: noiseTexture("brushed"), bumpScale: 0.002 }); },
    iron: function (o) { o = o || {}; return std({ color: o.color || 0x5b616c, metalness: 0.75, roughness: 0.55, roughnessMap: noiseTexture("rough") }); },
    copper: function (o) { o = o || {}; return std({ color: o.color || 0xd9824b, metalness: 1.0, roughness: o.roughness !== undefined ? o.roughness : 0.28, roughnessMap: noiseTexture("fine") }); },
    aluminum: function (o) { o = o || {}; return std({ color: o.color || 0xd5d9de, metalness: 0.9, roughness: 0.42, roughnessMap: noiseTexture("brushed") }); },
    gold: function (o) { o = o || {}; return std({ color: o.color || 0xf2c25a, metalness: 1.0, roughness: 0.22 }); },
    carbon: function (o) { o = o || {}; return std({ color: o.color || 0x22252b, metalness: 0.3, roughness: 0.48, roughnessMap: noiseTexture("fine") }); },
    concrete: function (o) { o = o || {}; return std({ color: o.color || 0x8d9097, metalness: 0.0, roughness: 0.92, roughnessMap: noiseTexture("rough"), bumpMap: noiseTexture("rough"), bumpScale: 0.01 }); },
    paint: function (color, o) { o = o || {}; return std({ color: color, metalness: 0.25, roughness: o.roughness !== undefined ? o.roughness : 0.45 }); },
    plastic: function (color, o) { o = o || {}; return std({ color: color, metalness: 0.0, roughness: o.roughness !== undefined ? o.roughness : 0.35 }); },
    glass: function (o) {
      o = o || {};
      var m = new THREE.MeshPhysicalMaterial({ color: o.color || 0xdfefff, metalness: 0, roughness: o.roughness !== undefined ? o.roughness : 0.06,
        transparent: true, opacity: o.opacity !== undefined ? o.opacity : 0.22, clearcoat: 1, clearcoatRoughness: 0.05, depthWrite: false, side: o.side || THREE.FrontSide });
      m.envMapIntensity = 1.6; return m;
    },
    scintillator: function (color, o) { o = o || {}; return std({ color: color, metalness: 0.1, roughness: 0.25, transparent: true, opacity: o.opacity !== undefined ? o.opacity : 0.55, emissive: color, emissiveIntensity: o.emissive !== undefined ? o.emissive : 0.12, depthWrite: false }); },
    glow: function (color, k, o) {
      o = o || {};
      var c = new THREE.Color(color).multiplyScalar(k === undefined ? 3 : k);
      var m = new THREE.MeshBasicMaterial({ color: c, transparent: !!o.transparent, opacity: o.opacity !== undefined ? o.opacity : 1, toneMapped: true });
      if (o.additive) { m.blending = THREE.AdditiveBlending; m.transparent = true; m.depthWrite = false; }
      m.userData.glow = true; return m;
    }
  };
  var glowTex = null;
  function softDot() {
    if (glowTex) return glowTex;
    var cv = document.createElement("canvas"); cv.width = cv.height = 128;
    var g = cv.getContext("2d"), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, "rgba(255,255,255,1)"); gr.addColorStop(0.18, "rgba(255,255,255,0.85)");
    gr.addColorStop(0.45, "rgba(255,255,255,0.25)"); gr.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
    glowTex = new THREE.CanvasTexture(cv); return glowTex;
  }
  function glowSprite(color, size, k) {
    var m = new THREE.SpriteMaterial({ map: softDot(), color: new THREE.Color(color).multiplyScalar(k === undefined ? 2.5 : k), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
    var s = new THREE.Sprite(m); var z = size || 1; s.scale.set(z, z, 1); return s;
  }
  function GlowTube(scene, points, o) {
    o = o || {};
    if (!points || points.length < 2) return null;
    var curve = new THREE.CatmullRomCurve3(points);
    var geo = new THREE.TubeGeometry(curve, Math.min(400, points.length * 2), o.radius || 0.03, 8, false);
    var m = mat.glow(o.color !== undefined ? o.color : COLORS.track, o.glow !== undefined ? o.glow : 2.4, { transparent: true, opacity: o.opacity !== undefined ? o.opacity : 0.95 });
    var mesh = new THREE.Mesh(geo, m); mesh.userData.noShadow = true;
    scene.add(mesh);
    return { mesh: mesh, dispose: function () { scene.remove(mesh); geo.dispose(); m.dispose(); } };
  }
  function burst(scene, at, o) {
    o = o || {};
    var n = o.count || 80, life = o.life || 0.9, speed = o.speed || 3;
    var posA = new Float32Array(n * 3), vel = [];
    for (var i = 0; i < n; i++) {
      posA[i * 3] = at.x; posA[i * 3 + 1] = at.y; posA[i * 3 + 2] = at.z;
      var v = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize().multiplyScalar(speed * (0.3 + Math.random()));
      vel.push(v);
    }
    var geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(posA, 3));
    var m = new THREE.PointsMaterial({ size: o.size || 0.12, map: softDot(), color: new THREE.Color(o.color !== undefined ? o.color : 0xffd08a).multiplyScalar(3), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
    var pts = new THREE.Points(geo, m); scene.add(pts);
    var age = 0, dead = false;
    return {
      points: pts,
      get dead() { return dead; },
      update: function (dt) {
        if (dead) return;
        age += dt;
        for (var i = 0; i < n; i++) { posA[i * 3] += vel[i].x * dt; posA[i * 3 + 1] += vel[i].y * dt; posA[i * 3 + 2] += vel[i].z * dt; vel[i].multiplyScalar(0.96); }
        geo.attributes.position.needsUpdate = true;
        m.opacity = Math.max(0, 1 - age / life);
        if (age >= life) { dead = true; scene.remove(pts); geo.dispose(); m.dispose(); }
      }
    };
  }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function damp(cur, tgt, rate, dt) { return lerp(cur, tgt, 1 - Math.exp(-rate * dt)); }

  /* ---------- UI ---------- */
  var ui = {
    section: function (parent, title, intro) {
      var s = document.createElement("section"); s.className = "panel-sec";
      if (title) { var h = document.createElement("h2"); h.textContent = title; s.appendChild(h); }
      if (intro) { var p = document.createElement("p"); p.innerHTML = intro; s.appendChild(p); }
      parent.appendChild(s); return s;
    },
    slider: function (parent, o) {
      var wrap = document.createElement("div"); wrap.className = "ctl";
      var id = o.id || ("s" + Math.random().toString(36).slice(2, 8));
      var format = o.format || function (v) { return fmt(v, 3); };
      wrap.innerHTML = '<div class="ctl-row"><label for="' + id + '">' + o.label + '</label><span class="val" id="' + id + '-val"></span></div>' +
        '<input type="range" id="' + id + '" min="' + o.min + '" max="' + o.max + '" step="' + (o.step || "any") + '" value="' + o.value + '">';
      parent.appendChild(wrap);
      var input = wrap.querySelector("input"), out = wrap.querySelector(".val");
      function show() { out.textContent = format(parseFloat(input.value)) + (o.unit ? " " + o.unit : ""); }
      input.addEventListener("input", function () { show(); if (o.onInput) o.onInput(parseFloat(input.value)); });
      show();
      return { el: input, get: function () { return parseFloat(input.value); }, set: function (v) { input.value = v; show(); }, refresh: show };
    },
    select: function (parent, o) {
      var wrap = document.createElement("div"); wrap.className = "ctl";
      var id = o.id || ("q" + Math.random().toString(36).slice(2, 8));
      var html = '<label for="' + id + '" class="ctl-row"><span>' + o.label + '</span></label><select id="' + id + '">';
      o.options.forEach(function (op) { html += '<option value="' + op.value + '"' + (String(op.value) === String(o.value) ? " selected" : "") + ">" + op.label + "</option>"; });
      wrap.innerHTML = html + "</select>";
      parent.appendChild(wrap);
      var sel = wrap.querySelector("select");
      sel.addEventListener("change", function () { if (o.onChange) o.onChange(sel.value); });
      return { el: sel, get: function () { return sel.value; }, set: function (v) { sel.value = v; } };
    },
    toggle: function (parent, o) {
      var id = o.id || ("t" + Math.random().toString(36).slice(2, 8));
      var l = document.createElement("label"); l.className = "ctl-check";
      l.innerHTML = '<input type="checkbox" id="' + id + '"' + (o.checked ? " checked" : "") + "> <span>" + o.label + "</span>";
      parent.appendChild(l);
      var cb = l.querySelector("input");
      cb.addEventListener("change", function () { if (o.onChange) o.onChange(cb.checked); });
      return { el: cb, get: function () { return cb.checked; }, set: function (v) { cb.checked = !!v; } };
    },
    button: function (parent, o) {
      var row = parent.classList && parent.classList.contains("btn-row") ? parent : null;
      if (!row) { row = document.createElement("div"); row.className = "btn-row"; parent.appendChild(row); }
      var b = document.createElement("button"); b.type = "button";
      b.className = "sbtn" + (o.kind ? " sbtn--" + o.kind : "");
      b.textContent = o.label;
      if (o.id) b.id = o.id;
      b.addEventListener("click", function (e) { if (o.onClick) o.onClick(e); });
      row.appendChild(b);
      return b;
    },
    buttonRow: function (parent) { var r = document.createElement("div"); r.className = "btn-row"; parent.appendChild(r); return r; },
    /* readouts: [{key, label, unit}] → {set(key, value, digits)} */
    readouts: function (parent, items) {
      var grid = document.createElement("div"); grid.className = "readouts";
      var map = {};
      items.forEach(function (it) {
        var d = document.createElement("div"); d.className = "readout";
        d.innerHTML = '<span class="k">' + it.label + '</span><span class="v">–</span><span class="u">' + (it.unit || "") + "</span>";
        grid.appendChild(d); map[it.key] = d.querySelector(".v");
      });
      parent.appendChild(grid);
      return {
        set: function (key, v, d) { if (map[key]) map[key].textContent = typeof v === "string" ? v : fmt(v, d === undefined ? 4 : d); }
      };
    },
    html: function (parent, html, cls) { var d = document.createElement("div"); if (cls) d.className = cls; d.innerHTML = html; parent.appendChild(d); return d; }
  };

  /* ---------- 기록표 ---------- */
  function Recorder(parent, o) {
    var cols = o.columns;
    var key = "cern-class:rec:" + (o.id || location.pathname);
    var rows = [];
    try { var saved = localStorage.getItem(key); if (saved) rows = JSON.parse(saved) || []; } catch (e) { rows = []; }
    var wrap = document.createElement("div"); wrap.className = "rec-wrap";
    var table = document.createElement("table"); table.className = "rec";
    if (o.tableId) table.id = o.tableId;
    wrap.appendChild(table); parent.appendChild(wrap);
    var btns = ui.buttonRow(parent);
    ui.button(btns, { label: "표 복사(엑셀 붙여넣기)", onClick: copy });
    var clearBtn = ui.button(btns, { label: "기록 지우기", kind: "warn", onClick: function () {
      if (clearBtn.dataset.armed) { api.clear(); clearBtn.textContent = "기록 지우기"; delete clearBtn.dataset.armed; return; }
      clearBtn.dataset.armed = "1"; clearBtn.textContent = "한 번 더 누르면 지워짐";
      setTimeout(function () { clearBtn.textContent = "기록 지우기"; delete clearBtn.dataset.armed; }, 2500);
    } });
    function head() {
      return "<tr><th>#</th>" + cols.map(function (c) { return "<th>" + c.label + (c.unit ? " (" + c.unit + ")" : "") + "</th>"; }).join("") + "</tr>";
    }
    function render() {
      var h = head();
      if (!rows.length) h += '<tr><td class="empty" colspan="' + (cols.length + 1) + '">아직 기록이 없습니다. 측정 후 [기록]을 누르세요.</td></tr>';
      rows.forEach(function (r, i) {
        h += "<tr><td>" + (i + 1) + "</td>" + cols.map(function (c) {
          var v = r[c.key];
          return "<td>" + (typeof v === "number" ? fmt(v, c.digits || 4) : (v === undefined ? "" : v)) + "</td>";
        }).join("") + "</tr>";
      });
      table.innerHTML = h;
      wrap.scrollTop = wrap.scrollHeight;
    }
    function persist() { try { localStorage.setItem(key, JSON.stringify(rows)); } catch (e) {} }
    function copy() {
      var lines = [cols.map(function (c) { return c.label + (c.unit ? " (" + c.unit + ")" : ""); }).join("\t")];
      rows.forEach(function (r) { lines.push(cols.map(function (c) { return r[c.key] === undefined ? "" : r[c.key]; }).join("\t")); });
      var text = lines.join("\n");
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { toast("기록표를 복사했어요. 엑셀·구글 시트에 붙여 넣으세요."); }, function () { fallback(text); });
      else fallback(text);
    }
    function fallback(text) {
      var ta = document.createElement("textarea"); ta.value = text; ta.style.cssText = "width:100%;min-height:8rem;background:#172038;color:#e6e9f4;border:1px solid #26304d;border-radius:6px";
      parent.appendChild(ta); ta.focus(); ta.select();
    }
    render();
    var api = {
      rows: rows,
      add: function (obj) { rows.push(obj); persist(); render(); if (o.onChange) o.onChange(rows); return rows.length; },
      clear: function () { rows.length = 0; persist(); render(); if (o.onChange) o.onChange(rows); },
      render: render
    };
    return api;
  }

  /* ---------- 미션 ---------- */
  function Mission(parent, o) {
    var key = "cern-class:mission:" + (o.id || location.pathname);
    var done = {};
    try { done = JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch (e) { done = {}; }
    var bar = document.createElement("div"); bar.className = "progress"; bar.innerHTML = "<i></i>";
    var ol = document.createElement("ol"); ol.className = "mission";
    o.steps.forEach(function (s, i) {
      var li = document.createElement("li"); li.innerHTML = "<span>" + s + "</span>"; if (done[i]) li.className = "done"; ol.appendChild(li);
    });
    parent.appendChild(bar); parent.appendChild(ol);
    function update() {
      var n = Object.keys(done).filter(function (k) { return done[k]; }).length;
      bar.firstChild.style.width = (100 * n / o.steps.length) + "%";
    }
    update();
    return {
      complete: function (i, msg) {
        if (done[i]) return false;
        done[i] = true; ol.children[i].className = "done"; update();
        try { localStorage.setItem(key, JSON.stringify(done)); } catch (e) {}
        toast(msg || ("미션 " + (i + 1) + " 완료!"));
        return true;
      },
      isDone: function (i) { return !!done[i]; },
      reset: function () { done = {}; Array.prototype.forEach.call(ol.children, function (li) { li.className = ""; }); update(); try { localStorage.removeItem(key); } catch (e) {} }
    };
  }

  /* ---------- 알림 ---------- */
  var toastEl, toastTimer;
  function toast(msg) {
    if (!toastEl) { toastEl = document.createElement("div"); toastEl.className = "toast"; toastEl.setAttribute("role", "status"); document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { toastEl.hidden = true; }, 2600);
  }

  /* ---------- 그래프 (캔버스, 라이브러리 없음) ---------- */
  function setupCanvas(cv) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = cv.clientWidth || 320, h = cv.clientHeight || 200;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    var ctx = cv.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, w: w, h: h };
  }
  function niceTicks(lo, hi, n) {
    var span = hi - lo; if (span <= 0) return [lo];
    var step = Math.pow(10, Math.floor(Math.log10(span / n)));
    var err = (n * step) / span;
    if (err <= 0.15) step *= 10; else if (err <= 0.35) step *= 5; else if (err <= 0.75) step *= 2;
    var t = [], s = Math.ceil(lo / step) * step;
    for (var v = s; v <= hi + step * 1e-9; v += step) t.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    return t;
  }
  function tickLabel(v) {
    var a = Math.abs(v);
    if (a >= 1e4 || (a > 0 && a < 1e-2)) return v.toExponential(0);
    return String(Number(v.toPrecision(4)));
  }
  var PLOT_THEME = { bg: "#172038", grid: "#26304d", axis: "#7880a0", text: "#a9b0c8", bar: "#7f9cff", curve: "#f0a35e" };

  var plot = {
    theme: PLOT_THEME,
    /* hist: {lo, hi, counts[], xlabel, ylabel, log, color, curve(x)->y (막대 높이 단위), marks:[{x,label,color}], highlight:[a,b]} */
    hist: function (cv, o) {
      var S = setupCanvas(cv), ctx = S.ctx, W = S.w, H = S.h, T = o.theme || PLOT_THEME;
      var m = { l: 48, r: 12, t: 12, b: 36 };
      ctx.fillStyle = T.bg; ctx.fillRect(0, 0, W, H);
      var n = o.counts.length, bw = (o.hi - o.lo) / n;
      var ymax = 0; o.counts.forEach(function (c) { if (c > ymax) ymax = c; });
      if (o.curve) for (var k = 0; k <= 200; k++) { var cy = o.curve(o.lo + (o.hi - o.lo) * k / 200); if (cy > ymax) ymax = cy; }
      if (ymax <= 0) ymax = 1;
      var log = !!o.log, ymin = log ? 0.5 : 0, ytop = log ? ymax * 2 : ymax * 1.12;
      function X(x) { return m.l + (x - o.lo) / (o.hi - o.lo) * (W - m.l - m.r); }
      function Y(y) {
        if (log) { y = Math.max(y, ymin); return H - m.b - (Math.log10(y) - Math.log10(ymin)) / (Math.log10(ytop) - Math.log10(ymin)) * (H - m.t - m.b); }
        return H - m.b - (y - ymin) / (ytop - ymin) * (H - m.t - m.b);
      }
      ctx.font = "11px " + '"IBM Plex Mono", monospace'; ctx.fillStyle = T.text; ctx.strokeStyle = T.grid; ctx.lineWidth = 1;
      var yt = log ? (function () { var a = []; for (var p = 0; Math.pow(10, p) <= ytop; p++) a.push(Math.pow(10, p)); return a; })() : niceTicks(0, ytop, 4);
      yt.forEach(function (v) { var y = Y(v); ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(W - m.r, y); ctx.stroke(); ctx.textAlign = "right"; ctx.textBaseline = "middle"; ctx.fillText(tickLabel(v), m.l - 5, y); });
      niceTicks(o.lo, o.hi, Math.max(3, Math.floor((W - 60) / 70))).forEach(function (v) { var x = X(v); ctx.textAlign = "center"; ctx.textBaseline = "top"; ctx.fillText(tickLabel(v), x, H - m.b + 5); });
      if (o.highlight) { ctx.fillStyle = "rgba(240,163,94,0.12)"; ctx.fillRect(X(o.highlight[0]), m.t, X(o.highlight[1]) - X(o.highlight[0]), H - m.t - m.b); }
      ctx.fillStyle = o.color || T.bar;
      for (var i = 0; i < n; i++) {
        var c = o.counts[i]; if (!c) continue;
        var x0 = X(o.lo + i * bw), x1 = X(o.lo + (i + 1) * bw), y = Y(c);
        ctx.fillRect(x0, y, Math.max(1, x1 - x0 - (x1 - x0 > 3 ? 1 : 0)), H - m.b - y);
      }
      if (o.curve) {
        ctx.strokeStyle = o.curveColor || T.curve; ctx.lineWidth = 2; ctx.beginPath();
        for (var j = 0; j <= 300; j++) { var xv = o.lo + (o.hi - o.lo) * j / 300, yy = Y(o.curve(xv)); if (j) ctx.lineTo(X(xv), yy); else ctx.moveTo(X(xv), yy); }
        ctx.stroke();
      }
      (o.marks || []).forEach(function (mk) {
        if (mk.x < o.lo || mk.x > o.hi) return;
        var x = X(mk.x); ctx.strokeStyle = mk.color || "#5fd08a"; ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, H - m.b); ctx.stroke(); ctx.setLineDash([]);
        if (mk.label) { ctx.fillStyle = mk.color || "#5fd08a"; ctx.textAlign = "left"; ctx.textBaseline = "top"; ctx.fillText(mk.label, x + 3, m.t + 2); }
      });
      ctx.strokeStyle = T.axis; ctx.beginPath(); ctx.moveTo(m.l, m.t); ctx.lineTo(m.l, H - m.b); ctx.lineTo(W - m.r, H - m.b); ctx.stroke();
      ctx.fillStyle = T.text; ctx.font = "12px " + '"IBM Plex Sans KR", sans-serif';
      if (o.xlabel) { ctx.textAlign = "center"; ctx.textBaseline = "bottom"; ctx.fillText(o.xlabel, (m.l + W - m.r) / 2, H - 2); }
      if (o.ylabel) { ctx.save(); ctx.translate(11, (m.t + H - m.b) / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(o.ylabel, 0, 0); ctx.restore(); }
      return { X: X, Y: Y, margin: m, width: W, height: H };
    },
    /* xy: {series:[{points:[[x,y]], color, line, dots, label, dash}], xr:[a,b], yr:[a,b], xlabel, ylabel} */
    xy: function (cv, o) {
      var S = setupCanvas(cv), ctx = S.ctx, W = S.w, H = S.h, T = o.theme || PLOT_THEME;
      var m = { l: 50, r: 12, t: 12, b: 36 };
      ctx.fillStyle = T.bg; ctx.fillRect(0, 0, W, H);
      var xs = [], ys = [];
      o.series.forEach(function (s) { s.points.forEach(function (p) { xs.push(p[0]); ys.push(p[1]); }); });
      var xr = o.xr || [Math.min.apply(null, xs.concat([0])), Math.max.apply(null, xs.concat([1]))];
      var yr = o.yr || [Math.min.apply(null, ys.concat([0])), Math.max.apply(null, ys.concat([1])) * 1.1];
      if (xr[1] === xr[0]) xr[1] = xr[0] + 1; if (yr[1] === yr[0]) yr[1] = yr[0] + 1;
      function X(x) { return m.l + (x - xr[0]) / (xr[1] - xr[0]) * (W - m.l - m.r); }
      function Y(y) { return H - m.b - (y - yr[0]) / (yr[1] - yr[0]) * (H - m.t - m.b); }
      ctx.font = "11px " + '"IBM Plex Mono", monospace'; ctx.fillStyle = T.text; ctx.strokeStyle = T.grid; ctx.lineWidth = 1;
      niceTicks(yr[0], yr[1], 4).forEach(function (v) { var y = Y(v); ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(W - m.r, y); ctx.stroke(); ctx.textAlign = "right"; ctx.textBaseline = "middle"; ctx.fillText(tickLabel(v), m.l - 5, y); });
      niceTicks(xr[0], xr[1], Math.max(3, Math.floor((W - 60) / 70))).forEach(function (v) { ctx.textAlign = "center"; ctx.textBaseline = "top"; ctx.fillText(tickLabel(v), X(v), H - m.b + 5); });
      ctx.save(); ctx.beginPath(); ctx.rect(m.l, m.t, W - m.l - m.r, H - m.t - m.b); ctx.clip();
      o.series.forEach(function (s) {
        ctx.strokeStyle = ctx.fillStyle = s.color || T.bar; ctx.lineWidth = s.width || 2;
        if (s.dash) ctx.setLineDash(s.dash); else ctx.setLineDash([]);
        if (s.line) { ctx.beginPath(); s.points.forEach(function (p, i) { if (i) ctx.lineTo(X(p[0]), Y(p[1])); else ctx.moveTo(X(p[0]), Y(p[1])); }); ctx.stroke(); }
        if (s.dots !== false && !s.line || s.dots) s.points.forEach(function (p) { ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), s.r || 3.2, 0, Math.PI * 2); ctx.fill(); });
      });
      ctx.restore(); ctx.setLineDash([]);
      ctx.strokeStyle = T.axis; ctx.beginPath(); ctx.moveTo(m.l, m.t); ctx.lineTo(m.l, H - m.b); ctx.lineTo(W - m.r, H - m.b); ctx.stroke();
      ctx.fillStyle = T.text; ctx.font = "12px " + '"IBM Plex Sans KR", sans-serif';
      if (o.xlabel) { ctx.textAlign = "center"; ctx.textBaseline = "bottom"; ctx.fillText(o.xlabel, (m.l + W - m.r) / 2, H - 2); }
      if (o.ylabel) { ctx.save(); ctx.translate(11, (m.t + H - m.b) / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(o.ylabel, 0, 0); ctx.restore(); }
      var lx = m.l + 8, ly = m.t + 6;
      o.series.forEach(function (s) { if (!s.label) return; ctx.fillStyle = s.color || T.bar; ctx.fillRect(lx, ly + 4, 12, 3); ctx.fillStyle = T.text; ctx.textAlign = "left"; ctx.textBaseline = "top"; ctx.fillText(s.label, lx + 16, ly - 1); ly += 15; });
      return { X: X, Y: Y };
    },
    /* 배열 → 히스토그램 도수 */
    bin: function (values, lo, hi, n) {
      var c = new Array(n).fill(0), w = (hi - lo) / n;
      for (var i = 0; i < values.length; i++) { var v = values[i]; if (v >= lo && v < hi) c[Math.floor((v - lo) / w)]++; }
      return c;
    }
  };

  /* ---------- 데이터 ---------- */
  function parseCSV(text) {
    var lines = text.replace(/\r/g, "").split("\n").filter(function (l) { return l.length; });
    var head = lines[0].split(",");
    var out = new Array(lines.length - 1);
    for (var i = 1; i < lines.length; i++) {
      var p = lines[i].split(","), o = {};
      for (var j = 0; j < head.length; j++) { var v = p[j], nv = Number(v); o[head[j]] = v !== "" && !isNaN(nv) ? nv : v; }
      out[i - 1] = o;
    }
    return out;
  }
  var DATA_KEYS = {
    cms_dimuon_2011_mass: "dimuonMass", cms_dimuon_2011_events: "dimuonEvents", cms_zmumu_2011: "zmumu",
    cms_higgs4l_2011_2012: "higgs4l", cms_wmunu_2011: "wmunu"
  };
  var data = {
    parseCSV: parseCSV,
    load: function (name, root) {
      var key = DATA_KEYS[name];
      return new Promise(function (resolve, reject) {
        window.CMSDATA = window.CMSDATA || {};
        if (window.CMSDATA[key]) return resolve(parseCSV(window.CMSDATA[key]));
        var s = document.createElement("script");
        s.src = (root || "../") + "data/js/" + name + ".js";
        s.onload = function () { window.CMSDATA[key] ? resolve(parseCSV(window.CMSDATA[key])) : reject(new Error("데이터가 비어 있습니다")); };
        s.onerror = function () { reject(new Error("데이터 파일을 찾을 수 없습니다: " + s.src)); };
        document.head.appendChild(s);
      });
    },
    /* 사용자가 고른 CSV 파일 읽기 */
    readFile: function (file) {
      return new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () { try { resolve(parseCSV(String(r.result))); } catch (e) { reject(e); } };
        r.onerror = reject; r.readAsText(file);
      });
    }
  };

  /* 4-벡터 불변질량: E, px, py, pz 배열 합 */
  function invariantMass(parts) {
    var E = 0, px = 0, py = 0, pz = 0;
    parts.forEach(function (p) { E += p.E; px += p.px; py += p.py; pz += p.pz; });
    var m2 = E * E - px * px - py * py - pz * pz;
    return m2 > 0 ? Math.sqrt(m2) : 0;
  }
  /* 가우스 난수 */
  function gauss(mu, sigma) {
    var u = 1 - Math.random(), v = Math.random();
    return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  window.SimKit = {
    create: create, label: label, Trail: Trail, arrow: arrow, ui: ui, Recorder: Recorder, Mission: Mission,
    toast: toast, plot: plot, data: data, fmt: fmt, C: C, COLORS: COLORS, invariantMass: invariantMass, gauss: gauss,
    mat: mat, glowSprite: glowSprite, GlowTube: GlowTube, burst: burst, ease: ease, lerp: lerp, damp: damp, softDot: softDot
  };
})();
