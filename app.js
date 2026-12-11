'use strict';

/* ========================================================================
   小星星错题本 — 应用逻辑
   纯本地：IndexedDB 存题目与图片，不上传任何数据
   ======================================================================== */

const SUBJECTS = ['语文', '数学', '英语', '常识'];
const REASONS  = ['粗心', '没学过', '忘了', '看不懂题'];
const GAPS = [1, 2, 4, 8];          // 复习间隔：1、3、7、15 天
const REWARD_TARGET = 15;           // 集满多少颗星星换奖励
const OCR_TIMEOUT_MS = 90000;

const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ---------------------------- 日期 ---------------------------- */
const pad2 = n => String(n).padStart(2, '0');
function toDateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function addDays(str, n) {
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + n);
  return toDateStr(dt);
}
function daysBetween(a, b) {
  const t1 = new Date(a + 'T00:00:00').getTime();
  const t2 = new Date(b + 'T00:00:00').getTime();
  return Math.round((t2 - t1) / 86400000);
}

/* ---------------------------- 存储 ---------------------------- */
const DB_NAME = 'xiaoxingxing-db';
const DB_VER = 1;
let _db = null;

function db() {
  if (_db) return Promise.resolve(_db);
  return new Promise((res, rej) => {
    const rq = indexedDB.open(DB_NAME, DB_VER);
    rq.onupgradeneeded = () => {
      const d = rq.result;
      if (!d.objectStoreNames.contains('problems')) d.createObjectStore('problems', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'key' });
    };
    rq.onsuccess = () => { _db = rq.result; res(_db); };
    rq.onerror = () => rej(rq.error);
  });
}

async function storeOp(storeName, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let out;
    const rq = fn(store);
    if (rq) {
      rq.onsuccess = () => { out = rq.result; };
      rq.onerror = () => rej(rq.error);
    }
    tx.oncomplete = () => res(out);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error);
  });
}

const DB = {
  allProblems: () => storeOp('problems', 'readonly', s => s.getAll()),
  getProblem: id => storeOp('problems', 'readonly', s => s.get(id)),
  putProblem: p => storeOp('problems', 'readwrite', s => s.put(p)),
  delProblem: id => storeOp('problems', 'readwrite', s => s.delete(id)),
  kvGet: (key, def) => storeOp('kv', 'readonly', s => s.get(key)).then(v => v === undefined ? def : v.value),
  kvSet: (key, value) => storeOp('kv', 'readwrite', s => s.put({ key, value })),
};

/* ---------------------------- 缓存状态 ---------------------------- */
let problems = [];
let stars = 0;
let rewardsClaimed = 0;
let rewardName = '';
let starLog = [];

/* ---------------------------- 小工具 ---------------------------- */
function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('is-on'), 2000);
}
const urlCache = new Map();
function imgUrl(p) {
  if (urlCache.has(p.id)) return urlCache.get(p.id);
  const u = URL.createObjectURL(p.image);
  urlCache.set(p.id, u);
  return u;
}

/* ---------------------------- 图片压缩 ---------------------------- */
function loadImageEl(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('decode failed')); };
    img.src = url;
  });
}

