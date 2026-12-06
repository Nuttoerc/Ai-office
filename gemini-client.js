(function (global) {
  'use strict';

  const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
  const FIRST_CHUNK_TIMEOUT = 150000;
  const IDLE_CHUNK_TIMEOUT = 60000;
  const MODEL_SKIP = /(embedding|aqa|tts|image|imagen|veo|live|audio|native|vision|learnlm|gemma|robotics|computer-use|banana|nano)/i;

  class ApiError extends Error {
    constructor(message, status, retryable, retryAfter, keyProblem) {
      super(message);
      this.status = status;
      this.retryable = retryable;
      this.retryAfter = retryAfter;
      this.keyProblem = keyProblem;
    }
  }

  function cleanModel(m) {
    return String(m || '').trim().replace(/^models\//, '') || 'gemini-2.5-flash';
  }

  async function toApiError(res, currentModel) {
    let msg = '', reason = '', retryAfter = 0;
    try {
      const j = await res.json();
      const err = j.error || (Array.isArray(j) && j[0] && j[0].error) || {};
      msg = err.message || '';
      (err.details || []).forEach(d => {
        if (d.reason) reason = d.reason;
        if (d.retryDelay) retryAfter = parseFloat(d.retryDelay) * 1000 || 0;
      });
    } catch (e) { /* ไม่ใช่ JSON */ }

    const s = res.status;
    const keyProblem = reason === 'API_KEY_INVALID' || /api key/i.test(msg) || s === 401;
    let thai;
    if (keyProblem) thai = 'API Key ไม่ถูกต้องหรือหมดอายุ — กรุณาตรวจสอบในหน้าตั้งค่า';
    else if (s === 400) thai = 'คำขอไม่ถูกต้อง' + (msg ? ': ' + msg : '');
    else if (s === 403) thai = 'ไม่มีสิทธิ์ใช้งาน (อาจยังไม่เปิดใช้ Generative Language API หรือพื้นที่นี้ไม่รองรับ)';
    else if (s === 404) thai = 'ไม่พบโมเดล "' + cleanModel(currentModel) + '" (อาจถูกยกเลิกแล้ว) — กด "ทดสอบการเชื่อมต่อ" เพื่อเลือกรุ่นที่ใช้ได้อัตโนมัติ';
    else if (s === 429) thai = /limit:\s*0\b/.test(msg) ? 'รุ่น "' + cleanModel(currentModel) + '" ไม่มีโควตาฟรีสำหรับ Key นี้' : 'ใช้งานเกินโควตา/ส่งถี่เกินไป — รอสักครู่แล้วลองใหม่';
    else if (s >= 500) thai = 'เซิร์ฟเวอร์ Gemini ขัดข้องชั่วคราว (' + s + ')';
    else thai = 'เกิดข้อผิดพลาด ' + s + (msg ? ': ' + msg : '');

    const e = new ApiError(thai, s, s === 429 || s === 500 || s === 502 || s === 503 || s === 504, retryAfter, keyProblem);
    e.raw = msg;
    e.zeroQuota = s === 429 && /limit:\s*0\b|free_tier/i.test(msg);
    if (e.zeroQuota) e.retryable = false;
    return e;
  }

  async function streamOnce(apiKey, model, body, userSignal, onText) {
    const ctrl = new AbortController();
    const onUserAbort = () => ctrl.abort();
    if (userSignal.aborted) ctrl.abort();
    else userSignal.addEventListener('abort', onUserAbort);

    let timedOut = false;
    let timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, FIRST_CHUNK_TIMEOUT);
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, IDLE_CHUNK_TIMEOUT);
    };
    let gotText = false;

    try {
      const res = await fetch(API_BASE + encodeURIComponent(cleanModel(model)) + ':streamGenerateContent?alt=sse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      if (!res.ok) throw await toApiError(res, model);

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '', finish = '', blocked = '';

      const handle = line => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let j;
        try { j = JSON.parse(payload); } catch (e) { return; }
        if (j.error) throw new ApiError(j.error.message || 'ข้อผิดพลาดระหว่างสตรีม', j.error.code || 0, j.error.code === 503 || j.error.code === 429);
        if (j.promptFeedback && j.promptFeedback.blockReason) blocked = j.promptFeedback.blockReason;
        const c = j.candidates && j.candidates[0];
        if (!c) return;
        ((c.content && c.content.parts) || []).forEach(p => {
          if (p.text && !p.thought) { gotText = true; onText(p.text); }
        });
        if (c.finishReason) finish = c.finishReason;
      };

      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bump();
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          handle(line);
        }
      }
      if (buf.trim()) handle(buf.trim());
      return { finish, blocked, gotText };
    } catch (err) {
      if (timedOut && !userSignal.aborted) throw new ApiError('AI ไม่ตอบกลับภายในเวลาที่กำหนด', 0, !gotText);
      if (err && err.name === 'TypeError') throw new ApiError('เชื่อมต่อ Gemini ไม่ได้ — ตรวจสอบอินเทอร์เน็ต หรือไฟร์วอลล์ของหน่วยงานอาจบล็อก generativelanguage.googleapis.com', 0, true);
      if (err instanceof ApiError) err.gotText = gotText;
      throw err;
    } finally {
      clearTimeout(timer);
      userSignal.removeEventListener('abort', onUserAbort);
    }
  }

  async function listModels(key) {
    const res = await fetch(API_BASE.replace(/\/$/, '') + '?pageSize=1000', { headers: { 'x-goog-api-key': key } });
    if (!res.ok) throw await toApiError(res, '');
    const j = await res.json();
    return (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => ({ id: String(m.name || '').replace(/^models\//, ''), label: m.displayName || '' }))
      .filter(m => m.id && /gemini/i.test(m.id) && !MODEL_SKIP.test(m.id));
  }

  function rankModels(models) {
    const score = id => {
      const v = parseFloat((id.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
      let s = v * 100;
      if (/flash/.test(id) && !/lite/.test(id)) s += 30;
      else if (/lite/.test(id)) s += 15;
      else if (/pro/.test(id)) s += 10;
      if (/preview|exp/.test(id)) s -= 25;
      if (/-\d{3}$|-\d{2}-\d{4}$/.test(id)) s -= 5;
      if (/latest/.test(id)) s -= 3;
      return s;
    };
    return models.slice().sort((a, b) => score(b.id) - score(a.id));
  }

  async function quickGenerate(key, model) {
    const res = await fetch(API_BASE + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ตอบสั้น ๆ คำเดียวว่า พร้อม' }] }] })
    });
    if (!res.ok) throw await toApiError(res, model);
    return true;
  }

  async function findWorkingModel(key, preferred, onStep, onModelsLoaded) {
    const models = await listModels(key);
    if (onModelsLoaded) onModelsLoaded(models);
    const ranked = rankModels(models).map(m => m.id);
    const order = [preferred]
      .concat(ranked.filter(id => id !== preferred))
      .filter(id => id && (ranked.includes(id) || id === preferred))
      .slice(0, 6);

    let lastErr = null;
    for (const id of order) {
      if (onStep) onStep(id);
      try {
        await quickGenerate(key, id);
        return { model: id, models };
      } catch (e) {
        lastErr = e;
        if (e.keyProblem || e.status === 403 || e.status === 0) throw e;
      }
    }
    throw lastErr || new ApiError('ไม่พบโมเดลที่ใช้งานได้กับ Key นี้', 0, false);
  }

  global.GeminiClient = {
    ApiError,
    cleanModel,
    streamOnce,
    listModels,
    rankModels,
    findWorkingModel
  };
})(window);