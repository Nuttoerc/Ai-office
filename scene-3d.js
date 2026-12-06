/**
 * scene-3d.js
 * จัดการฉาก 3D (Three.js), โต๊ะทำงาน, ห้องประชุม, กล้อง และโหมดสำรอง 2D
 */
(function (global) {
  'use strict';

  const Scene = (function () {
    const $ = id => document.getElementById(id);
    const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const container = $('scene-container');
    const mount = $('three-mount');
    const fallbackCanvas = $('fallback-canvas');
    const badge = $('render-mode-badge');
    const labelsOverlay = $('labels-overlay');

    const labels = {};
    const working = {};
    let roles = [];
    let roleById = {};
    let getState = () => ({ activeRole: 'secretary', model: 'gemini-2.5-flash', chats: {} });
    let onSelectRole = () => {};
    let onFocusDesk = () => {};
    let onToast = () => {};

    let selected = 'secretary';
    let mode = 'none';

    function initLabels() {
      labelsOverlay.innerHTML = '';
      roles.forEach(r => {
        const el = document.createElement('div');
        el.className = 'floating-label';
        el.innerHTML = '<span class="dot" style="background:' + r.css + '"></span><span>' + r.icon + ' ' + escapeHtml(r.short) + '</span><span class="lbl-status"></span>';
        el.addEventListener('click', () => onSelectRole(r.id, { focus: false }));
        el.addEventListener('dblclick', () => onSelectRole(r.id, { focus: true }));
        labelsOverlay.appendChild(el);
        labels[r.id] = el;
      });
    }

    function refreshLabelStates() {
      roles.forEach(r => {
        const el = labels[r.id];
        if (!el) return;
        el.classList.toggle('active', r.id === selected);
        el.classList.toggle('working', !!working[r.id]);
        el.querySelector('.lbl-status').textContent = working[r.id] ? '• กำลังทำงาน' : '';
      });
    }

    function placeLabel(id, x, y, visible) {
      const el = labels[id];
      if (!el) return;
      if (!visible) { el.classList.add('hidden'); return; }
      el.classList.remove('hidden');
      el.style.transform = 'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) translate(-50%,-100%)';
    }

    let renderer, scene, camera, raf = null, lastT = 0, lastRenderT = 0;
    let isMobile = window.innerWidth <= 768;
    const desks = {};
    let animator = null;
    const cam = { theta: 0, phi: 0.95, radius: 18, target: null };
    const goal = { theta: 0, phi: 0.95, radius: 18, target: null };
    const DEFAULT = { theta: 0, phi: 0.95, radius: 18 };
    let width = 1, height = 1;

    function init3D() {
      if (typeof THREE === 'undefined') throw new Error('โหลด Three.js ไม่ได้');
      isMobile = window.innerWidth <= 768;
      renderer = new THREE.WebGLRenderer({
        antialias: !isMobile,
        alpha: true,
        powerPreference: 'high-performance'
      });
      renderer.setPixelRatio(isMobile ? 1 : Math.min(window.devicePixelRatio || 1, 1.75));
      renderer.shadowMap.enabled = !isMobile;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.outputEncoding = THREE.sRGBEncoding;
      mount.appendChild(renderer.domElement);
      renderer.domElement.style.display = 'block';
      renderer.domElement.style.touchAction = 'none';

      scene = new THREE.Scene();
      camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      cam.target = new THREE.Vector3(0, 0.6, -0.4);
      goal.target = cam.target.clone();

      scene.add(new THREE.HemisphereLight(0xffffff, 0xa8a29e, 0.7));
      const sun = new THREE.DirectionalLight(0xfff7ed, 0.7);
      sun.position.set(7, 14, 9);
      sun.castShadow = !isMobile;
      sun.shadow.mapSize.set(isMobile ? 512 : 2048, isMobile ? 512 : 2048);
      sun.shadow.bias = -0.0005;
      const sc = sun.shadow.camera;
      sc.left = -11; sc.right = 11; sc.top = 11; sc.bottom = -11; sc.near = 1; sc.far = 45;
      scene.add(sun);
      const fill = new THREE.PointLight(0xdbeafe, 0.35, 30);
      fill.position.set(0, 4.5, -3);
      scene.add(fill);

      buildOffice();
      roles.forEach(r => buildDesk(r));
      animator = typeof OfficeAnimator !== 'undefined' ? new OfficeAnimator(THREE, roles, desks) : null;
      startOfficeClock();
      freezeStaticObjects();
      resize();
      new ResizeObserver(resize).observe(container);
      bindPointer(renderer.domElement);
      mode = '3d';
      badge.textContent = 'โหมดแสดงผล: 3D Interactive';
      setSelected(selected);
      requestRender();
    }

    const M = {};
    const spots = {};
    let tvTex = null, tvCanvas = null, clockHands = null;

    function mat(color, opts) { return new THREE.MeshStandardMaterial(Object.assign({ color, roughness: 0.75 }, opts || {})); }
    function makeMaterials() {
      M.wood = mat(0x8b6b4a, { roughness: 0.65 });
      M.woodDark = mat(0x5b4331, { roughness: 0.6 });
      M.metal = mat(0x475569, { roughness: 0.45, metalness: 0.45 });
      M.steel = mat(0x9ca3af, { roughness: 0.4, metalness: 0.55 });
      M.black = mat(0x111827, { roughness: 0.4 });
      M.white = mat(0xf8fafc, { roughness: 0.6 });
      M.paper = mat(0xffffff, { roughness: 0.9 });
      M.fabric = mat(0x334155, { roughness: 0.95 });
      M.chair = mat(0x1f2937, { roughness: 0.8 });
      M.pot = mat(0xe7e5e4, { roughness: 0.8 });
      M.leaf = mat(0x15803d, { roughness: 0.85 });
      M.leaf2 = mat(0x22c55e, { roughness: 0.85 });
      M.wall = mat(0xf5f5f4, { roughness: 1 });
      M.skirting = mat(0xd6d3d1, { roughness: 0.9 });
      M.glass = new THREE.MeshStandardMaterial({ color: 0xbae6fd, emissive: 0x7dd3fc, emissiveIntensity: 0.35, transparent: true, opacity: 0.75, roughness: 0.1 });
      M.water = new THREE.MeshStandardMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.55, roughness: 0.1 });
      M.skin = mat(0xf1c9a5, { roughness: 0.8 });
      M.hair = mat(0x1f2937, { roughness: 0.9 });
      M.cardboard = mat(0xc4a26b, { roughness: 0.95 });
    }

    function mesh(geo, material, x, y, z, parent, opts) {
      const m = new THREE.Mesh(geo, material);
      m.position.set(x, y, z);
      if (!opts || opts.shadow !== false) { m.castShadow = true; m.receiveShadow = true; }
      (parent || scene).add(m);
      return m;
    }
    const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
    const cyl = (rt, rb, h, s) => new THREE.CylinderGeometry(rt, rb, h, s || 16);

    function canvasTexture(w, h, draw) {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      draw(c.getContext('2d'), w, h);
      const t = new THREE.CanvasTexture(c);
      t.encoding = THREE.sRGBEncoding;
      t.anisotropy = 4;
      return { tex: t, canvas: c };
    }

    function buildOffice() {
      makeMaterials();
      const floorTex = canvasTexture(512, 512, (c, w, h) => {
        c.fillStyle = '#c8a27a'; c.fillRect(0, 0, w, h);
        for (let i = 0; i < 8; i++) {
          const y = i * 64;
          const shade = 180 + ((i * 37) % 30);
          c.fillStyle = 'rgb(' + shade + ',' + (shade - 35) + ',' + (shade - 75) + ')';
          c.fillRect(0, y, w, 62);
          c.fillStyle = 'rgba(80,50,20,0.25)';
          c.fillRect(0, y + 62, w, 2);
          const off = (i % 2) * 256 + 120;
          c.fillRect(off % w, y, 2, 62);
          c.strokeStyle = 'rgba(90,60,30,0.12)';
          for (let k = 0; k < 6; k++) { c.beginPath(); c.moveTo(0, y + 8 + k * 9); c.bezierCurveTo(w * 0.3, y + 4 + k * 9, w * 0.6, y + 14 + k * 9, w, y + 8 + k * 9); c.stroke(); }
        }
      }).tex;
      floorTex.wrapS = floorTex.wrapT = THREE.RepeatWrapping;
      floorTex.repeat.set(5, 4);
      const floor = mesh(new THREE.PlaneGeometry(18, 14), new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.7 }), 0, 0, 0, null);
      floor.rotation.x = -Math.PI / 2;
      floor.castShadow = false;

      mesh(box(18, 3.2, 0.2), M.wall, 0, 1.6, -7.1);
      mesh(box(0.2, 3.2, 14), M.wall, -9.1, 1.6, 0);
      mesh(box(18, 0.12, 0.05), M.skirting, 0, 0.06, -6.98);
      mesh(box(0.05, 0.12, 14), M.skirting, -8.98, 0.06, 0);

      [-6.3, 6.3].forEach(x => {
        mesh(box(2.6, 1.7, 0.08), M.white, x, 1.75, -6.98);
        mesh(box(2.4, 1.5, 0.04), M.glass, x, 1.75, -6.93, null, { shadow: false });
        mesh(box(0.06, 1.5, 0.06), M.white, x, 1.75, -6.9);
        mesh(box(2.4, 0.06, 0.06), M.white, x, 1.75, -6.9);
        mesh(box(2.6, 0.3, 0.1), mat(0xe7e5e4), x, 2.55, -6.9);
      });

      buildSmartTV();
      buildWallClock(-3.4, 2.5);
      buildPlaque(3.4, 2.5);
      buildMeetingArea();
      buildCabinets();
      buildWhiteboard();
      buildRightSide();
      [[-8.3, 6.2, 1.1], [8.3, 6.3, 1.0], [-2.45, -6.45, 0.85], [2.45, -6.45, 0.85], [-8.3, -0.9, 0.9]].forEach(p => buildPlant(p[0], p[1], p[2]));
    }

    function buildSmartTV() {
      const g = new THREE.Group();
      g.position.set(0, 1.85, -6.95);
      mesh(box(3.5, 2.05, 0.09), M.black, 0, 0, 0, g);
      const tvc = canvasTexture(1024, 576, () => {});
      tvTex = tvc.tex; tvCanvas = tvc.canvas;
      const screen = new THREE.Mesh(new THREE.PlaneGeometry(3.36, 1.9), new THREE.MeshBasicMaterial({ map: tvTex, toneMapped: false }));
      screen.position.z = 0.05;
      g.add(screen);
      mesh(box(2.2, 0.12, 0.12), M.black, 0, -1.17, 0.04, g);
      g.traverse(o => { o.userData.spot = 'meeting'; });
      scene.add(g);
      drawTV();
    }

    function drawTV() {
      if (!tvCanvas) return;
      const appState = getState();
      const c = tvCanvas.getContext('2d');
      const W = tvCanvas.width, H = tvCanvas.height;
      const grd = c.createLinearGradient(0, 0, W, H);
      grd.addColorStop(0, '#0b1a3a'); grd.addColorStop(1, '#0f2f5c');
      c.fillStyle = grd; c.fillRect(0, 0, W, H);
      const font = (s, wgt) => (wgt || 600) + ' ' + s + 'px Prompt, Sarabun, Tahoma, sans-serif';
      c.fillStyle = '#7dd3fc'; c.font = font(34);
      c.textBaseline = 'top';
      c.fillText('ศูนย์บัญชาการทีมงาน AI', 40, 28);
      const now = new Date();
      c.fillStyle = '#e2e8f0'; c.font = font(22, 400);
      c.fillText(now.toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }), 40, 76);
      c.textAlign = 'right';
      c.fillStyle = '#ffffff'; c.font = font(56);
      c.fillText(now.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }), W - 40, 26);
      c.textAlign = 'left';
      c.fillStyle = 'rgba(255,255,255,0.15)'; c.fillRect(40, 120, W - 80, 2);
      let total = 0, busyCount = 0;
      const n = roles.length;
      const colW = (W - 80) / n;
      roles.forEach((r, i) => {
        const tasks = ((appState.chats && appState.chats[r.id]) || []).filter(m => m.role === 'user').length;
        total += tasks;
        const isBusy = !!working[r.id];
        if (isBusy) busyCount++;
        const x = 40 + i * colW;
        c.fillStyle = 'rgba(15,23,42,0.6)';
        c.fillRect(x + 6, 145, colW - 12, 290);
        c.fillStyle = r.css; c.fillRect(x + 6, 145, colW - 12, 8);
        c.textAlign = 'center';
        c.font = font(54, 400); c.fillStyle = '#fff';
        c.fillText(r.icon, x + colW / 2, 175);
        c.font = font(26); c.fillStyle = '#f8fafc';
        c.fillText(r.short, x + colW / 2, 250);
        c.font = font(19, 500);
        c.fillStyle = isBusy ? '#fbbf24' : '#34d399';
        c.fillText(isBusy ? '● กำลังทำงาน' : '● พร้อมรับงาน', x + colW / 2, 300);
        c.fillStyle = '#94a3b8'; c.font = font(17, 400);
        c.fillText('งานที่สั่ง', x + colW / 2, 350);
        c.fillStyle = '#ffffff'; c.font = font(34);
        c.fillText(String(tasks), x + colW / 2, 375);
        c.textAlign = 'left';
      });
      const selectedRole = roleById[appState.activeRole];
      const modeText = animator && animator.isMeetingActive ? 'โหมด: ประชุมทีม' : 'โหมด: ปฏิบัติงานประจำโต๊ะ';
      c.fillStyle = 'rgba(37,99,235,0.35)';
      c.fillRect(0, H - 90, W, 90);
      c.fillStyle = '#e0f2fe';
      c.font = font(23, 500);
      c.fillText(
        'งานทั้งหมด ' + total + ' รายการ  •  กำลังทำ ' + busyCount + ' ฝ่าย  •  ' + modeText + (selectedRole ? '  •  เลือก: ' + selectedRole.short : ''),
        40,
        H - 62
      );
      if (tvTex) tvTex.needsUpdate = true;
    }

    function buildWallClock(x, y) {
      const g = new THREE.Group();
      g.position.set(x, y, -6.97);
      const face = mesh(cyl(0.36, 0.36, 0.05, 40), M.white, 0, 0, 0, g);
      face.rotation.x = Math.PI / 2;
      mesh(new THREE.TorusGeometry(0.36, 0.03, 8, 40), M.black, 0, 0, 0.02, g);
      for (let i = 0; i < 12; i++) {
        const a = i / 12 * Math.PI * 2;
        mesh(box(0.025, i % 3 ? 0.04 : 0.08, 0.01), M.black, Math.sin(a) * 0.3, Math.cos(a) * 0.3, 0.035, g, { shadow: false }).rotation.z = -a;
      }
      const mkHand = (len, w) => { const p = new THREE.Group(); p.position.z = 0.04; mesh(box(w, len, 0.01), M.black, 0, len / 2 - 0.03, 0, p, { shadow: false }); g.add(p); return p; };
      clockHands = { h: mkHand(0.18, 0.03), m: mkHand(0.27, 0.02) };
      scene.add(g);
      updateClock();
    }

    function updateClock() {
      if (!clockHands) return;
      const d = new Date();
      const m = d.getMinutes() + d.getSeconds() / 60;
      clockHands.m.rotation.z = -m / 60 * Math.PI * 2;
      clockHands.h.rotation.z = -((d.getHours() % 12) + m / 60) / 12 * Math.PI * 2;
    }

    function buildPlaque(x, y) {
      const t = canvasTexture(512, 160, (c, w, h) => {
        c.fillStyle = '#1e3a8a'; c.fillRect(0, 0, w, h);
        c.strokeStyle = '#facc15'; c.lineWidth = 6; c.strokeRect(8, 8, w - 16, h - 16);
        c.fillStyle = '#ffffff'; c.textAlign = 'center'; c.textBaseline = 'middle';
        c.font = '600 40px Prompt, Sarabun, Tahoma, sans-serif'; c.fillText('สำนักงาน AI ภาครัฐ', w / 2, 62);
        c.font = '400 24px Prompt, Sarabun, Tahoma, sans-serif'; c.fillStyle = '#fde68a'; c.fillText('บริการด้วยใจ • โปร่งใส • ตรวจสอบได้', w / 2, 112);
      }).tex;
      const p = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.6), new THREE.MeshBasicMaterial({ map: t }));
      p.position.set(x, y, -6.98);
      scene.add(p);
    }

    function buildChair(x, z, rotY, parent) {
      const g = new THREE.Group();
      g.position.set(x, 0, z);
      g.rotation.y = rotY;
      mesh(box(0.55, 0.08, 0.5), M.chair, 0, 0.48, 0, g);
      mesh(box(0.55, 0.55, 0.06), M.chair, 0, 0.8, -0.24, g);
      mesh(cyl(0.035, 0.035, 0.42, 8), M.steel, 0, 0.26, 0, g);
      const base = mesh(cyl(0.28, 0.28, 0.03, 5), M.steel, 0, 0.04, 0, g);
      base.castShadow = false;
      (parent || scene).add(g);
      return g;
    }

    function buildMeetingArea() {
      const g = new THREE.Group();
      g.position.set(0, 0, -4.3);
      const rug = mesh(new THREE.PlaneGeometry(6.6, 3.6), mat(0x475569, { roughness: 1 }), 0, 0.004, 0, g);
      rug.rotation.x = -Math.PI / 2; rug.castShadow = false;
      const rugIn = mesh(new THREE.PlaneGeometry(6.2, 3.2), mat(0x64748b, { roughness: 1 }), 0, 0.006, 0, g);
      rugIn.rotation.x = -Math.PI / 2; rugIn.castShadow = false;
      mesh(box(2.8, 0.07, 1.5), M.woodDark, 0, 0.76, 0, g);
      [-1.4, 1.4].forEach(x => mesh(cyl(0.75, 0.75, 0.07, 32), M.woodDark, x, 0.76, 0, g));
      [-1.1, 1.1].forEach(x => { mesh(box(0.14, 0.72, 0.6), M.metal, x, 0.37, 0, g); mesh(box(0.7, 0.04, 0.9), M.metal, x, 0.02, 0, g); });
      [-1.4, 0, 1.4].forEach(x => { buildChair(x, -1.2, 0, g); buildChair(x, 1.2, Math.PI, g); });
      buildChair(-2.75, 0, Math.PI / 2, g);
      buildChair(2.75, 0, -Math.PI / 2, g);
      const laptop = (x, z, rot) => {
        const l = new THREE.Group(); l.position.set(x, 0.8, z); l.rotation.y = rot;
        mesh(box(0.42, 0.02, 0.3), M.steel, 0, 0, 0, l);
        const scr = mesh(box(0.42, 0.28, 0.015), M.steel, 0, 0.14, -0.16, l); scr.rotation.x = -0.25;
        const disp = new THREE.Mesh(new THREE.PlaneGeometry(0.38, 0.24), new THREE.MeshBasicMaterial({ color: 0x1d4ed8 }));
        disp.position.set(0, 0.14, -0.15); disp.rotation.x = -0.25; l.add(disp);
        g.add(l);
      };
      laptop(-1.4, 0.4, Math.PI); laptop(1.4, -0.4, 0); laptop(0, -0.4, 0);
      [[-0.6, 0.35], [0.7, 0.4], [-1.6, -0.35]].forEach(([x, z]) => {
        mesh(box(0.3, 0.012, 0.4), M.paper, x, 0.8, z, g).rotation.y = 0.2;
        mesh(box(0.31, 0.012, 0.41), mat(0x2563eb), x, 0.79, z, g, { shadow: false }).rotation.y = 0.2;
      });
      [[-0.9, -0.5], [0.4, 0.55], [1.9, 0.3], [-2.0, 0.2]].forEach(([x, z]) => {
        mesh(cyl(0.04, 0.04, 0.22, 12), M.water, x, 0.9, z, g);
        mesh(cyl(0.025, 0.025, 0.03, 10), mat(0x1d4ed8), x, 1.02, z, g, { shadow: false });
      });
      mesh(cyl(0.14, 0.17, 0.05, 3), M.black, 0, 0.82, 0.05, g);
      g.traverse(o => { o.userData.spot = 'meeting'; });
      scene.add(g);
      spots.meeting = { target: new THREE.Vector3(0, 1.1, -5.2), radius: 7.5, phi: 1.08, theta: 0 };
    }

    function buildCabinets() {
      [-6.3, -5.55, -4.8, -4.05].forEach(z => {
        const g = new THREE.Group();
        g.position.set(-8.62, 0, z);
        mesh(box(0.6, 1.36, 0.72), M.steel, 0, 0.68, 0, g);
        for (let d = 0; d < 4; d++) {
          const y = 0.2 + d * 0.32;
          mesh(box(0.02, 0.28, 0.64), mat(0xb6bcc6, { metalness: 0.5, roughness: 0.4 }), 0.31, y, 0, g);
          mesh(box(0.03, 0.03, 0.18), M.metal, 0.33, y + 0.05, 0, g, { shadow: false });
          mesh(box(0.005, 0.05, 0.12), M.paper, 0.325, y - 0.06, 0, g, { shadow: false });
        }
        scene.add(g);
      });
      const colors = [0xef4444, 0x2563eb, 0x16a34a, 0xf59e0b, 0x7c3aed];
      for (let i = 0; i < 6; i++) mesh(box(0.25, 0.32, 0.06), mat(colors[i % 5]), -8.62, 1.52, -6.5 + i * 0.09);
      const sh = new THREE.Group();
      sh.position.set(-8.6, 0, -2.6);
      mesh(box(0.45, 2.1, 1.3), M.wood, 0, 1.05, 0, sh);
      for (let s = 0; s < 4; s++) {
        const y = 0.15 + s * 0.5;
        mesh(box(0.42, 0.03, 1.22), M.woodDark, 0.02, y, 0, sh);
        for (let b = 0; b < 9; b++) {
          const hgt = 0.34 + ((b * 7 + s * 3) % 5) * 0.015;
          mesh(box(0.3, hgt, 0.1), mat(colors[(b + s) % 5]), 0.05, y + 0.02 + hgt / 2, -0.5 + b * 0.125, sh);
        }
      }
      scene.add(sh);
    }

    function buildWhiteboard() {
      const g = new THREE.Group();
      g.position.set(-8.97, 1.6, 2.0);
      g.rotation.y = Math.PI / 2;
      mesh(box(2.6, 1.3, 0.04), M.steel, 0, 0, 0, g);
      const t = canvasTexture(640, 320, (c, w, h) => {
        c.fillStyle = '#ffffff'; c.fillRect(0, 0, w, h);
        c.font = '600 30px Prompt, Sarabun, Tahoma, sans-serif'; c.fillStyle = '#1d4ed8'; c.fillText('แผนงานสัปดาห์นี้', 28, 50);
        c.font = '400 22px Prompt, Sarabun, Tahoma, sans-serif';
        [['#dc2626', '☐ ประชุมพิจารณาโครงการ'], ['#16a34a', '☑ ส่งรายงานผลการเบิกจ่าย'], ['#0f172a', '☐ ตรวจรับพัสดุ'], ['#7c3aed', '☐ สำรองข้อมูลระบบ']].forEach((it, i) => { c.fillStyle = it[0]; c.fillText(it[1], 40, 105 + i * 46); });
        c.strokeStyle = '#f59e0b'; c.lineWidth = 4; c.beginPath(); c.arc(520, 180, 70, 0, Math.PI * 2); c.stroke();
        c.fillStyle = '#f59e0b'; c.font = '600 26px Prompt, Sarabun, Tahoma, sans-serif'; c.fillText('ด่วน!', 487, 190);
      }).tex;
      const board = new THREE.Mesh(new THREE.PlaneGeometry(2.5, 1.2), new THREE.MeshStandardMaterial({ map: t, roughness: 0.3 }));
      board.position.z = 0.025;
      g.add(board);
      mesh(box(2.4, 0.04, 0.1), M.steel, 0, -0.68, 0.06, g);
      [0xdc2626, 0x2563eb, 0x111827].forEach((cl, i) => mesh(cyl(0.015, 0.015, 0.12, 8), mat(cl), -0.3 + i * 0.12, -0.65, 0.08, g, { shadow: false }).rotation.z = Math.PI / 2);
      scene.add(g);
    }

    function buildRightSide() {
      // ตู้เอกสารฝั่งขวาบน
      const cab = new THREE.Group();
      cab.position.set(8.25, 0, -5.2);
      mesh(box(0.55, 1.0, 1.8), M.wood, 0, 0.5, 0, cab);
      mesh(box(0.01, 0.9, 0.86), M.woodDark, -0.28, 0.5, -0.44, cab);
      mesh(box(0.01, 0.9, 0.86), M.woodDark, -0.285, 0.5, 0.44, cab);
      mesh(box(0.35, 0.25, 0.4), mat(0x0f172a), 0, 1.13, 0.4, cab);
      mesh(box(0.25, 0.02, 0.3), M.paper, 0, 1.26, 0.4, cab, { shadow: false });
      scene.add(cab);

      // เครื่องถ่ายเอกสารฝั่งซ้ายล่าง
      const cp = new THREE.Group();
      cp.position.set(-8.35, 0, 4.6);
      mesh(box(0.8, 1.0, 0.7), mat(0xe5e7eb), 0, 0.5, 0, cp);
      mesh(box(0.8, 0.12, 0.7), mat(0x9ca3af), 0, 1.06, 0, cp);
      mesh(box(0.3, 0.02, 0.25), mat(0x22d3ee, { emissive: 0x0891b2, emissiveIntensity: 0.5 }), 0.25, 1.13, 0.15, cp, { shadow: false });
      for (let i = 0; i < 3; i++) mesh(box(0.02, 0.22, 0.6), mat(0x6b7280), 0.41, 0.2 + i * 0.25, 0, cp, { shadow: false });
      scene.add(cp);

      // ตู้กดน้ำ (ขยับหลบลงมาข้างโซฟาไม่ให้ซ้อนกัน)
      const wd = new THREE.Group();
      wd.position.set(8.3, 0, -3.9);
      wd.rotation.y = -Math.PI / 2; //
      mesh(box(0.42, 1.0, 0.42), M.white, 0, 0.5, 0, wd);
      mesh(cyl(0.16, 0.16, 0.45, 20), M.water, 0, 1.24, 0, wd);
      mesh(box(0.06, 0.05, 0.06), mat(0xdc2626), -0.08, 0.78, 0.22, wd, { shadow: false });
      mesh(box(0.06, 0.05, 0.06), mat(0x2563eb), 0.08, 0.78, 0.22, wd, { shadow: false });
      scene.add(wd);

      // ชุดโซฟา (ต่อชิดตู้กดน้ำ และจัดแนวหลังชิดผนังขวาเท่ากัน)
      const so = new THREE.Group();
      so.position.set(8.0, 0, -1.5);
      so.rotation.y = -Math.PI / 2;
      mesh(box(2.0, 0.42, 0.8), M.fabric, 0, 0.3, 0, so);
      mesh(box(2.0, 0.55, 0.2), M.fabric, 0, 0.7, -0.32, so);
      [-1.05, 1.05].forEach(x => mesh(box(0.15, 0.6, 0.8), M.fabric, x, 0.4, 0, so));
      mesh(box(0.42, 0.32, 0.12), mat(0x38bdf8), -0.5, 0.65, -0.18, so).rotation.x = -0.2;
      mesh(box(0.42, 0.32, 0.12), mat(0xf59e0b), 0.5, 0.65, -0.18, so).rotation.x = -0.2;
      mesh(box(1.1, 0.06, 0.6), M.woodDark, 0, 0.42, 0.95, so);
      mesh(box(1.0, 0.36, 0.5), M.metal, 0, 0.2, 0.95, so);
      mesh(box(0.25, 0.02, 0.35), M.paper, 0.2, 0.46, 0.95, so, { shadow: false });
      scene.add(so);
    }

    function buildPlant(x, z, s) {
      const g = new THREE.Group();
      g.position.set(x, 0, z);
      g.scale.setScalar(s);
      mesh(cyl(0.22, 0.17, 0.42, 16), M.pot, 0, 0.21, 0, g);
      mesh(cyl(0.2, 0.2, 0.02, 16), mat(0x57534e), 0, 0.42, 0, g, { shadow: false });
      mesh(cyl(0.025, 0.03, 0.5, 6), M.woodDark, 0, 0.65, 0, g);
      [[0, 1.0, 0, 0.33, M.leaf], [0.14, 0.85, 0.1, 0.24, M.leaf2], [-0.14, 0.9, -0.08, 0.25, M.leaf2], [0.05, 1.22, -0.05, 0.22, M.leaf]].forEach(l => mesh(new THREE.IcosahedronGeometry(l[3], 1), l[4], l[0], l[1], l[2], g));
      scene.add(g);
    }

    function freezeStaticObjects() {
      scene.updateMatrixWorld(true);
      const dyn = new Set();
      roles.forEach(r => desks[r.id].avatar.traverse(o => dyn.add(o)));
      if (clockHands) { clockHands.h.traverse(o => dyn.add(o)); clockHands.m.traverse(o => dyn.add(o)); }
      scene.traverse(o => { if (o !== scene && !dyn.has(o)) { o.updateMatrix(); o.matrixAutoUpdate = false; } });
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = true;
    }

    function startOfficeClock() {
      const tick = () => { updateClock(); drawTV(); requestRender(); };
      setInterval(tick, 30000);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(tick);
    }

    function nameplateTexture(r) {
      return canvasTexture(256, 64, (c, w, h) => {
        c.fillStyle = '#0f172a'; c.fillRect(0, 0, w, h);
        c.fillStyle = r.css; c.fillRect(0, h - 8, w, 8);
        c.fillStyle = '#ffffff'; c.textAlign = 'center'; c.textBaseline = 'middle';
        c.font = '600 30px Prompt, Sarabun, Tahoma, sans-serif'; c.fillText(r.short, w / 2, 28);
      }).tex;
    }

    function buildDesk(r) {
      const g = new THREE.Group();
      g.position.set(r.pos[0], r.pos[1], r.pos[2]);
      if (r.rotY) g.rotation.y = r.rotY;
      const roleMat = new THREE.MeshStandardMaterial({ color: r.color, roughness: 0.55 });
      const add = (geo, m, x, y, z, noShadow) => mesh(geo, m, x, y, z, g, noShadow ? { shadow: false } : undefined);

      add(box(2.2, 0.06, 1.1), M.wood, 0, 0.76, 0);
      [[-1.02, -0.47], [-1.02, 0.47]].forEach(([x, z]) => add(box(0.06, 0.73, 0.06), M.metal, x, 0.365, z));
      add(box(0.5, 0.7, 0.95), M.woodDark, 0.8, 0.36, 0);
      [0.18, 0.4, 0.6].forEach(y => add(box(0.12, 0.025, 0.02), M.steel, 0.8, y, -0.49, true));
      add(box(2.1, 0.5, 0.03), roleMat, 0, 0.45, 0.53);
      const np = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.155), new THREE.MeshBasicMaterial({ map: nameplateTexture(r) }));
      np.position.set(0, 0.5, 0.548);
      g.add(np);

      add(box(0.08, 0.26, 0.08), M.metal, 0, 0.92, 0.12);
      add(box(0.3, 0.02, 0.2), M.metal, 0, 0.8, 0.12);
      const screenMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, emissive: r.color, emissiveIntensity: 0.15 });
      const monitor = new THREE.Mesh(box(0.95, 0.55, 0.05), [M.black, M.black, M.black, M.black, M.black, screenMat]);
      monitor.position.set(0, 1.28, 0.12);
      monitor.castShadow = true;
      g.add(monitor);

      add(box(0.6, 0.02, 0.2), M.black, 0, 0.8, -0.25, true);
      add(box(0.07, 0.025, 0.11), M.black, 0.45, 0.805, -0.25, true);
      add(cyl(0.05, 0.045, 0.11, 14), M.white, 0.75, 0.845, -0.15);
      const handle = add(new THREE.TorusGeometry(0.03, 0.009, 6, 12), M.white, 0.81, 0.85, -0.15, true);
      handle.rotation.y = Math.PI / 2;
      for (let i = 0; i < 4; i++) add(box(0.3, 0.012, 0.4), i % 2 ? M.paper : mat(0xfef3c7), -0.72 + i * 0.01, 0.8 + i * 0.013, -0.05, true).rotation.y = 0.08 * i;
      add(cyl(0.04, 0.04, 0.1, 12), M.metal, -0.3, 0.84, 0.25);
      [[-0.31, 0xdc2626], [-0.29, 0x2563eb]].forEach(p => add(cyl(0.006, 0.006, 0.14, 6), mat(p[1]), p[0], 0.92, 0.25, true));

      if (r.id === 'fund') {
        add(box(0.16, 0.02, 0.22), mat(0x334155), -0.35, 0.8, -0.3, true);
        for (let i = 0; i < 9; i++) add(box(0.03, 0.006, 0.03), M.white, -0.39 + (i % 3) * 0.04, 0.813, -0.33 + Math.floor(i / 3) * 0.04, true);
        add(box(0.12, 0.004, 0.04), mat(0x86efac), -0.35, 0.813, -0.39, true);
        for (let i = 0; i < 3; i++) add(box(0.06, 0.28, 0.24), mat([0x16a34a, 0x0ea5e9, 0xeab308][i]), -0.95 + i * 0.07, 0.93, 0.32);
      } else if (r.id === 'procurement') {
        add(box(0.5, 0.4, 0.45), M.cardboard, -1.45, 0.2, 0.2);
        add(box(0.4, 0.3, 0.35), M.cardboard, -1.45, 0.55, 0.22).rotation.y = 0.2;
      } else if (r.id === 'it') {
        const m2 = new THREE.Mesh(box(0.7, 0.42, 0.04), [M.black, M.black, M.black, M.black, M.black, mat(0x0f172a, { emissive: 0x22c55e, emissiveIntensity: 0.25 })]);
        m2.position.set(-0.75, 1.2, 0.15); m2.rotation.y = 0.35; m2.castShadow = true; g.add(m2);
        add(box(0.22, 0.5, 0.48), M.black, 1.45, 0.25, 0.1);
        add(box(0.02, 0.02, 0.02), mat(0x22c55e, { emissive: 0x22c55e }), 1.45, 0.45, -0.15, true);
      } else if (r.id === 'admin') {
        [0, 1].forEach(i => { add(box(0.34, 0.015, 0.26), M.metal, -0.4, 0.8 + i * 0.07, 0.25, true); add(box(0.3, 0.02, 0.22), M.paper, -0.4, 0.815 + i * 0.07, 0.25, true); });
      } else if (r.id === 'secretary') {
        add(box(0.2, 0.08, 0.15), M.black, 0.42, 0.83, 0.25);
        add(new THREE.IcosahedronGeometry(0.1, 1), M.leaf2, -0.98, 0.95, 0.3);
        add(cyl(0.06, 0.05, 0.1, 10), M.pot, -0.98, 0.84, 0.3);
      }

      buildChair(0, -0.95, 0, g);

      const avatar = new THREE.Group();
      avatar.position.set(0, 0, -0.92);
      mesh(cyl(0.19, 0.25, 0.58, 16), roleMat, 0, 0.84, 0, avatar);
      mesh(cyl(0.07, 0.07, 0.08, 10), M.skin, 0, 1.17, 0, avatar);
      mesh(new THREE.SphereGeometry(0.18, 20, 16), M.skin, 0, 1.36, 0, avatar);
      const hair = mesh(new THREE.SphereGeometry(0.19, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), M.hair, 0, 1.39, -0.02, avatar);
      hair.rotation.x = -0.35;
      [-0.065, 0.065].forEach(x => mesh(new THREE.SphereGeometry(0.022, 8, 8), M.black, x, 1.38, 0.165, avatar, { shadow: false }));
      [-1, 1].forEach(sd => {
        const arm = mesh(cyl(0.05, 0.05, 0.5, 8), roleMat, sd * 0.22, 0.92, 0.2, avatar);
        arm.rotation.x = Math.PI / 2.6;
        mesh(new THREE.SphereGeometry(0.05, 8, 8), M.skin, sd * 0.2, 0.83, 0.42, avatar);
      });
      g.add(avatar);

      const lampMat = new THREE.MeshStandardMaterial({ color: 0x64748b, emissive: 0x000000 });
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.08, 14, 12), lampMat);
      lamp.position.set(0, 1.8, -0.92);
      g.add(lamp);

      const ring = new THREE.Mesh(new THREE.RingGeometry(1.55, 1.7, 48), new THREE.MeshBasicMaterial({ color: r.color, transparent: true, opacity: 0.85, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(0, 0.012, -0.3);
      ring.visible = false;
      g.add(ring);

      g.traverse(o => { o.userData.roleId = r.id; });
      scene.add(g);
      desks[r.id] = { group: g, avatar, screenMat, lamp, lampMat, ring, color: new THREE.Color(r.color) };
    }

    function resize() {
      width = Math.max(1, container.clientWidth);
      height = Math.max(1, container.clientHeight);
      if (mode === '2d') { resize2D(); return; }
      if (!renderer) return;
      renderer.setSize(width, height, false);
      renderer.domElement.style.width = width + 'px';
      renderer.domElement.style.height = height + 'px';
      camera.aspect = width / height;
      camera.fov = camera.aspect < 1 ? 62 : camera.aspect < 1.4 ? 52 : 45;
      camera.updateProjectionMatrix();
      requestRender();
    }

    function requestRender() {
      if (mode === '3d' && raf == null) raf = requestAnimationFrame(frame);
      if (mode === '2d' && raf == null) raf = requestAnimationFrame(frame2D);
    }

    const tmpV = typeof THREE !== 'undefined' ? new THREE.Vector3() : null;



      function frame(t) {
      raf = null;
      const dt = Math.min(0.05, (t - (lastT || t)) / 1000);
      lastT = t;
      let active = false;

      const k = 1 - Math.pow(0.0015, dt);
      const diff = Math.abs(goal.theta - cam.theta) + Math.abs(goal.phi - cam.phi) + Math.abs(goal.radius - cam.radius) + cam.target.distanceTo(goal.target);
      if (!isMobile && diff <= 0.0005 && !dragging && t - lastRenderT < 32 && roles.some(r => working[r.id])) {
        raf = requestAnimationFrame(frame);
        return;
      }
      lastRenderT = t;
      if (diff > 0.0005) {
        cam.theta += (goal.theta - cam.theta) * k;
        cam.phi += (goal.phi - cam.phi) * k;
        cam.radius += (goal.radius - cam.radius) * k;
        cam.target.lerp(goal.target, k);
        active = true;
      }
      const sp = Math.sin(cam.phi);
      camera.position.set(cam.target.x + cam.radius * sp * Math.sin(cam.theta), cam.target.y + cam.radius * Math.cos(cam.phi), cam.target.z + cam.radius * sp * Math.cos(cam.theta));
      camera.lookAt(cam.target);

      if (animator) {
        const animActive = animator.update(t, dt, selected);
        if (!isMobile) active = animActive || active;
      }

      renderer.render(scene, camera);






      roles.forEach(r => {
        const lp = animator && typeof animator.getLabelWorldPosition === 'function'
          ? animator.getLabelWorldPosition(r.id)
          : null;
        const lx = lp ? lp.x : r.pos[0];
        const ly = lp ? lp.y : 2.15;
        const lz = lp ? lp.z : r.pos[2] - 0.9;
        tmpV.set(lx, ly, lz).project(camera);
        const vis = tmpV.z < 1 && tmpV.x > -1.2 && tmpV.x < 1.2 && tmpV.y > -1.2 && tmpV.y < 1.2;
        placeLabel(r.id, (tmpV.x * 0.5 + 0.5) * width, (-tmpV.y * 0.5 + 0.5) * height, vis);
      });
      if (active || dragging) requestRender();
    }

    let dragging = false;
    const pointers = new Map();
    let downPos = null, moved = 0, pinchDist = 0;

    function bindPointer(el) {
      el.addEventListener('pointerdown', e => {
        el.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 1) { downPos = { x: e.clientX, y: e.clientY }; moved = 0; dragging = true; }
        if (pointers.size === 2) pinchDist = pinchDistance();
        requestRender();
      });
      el.addEventListener('pointermove', e => {
        const p = pointers.get(e.pointerId);
        if (!p) return;
        const dx = e.clientX - p.x, dy = e.clientY - p.y;
        p.x = e.clientX; p.y = e.clientY;
        if (pointers.size === 2) {
          const d = pinchDistance();
          if (pinchDist) zoomBy(pinchDist / d);
          pinchDist = d;
          moved += 10;
          return;
        }
        moved += Math.abs(dx) + Math.abs(dy);
        goal.theta -= dx * 0.008;
        goal.phi = clamp(goal.phi - dy * 0.006, 0.35, 1.38);
        cam.theta = goal.theta; cam.phi = goal.phi;
        requestRender();
      });
      const end = e => {
        if (!pointers.has(e.pointerId)) return;
        pointers.delete(e.pointerId);
        if (pointers.size === 0) {
          dragging = false;
          if (moved < 6 && downPos) pick(e.clientX, e.clientY);
        }
        pinchDist = 0;
        requestRender();
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('wheel', e => { e.preventDefault(); zoomBy(e.deltaY > 0 ? 1.1 : 0.9); }, { passive: false });
    }

    function pinchDistance() { const a = Array.from(pointers.values()); return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1; }
    function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
    function zoomBy(f) { goal.radius = clamp(goal.radius * f, 4.5, 26); requestRender(); }

    const raycaster = typeof THREE !== 'undefined' ? new THREE.Raycaster() : null;
    function pick(cx, cy) {
      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(((cx - rect.left) / rect.width) * 2 - 1, -((cy - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      const hits = raycaster.intersectObjects(scene.children, true);
      const hit = hits.find(h => h.object.userData.roleId || h.object.userData.spot);
      if (!hit) return;
      if (hit.object.userData.roleId) onSelectRole(hit.object.userData.roleId, { focus: false });
      else focusSpot(hit.object.userData.spot);
    }

    let ctx2d = null, rects = {}, dpr = 1;
    function init2D(reason) {
      mode = '2d';
      if (renderer && renderer.domElement) renderer.domElement.remove();
      fallbackCanvas.style.display = 'block';
      badge.textContent = 'โหมดแสดงผล: 2D (สำรอง)';
      badge.title = reason || '';
      $('btn-reset-camera').style.display = 'none';
      $('btn-focus-desk').style.display = 'none';
      $('btn-focus-meeting').style.display = 'none';
      $('scene-hint').textContent = '🖱️ คลิกที่โต๊ะหรือป้ายชื่อเพื่อเลือกตำแหน่ง (โหมด 2D เนื่องจาก ' + (reason || 'เบราว์เซอร์ไม่รองรับ 3D') + ')';
      ctx2d = fallbackCanvas.getContext('2d');
      resize2D();
      new ResizeObserver(resize).observe(container);
      fallbackCanvas.addEventListener('click', e => {
        const rect = fallbackCanvas.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        roles.forEach(r => { const q = rects[r.id]; if (q && x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h) onSelectRole(r.id, { focus: false }); });
      });
      requestRender();
    }

    function resize2D() {
      if (!ctx2d) return;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      fallbackCanvas.width = Math.round(width * dpr);
      fallbackCanvas.height = Math.round(height * dpr);
      const w = Math.min(170, width * 0.27), h = Math.min(105, height * 0.2);
      const gap = Math.min(28, width * 0.04);
      const layout = { procurement: [-1, 0], secretary: [0, 0], admin: [1, 0], it: [-0.5, 1], fund: [0.5, 1] };
      const rowY = [height * 0.47, height * 0.47 + h + Math.max(34, height * 0.08)];
      roles.forEach(r => {
        const [col, row] = layout[r.id] || [0, 0];
        rects[r.id] = { x: width / 2 + col * (w + gap) - w / 2, y: rowY[row], w, h };
      });
      rects.__meeting = { x: width / 2 - Math.min(150, width * 0.25), y: height * 0.14, w: Math.min(300, width * 0.5), h: Math.min(60, height * 0.12) };
      requestRender();
    }

    function roundRect(c, x, y, w, h, rr) {
      c.beginPath();
      c.moveTo(x + rr, y); c.arcTo(x + w, y, x + w, y + h, rr); c.arcTo(x + w, y + h, x, y + h, rr);
      c.arcTo(x, y + h, x, y, rr); c.arcTo(x, y, x + w, y, rr); c.closePath();
    }

    function frame2D(t) {
      raf = null;
      const c = ctx2d;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, width, height);
      let active = false;
      const mt = rects.__meeting;
      if (mt && mt.y > 50) {
        c.fillStyle = 'rgba(91,67,49,0.85)';
        c.beginPath(); c.ellipse(mt.x + mt.w / 2, mt.y + mt.h / 2, mt.w / 2, mt.h / 2, 0, 0, Math.PI * 2); c.fill();
        c.fillStyle = '#fef3c7'; c.font = '600 13px Prompt, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
        c.fillText('📺 โต๊ะประชุม', mt.x + mt.w / 2, mt.y + mt.h / 2);
      }
      roles.forEach(r => {
        const q = rects[r.id];
        const w = working[r.id];
        if (w) active = true;
        const pulse = w ? 0.5 + Math.sin(t / 150) * 0.5 : 0;
        c.save();
        c.shadowColor = w ? r.css : 'rgba(0,0,0,0.35)';
        c.shadowBlur = w ? 12 + pulse * 18 : 14;
        roundRect(c, q.x, q.y, q.w, q.h, 14);
        c.fillStyle = 'rgba(15,23,42,0.88)';
        c.fill();
        c.restore();
        c.lineWidth = r.id === selected ? 3.5 : 1.5;
        c.strokeStyle = r.id === selected ? '#ffffff' : r.css;
        roundRect(c, q.x, q.y, q.w, q.h, 14);
        c.stroke();
        c.fillStyle = r.css;
        c.fillRect(q.x + 14, q.y + q.h - 16, q.w - 28, 5);
        c.font = Math.round(q.h * 0.38) + 'px sans-serif';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillText(r.icon, q.x + q.w / 2, q.y + q.h * 0.45);
        placeLabel(r.id, q.x + q.w / 2, q.y - 6, true);
      });
      if (active) requestRender();
    }

    function setSelected(id) {
      selected = id;
      if (mode === '3d') drawTV();
      if (mode === '3d') roles.forEach(r => { if (desks[r.id]) desks[r.id].ring.visible = r.id === id; });

      refreshLabelStates();
      requestRender();
    }

    function setWorking(id, on) {
      working[id] = on;
      if (animator) animator.setWorking(id, on);
      refreshLabelStates();
      if (mode === '3d') drawTV();
      requestRender();
    }

    function focusDesk(id) {
      if (mode !== '3d') { onToast('โหมด 2D แสดงทุกโต๊ะอยู่แล้ว'); return; }
      const r = roleById[id];
      if (!r) return;
      if (animator && typeof animator.toggleMeeting === 'function') animator.toggleMeeting(false);
      goal.target.set(r.pos[0], 0.9, r.pos[2] - 0.3);
      goal.radius = 6.2;
      goal.phi = 0.9;
      goal.theta = Math.atan2(r.pos[0], r.pos[2] + 8) * 0.5;
      requestRender();
    }

    function focusSpot(name) {
      if (mode !== '3d') return;
      const sp = spots[name];
      if (!sp) return;
      if (name === 'meeting' && animator && typeof animator.toggleMeeting === 'function') {
        animator.toggleMeeting(true);
      }
      goal.target.copy(sp.target); goal.radius = sp.radius; goal.phi = sp.phi; goal.theta = sp.theta;
      drawTV();
      requestRender();
    }

    function resetView() {
      if (mode !== '3d') return;
      if (animator && typeof animator.toggleMeeting === 'function') animator.toggleMeeting(false);
      goal.theta = DEFAULT.theta; goal.phi = DEFAULT.phi; goal.radius = DEFAULT.radius;
      goal.target.set(0, 0.6, -0.4);
      requestRender();
    }

    function init(config) {
      roles = config.roles || [];
      roleById = Object.fromEntries(roles.map(r => [r.id, r]));
      selected = config.initialRole || (roles[0] && roles[0].id) || 'secretary';
      getState = config.getState || getState;
      onSelectRole = config.onSelectRole || onSelectRole;
      onFocusDesk = config.onFocusDesk || onFocusDesk;
      onToast = config.onToast || onToast;

      initLabels();
      try {
        init3D();
      } catch (err) {
        console.warn('3D unavailable:', err);
        init2D(typeof THREE === 'undefined' ? 'โหลดไลบรารี 3D ไม่ได้' : 'เบราว์เซอร์/การ์ดจอไม่รองรับ WebGL');
      }
    }

    return {
      init,
      setSelected,
      setWorking,
      focusDesk,
      focusSpot,
      resetView,
      resize,
      refreshTV: () => { if (mode === '3d') { drawTV(); requestRender(); } }
    };
  })();

  global.OfficeScene = Scene;
})(window);