async function compressImage(file, maxSize = 1280, quality = 0.82) {
  try {
    const img = await loadImageEl(file);
    const w0 = img.naturalWidth || img.width;
    const h0 = img.naturalHeight || img.height;
    if (!w0 || !h0) return file;
    const scale = Math.min(1, maxSize / Math.max(w0, h0));
    const w = Math.round(w0 * scale);
    const h = Math.round(h0 * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
    return blob || file;
  } catch (e) {
    return file; // 解码不了就存原图
  }
}

/* ---------------------------- 语音朗读 ---------------------------- */
let zhVoice = null;
let voiceReady = false;

function pickVoice() {
  if (!('speechSynthesis' in window)) return;
  const voices = speechSynthesis.getVoices() || [];
  if (!voices.length) return;
  zhVoice =
    voices.find(v => /zh[-_]CN/i.test(v.lang) && /xiaoxiao|huihui|yaoyao|ting|female|女/i.test(v.name)) ||
    voices.find(v => /zh[-_]CN/i.test(v.lang)) ||
    voices.find(v => /^zh/i.test(v.lang)) ||
    null;
  voiceReady = true;
}

function speak(text, btn) {
  if (!('speechSynthesis' in window)) {
    toast('这台设备不支持语音朗读');
    return false;
  }
  if (!text || !text.trim()) return false;
  try { speechSynthesis.cancel(); } catch (e) {}
  if (!voiceReady) pickVoice();
  const u = new SpeechSynthesisUtterance(text.trim());
  u.lang = 'zh-CN';
  u.rate = 0.88;
  u.pitch = 1.06;
  if (zhVoice) u.voice = zhVoice;
  if (btn) {
    u.onstart = () => btn.classList.add('is-speaking');
    u.onend = () => btn.classList.remove('is-speaking');
    u.onerror = () => btn.classList.remove('is-speaking');
  }
  speechSynthesis.speak(u);
  return true;
}
if ('speechSynthesis' in window) {
  speechSynthesis.onvoiceschanged = pickVoice;
  pickVoice();
  setTimeout(pickVoice, 400);
}

/* ---------------------------- 复习排期 ---------------------------- */
function applyResult(rec, isYes, today = toDateStr()) {
  if (isYes) {
    rec.step = (rec.step || 0) + 1;
    if (rec.step > GAPS.length - 1) {
      rec.step = GAPS.length;
      rec.mastered = true;
      rec.nextDue = null;
    } else {
      rec.nextDue = addDays(today, GAPS[rec.step]);
      rec.mastered = false;
    }
  } else {
    rec.step = 0;
    rec.mastered = false;
    rec.nextDue = addDays(today, 1);
  }
  rec.reviews = rec.reviews || [];
  rec.reviews.push({ at: Date.now(), result: isYes ? 'yes' : 'no' });
  return rec;
}

function isDue(p, today = toDateStr()) {
  return !p.mastered && !!p.nextDue && p.nextDue <= today;
}

function statusTagHTML(p) {
  const today = toDateStr();
  if (p.mastered) return '<span class="tag mastered">已掌握</span>';
  if (isDue(p, today)) return '<span class="tag due">今天复习</span>';
  const d = daysBetween(today, p.nextDue);
  return `<span class="tag">${d} 天后</span>`;
}

/* ---------------------------- 渲染：列表项 ---------------------------- */
function itemHTML(p) {
  const preview = (p.readText || p.answer || '还没写说明').slice(0, 40);
  return `
    <button class="item" data-id="${esc(p.id)}">
      <img src="${imgUrl(p)}" alt="" loading="lazy">
      <div class="item-body">
        <div class="item-top">
          <span class="tag subject">${esc(p.subject || '综合')}</span>
          ${statusTagHTML(p)}
        </div>
        <p class="item-text">${esc(preview)}</p>
      </div>
    </button>`;
}
const emptyHTML = (title, sub, emoji = '📚') => `
  <div class="empty">
    <div class="empty-emoji">${emoji}</div>
    <p>${esc(title)}</p>
    ${sub ? `<p class="empty-sub">${esc(sub)}</p>` : ''}
  </div>`;

/* ---------------------------- 渲染：首页 ---------------------------- */
function renderHome() {
  const today = toDateStr();
  const due = problems.filter(p => isDue(p, today));
  const total = problems.length;

  const card = $('#todayCard');
  const btn = $('#startReview');
  $('#homeDate').textContent = new Date().toLocaleDateString('zh-CN', {
    month: 'long', day: 'numeric', weekday: 'long'
  });
  $('#homeStarsNum').textContent = stars;

  if (total === 0) {
    card.classList.add('is-empty');
    $('.today-label', card).textContent = '还没有错题';
    $('#todayNum').textContent = '0';
    btn.textContent = '录第一道题';
    btn.dataset.mode = 'add';
  } else if (due.length === 0) {
    card.classList.add('is-empty');
    $('.today-label', card).textContent = '今天没有要复习的';
    $('#todayNum').textContent = '0';
    btn.textContent = '随便练几道';
    btn.dataset.mode = 'random';
  } else {
    card.classList.remove('is-empty');
    $('.today-label', card).textContent = '今天该复习';
    $('#todayNum').textContent = due.length;
    btn.textContent = '开始复习';
    btn.dataset.mode = 'due';
  }

  renderRewardStrip('#rewardBarFill', '#rewardText');

  const recent = problems.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 4);
  const list = $('#recentList');
  list.innerHTML = recent.length
    ? recent.map(itemHTML).join('')
    : emptyHTML('还没有录入错题', '点右下角的 + 拍一张就能开始', '✏️');
}

