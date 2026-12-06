/**
 * app.js
 * จัดการแชต, ไฟล์แนบ, UI และเชื่อมต่อบริการ (Roles, Gemini, Drive, Expense)
 */
(function () {
  'use strict';

  const { ROLES, ROLE_BY_ID } = window.OfficeRoles;
  const { ApiError, cleanModel, streamOnce, rankModels, findWorkingModel } = window.GeminiClient;

  const EXPENSE_WEB_APP_URL = "https://script.google.com/macros/s/AKfycbxqj93hBucsfSA66dBkKtWuSabcqPNTYXpdI1eERcp3w643rqjtzk_lXZMiqsqzkl5t/exec";

  async function saveExpenseToSheet(entry) {
    const payload = {
      date: entry.date,
      item: entry.item,
      type: entry.type,
      amount: Number(entry.amount),
      category: entry.category || "ทั่วไป",
      note: entry.note || ""
    };
    const response = await fetch(EXPENSE_WEB_APP_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    });
    return await response.json();
  }

  function extractAndSaveExpense(replyText) {
    const match = /```expense_json\s*([\s\S]*?)```/i.exec(replyText || '');
    if (!match) return { cleanText: replyText || '', saved: false };
    const cleanText = replyText.replace(match[0], '').trim();
    try {
      const entry = JSON.parse(match[1].trim());
      saveExpenseToSheet(entry)
        .then(res => console.log('บันทึกบัญชีรับ-จ่าย:', res))
        .catch(err => console.error('บันทึกบัญชีรับ-จ่ายล้มเหลว:', err));
      return { cleanText, saved: true, entry };
    } catch (err) {
      console.error('รูปแบบ expense_json ไม่ถูกต้อง:', err);
      return { cleanText, saved: false };
    }
  }

  const LS = {
    chats: 'aiOffice.v2.chats',
    urls: 'aiOffice.v2.urls',
    key: 'aiOffice.v2.apiKey',
    model: 'aiOffice.v2.model',
    role: 'aiOffice.v2.role',
    models: 'aiOffice.v2.models'
  };
  const MAX_STORED_MSGS = 60;
  const MAX_HISTORY_MSGS = 24;
  const MAX_INLINE_BYTES = 14 * 1024 * 1024;
  const MAX_ATTACH = 10;
  const MAX_TEXT_CHARS = 400000;
  const MAX_PDF_BYTES = 15 * 1024 * 1024;
  const TEXT_EXT = /\.(txt|csv|tsv|json|html?|css|js|ts|md|xml|log|sql|py)$/i;

  const $ = id => document.getElementById(id);
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function lsGet(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
  }
  let quotaWarned = false;
  function lsSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { if (!quotaWarned) { quotaWarned = true; toast('⚠️ พื้นที่เก็บข้อมูลในเบราว์เซอร์เต็ม — ลองล้างแชตเก่าบางฝ่าย'); } return false; }
  }

  let toastTimer = null;
  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms || 2600);
  }

  function execCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }
  async function copyText(text) {
    if (!text) return false;
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { return execCopy(text); }
  }

  const state = {
    activeRole: ROLE_BY_ID[lsGet(LS.role, '')] ? lsGet(LS.role, '') : 'secretary',
    chats: {}, pending: {}, drafts: {}, busy: {}, status: {},
    urls: lsGet(LS.urls, {}) || {},
    apiKey: '', model: lsGet(LS.model, 'gemini-2.5-flash') || 'gemini-2.5-flash'
  };

  (function loadInitial() {
    const stored = lsGet(LS.chats, {}) || {};
    ROLES.forEach(r => {
      state.chats[r.id] = Array.isArray(stored[r.id]) ? stored[r.id].filter(m => m && typeof m.text === 'string') : [];
      state.pending[r.id] = [];
      state.drafts[r.id] = '';
      state.busy[r.id] = null;
    });
    try { state.apiKey = sessionStorage.getItem(LS.key) || lsGet(LS.key, '') || ''; } catch (e) { state.apiKey = lsGet(LS.key, '') || ''; }
  })();

  let saveTimer = null;
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveChats, 500);
  }
  function saveChats() {
    const out = {};
    ROLES.forEach(r => {
      out[r.id] = state.chats[r.id]
        .filter(m => !m.streaming)
        .slice(-MAX_STORED_MSGS)
        .map(m => ({
          id: m.id, role: m.role, text: m.text, time: m.time, error: !!m.error,
          atts: (m.atts || []).map(a => ({ name: a.name, kind: a.kind }))
        }));
    });
    lsSet(LS.chats, out);
  }
  window.addEventListener('beforeunload', saveChats);

  function inlineMd(s) {
    return escapeHtml(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }
  function splitRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  }
  function renderMarkdown(src) {
    const blocks = [];
    src = src.replace(/```[^\n`]*\n?([\s\S]*?)(?:```|$)/g, (m, code) => {
      blocks.push('<pre><button type="button" class="code-copy" data-copy-code>คัดลอก</button><code>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>');
      return '\n\u0000' + (blocks.length - 1) + '\u0000\n';
    });
    const lines = src.split('\n');
    const out = [];
    let para = [];
    const flush = () => { if (para.length) { out.push('<p>' + para.map(inlineMd).join('<br>') + '</p>'); para = []; } };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if ((m = line.match(/^\u0000(\d+)\u0000$/))) { flush(); out.push(blocks[+m[1]]); continue; }
      if (!line.trim()) { flush(); continue; }
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); const lv = Math.min(4, m[1].length); out.push('<h' + lv + '>' + inlineMd(m[2]) + '</h' + lv + '>'); continue; }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); out.push('<hr>'); continue; }
      if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush();
        const head = splitRow(line);
        let html = '<table><thead><tr>' + head.map(c => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          html += '<tr>' + splitRow(lines[i]).map(c => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>';
          i++;
        }
        i--;
        out.push(html + '</tbody></table>');
        continue;
      }
      if (/^\s*[-*•]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
        flush();
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const re = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*•]\s+/;
        let html = ordered ? '<ol>' : '<ul>';
        while (i < lines.length && re.test(lines[i])) {
          html += '<li>' + inlineMd(lines[i].replace(re, '')) + '</li>';
          i++;
        }
        i--;
        out.push(html + (ordered ? '</ol>' : '</ul>'));
        continue;
      }
      if ((m = line.match(/^>\s?(.*)$/))) { flush(); out.push('<blockquote>' + inlineMd(m[1]) + '</blockquote>'); continue; }
      para.push(line);
    }
    flush();
    return out.join('');
  }

  const els = {
    tabs: $('role-tabs'),
    chat: $('chat-messages'),
    input: $('prompt-input'),
    tray: $('attachments-tray'),
    quick: $('quick-prompts'),
    send: $('btn-send-gemini'),
    urlInput: $('project-url-input')
  };

  const SceneRef = () => window.OfficeScene;

  function buildTabs() {
    els.tabs.innerHTML = '';
    ROLES.forEach(r => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'role-tab';
      b.dataset.role = r.id;
      b.setAttribute('role', 'tab');
      b.innerHTML = '<span>' + r.icon + '</span><span>' + escapeHtml(r.short) + '</span><span class="tab-dot"></span>';
      b.addEventListener('click', () => selectRole(r.id));
      els.tabs.appendChild(b);
    });
  }

  function selectRole(roleId, opts = {}) {
    if (!ROLE_BY_ID[roleId]) return;
    if (roleId === state.activeRole && !(opts && opts.force)) {
      if (opts && opts.focus && SceneRef()) SceneRef().focusDesk(state.activeRole);
      return;
    }
    state.drafts[state.activeRole] = els.input.value;
    state.activeRole = roleId;
    lsSet(LS.role, roleId);
    const r = ROLE_BY_ID[roleId];
    els.tabs.querySelectorAll('.role-tab').forEach(t => {
      const on = t.dataset.role === roleId;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('role-avatar').textContent = r.icon;
    $('role-avatar').style.borderColor = r.css;
    $('role-name').textContent = r.name;
    $('role-desc').textContent = r.desc;
    els.urlInput.value = state.urls[roleId] || '';
    els.input.value = state.drafts[roleId] || '';
    autoGrow();
    renderQuickPrompts();
    renderTray();
    renderChat();
    updateSendButton();
    if (SceneRef()) {
      SceneRef().setSelected(roleId);
      if (opts && opts.focus) SceneRef().focusDesk(roleId);
    }
  }

  function renderQuickPrompts() {
    const r = ROLE_BY_ID[state.activeRole];
    els.quick.innerHTML = '';
    r.quick.forEach(q => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'quick-chip';
      b.textContent = q;
      b.addEventListener('click', () => {
        const cur = els.input.value.trim();
        els.input.value = cur ? cur + '\n' + q : q;
        autoGrow();
        els.input.focus();
        els.input.setSelectionRange(els.input.value.length, els.input.value.length);
      });
      els.quick.appendChild(b);
    });
  }

  const bubbleMap = new Map();
  function isNearBottom() { return els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight < 80; }
  function scrollToBottom() { els.chat.scrollTop = els.chat.scrollHeight; }

  function renderChat() {
    bubbleMap.clear();
    els.chat.innerHTML = '';
    const r = ROLE_BY_ID[state.activeRole];
    const msgs = state.chats[state.activeRole];
    if (!msgs.length) {
      const row = document.createElement('div');
      row.className = 'msg-row ai';
      row.innerHTML = '<div class="msg-bubble ai md welcome"><div class="msg-meta">' + r.icon + ' ' + escapeHtml(r.name) + '</div>' +
        renderMarkdown('สวัสดีครับ ผม **' + r.name + '** พร้อมรับคำสั่งงานแล้ว\n\n' +
          '- งานที่ถนัด: ' + r.desc + '\n' +
          '- แนบรูปภาพ PDF หรือไฟล์ข้อความได้ (ลากมาวาง / Ctrl+V / ปุ่มแนบไฟล์)\n' +
          '- กด **Enter** เพื่อส่ง, **Shift+Enter** เพื่อขึ้นบรรทัดใหม่, **Esc** เพื่อหยุดการตอบ' +
          (state.apiKey ? '' : '\n\n⚠️ ยังไม่ได้ตั้งค่า Gemini API Key — กดปุ่ม **🔑 ตั้งค่า API Key** ที่มุมขวาบนก่อนใช้งาน')) +
        '</div>';
      els.chat.appendChild(row);
      return;
    }
    const frag = document.createDocumentFragment();
    msgs.forEach(m => frag.appendChild(createMessageEl(m)));
    els.chat.appendChild(frag);
    scrollToBottom();
  }

  function createMessageEl(m) {
    const r = ROLE_BY_ID[state.activeRole];
    const row = document.createElement('div');
    row.className = 'msg-row ' + (m.role === 'user' ? 'user' : 'ai');
    row.dataset.id = m.id;
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble ' + (m.role === 'user' ? 'user' : 'ai md');
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const t = m.time ? new Date(m.time).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) : '';
    meta.textContent = (m.role === 'user' ? '👤 คุณ' : r.icon + ' ' + r.short) + (t ? ' • ' + t : '');
    const body = document.createElement('div');
    bubble.appendChild(meta);
    bubble.appendChild(body);
    if (m.atts && m.atts.length) {
      const wrap = document.createElement('div');
      wrap.className = 'msg-attachments';
      m.atts.forEach(a => {
        if (a.kind === 'image' && a.thumb) {
          const img = document.createElement('img');
          img.className = 'msg-thumb';
          img.src = a.thumb;
          img.alt = a.name;
          img.title = a.name;
          wrap.appendChild(img);
        } else {
          const tag = document.createElement('span');
          tag.className = 'msg-file-tag';
          tag.textContent = (a.kind === 'image' ? '🖼️ ' : a.kind === 'pdf' ? '📕 ' : '📄 ') + a.name;
          wrap.appendChild(tag);
        }
      });
      bubble.appendChild(wrap);
    }
    row.appendChild(bubble);
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    row.appendChild(actions);
    const ref = { row, bubble, body, actions };
    bubbleMap.set(m.id, ref);
    paintMessage(m, ref);
    return row;
  }

  function paintMessage(m, ref) {
    ref = ref || bubbleMap.get(m.id);
    if (!ref) return;
    if (m.role === 'user') {
      ref.body.textContent = m.text;
    } else if (m.streaming && !m.text) {
      const note = state.status[m.id] || 'กำลังคิด...';
      ref.body.innerHTML = '<span class="typing"><span></span><span></span><span></span></span><span class="typing-note">' + escapeHtml(note) + '</span>';
    } else {
      ref.body.innerHTML = renderMarkdown(m.text);
    }
    ref.bubble.classList.toggle('error', !!m.error);
    ref.actions.innerHTML = '';
    if (m.streaming) return;
    if (m.text) addAction(ref.actions, '📋 คัดลอก', 'copy', m.id);
    if (m.role === 'model' && m.error && isLastModelMsg(m)) addAction(ref.actions, '🔄 ลองใหม่', 'retry', m.id);
    if (m.role === 'user' && m.text) addAction(ref.actions, '✏️ แก้แล้วส่งใหม่', 'edit', m.id);
    if (m.role === 'model' && !m.error && m.text) {
      addAction(ref.actions, '↪️ ส่งต่อให้ฝ่ายอื่น', 'handoff', m.id);
      addAction(ref.actions, '💾 บันทึกเป็น .md', 'export', m.id);
    }
  }

  function addAction(container, label, action, id) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.dataset.action = action;
    b.dataset.id = id;
    container.appendChild(b);
  }

  function isLastModelMsg(m) {
    const msgs = state.chats[state.activeRole];
    return msgs[msgs.length - 1] === m;
  }

  const paintQueue = new Set();
  let paintScheduled = false;
  let lastPaint = 0;
  function queuePaint(roleId, m) {
    if (roleId !== state.activeRole) return;
    paintQueue.add(m);
    if (paintScheduled) return;
    paintScheduled = true;
    const run = (ts) => {
      if (ts - lastPaint < 70) { requestAnimationFrame(run); return; }
      lastPaint = ts;
      paintScheduled = false;
      const stick = isNearBottom();
      paintQueue.forEach(msg => paintMessage(msg));
      paintQueue.clear();
      if (stick) scrollToBottom();
    };
    requestAnimationFrame(run);
  }

  function appendMessageEl(m) {
    const welcome = els.chat.querySelector('.welcome');
    if (welcome) els.chat.innerHTML = '';
    els.chat.appendChild(createMessageEl(m));
    scrollToBottom();
  }

  els.chat.addEventListener('click', async (e) => {
    const codeBtn = e.target.closest('[data-copy-code]');
    if (codeBtn) {
      const code = codeBtn.parentElement.querySelector('code');
      if (await copyText(code ? code.textContent : '')) {
        codeBtn.textContent = 'คัดลอกแล้ว ✓';
        setTimeout(() => (codeBtn.textContent = 'คัดลอก'), 1500);
      }
      return;
    }
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const roleId = state.activeRole;
    const msgs = state.chats[roleId];
    const idx = msgs.findIndex(x => x.id === btn.dataset.id);
    if (idx < 0) return;
    const m = msgs[idx];
    if (btn.dataset.action === 'copy') {
      toast((await copyText(m.text)) ? '📋 คัดลอกข้อความแล้ว' : 'คัดลอกไม่สำเร็จ');
    } else if (btn.dataset.action === 'retry') {
      if (state.busy[roleId]) return;
      msgs.splice(idx, 1);
      renderChat();
      generate(roleId);
    } else if (btn.dataset.action === 'edit') {
      els.input.value = m.text;
      autoGrow();
      els.input.focus();
    } else if (btn.dataset.action === 'handoff') {
      const others = ROLES.filter(x => x.id !== roleId);
      if (!others.length) return;
      const targetId = prompt(
        'ส่งต่อไปยังฝ่ายใด (พิมพ์รหัสหรือชื่อย่อ):\n' +
        others.map((x, i) => `${i + 1}. ${x.id} (${x.short})`).join('\n'),
        others[0].id
      );
      if (!targetId) return;
      const cleanInput = targetId.trim().toLowerCase();
      const nextRole = others.find(x =>
        x.id.toLowerCase() === cleanInput ||
        x.short.toLowerCase() === cleanInput ||
        String(others.indexOf(x) + 1) === cleanInput
      ) || others[0];
      const snippet = 'อ้างอิงจาก ' + ROLE_BY_ID[roleId].short + ':\n' + m.text.trim();
      state.drafts[nextRole.id] = state.drafts[nextRole.id]
        ? state.drafts[nextRole.id] + '\n\n' + snippet
        : snippet;
      selectRole(nextRole.id, { focus: false });
      els.input.focus();
      autoGrow();
      toast('↪️ ส่งต่อข้อความไปยัง ' + nextRole.short + ' แล้ว');
    } else if (btn.dataset.action === 'export') {
      const r = ROLE_BY_ID[roleId];
      const dateStr = new Date(m.time || Date.now()).toISOString().slice(0, 10);
      const blob = new Blob([m.text], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${r.id}-${dateStr}.md`;
      a.click();
      URL.revokeObjectURL(url);
      toast('💾 ดาวน์โหลดไฟล์ ' + a.download + ' แล้ว');
    }
  });

  function readAsDataURL(file) {
    return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsDataURL(file); });
  }
  function readAsText(file) {
    return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsText(file); });
  }
  function loadImage(src) {
    return new Promise((res, rej) => { const img = new Image(); img.onload = () => res(img); img.onerror = () => rej(new Error('เปิดรูปไม่ได้')); img.src = src; });
  }
  function drawToJpeg(img, maxSide, quality) {
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return c.toDataURL('image/jpeg', quality);
  }
  async function processImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      const big = Math.max(img.naturalWidth, img.naturalHeight) > 2000 || file.size > 1.5 * 1024 * 1024;
      const supported = /^image\/(png|jpeg|webp)$/.test(file.type);
      let dataUrl, mime;
      if (big || !supported) { dataUrl = drawToJpeg(img, 1600, 0.85); mime = 'image/jpeg'; }
      else { dataUrl = await readAsDataURL(file); mime = file.type; }
      return { kind: 'image', name: file.name || 'image.png', mime, data: dataUrl.split(',')[1], thumb: drawToJpeg(img, 240, 0.72) };
    } finally { URL.revokeObjectURL(url); }
  }

  async function addFiles(fileList) {
    const roleId = state.activeRole;
    const list = state.pending[roleId];
    const files = Array.from(fileList || []);
    for (const f of files) {
      if (list.length >= MAX_ATTACH) { toast('แนบได้สูงสุด ' + MAX_ATTACH + ' ไฟล์ต่อคำสั่ง'); break; }
      try {
        const name = f.name || 'file';
        if (f.type.startsWith('image/')) {
          list.push(await processImage(f));
        } else if (f.type === 'application/pdf' || /\.pdf$/i.test(name)) {
          if (f.size > MAX_PDF_BYTES) { toast('PDF "' + name + '" ใหญ่เกิน 15 MB'); continue; }
          list.push({ kind: 'pdf', name, mime: 'application/pdf', data: (await readAsDataURL(f)).split(',')[1] });
        } else if (f.type.startsWith('text/') || TEXT_EXT.test(name) || f.type === 'application/json') {
          let text = await readAsText(f);
          if (text.length > MAX_TEXT_CHARS) { text = text.slice(0, MAX_TEXT_CHARS) + '\n...[ตัดส่วนที่เกินออก]'; toast('ไฟล์ "' + name + '" ยาวมาก ส่งเฉพาะส่วนต้น'); }
          list.push({ kind: 'text', name, text });
        } else if (/\.(docx?|xlsx?|pptx?)$/i.test(name)) {
          toast('ไฟล์ Office ยังส่งตรงไม่ได้ — บันทึกเป็น PDF (หรือ CSV สำหรับ Excel) แล้วแนบใหม่', 4200);
        } else {
          toast('ไม่รองรับไฟล์ "' + name + '"');
        }
      } catch (err) {
        toast('อ่านไฟล์ "' + (f.name || '') + '" ไม่สำเร็จ: ' + (err && err.message ? err.message : err));
      }
    }
    if (roleId === state.activeRole) renderTray();
  }

  function renderTray() {
    const list = state.pending[state.activeRole];
    els.tray.innerHTML = '';
    els.tray.classList.toggle('has-items', list.length > 0);
    list.forEach((a, i) => {
      const chip = document.createElement('span');
      chip.className = 'att-chip';
      if (a.kind === 'image') {
        const img = document.createElement('img');
        img.src = a.thumb;
        img.alt = '';
        chip.appendChild(img);
      } else {
        const k = document.createElement('span');
        k.className = 'att-kind';
        k.textContent = a.kind === 'pdf' ? '📕' : '📄';
        chip.appendChild(k);
      }
      const n = document.createElement('span');
      n.className = 'att-name';
      n.textContent = a.name;
      n.title = a.name;
      chip.appendChild(n);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'att-remove';
      rm.textContent = '✕';
      rm.title = 'นำออก';
      rm.addEventListener('click', () => { list.splice(i, 1); renderTray(); });
      chip.appendChild(rm);
      els.tray.appendChild(chip);
    });
  }

  (function setupDropzone() {
    const panel = $('control-panel');
    const overlay = $('dropzone-overlay');
    let depth = 0;
    const hasFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    panel.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; overlay.classList.add('active'); });
    panel.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    panel.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) overlay.classList.remove('active'); });
    panel.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; overlay.classList.remove('active'); addFiles(e.dataTransfer.files); });
    window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('drop', e => { if (hasFiles(e)) { e.preventDefault(); if (!panel.contains(e.target)) addFiles(e.dataTransfer.files); } });
  })();

  els.input.addEventListener('paste', e => {
    const cd = e.clipboardData;
    if (!cd || !cd.files || !cd.files.length) return;
    if (cd.getData('text/plain')) return;
    e.preventDefault();
    addFiles(cd.files);
    toast('📎 แนบรูปจากคลิปบอร์ดแล้ว');
  });

  function autoGrow() {
    const ta = els.input;
    ta.style.height = '62px';
    ta.style.height = Math.min(180, Math.max(62, ta.scrollHeight + 2)) + 'px';
  }
  els.input.addEventListener('input', autoGrow);
  els.input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!state.busy[state.activeRole]) sendMessage();
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if ($('api-modal').classList.contains('open')) { closeApiModal(); return; }
    const ctrl = state.busy[state.activeRole];
    if (ctrl) { ctrl.abort(); toast('⏹ หยุดการตอบแล้ว'); }
  });

  function buildContents(roleId) {
    const msgs = state.chats[roleId].filter(m => !m.streaming && !m.error && (m.text || (m.atts && m.atts.length)));
    const recent = msgs.slice(-MAX_HISTORY_MSGS);
    while (recent.length && recent[0].role !== 'user') recent.shift();
    let budget = MAX_INLINE_BYTES;
    const partsFor = new Map();
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const parts = [];
      (m.atts || []).forEach(a => {
        if (a.kind === 'text' && a.text != null) {
          const t = '[ไฟล์แนบ: ' + a.name + ']\n' + a.text;
          if (t.length <= budget) { parts.push({ text: t }); budget -= t.length; }
          else parts.push({ text: '[ไฟล์แนบ: ' + a.name + ' — ไม่ได้ส่งซ้ำเพราะเกินขนาด]' });
        } else if ((a.kind === 'image' || a.kind === 'pdf') && a.data) {
          if (a.data.length <= budget) { parts.push({ inline_data: { mime_type: a.mime, data: a.data } }); budget -= a.data.length; }
          else parts.push({ text: '[ไฟล์แนบ: ' + a.name + ' — ไม่ได้ส่งซ้ำเพราะเกินขนาด]' });
        } else {
          parts.push({ text: '[เคยแนบไฟล์: ' + a.name + ' (ไม่มีข้อมูลไฟล์แล้ว หลังรีเฟรชหน้า)]' });
        }
      });
      if (m.text) parts.push({ text: m.text });
      partsFor.set(m, parts);
    }
    const contents = [];
    recent.forEach(m => {
      const role = m.role === 'user' ? 'user' : 'model';
      const parts = partsFor.get(m);
      if (!parts.length) return;
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts.push(...parts);
      else contents.push({ role, parts });
    });
    return contents;
  }

  function systemText(role) {
    const today = new Date().toLocaleDateString('th-TH', { dateStyle: 'full' });
    return role.prompt + '\nวันนี้คือ ' + today + ' (ใช้ปีพุทธศักราชในเอกสารราชการ)';
  }

  async function sendMessage() {
    const roleId = state.activeRole;
    if (state.busy[roleId]) { state.busy[roleId].abort(); return; }
    const text = els.input.value.trim();
    const atts = state.pending[roleId];
    if (!text && !atts.length) { toast('พิมพ์คำสั่งงานหรือแนบไฟล์ก่อนส่ง'); els.input.focus(); return; }
    if (!state.apiKey) { toast('กรุณาตั้งค่า Gemini API Key ก่อน'); openApiModal(); return; }
    const userMsg = { id: uid(), role: 'user', text, atts: atts.slice(), time: Date.now() };
    state.chats[roleId].push(userMsg);
    state.pending[roleId] = [];
    state.drafts[roleId] = '';
    els.input.value = '';
    autoGrow();
    renderTray();
    appendMessageEl(userMsg);
    scheduleSave();
    generate(roleId);
  }

  async function generate(roleId) {
    const role = ROLE_BY_ID[roleId];
    const contents = buildContents(roleId);
    if (!contents.length || contents[contents.length - 1].role !== 'user') { toast('ไม่มีคำสั่งให้ส่ง'); return; }
    const aiMsg = { id: uid(), role: 'model', text: '', time: Date.now(), streaming: true };
    state.chats[roleId].push(aiMsg);
    if (roleId === state.activeRole) appendMessageEl(aiMsg);
    const ctrl = new AbortController();
    setBusy(roleId, ctrl);
    const body = {
      systemInstruction: { parts: [{ text: systemText(role) }] },
      contents,
      generationConfig: { temperature: 0.6 }
    };
    const maxRetry = 2;
    let switchedModel = false;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await streamOnce(state.apiKey, state.model, body, ctrl.signal, chunk => { aiMsg.text += chunk; queuePaint(roleId, aiMsg); });
          if (r.blocked) throw new ApiError('คำขอถูกระบบความปลอดภัยของ Gemini ปฏิเสธ (' + r.blocked + ') — ลองปรับถ้อยคำ', 0, false);
          if (!aiMsg.text) {
            if (r.finish === 'SAFETY' || r.finish === 'PROHIBITED_CONTENT') throw new ApiError('คำตอบถูกระบบความปลอดภัยของ Gemini ระงับ — ลองปรับถ้อยคำ', 0, false);
            throw new ApiError('AI ไม่ได้ส่งคำตอบกลับมา' + (r.finish ? ' (' + r.finish + ')' : ''), 0, attempt < maxRetry);
          }
          if (r.finish === 'MAX_TOKENS') aiMsg.text += '\n\n> ⚠️ คำตอบยาวเกินขีดจำกัด — พิมพ์ "ต่อ" เพื่อให้ตอบส่วนที่เหลือ';
          break;
        } catch (err) {
          if (ctrl.signal.aborted) throw err;
          if (err instanceof ApiError && (err.status === 404 || err.zeroQuota) && !aiMsg.text && !switchedModel) {
            switchedModel = true;
            state.status[aiMsg.id] = 'รุ่นนี้ใช้ไม่ได้ กำลังหารุ่นที่ใช้งานได้...';
            queuePaint(roleId, aiMsg);
            try {
              const r = await findWorkingModel(state.apiKey, '', null, m => lsSet(LS.models, m));
              state.model = r.model;
              lsSet(LS.model, r.model);
              setApiBadge(true);
              if (SceneRef()) SceneRef().refreshTV();
              toast('🔄 เปลี่ยนรุ่นโมเดลเป็น ' + r.model + ' อัตโนมัติ', 3500);
              attempt--;
              continue;
            } catch (e2) { throw err; }
          }
          const canRetry = err instanceof ApiError && err.retryable && !aiMsg.text && attempt < maxRetry;
          if (!canRetry) throw err;
          const wait = Math.min(15000, err.retryAfter || (attempt === 0 ? 1500 : 4000));
          state.status[aiMsg.id] = 'เซิร์ฟเวอร์ไม่ว่าง กำลังลองใหม่ (' + (attempt + 1) + '/' + maxRetry + ')...';
          queuePaint(roleId, aiMsg);
          await sleep(wait);
          if (ctrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) {
        if (aiMsg.text) aiMsg.text += '\n\n_(หยุดการตอบแล้ว)_';
        else { aiMsg.text = '⏹ ยกเลิกคำสั่งแล้ว'; aiMsg.error = true; }
      } else {
        const msg = err && err.message ? err.message : String(err);
        aiMsg.text = (aiMsg.text ? aiMsg.text + '\n\n' : '') + '⚠️ ' + msg + (err && err.raw ? '\n\n> รายละเอียดจาก Google: ' + err.raw : '');
        aiMsg.error = true;
        if (err && err.keyProblem) { setApiBadge(false); openApiModal(); }
      }
    } finally {
      aiMsg.streaming = false;
      delete state.status[aiMsg.id];
      setBusy(roleId, null);

      // จัดการบัญชีรับ-จ่ายของฝ่ายเลขา
      if (roleId === 'secretary' && !aiMsg.error && aiMsg.text) {
        const { cleanText, saved } = extractAndSaveExpense(aiMsg.text);
        if (saved) {
          aiMsg.text = cleanText + '\n\n✅ บันทึกรายการลงชีตเรียบร้อยแล้ว';
        }
      }


      // จัดการคำสั่ง Google Drive ของฝ่ายพัสดุ
      if (roleId === 'procurement' && !aiMsg.error && aiMsg.text && window.DriveService) {
        const rawReply = aiMsg.text;
        aiMsg.text = window.DriveService.cleanText(rawReply);
        window.DriveService.handleAIAction(rawReply)
          .then(outputs => {
            if (!outputs) return;
            const summary = window.DriveService.formatResults(outputs);
            if (summary) {
              aiMsg.text += '\n\n' + summary;
              if (roleId === state.activeRole) paintMessage(aiMsg);
              scheduleSave();
            }
          })
          .catch(err => {
            aiMsg.text += `\n\n⚠️ ไม่สามารถจัดการไฟล์ใน Drive ได้: ${err.message}`;
            if (roleId === state.activeRole) paintMessage(aiMsg);
            scheduleSave();
          });
      }

      // จัดการคำสั่งระบบไฟล์บนเครื่อง Mac ของฝ่ายไอที
      if (roleId === 'it' && !aiMsg.error && aiMsg.text && window.LocalFSService) {
        const rawReply = aiMsg.text;
        aiMsg.text = window.LocalFSService.cleanText(rawReply);
        window.LocalFSService.handleAIAction(rawReply)
          .then(outputs => {
            if (!outputs) return;
            const summary = window.LocalFSService.formatResults(outputs);
            if (summary) {
              aiMsg.text += '\n\n' + summary;
              if (roleId === state.activeRole) paintMessage(aiMsg);
              scheduleSave();
            }
          })
          .catch(err => {
            aiMsg.text += `\n\n⚠️ ไม่สามารถจัดการไฟล์ในเครื่องได้: ${err.message}`;
            if (roleId === state.activeRole) paintMessage(aiMsg);
            scheduleSave();
          });
      }




      if (roleId === state.activeRole) {
        const stick = isNearBottom();
        paintMessage(aiMsg);
        refreshRetryButtons();
        if (stick) scrollToBottom();
      } else if (!aiMsg.error) {
        toast(role.icon + ' ' + role.short + ' ตอบเสร็จแล้ว — คลิกแท็บเพื่อดู');
      }
      scheduleSave();
    }
  }

  function refreshRetryButtons() {
    state.chats[state.activeRole].forEach(m => { if (m.role === 'model' && m.error) paintMessage(m); });
  }

  function setBusy(roleId, ctrl) {
    state.busy[roleId] = ctrl;
    const tab = els.tabs.querySelector('[data-role="' + roleId + '"]');
    if (tab) tab.classList.toggle('working', !!ctrl);
    if (SceneRef()) SceneRef().setWorking(roleId, !!ctrl);
    if (roleId === state.activeRole) updateSendButton();
  }

  function updateSendButton() {
    const busy = !!state.busy[state.activeRole];
    els.send.textContent = busy ? '⏹ หยุดตอบ' : '🚀 ส่งให้ Gemini';
    els.send.classList.toggle('primary', !busy);
    els.send.classList.toggle('danger', busy);
  }

  function clearCurrentChat() {
    const roleId = state.activeRole;
    if (!state.chats[roleId].length) { toast('ไม่มีข้อความให้ล้าง'); return; }
    if (!confirm('ล้างประวัติแชตของฝ่าย "' + ROLE_BY_ID[roleId].short + '" ทั้งหมด?')) return;
    if (state.busy[roleId]) state.busy[roleId].abort();
    state.chats[roleId] = [];
    renderChat();
    saveChats();
    if (SceneRef()) SceneRef().refreshTV();
    toast('🗑️ ล้างแชตแล้ว');
  }

  async function copyLastReply() {
    const msgs = state.chats[state.activeRole];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'model' && !msgs[i].error && msgs[i].text) {
        toast((await copyText(msgs[i].text)) ? '📄 คัดลอกคำตอบล่าสุดแล้ว' : 'คัดลอกไม่สำเร็จ');
        return;
      }
    }
    toast('ยังไม่มีคำตอบจาก AI ในฝ่ายนี้');
  }

  async function copyRoleSystemPrompt() {
    const r = ROLE_BY_ID[state.activeRole];
    toast((await copyText(r.prompt)) ? '📋 คัดลอก Prompt ของ ' + r.short + ' แล้ว' : 'คัดลอกไม่สำเร็จ', 3200);
  }

  function normalizeUrl(v) {
    v = v.trim();
    if (!v) return '';
    if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
    try { const u = new URL(v); return u.protocol === 'https:' ? u.href : ''; } catch (e) { return ''; }
  }

  function saveProjectUrl() {
    const raw = els.urlInput.value;
    const roleId = state.activeRole;
    if (!raw.trim()) {
      delete state.urls[roleId];
      lsSet(LS.urls, state.urls);
      toast('ลบลิงก์ของฝ่ายนี้แล้ว');
      return;
    }
    const url = normalizeUrl(raw);
    if (!url) { toast('ลิงก์ไม่ถูกต้อง (ต้องขึ้นต้นด้วย https://)'); return; }
    state.urls[roleId] = url;
    els.urlInput.value = url;
    lsSet(LS.urls, state.urls);
    toast('💾 บันทึกลิงก์ของ ' + ROLE_BY_ID[roleId].short + ' แล้ว');
  }

  function copyAndOpenExternalChat() {
    const r = ROLE_BY_ID[state.activeRole];
    let task = els.input.value.trim();
    if (!task) {
      const lastUser = state.chats[r.id].slice().reverse().find(m => m.role === 'user' && m.text);
      task = lastUser ? lastUser.text : '';
    }
    const saved = state.urls[r.id];
    const text = saved ? task : '[คำสั่งประจำตำแหน่ง]\n' + r.prompt + (task ? '\n\n[งานที่ต้องทำ]\n' + task : '');
    if (!text) { toast('พิมพ์คำสั่งงานก่อน'); return; }
    const ok = execCopy(text);
    window.open(saved || 'https://gemini.google.com/app', '_blank', 'noopener');
    if (!ok) copyText(text);
    toast((saved ? '🔗 คัดลอกคำสั่งแล้ว' : '🔗 เปิด Gemini และคัดลอก Prompt + งานให้แล้ว'), 3600);
  }

  const modal = $('api-modal');
  const modelSelect = $('model-select');
  const modelCustom = $('model-custom-input');

  function syncModelFields() {
    const known = Array.from(modelSelect.options).some(o => o.value === state.model);
    modelSelect.value = known ? state.model : '__custom__';
    modelCustom.value = known ? '' : state.model;
    modelCustom.classList.toggle('show', modelSelect.value === '__custom__');
  }
  function chosenModel() {
    return modelSelect.value === '__custom__' ? cleanModel(modelCustom.value) : modelSelect.value;
  }
  modelSelect.addEventListener('change', () => {
    modelCustom.classList.toggle('show', modelSelect.value === '__custom__');
    if (modelSelect.value === '__custom__') modelCustom.focus();
  });

  function cleanKey(raw) {
    let k = String(raw || '').replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
    const m = k.match(/(?:API[_ ]?KEY|KEY)\s*[=:]\s*(\S+)/i);
    if (m) k = m[1];
    k = k.replace(/^["'`]+|["'`,;]+$/g, '').replace(/\s+/g, '');
    return k;
  }
  function updateKeyStatus() {
    const inp = $('api-key-input');
    const st = $('key-status');
    const k = cleanKey(inp.value);
    inp.classList.remove('invalid');
    if (!inp.value) { st.className = 'key-status'; st.textContent = ''; return; }
    if (k.length < 20) { st.className = 'key-status fail'; st.textContent = '⚠️ Key สั้นเกินไป (' + k.length + ' ตัวอักษร)'; return; }
    st.className = 'key-status ok';
    st.textContent = '✓ รับ Key แล้ว (' + k.length + ' ตัวอักษร: ' + k.slice(0, 4) + '…' + k.slice(-4) + ')';
  }
  $('api-key-input').addEventListener('input', updateKeyStatus);
  $('api-key-input').addEventListener('paste', () => setTimeout(updateKeyStatus, 0));
  $('btn-paste-key').addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t) { toast('คลิปบอร์ดว่าง'); return; }
      $('api-key-input').value = cleanKey(t);
      updateKeyStatus();
      toast('📋 วาง Key จากคลิปบอร์ดแล้ว');
    } catch (e) {
      toast('คลิกในช่องแล้วกด ⌘+V (Mac) หรือ Ctrl+V', 4200);
      $('api-key-input').focus();
    }
  });

  function openApiModal() {
    $('api-key-input').value = state.apiKey;
    $('api-key-input').classList.add('masked');
    updateKeyStatus();
    $('btn-toggle-key').textContent = '👁️ แสดง';
    $('test-result').textContent = '';
    $('test-result').className = 'test-result';
    let remembered = false;
    try { remembered = !!localStorage.getItem(LS.key); } catch (e) { /* ignore */ }
    $('remember-key').checked = remembered || !state.apiKey;
    syncModelFields();
    modal.classList.add('open');
    setTimeout(() => $('api-key-input').focus(), 30);
  }
  function closeApiModal() { modal.classList.remove('open'); }
  function toggleKeyVisibility() {
    const inp = $('api-key-input');
    const show = inp.classList.contains('masked');
    inp.classList.toggle('masked', !show);
    $('btn-toggle-key').textContent = show ? '🙈 ซ่อน' : '👁️ แสดง';
  }

  function storeKey(key, remember) {
    try { localStorage.removeItem(LS.key); sessionStorage.removeItem(LS.key); } catch (e) { /* ignore */ }
    if (!key) return;
    if (remember) lsSet(LS.key, key);
    else { try { sessionStorage.setItem(LS.key, key); } catch (e) { /* ignore */ } }
  }

  function fillModelSelect(models) {
    if (!models || !models.length) return;
    const keep = modelSelect.value;
    modelSelect.innerHTML = '';
    rankModels(models).forEach((m, i) => {
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.id + (i === 0 ? ' (แนะนำ)' : '') + (m.label && m.label !== m.id ? ' — ' + m.label : '');
      modelSelect.appendChild(o);
    });
    const c = document.createElement('option');
    c.value = '__custom__'; c.textContent = 'ระบุชื่อรุ่นเอง...';
    modelSelect.appendChild(c);
    if (Array.from(modelSelect.options).some(o => o.value === keep)) modelSelect.value = keep;
  }

  async function testConnection(autoSave) {
    const key = cleanKey($('api-key-input').value);
    const out = $('test-result');
    if (!key) { out.className = 'test-result fail'; out.textContent = 'กรุณาวาง API Key ก่อน'; return false; }
    out.className = 'test-result';
    out.textContent = '⏳ กำลังตรวจสอบ Key...';
    $('btn-test-key').disabled = true;
    $('btn-save-key').disabled = true;
    try {
      const want = chosenModel();
      const r = await findWorkingModel(
        key,
        want,
        id => { out.textContent = '⏳ กำลังทดสอบส่งงานกับรุ่น ' + id + '...'; },
        models => { lsSet(LS.models, models); fillModelSelect(models); }
      );
      if (Array.from(modelSelect.options).some(o => o.value === r.model)) { modelSelect.value = r.model; modelCustom.classList.remove('show'); }
      else { modelSelect.value = '__custom__'; modelCustom.value = r.model; modelCustom.classList.add('show'); }
      out.className = 'test-result ok';
      out.textContent = '✅ ใช้งานได้! รุ่น ' + r.model;
      if (autoSave !== false) saveApiSettings(true);
      return true;
    } catch (e) {
      out.className = 'test-result fail';
      out.style.whiteSpace = 'pre-wrap';
      out.textContent = '❌ ' + (e && e.message ? e.message : 'เชื่อมต่อไม่ได้');
      return false;
    } finally {
      $('btn-test-key').disabled = false;
      $('btn-save-key').disabled = false;
    }
  }

  async function saveApiSettings(fromTest) {
    const key = cleanKey($('api-key-input').value);
    let model = chosenModel();
    if (key && key.length < 20) {
      $('api-key-input').classList.add('invalid');
      $('test-result').className = 'test-result fail';
      $('test-result').textContent = '❌ Key สั้นเกินไป';
      return;
    }
    if (!key && !confirm('ยังไม่ได้วาง API Key — ต้องการบันทึกแบบไม่มี Key หรือไม่?')) { $('api-key-input').focus(); return; }
    if (key && fromTest !== true) {
      const ok = await testConnection(false);
      if (!ok && !confirm('ทดสอบไม่ผ่าน — ยังต้องการบันทึก Key นี้หรือไม่?')) return;
    }
    model = chosenModel();
    state.apiKey = key;
    state.model = model;
    lsSet(LS.model, model);
    storeKey(key, $('remember-key').checked);
    setApiBadge(!!key);
    if (SceneRef()) SceneRef().refreshTV();
    closeApiModal();
    toast(key ? '✅ บันทึกการตั้งค่าแล้ว (' + model + ')' : 'บันทึกแล้ว');
    if (!state.chats[state.activeRole].length) renderChat();
  }

  function deleteApiKey() {
    if (!confirm('ลบ API Key ออกจากเบราว์เซอร์นี้?')) return;
    state.apiKey = '';
    storeKey('', false);
    $('api-key-input').value = '';
    setApiBadge(false);
    toast('🗑️ ลบ API Key แล้ว');
  }

  function setApiBadge(ok) {
    $('api-status-badge').classList.toggle('connected', ok);
    $('api-status-text').textContent = ok ? 'พร้อมใช้งาน • ' + cleanModel(state.model) : 'ยังไม่ตั้งค่า Gemini API Key';
  }

  modal.addEventListener('mousedown', e => { if (e.target === modal) closeApiModal(); });
  $('api-key-input').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveApiSettings(); } });
  fillModelSelect(lsGet(LS.models, null));

  /* ====================== ผูกปุ่ม & เริ่มต้น ====================== */
  $('btn-open-api').addEventListener('click', openApiModal);
  $('btn-toggle-panel').addEventListener('click', () => {
    const ws = document.querySelector('.workspace');
    const hidden = ws.classList.toggle('panel-hidden');
    $('btn-toggle-panel').textContent = hidden ? '💬 แสดงแผงคำสั่ง' : '☰ ซ่อนแผงคำสั่ง';
    if (SceneRef() && typeof SceneRef().resize === 'function') requestAnimationFrame(() => SceneRef().resize());
  });
  $('btn-close-modal').addEventListener('click', closeApiModal);
  $('btn-toggle-key').addEventListener('click', toggleKeyVisibility);
  $('btn-test-key').addEventListener('click', () => testConnection(true));
  $('btn-save-key').addEventListener('click', () => saveApiSettings());
  $('btn-delete-key').addEventListener('click', deleteApiKey);
  $('btn-reset-camera').addEventListener('click', () => { if (SceneRef()) SceneRef().resetView(); });
  $('btn-focus-desk').addEventListener('click', () => { if (SceneRef()) SceneRef().focusDesk(state.activeRole); });
  $('btn-focus-meeting').addEventListener('click', () => { if (SceneRef()) SceneRef().focusSpot('meeting'); });
  $('btn-copy-prompt').addEventListener('click', copyRoleSystemPrompt);
  $('btn-save-url').addEventListener('click', saveProjectUrl);
  els.urlInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveProjectUrl(); } });
  $('btn-attach').addEventListener('click', () => $('file-picker-input').click());
  $('file-picker-input').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
  $('btn-clear-chat').addEventListener('click', clearCurrentChat);
  $('btn-copy-last').addEventListener('click', copyLastReply);
  $('btn-open-external').addEventListener('click', copyAndOpenExternalChat);
  els.send.addEventListener('click', sendMessage);

  buildTabs();
  setApiBadge(!!state.apiKey);

  if (SceneRef()) {
    SceneRef().init({
      roles: ROLES,
      initialRole: state.activeRole,
      getState: () => state,
      onSelectRole: selectRole,
      onFocusDesk: id => SceneRef().focusDesk(id),
      onToast: toast
    });
  }

  selectRole(state.activeRole, { force: true });
})();