function renderRewardStrip(barSel, textSel) {
  const claimedStars = rewardsClaimed * REWARD_TARGET;
  const progress = Math.max(0, stars - claimedStars);
  const pct = Math.min(100, (progress / REWARD_TARGET) * 100);
  const bar = $(barSel);
  if (bar) bar.style.width = pct + '%';
  const el = $(textSel);
  if (!el) return;
  if (progress >= REWARD_TARGET) {
    el.innerHTML = `已经攒满啦！可以换<b>${esc(rewardName || '一个奖励')}</b>`;
  } else {
    el.innerHTML = `再攒 <b>${REWARD_TARGET - progress}</b> 颗星星换${esc(rewardName || '一个奖励')}`;
  }
}

/* ---------------------------- 渲染：题库 ---------------------------- */
let filter = { subject: '全部', reason: '全部', status: '全部' };

function chipRow(container, options, key, extraClass = '') {
  container.innerHTML = options.map(o =>
    `<button class="chip${filter[key] === o ? ' is-on' : ''}" data-key="${key}" data-val="${esc(o)}">${esc(o)}</button>`
  ).join('');
}

function renderLibrary() {
  chipRow($('#subjectChips'), ['全部', ...SUBJECTS], 'subject');
  chipRow($('#reasonChips'), ['全部', ...REASONS], 'reason');
  chipRow($('#statusChips'), ['全部', '待复习', '已掌握'], 'status');

  const today = toDateStr();
  let list = problems.slice().sort((a, b) => b.createdAt - a.createdAt);

  if (filter.subject !== '全部') list = list.filter(p => p.subject === filter.subject);
  if (filter.reason !== '全部') list = list.filter(p => p.reason === filter.reason);
  if (filter.status === '待复习') list = list.filter(p => !p.mastered);
  if (filter.status === '已掌握') list = list.filter(p => p.mastered);

  $('#libCount').textContent = `${list.length} 道`;
  const box = $('#libList');
  box.innerHTML = list.length
    ? list.map(itemHTML).join('')
    : emptyHTML('这里还没有题', '换个筛选条件，或者去录一道', '🔍');
}

/* ---------------------------- 渲染：星星页 ---------------------------- */
function renderStarsPage() {
  $('#starsBig').textContent = stars;
  renderRewardStrip('#starsBarFill', '#starsNext');

  const strip = $('#starsNext');
  const progress = stars - rewardsClaimed * REWARD_TARGET;
  if (progress >= REWARD_TARGET) {
    const btn = document.createElement('button');
    btn.className = 'btn btn-primary btn-sm';
    btn.style.marginTop = '12px';
    btn.textContent = '兑换奖励';
    btn.onclick = async () => {
      rewardsClaimed += 1;
      await DB.kvSet('rewardsClaimed', rewardsClaimed);
      toast('兑换成功，去要奖励吧');
      renderStarsPage();
      renderHome();
    };
    strip.appendChild(btn);
  }

  $('#rewardInput').value = rewardName;

  const logs = starLog.slice().reverse().slice(0, 20);
  $('#starLog').innerHTML = logs.length
    ? logs.map(l => `
      <div class="item" style="cursor:default">
        <div style="width:38px;height:38px;border-radius:12px;background:var(--amber-soft);color:#C98A00;display:grid;place-items:center;flex:0 0 auto">
          <svg viewBox="0 0 24 24" width="19" height="19"><path d="M12 2.6l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.6 9.4l6.5-.9z" fill="currentColor"/></svg>
        </div>
        <div class="item-body">
          <div class="item-top"><span class="tag subject">${esc(l.subject || '综合')}</span></div>
          <p class="item-text">${new Date(l.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 答对了</p>
        </div>
      </div>`).join('')
    : emptyHTML('还没有星星', '复习时点“会了”就有星星', '⭐');
}

/* ---------------------------- 录题表单 ---------------------------- */
const form = {
  id: null,
  image: null,
  subject: SUBJECTS[0],
  reason: REASONS[0],
  answer: '',
  readText: '',
  original: null,
  previewUrl: null,
};

function renderPickers() {
  $('#pickSubject').innerHTML = SUBJECTS.map(s =>
    `<button class="chip${form.subject === s ? ' is-on' : ''}" data-pick="subject" data-val="${esc(s)}">${esc(s)}</button>`
  ).join('');
  $('#pickReason').innerHTML = REASONS.map(s =>
    `<button class="chip${form.reason === s ? ' is-on' : ''}" data-pick="reason" data-val="${esc(s)}">${esc(s)}</button>`
  ).join('');
}

function setPreview(blob, url) {
  if (form.previewUrl) URL.revokeObjectURL(form.previewUrl);
  form.previewUrl = url;
  $('#photoPreview').src = url;
  $('#photoPreview').hidden = false;
  $('#photoEmpty').hidden = true;
  $('#photoRetake').hidden = false;
  $('#photoZone').style.borderStyle = 'solid';
}

function resetForm() {
  if (form.previewUrl) { URL.revokeObjectURL(form.previewUrl); form.previewUrl = null; }
  Object.assign(form, { id: null, image: null, subject: SUBJECTS[0], reason: REASONS[0], answer: '', readText: '', original: null });
  $('#addTitle').textContent = '录一道错题';
  $('#photoPreview').hidden = true;
  $('#photoEmpty').hidden = false;
  $('#photoRetake').hidden = true;
  $('#photoZone').style.borderStyle = 'dashed';
  $('#inputAnswer').value = '';
  $('#inputRead').value = '';
  $('#deleteBtn').hidden = true;
  $('#fileInput').value = '';
  setOcrState('');
  renderPickers();
}

function openAdd(record) {
  resetForm();
  if (record) {
    Object.assign(form, {
      id: record.id,
      image: record.image,
      subject: record.subject || SUBJECTS[0],
      reason: record.reason || REASONS[0],
      answer: record.answer || '',
      readText: record.readText || '',
      original: record,
    });
    $('#addTitle').textContent = '编辑这道题';
    $('#inputAnswer').value = form.answer;
    $('#inputRead').value = form.readText;
    $('#deleteBtn').hidden = false;
    setPreview(record.image, URL.createObjectURL(record.image));
    form.previewUrl = $('#photoPreview').src;
    renderPickers();
  }
  show('add');
}

/* ---------------------------- 自动识别 ---------------------------- */
function setOcrState(text, cls) {
  const el = $('#ocrState');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ocr-state' + (cls ? ' ' + cls : '');
}

let tessWorkerPromise = null;
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error('script load failed'));
    document.head.appendChild(s);
  });
}

async function getWorker(onProgress) {
  if (tessWorkerPromise) return tessWorkerPromise;
  tessWorkerPromise = (async () => {
    if (!window.Tesseract) {
      await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.0/dist/tesseract.min.js');
    }
    return await Tesseract.createWorker('chi_sim+eng', 1, {
      logger: m => onProgress && onProgress(m),
    });
  })();
  return tessWorkerPromise;
}

function cleanOCR(raw) {
  return String(raw || '')
    .replace(/[|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

async function runOCR(blob, { silent = false } = {}) {
  const btn = $('#ocrBtn');
  btn.disabled = true;
  setOcrState('正在识别，第一次会慢一点…', 'is-busy');
  try {
    const worker = await getWorker(m => {
      if (m.status === 'recognizing text') {
        setOcrState(`正在识别 ${Math.round((m.progress || 0) * 100)}%`, 'is-busy');
      } else if (m.status && /loading|initializ/i.test(m.status)) {
        setOcrState('正在载入识别模型…', 'is-busy');
      }
    });
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), OCR_TIMEOUT_MS));
    const { data } = await Promise.race([worker.recognize(blob), timeout]);
    const text = cleanOCR(data && data.text);
    if (!text) {
      setOcrState('没认出来，手写一句更靠谱');
      return;
    }
    if (!form.readText.trim()) {
      form.readText = text;
      $('#inputRead').value = text;
      setOcrState('识别好了，改一改更顺口');
      if (!silent) toast('识别完成，记得检查一下');
    } else {
      setOcrState('识别好了（你已手写，未覆盖）');
    }
  } catch (e) {
    setOcrState('识别失败，手写一句就行', 'is-err');
  } finally {
    btn.disabled = false;
  }
}

/* ---------------------------- 复习流程 ---------------------------- */
let reviewing = [];
let reviewIdx = 0;
let reviewGained = 0;
let reviewMode = 'due';

function startReview(mode) {
  const today = toDateStr();
  if (mode === 'add') { openAdd(null); return; }

  if (mode === 'due') {
    reviewing = problems.filter(p => isDue(p, today))
      .sort((a, b) => (a.nextDue || '').localeCompare(b.nextDue || ''));
  } else {
    const pool = problems.filter(p => !p.mastered);
    const src = pool.length ? pool : problems.slice();
    reviewing = src.sort(() => Math.random() - 0.5).slice(0, 5);
  }
  if (!reviewing.length) { toast('没有可以复习的题'); return; }

  reviewMode = mode;
  reviewIdx = 0;
  reviewGained = 0;
  $('#reviewStars').textContent = '★ 0';
  show('review');
  renderReviewCard();
}

function renderReviewCard() {
  const p = reviewing[reviewIdx];
  if (!p) return finishReview();
  $('#reviewProgress').textContent = `${reviewIdx + 1} / ${reviewing.length}`;
  const img = $('#reviewImg');
  img.src = imgUrl(p);
  img.onerror = () => { img.style.display = 'none'; };

  const ab = $('#answerBox');
  ab.hidden = true;
  ab.textContent = p.answer || '（这道题没填答案）';
  $('#answerToggle').textContent = '看一眼答案';

  $('#reviewHint').textContent = p.readText
    ? '点喇叭，让小程序把题目读出来'
    : '这道题没写读题话术，你自己念给孩子听';

  const sb = $('#speakBtn');
  sb.style.opacity = p.readText ? '1' : '.42';
}

async function answer(isYes) {
  const p = reviewing[reviewIdx];
  if (!p) return;
  const today = toDateStr();
  applyResult(p, isYes, today);

  const rec = await DB.getProblem(p.id);
  if (rec) {
    applyResult(rec, isYes, today);
    await DB.putProblem(rec);
    Object.assign(p, rec);
  }

  if (isYes) {
    reviewGained += 1;
    stars += 1;
    starLog.push({ at: Date.now(), subject: p.subject || '综合' });
    await DB.kvSet('stars', stars);
    await DB.kvSet('starLog', starLog);
    $('#reviewStars').textContent = '★ ' + reviewGained;
  }
  reviewIdx += 1;
  if (reviewIdx >= reviewing.length) finishReview();
  else renderReviewCard();
}

async function finishReview() {
  const claimed = rewardsClaimed * REWARD_TARGET;
  const progress = stars - claimed;

  $('#doneTitle').textContent = reviewGained > 0 ? '今天复习完啦' : '这一轮结束啦';
  $('#doneSub').textContent = reviewGained > 0
    ? `得到 ${reviewGained} 颗星星`
    : '这次一颗也没赚到，下次再来';

  let total = `一共 ${stars} 颗星星`;
  if (progress >= REWARD_TARGET) total += ` · 可以换${rewardName || '一个奖励'}了！`;
  $('#doneTotal').textContent = total;

  urlCache.forEach(u => URL.revokeObjectURL(u));
  urlCache.clear();

  try { history.replaceState({ v: 'done' }, ''); } catch (e) {}
  show('done', false);
}

/* ---------------------------- 视图切换 ---------------------------- */
function show(view, push = true) {
  $$('.view').forEach(v => v.classList.remove('is-active'));
  const el = document.getElementById('view-' + view);
  if (el) el.classList.add('is-active');
  document.body.classList.toggle('in-review', view === 'review');
  document.body.classList.toggle('in-add', view === 'add' || view === 'done');
  $$('.tab').forEach(t => t.classList.toggle('is-active', t.dataset.goto === view));
  window.scrollTo(0, 0);

  if (view === 'review') {
    // 复习视图独占，隐藏底部导航由 body class 控制
  }
  if (push) {
    try { history.pushState({ v: view }, ''); } catch (e) {}
  }
}

function goto(view) {
  if (view === 'add') { openAdd(null); return; }
  show(view);
  if (view === 'home') renderHome();
  if (view === 'library') renderLibrary();
  if (view === 'stars') renderStarsPage();
}

/* ---------------------------- 事件绑定 ---------------------------- */
function bindEvents() {
  // 底部导航
  $$('.tab').forEach(t => t.addEventListener('click', () => goto(t.dataset.goto)));
  $$('[data-goto]').forEach(b => b.addEventListener('click', () => goto(b.dataset.goto)));
  $('#fabAdd').addEventListener('click', () => openAdd(null));
  $('#addClose').addEventListener('click', () => history.back());

  // 首页开始复习
  $('#startReview').addEventListener('click', e => startReview(e.currentTarget.dataset.mode || 'due'));

  // 列表点击（事件委托）
  document.addEventListener('click', async e => {
    const item = e.target.closest('.item[data-id]');
    if (item && !item.closest('#starLog')) {
      const id = item.dataset.id;
      const rec = problems.find(p => p.id === id) || await DB.getProblem(id);
      if (rec) openAdd(rec);
    }
    const pick = e.target.closest('.chip[data-pick]');
    if (pick) {
      const key = pick.dataset.pick;
      form[key] = pick.dataset.val;
      renderPickers();
    }
    const chip = e.target.closest('.chip[data-key]');
    if (chip) {
      filter[chip.dataset.key] = chip.dataset.val;
      renderLibrary();
    }
  });

  // 拍照
  $('#photoZone').addEventListener('click', e => {
    if (e.target.closest('#photoRetake')) return;
    if ($('#photoPreview').hidden) $('#fileInput').click();
  });
  $('#photoRetake').addEventListener('click', e => {
    e.stopPropagation();
    $('#fileInput').click();
  });

  $('#fileInput').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const blob = await compressImage(f);
    form.image = blob;
    setPreview(blob, URL.createObjectURL(blob));
    if (!form.readText.trim()) runOCR(blob, { silent: false });
  });

  $('#inputAnswer').addEventListener('input', e => { form.answer = e.target.value; });
  $('#inputRead').addEventListener('input', e => { form.readText = e.target.value; });
  $('#ocrBtn').addEventListener('click', () => {
    if (!form.image) { toast('先拍一张题目照片'); return; }
    runOCR(form.image);
  });

  // 保存
  $('#saveBtn').addEventListener('click', saveProblem);
  $('#deleteBtn').addEventListener('click', deleteProblem);

  // 复习
  $('#reviewClose').addEventListener('click', exitReview);
  $('#speakBtn').addEventListener('click', () => {
    const p = reviewing[reviewIdx];
    if (!p || !p.readText) { toast('这道题没写读题话术'); return; }
    speak(p.readText, $('#speakBtn'));
  });
  $('#answerToggle').addEventListener('click', () => {
    const ab = $('#answerBox');
    ab.hidden = !ab.hidden;
    $('#answerToggle').textContent = ab.hidden ? '看一眼答案' : '收起答案';
  });
  $('#btnYes').addEventListener('click', () => answer(true));
  $('#btnNo').addEventListener('click', () => answer(false));
  $('#doneBack').addEventListener('click', () => {
    renderHome();
    renderLibrary();
    renderStarsPage();
    history.back();
  });

  // 星星页奖励名字
  $('#rewardInput').addEventListener('change', async e => {
    rewardName = e.target.value.trim();
    await DB.kvSet('rewardName', rewardName);
    renderStarsPage();
    renderHome();
    toast('改好了');
  });

  // 数据备份
  $('#exportBtn').addEventListener('click', exportBackup);
  $('#importBtn').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) await importBackup(f);
  });

  // 浏览器返回
  window.addEventListener('popstate', e => {
    const v = (e.state && e.state.v) || 'home';
    if ((v === 'home' || v === 'library' || v === 'stars') && $('#view-review').classList.contains('is-active')) {
      // 从复习退回
    }
    show(v, false);
    if (v === 'home') renderHome();
    if (v === 'library') renderLibrary();
    if (v === 'stars') renderStarsPage();
  });
}

function exitReview() {
  history.back();
}

/* ---------------------------- 保存 / 删除 ---------------------------- */
async function saveProblem() {
  if (!form.image) { toast('先拍一张题目照片'); return; }

  const today = toDateStr();
  let rec;

  if (form.id && form.original) {
    rec = Object.assign({}, form.original);
    rec.subject = form.subject;
    rec.reason = form.reason;
    rec.answer = form.answer.trim();
    rec.readText = form.readText.trim();
    rec.image = form.image;
    rec.updatedAt = Date.now();
  } else {
    rec = {
      id: (crypto.randomUUID ? crypto.randomUUID() : 'p' + Date.now() + Math.random().toString(16).slice(2)),
      createdAt: Date.now(),
      subject: form.subject,
      reason: form.reason,
      answer: form.answer.trim(),
      readText: form.readText.trim(),
      image: form.image,
      step: 0,
      mastered: false,
      nextDue: addDays(today, 1),
      reviews: [],
    };
  }

  await DB.putProblem(rec);
  urlCache.delete(rec.id);

  const idx = problems.findIndex(p => p.id === rec.id);
  if (idx >= 0) problems[idx] = rec; else problems.push(rec);

  toast(form.id ? '改好了' : '存好了，明天提醒复习');

  if (form.previewUrl) { URL.revokeObjectURL(form.previewUrl); form.previewUrl = null; }
  renderHome();
  renderLibrary();
  history.back();
}

async function deleteProblem() {
  if (!form.id) return;
  if (!confirm('确定删掉这道题吗？删了就找不回来了。')) return;
  await DB.delProblem(form.id);
  const u = urlCache.get(form.id);
  if (u) { URL.revokeObjectURL(u); urlCache.delete(form.id); }
  problems = problems.filter(p => p.id !== form.id);
  toast('已删除');
  if (form.previewUrl) { URL.revokeObjectURL(form.previewUrl); form.previewUrl = null; }
  renderHome();
  renderLibrary();
  history.back();
}

/* ---------------------------- 数据备份 ---------------------------- */
function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}

function dataURLToBlob(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:([^;,]*)?(;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!m) return null;
  const mime = m[1] || 'application/octet-stream';
  const body = m[3] || '';
  const bin = m[2] ? atob(body) : decodeURIComponent(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function exportBackup() {
  const btn = $('#exportBtn');
  if (!btn || btn.disabled) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在打包…';
  try {
    const all = await DB.allProblems();
    const items = [];
    for (const p of all) {
      const copy = Object.assign({}, p);
      copy.image = p.image ? await blobToDataURL(p.image) : null;
      items.push(copy);
    }
    const payload = {
      format: 'xiaoxingxing-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      problems: items,
      settings: { stars, rewardsClaimed, rewardName, starLog },
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `小星星错题本-备份-${toDateStr()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`已导出 ${all.length} 道题`);
  } catch (e) {
    console.error(e);
    toast('导出失败，请重试');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (e) {
    toast('这个文件不是有效的备份');
    return;
  }
  if (!data || !Array.isArray(data.problems)) {
    toast('备份文件格式不对');
    return;
  }
  const total = data.problems.length;
  if (!total) { toast('备份里没有错题'); return; }
  if (!confirm(`备份里有 ${total} 道题。导入后会和现有数据合并，同一道题会覆盖。继续吗？`)) return;

  const btn = $('#importBtn');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在导入…'; }

  let ok = 0;
  let skipped = 0;
  try {
    for (const raw of data.problems) {
      if (!raw || !raw.id) { skipped++; continue; }
      const rec = Object.assign({}, raw);
      const img = dataURLToBlob(raw.image);
      if (!img) { skipped++; continue; }
      rec.image = img;
      await DB.putProblem(rec);
      const i = problems.findIndex(p => p.id === rec.id);
      if (i >= 0) problems[i] = rec; else problems.push(rec);
      ok++;
    }

    const s = data.settings || {};
    if (Number.isFinite(s.stars)) stars = Math.max(stars, s.stars);
    if (Number.isFinite(s.rewardsClaimed)) rewardsClaimed = Math.max(rewardsClaimed, s.rewardsClaimed);
    if (!rewardName && typeof s.rewardName === 'string') rewardName = s.rewardName;
    if (Array.isArray(s.starLog)) {
      const seen = new Set(starLog.map(l => l && l.at));
      for (const l of s.starLog) {
        if (l && Number.isFinite(l.at) && !seen.has(l.at)) {
          starLog.push(l);
          seen.add(l.at);
        }
      }
      starLog.sort((a, b) => a.at - b.at);
    }
    await DB.kvSet('stars', stars);
    await DB.kvSet('rewardsClaimed', rewardsClaimed);
    await DB.kvSet('rewardName', rewardName);
    await DB.kvSet('starLog', starLog);

    urlCache.forEach(u => URL.revokeObjectURL(u));
    urlCache.clear();
    renderHome();
    renderLibrary();
    renderStarsPage();
    toast(skipped ? `导入 ${ok} 道，跳过 ${skipped} 道无效数据` : `导入完成，共 ${ok} 道题`);
  } catch (e) {
    console.error(e);
    toast('导入中断，已导入的部分会保留');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

/* ---------------------------- 启动 ---------------------------- */
async function init() {
  try {
    history.replaceState({ v: 'home' }, '');
  } catch (e) {}

  try {
    problems = await DB.allProblems();
    stars = await DB.kvGet('stars', 0);
    rewardsClaimed = await DB.kvGet('rewardsClaimed', 0);
    rewardName = await DB.kvGet('rewardName', '');
    starLog = await DB.kvGet('starLog', []);
  } catch (e) {
    console.error(e);
    toast('存储初始化失败，检查是否用了无痕模式');
  }

  bindEvents();
  renderHome();
  renderLibrary();
  renderStarsPage();
  show('home', false);
}

init();
