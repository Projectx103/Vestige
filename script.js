/**
 * Vestige Admin — application script (ES module)
 * ------------------------------------------------------------------
 * Loaded by /admin/index.html. Firebase web config comes from
 * /firebase-config.js (window.VESTIGE_FIREBASE_CONFIG).
 *
 * Sections (search for the banner comments to jump around):
 *   Firebase + Cloudinary setup · Sizing charts · Admin access & Admin Lock
 *   Batches · Batch Search · Batch items · Batch Settings · Shipments
 *   Overview · Status changes · Category codes & SKUs · Inventory (folder /
 *   attribute views) · Import · Scan photo (Gemini) · Category detail
 *
 * Read-saving: Firestore reads go through cached() (5 min, cleared by every
 * write); the shop/home pages use their own local cache.
 */
  import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
  import {
    getAuth, onAuthStateChanged, signOut
  } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
  import {
    getFirestore, doc, setDoc as _setDoc, getDoc, collection, addDoc as _addDoc, updateDoc as _updateDoc, deleteDoc as _deleteDoc, getDocs, query, where, documentId, getCountFromServer, runTransaction as _runTransaction, deleteField
  } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

  // ---- Read saver: Firestore's free plan allows ~50,000 reads a day, so lists are kept for a few minutes and only
  // re-read after something was saved (or the page is reloaded).
  let WRITE_VER = 0;
  const bump = () => { WRITE_VER++; };
  const setDoc = async (...a) => { try{ return await _setDoc(...a); } finally { bump(); } };
  const addDoc = async (...a) => { try{ return await _addDoc(...a); } finally { bump(); } };
  const updateDoc = async (...a) => { try{ return await _updateDoc(...a); } finally { bump(); } };
  const deleteDoc = async (...a) => { try{ return await _deleteDoc(...a); } finally { bump(); } };
  const runTransaction = async (...a) => { try{ return await _runTransaction(...a); } finally { bump(); } };
  const _cache = {}, CACHE_MS = 5 * 60 * 1000;
  function cached(key, loader, force){
    const c = _cache[key];
    if (!force && c && c.ver === WRITE_VER && Date.now() - c.at < CACHE_MS) return c.promise;
    const entry = { ver: WRITE_VER, at: Date.now() };
    entry.promise = Promise.resolve().then(loader).catch(err => { if (_cache[key] === entry) delete _cache[key]; throw err; });
    _cache[key] = entry;
    return entry.promise;
  }

  const app = initializeApp(window.VESTIGE_FIREBASE_CONFIG);
  const auth = getAuth(app);
  const db = getFirestore(app);
  const batchRef = doc(db, "vestige", "liveBatch");
  const categoriesCol = collection(db, "categories");
  const productsCol = collection(db, "products");
  // Private business data (cost, buyer, sale price, waybill, remarks) lives in an admin-only collection,
  // never in the public `products` documents that the shop can read.
  const privateCol = collection(db, "productPrivate");
  const PRIVATE_FIELDS = ['investmentPrice', 'soldTo', 'priceSold', 'waybill', 'remarks', 'statusHistory', 'claimedAt', 'claimedBatch'];
  // Only two statuses exist now. Anything else (the old "1 Left") counts as Available.
  const normStatus = (st) => st === 'Claimed' ? 'Claimed' : 'Available';
  // Condition choices (best → worst). Add or rename here and the dropdown updates everywhere.
const CONDITIONS = ['Brand New', 'Like New', 'Excellent', 'Good'];
  
  function splitPrivate(obj){
    const pub = {}, priv = {};
    for (const k of Object.keys(obj)) (PRIVATE_FIELDS.includes(k) ? priv : pub)[k] = obj[k];
    return { pub, priv };
  }
  const hasPrivateData = (o) => PRIVATE_FIELDS.some(k => o[k] !== undefined && o[k] !== null && o[k] !== '');
  const dropPrivateFields = () => Object.fromEntries(PRIVATE_FIELDS.map(k => [k, deleteField()]));
  // Products + their private copies, read together and shared by every screen (one read set, not one per screen).
  function readCatalog(force){
    return cached('catalog', async () => {
      const [snap, priv] = await Promise.all([getDocs(productsCol), getDocs(privateCol)]);
      const privMap = {}; priv.docs.forEach(d => { privMap[d.id] = d.data(); });
      return { docs: snap.docs, privMap };
    }, force);
  }
  const readShips = (force) => cached('ships', () => Promise.all([getDocs(shipCol), getDocs(shipPrivCol)]), force);
  async function fetchPrivateMap(){ return (await readCatalog()).privMap; }
  // Merges the admin-only data onto the public product. (Un-migrated products still carry the values publicly; the private copy wins.)
  const withPrivate = (d, privMap) => normalizeProduct(d.id, { ...d.data(), ...(privMap[d.id] || {}) });

  const CLOUDINARY_CLOUD_NAME = "dxv11m11i";
  const CLOUDINARY_UPLOAD_PRESET = "vestige_signed";
  const CLOUDINARY_UPLOAD_URL = `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`;

  async function uploadToCloudinary(file){
    const formData = new FormData();
    formData.append('file', file);
    formData.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
    const res = await fetch(CLOUDINARY_UPLOAD_URL, { method: 'POST', body: formData });
    if (!res.ok) throw new Error('Cloudinary upload failed');
    const data = await res.json();
    return data.secure_url;
  }

  const CLOUDINARY_VIDEO_UPLOAD_URL = `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/video/upload`;
  const MAX_PRODUCT_IMAGES = 5;
  const MAX_VIDEO_SIZE_MB = 50;

  async function uploadVideoToCloudinary(file){
    if (file.size > MAX_VIDEO_SIZE_MB * 1024 * 1024){
      throw new Error(`Video is too large — keep it under ${MAX_VIDEO_SIZE_MB}MB.`);
    }
    const formData = new FormData();
    formData.append('file', file);
    formData.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
    const res = await fetch(CLOUDINARY_VIDEO_UPLOAD_URL, { method: 'POST', body: formData });
    if (!res.ok) throw new Error('Cloudinary video upload failed');
    const data = await res.json();
    return data.secure_url;
  }

  // Escapes text placed inside HTML attributes so quotes in remarks/names don't break the form.
  function esc(v){
    return String(v ?? '')
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ---------------------------------------------------------------------
  //  Sizing — every category has a SIZING TYPE that decides which measurements are taken
  //  and which size chart is used.  (Measurements are stored in the product's `length` and
  //  `width` slots; the label shown depends on the category's sizing type.)
  //    tops    Length × Width (pit to pit)   → Tops chart      e.g. jackets, hoodies, shirts
  //    bottoms Waist (around) + Length       → Bottoms chart   e.g. shorts, pants, jeans
  //    caps    Head circumference            → Caps chart      e.g. caps, hats, beanies
  //    manual  you type the size             → no chart        e.g. shoes, bags, accessories
  // ---------------------------------------------------------------------
  const SIZE_PROFILES = {
    tops: { key: 'tops', name: 'Tops & Jackets', short: 'Tops', auto: true,
      desc: 'Jackets, hoodies, shirts, windbreakers. Measure Length and Width (pit to pit) in inches — the size comes from the Tops chart.',
      measures: [{ slot: 'length', label: 'Length (in)', ph: '26' }, { slot: 'width', label: 'Width (in)', ph: '19' }], empty: 'Enter length & width' },
    bottoms: { key: 'bottoms', name: 'Shorts & Pants', short: 'Bottoms', auto: true,
      desc: 'Shorts, pants, jeans, joggers. Measure the Waist (all the way around) and the Length in inches — the size comes from the Bottoms chart (waist).',
      measures: [{ slot: 'width', label: 'Waist (in)', ph: '32' }, { slot: 'length', label: 'Length (in)', ph: '30' }], empty: 'Enter waist' },
    caps: { key: 'caps', name: 'Caps & Hats', short: 'Caps', auto: true,
      desc: 'Caps, hats, beanies. Measure the head circumference (inside band) in inches — the size comes from the Caps chart.',
      measures: [{ slot: 'width', label: 'Head circumference (in)', ph: '22.5' }], empty: 'Enter head circumference' },
    manual: { key: 'manual', name: 'Other (type the size)', short: 'Manual', auto: false,
      desc: 'Shoes, bags, accessories — anything that isn\'t sized by measurement. You type the size yourself (One Size, 42, US 9…).',
      measures: [{ slot: 'length', label: 'Length (in)', ph: '' }, { slot: 'width', label: 'Width (in)', ph: '' }], empty: '' }
  };
  const DEFAULT_SIZE_CHARTS = {
    // tops/asia: each row = the typical width / length (inches) of that size; items take the NEAREST row. bottoms/caps: largest measurement for that size.
    tops: [
      { w: 18, l: 25, size: 'XS' }, { w: 19, l: 26, size: 'S' }, { w: 20, l: 27, size: 'M' }, { w: 21, l: 28, size: 'L' },
      { w: 22, l: 29, size: 'L-XL' }, { w: 23, l: 30, size: 'XL' }, { w: 24, l: 31, size: 'XL-2XL' }, { w: 25, l: 32, size: '2XL' }
    ],
    // Asia tag sizes run smaller than US/EU, so the same garment gets a bigger Asia label. Width = pit to pit, flat.
    asia: [
      { w: 19, l: 26, size: 'S' }, { w: 20.5, l: 27.5, size: 'M' }, { w: 21.5, l: 29, size: 'L' }, { w: 22.5, l: 30, size: 'XL' },
      { w: 23.5, l: 31, size: '2XL' }, { w: 24.5, l: 32, size: '3XL' }, { w: 25.5, l: 33, size: '4XL' }, { w: 26.5, l: 34, size: '5XL' }, { w: 28, l: 35.5, size: '6XL' }
    ],
    bottoms: [
      { max: 28, size: 'XS' }, { max: 31, size: 'S' }, { max: 34, size: 'M' }, { max: 37, size: 'L' }, { max: 40, size: 'XL' }, { max: 43, size: '2XL' }
    ],
    caps: [
      { max: 20.5, size: 'XS' }, { max: 21.5, size: 'S' }, { max: 22.5, size: 'M' }, { max: 23.5, size: 'L' }, { max: 24.5, size: 'XL' }
    ]
  };
  const cloneJson = (o) => JSON.parse(JSON.stringify(o));
  let SIZE_CHARTS = cloneJson(DEFAULT_SIZE_CHARTS);
  function sanitizeCharts(o){
    const out = cloneJson(DEFAULT_SIZE_CHARTS);
    if (!o || typeof o !== 'object') return out;
    ['tops', 'asia', 'bottoms', 'caps'].forEach(k => {
      const rows = Array.isArray(o[k]) ? o[k].slice(0, 14) : null;
      if (!rows || !rows.length) return;
      const clean = [];
      for (const r of rows){
        const size = String(r && r.size || '').trim().slice(0, 12);
        if (!size) return;
        if (k === 'tops' || k === 'asia'){ const w = Number(r.w), l = Number(r.l); if (!(w > 0 && l > 0)) return; clean.push({ w, l, size }); }
        else { const m = Number(r.max); if (!(m > 0)) return; clean.push({ max: m, size }); }
      }
      out[k] = clean;
    });
    return out;
  }
  function applySizeCharts(c){ SIZE_CHARTS = sanitizeCharts(c); }

  // Auto size. Lengths/widths are in inches. Returns '' when measurements are missing,
  // 'OVER' when they are beyond the chart, and '' for manual categories (the size is typed).
  // Nearest-size match: picks the chart row whose width × length is closest to the item's.
  // Width counts 1.5× (it decides the fit); a tie goes to the bigger size. never 'OVER': the item is sized by its nearest option. A measurement more than
  // OUT_OF_RANGE inches beyond the smallest/largest row on a measurement (it is then ignored).
  const WIDTH_WEIGHT = 1.5, OUT_OF_RANGE = 3, BLEND_MARGIN = 0.8;
  // When the item sits between two neighbouring sizes (its distance to the 2nd-nearest is within BLEND_MARGIN of the
  // nearest), it is labelled with both — e.g. "L-XL" — so buyers know it fits Large up to XL.
  function nearestSize(rows, L, W){
    if (!rows.length) return '';
    const ws = rows.map(r => r.w), ls = rows.map(r => r.l);
    // A measurement far outside the chart (likely a typo or an odd cut) is ignored and the other one decides; if both are, the nearest end of the chart is used.
    const wOut = W > Math.max(...ws) + OUT_OF_RANGE || W < Math.min(...ws) - OUT_OF_RANGE, lOut = L > Math.max(...ls) + OUT_OF_RANGE || L < Math.min(...ls) - OUT_OF_RANGE;
    const useW = !wOut || lOut, useL = !lOut || wOut;
    const d = rows.map((r, i) => ({ i, d: Math.hypot(useW ? (W - r.w) * WIDTH_WEIGHT : 0, useL ? L - r.l : 0) })).sort((a, b) => (a.d - b.d) || (b.i - a.i));
    const first = d[0], second = d[1];
    if (second && Math.abs(first.i - second.i) === 1 && second.d - first.d <= BLEND_MARGIN){
      const lo = rows[Math.min(first.i, second.i)].size, hi = rows[Math.max(first.i, second.i)].size;
      if (!/-/.test(lo) && !/-/.test(hi)) return lo + '-' + hi;
    }
    return rows[first.i].size;
  }
  function computeSize(length, width, profile = 'tops'){
    const L = parseFloat(length), W = parseFloat(width);
    if (profile === 'manual') return '';
    if (profile === 'bottoms' || profile === 'caps'){
      if (!(W > 0)) return '';
      for (const row of SIZE_CHARTS[profile]) if (W <= row.max + 1e-9) return row.size;
      return SIZE_CHARTS[profile].length ? SIZE_CHARTS[profile][SIZE_CHARTS[profile].length - 1].size : '';
    }
    if (!(L > 0) || !(W > 0)) return '';
    return nearestSize(SIZE_CHARTS.tops, L, W);
  }
  // Asia size: same measurements, read against the Asia chart (tops & jackets only).
  function computeAsiaSize(length, width, profile = 'tops'){
    if (profile !== 'tops') return '';
    const L = parseFloat(length), W = parseFloat(width);
    if (!(L > 0) || !(W > 0)) return '';
    return nearestSize(SIZE_CHARTS.asia || [], L, W);
  }
  const asiaText = (p) => { const a = computeAsiaSize(p.length, p.width, profileOfProduct(p)); return a === 'OVER' ? 'Over chart' : a; };
  const asiaLabel = (l, w, prof) => { const a = computeAsiaSize(l, w, prof); return a === 'OVER' ? 'Over chart' : a || 'Enter length & width'; };
  function sizeDisplay(size, profile = 'tops'){
    if (!size) return { text: (SIZE_PROFILES[profile] || SIZE_PROFILES.tops).empty || '—', empty: true };
    if (size === 'OVER') return { text: 'Over chart', empty: true };
    return { text: size, empty: false };
  }
  function profileKeyOfCat(catOrId){
    const c = typeof catOrId === 'string' ? categories.find(x => x.id === catOrId) : catOrId;
    return c && SIZE_PROFILES[c.sizeProfile] ? c.sizeProfile : 'tops';
  }
  const profileOfProduct = (p) => profileKeyOfCat(p.categoryId);
  const curProfileKey = () => profileKeyOfCat(typeof currentCategory === 'function' ? currentCategory() : null);
  function suggestProfile(name){
    const n = String(name || '').toLowerCase();
    if (/short|pant|jean|trouser|jogger|cargo|denim|skirt|legging|chino|slack/.test(n)) return 'bottoms';
    if (/\bcaps?\b|hats?\b|beanie|bucket|snapback|visor|bonnet|beret|headwear/.test(n)) return 'caps';
    if (/shoe|sneaker|boot|sandal|bag|belt|wallet|watch|sock|glove|scarf|accessor|sunglass|jewel|necklace|ring/.test(n)) return 'manual';
    return 'tops';
  }
  // "Waist 32 × Length 30 in"
  function measureText(p){
    const prof = SIZE_PROFILES[profileOfProduct(p)];
    const parts = prof.measures.map(m => {
      const v = p[m.slot];
      return (v === '' || v === null || v === undefined || isNaN(Number(v))) ? null : `${m.label.replace(/ \(in\)$/, '')} ${Number(v)}`;
    }).filter(Boolean);
    return parts.length ? parts.join(' × ') + ' in' : '';
  }

  // =====================================================================
  //  Admin access: Google sign-in (/auth) → admin check → separate Admin Lock password
  //  • not signed in       → /auth (then back here)
  //  • signed in, not admin → home page, immediately
  //  • admin               → set up Admin Lock (first time) or unlock with email + password
  //  Password and security answers are stored only as salted PBKDF2-SHA256 hashes in adminLocks/{uid}.
  // =====================================================================
  const loginGate = document.getElementById('loginGate');
  const adminApp = document.getElementById('adminApp');
  const gateBox = document.getElementById('gateBox');

  const LOCK_ITER = 310000, MAX_ATTEMPTS = 3, IDLE_MS = 30 * 60 * 1000, HISTORY_KEEP = 5;
  const UNLOCK_KEY = 'vestigeAdminUnlock';
  const lockRef = (uid) => doc(db, 'adminLocks', uid);
  const COMMON_QUESTIONS = [
    "What was the name of your first pet?", "What is your mother's maiden name?", "In what city were you born?",
    "What was the name of your elementary school?", "What was your childhood nickname?", "What street did you grow up on?",
    "What was the make and model of your first car?", "What is the name of your favorite teacher?",
    "What was the first concert you attended?", "What was the name of your best friend in childhood?",
    "What is your favorite movie?", "What was your first job?"
  ];
  const PW_RULES = [
    ['At least 10 characters', p => p.length >= 10], ['An uppercase letter (A–Z)', p => /[A-Z]/.test(p)],
    ['A lowercase letter (a–z)', p => /[a-z]/.test(p)], ['A number (0–9)', p => /\d/.test(p)],
    ['A special character (! @ # $ % …)', p => /[^A-Za-z0-9\s]/.test(p)]
  ];
  const pwOk = (p) => PW_RULES.every(([, f]) => f(p));

  // --- hashing (WebCrypto PBKDF2) ---
  const toHex = (buf) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  const randHex = (n = 16) => toHex(crypto.getRandomValues(new Uint8Array(n)));
  async function pbkdf2(secret, salt, iter){
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
    return toHex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: iter }, key, 256));
  }
  async function makeHash(secret){ const salt = randHex(); return { salt, iter: LOCK_ITER, hash: await pbkdf2(secret, salt, LOCK_ITER) }; }
  function safeEq(a, b){ if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
  async function hashMatches(secret, rec){ return !!rec && safeEq(await pbkdf2(secret, rec.salt, rec.iter || LOCK_ITER), rec.hash); }
  const normAnswer = (a) => String(a || '').trim().toLowerCase().replace(/\s+/g, ' ');

  const G = { user: null, lock: null, started: false, signingOut: false, busy: false, st: null, forgotOk: false, timers: false };
  const isMe = (email) => String(email || '').trim().toLowerCase() === String(G.user && G.user.email || '').trim().toLowerCase();

  function gateShow(html){
    loginGate.style.display = 'flex'; adminApp.style.display = 'none';
    gateBox.innerHTML = '<h1>Vestige Admin</h1>' + html;
    const f = gateBox.querySelector('input, select'); if (f) f.focus();
  }
  const gErr = (m) => { const e = document.getElementById('gErr'); if (e){ e.textContent = m; e.style.display = m ? 'block' : 'none'; } };
  const pwField = (id, label, ac) => `<label for="${id}">${label}</label><div class="pw-wrap"><input id="${id}" type="password" autocomplete="${ac}" maxlength="128"><button type="button" class="pw-eye" data-act="eye" data-for="${id}" aria-label="Show or hide ${label}">Show</button></div>`;
  const checksHtml = (p) => PW_RULES.map(([t, f]) => `<li class="${f(p) ? 'ok' : ''}">${t}</li>`).join('');
  const backLink = '<a href="/">← Back to Vestige</a>';

  // --- screens ---
  const screenLoading = () => gateShow('<p class="gate-lead">Checking your session…</p>');
  function screenError(msg){
    gateShow(`<p class="login-err" style="display:block;">${esc(msg)}</p><button type="button" class="gate-btn gold" data-act="retry">Try again</button><div class="gate-links">${backLink}</div>`);
  }
  function screenDenied(user){
    gateShow(`<div class="gate-danger"><strong>This account is not an admin.</strong><br>You are signed in as <b>${esc(user.email || 'unknown')}</b>, but this account is not on the admin list.</div>
      <p style="font-size:.78rem;margin:12px 0 4px;color:rgba(20,32,28,.7);">Admin ID of this sign-in (the Firestore <b>admins</b> document must use exactly this ID):</p>
      <p style="font-family:'Space Mono',monospace;font-size:.74rem;word-break:break-all;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin:0 0 12px;user-select:all;">${esc(user.uid)}</p>
      <div class="gate-links">${backLink}<button type="button" data-act="signout">Sign out</button></div>`);
  }
  function screenLocked(){
    gateShow(`<div class="gate-danger"><strong>Admin access locked.</strong><br>Incorrect password was entered for 3 attempts. Please contact your system admin to fix this concern.</div>
      <div class="gate-links">${backLink}<button type="button" data-act="signout">Sign out</button></div>`);
  }
  function screenSetup1(){
    const st = G.st;
    gateShow(`<span class="gate-step">Step 1 of 3 · Password</span><h2>Secure your admin account</h2>
      <p class="gate-lead">Create your Admin Lock password. You'll enter it every time you open the admin page — it's separate from your Google sign-in.</p>
      <form data-form="setup1" novalidate>
        ${pwField('pw', 'Admin password', 'new-password')}<ul class="pw-checks" id="pwChecks">${checksHtml(st.pw)}</ul>
        ${pwField('pw2', 'Confirm password', 'new-password')}<p class="gate-lead" id="pwMatch" style="margin:-4px 0 8px;font-size:.8rem;"></p>
        <p class="login-err" id="gErr" role="alert"></p>
        <button class="gate-btn gold" id="gNext" type="submit" disabled>Continue</button>
      </form><div class="gate-links">${backLink}</div>`);
    document.getElementById('pw').value = st.pw; document.getElementById('pw2').value = st.pw2; refreshSetup1();
  }
  function refreshSetup1(){
    const st = G.st; document.getElementById('pwChecks').innerHTML = checksHtml(st.pw);
    const m = document.getElementById('pwMatch'); m.textContent = st.pw2 ? (st.pw === st.pw2 ? '✓ Passwords match' : 'Passwords do not match yet') : ''; m.style.color = st.pw === st.pw2 ? '#8fd6ae' : '#f2a58c';
    document.getElementById('gNext').disabled = !(pwOk(st.pw) && st.pw === st.pw2);
  }
  function screenSetup2(){
    const qs = G.st.qs, taken = (i) => qs.filter((q, j) => j !== i && q.sel && q.sel !== '__custom').map(q => q.sel);
    const block = (q, i) => `<div class="q-block"><span class="qn">Question ${i + 1}</span>
      <select id="qsel${i}" aria-label="Security question ${i + 1}"><option value="">Choose a question…</option>
        ${COMMON_QUESTIONS.filter(x => !taken(i).includes(x)).map(x => `<option value="${esc(x)}" ${q.sel === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}
        <option value="__custom" ${q.sel === '__custom' ? 'selected' : ''}>✎ Write my own question…</option></select>
      ${q.sel === '__custom' ? `<input id="qcus${i}" type="text" maxlength="120" placeholder="Type your own question" value="${esc(q.custom)}" autocomplete="off">` : ''}
      <input id="qans${i}" type="text" maxlength="80" placeholder="Your answer" value="${esc(q.ans)}" autocomplete="off"></div>`;
    gateShow(`<span class="gate-step">Step 2 of 3 · Security questions</span><h2>Choose 3 security questions</h2>
      <p class="gate-lead">They're used to verify you if you ever forget your password. Pick a common question or write your own. Answers aren't case-sensitive.</p>
      <form data-form="setup2" novalidate>${qs.map(block).join('')}<p class="login-err" id="gErr" role="alert"></p>
        <button class="gate-btn gold" type="submit">Continue</button><button class="gate-btn ghost" type="button" data-act="setup-back1">Back</button></form>`);
  }
  const qText = (q) => q.sel === '__custom' ? q.custom.trim() : q.sel;
  function screenSetup3(){
    const st = G.st;
    gateShow(`<span class="gate-step">Step 3 of 3 · Confirm</span><h2>Review and save</h2>
      <p class="gate-lead">Check your details. After saving you'll be asked to sign in with the email and password you just created.</p>
      <div class="gate-note"><strong>Admin email</strong><br>${esc(G.user.email || '')}<br><br><strong>Password</strong><br>••••••••••<br><br><strong>Security questions</strong><br>${st.qs.map((q, i) => `${i + 1}. ${esc(qText(q))}`).join('<br>')}</div>
      <p class="login-err" id="gErr" role="alert"></p>
      <button class="gate-btn gold" type="button" data-act="setup-save" id="gSave">Save &amp; secure my account</button><button class="gate-btn ghost" type="button" data-act="setup-back2">Back</button>`);
  }
  function screenUnlock(notice){
    gateShow(`<h2>Admin lock</h2><p class="gate-lead">Enter your admin email address and Admin Lock password to continue.</p>
      ${notice ? `<div class="gate-note">${esc(notice)}</div>` : ''}
      <form data-form="unlock" novalidate><label for="uEmail">Email address</label><input id="uEmail" type="email" autocomplete="username" maxlength="120">
        ${pwField('uPw', 'Password', 'current-password')}<p class="login-err" id="gErr" role="alert"></p>
        <button class="gate-btn gold" type="submit" id="gGo">Unlock</button></form>
      <div class="gate-links"><button type="button" data-act="forgot">Forgot password?</button>${backLink}</div>`);
  }
  function screenForgot1(){
    gateShow(`<h2>Reset your password</h2><p class="gate-lead">First confirm it's you: enter your admin email address and the last password you remember.</p>
      <form data-form="forgot1" novalidate><label for="fEmail">Admin email address</label><input id="fEmail" type="email" autocomplete="off" maxlength="120">
        ${pwField('fPw', 'Last remembered password', 'off')}<p class="login-err" id="gErr" role="alert"></p>
        <button class="gate-btn gold" type="submit">Continue</button><button class="gate-btn ghost" type="button" data-act="cancel-forgot">Cancel</button></form>`);
  }
  function screenForgot2(){
    const qs = G.lock.questions || [];
    gateShow(`<h2>Answer your security questions</h2><p class="gate-lead">Answer the questions you set up. At least 2 of 3 must be correct to reset your password.</p>
      <form data-form="forgot2" novalidate>${qs.map((q, i) => `<div class="q-block"><span class="qn">Question ${i + 1}</span><p style="margin:0 0 8px;font-size:.9rem;">${esc(q.q)}</p><input id="fans${i}" type="text" maxlength="80" placeholder="Your answer" autocomplete="off"></div>`).join('')}
        <p class="login-err" id="gErr" role="alert"></p><button class="gate-btn gold" type="submit">Verify answers</button><button class="gate-btn ghost" type="button" data-act="cancel-forgot">Cancel</button></form>`);
  }
  function screenForgot3(){
    G.st = { pw: '', pw2: '' };
    gateShow(`<h2>Create a new password</h2><p class="gate-lead">Identity verified. Choose a new Admin Lock password.</p>
      <form data-form="forgot3" novalidate>${pwField('pw', 'New password', 'new-password')}<ul class="pw-checks" id="pwChecks">${checksHtml('')}</ul>
        ${pwField('pw2', 'Confirm new password', 'new-password')}<p class="gate-lead" id="pwMatch" style="margin:-4px 0 8px;font-size:.8rem;"></p>
        <p class="login-err" id="gErr" role="alert"></p><button class="gate-btn gold" id="gNext" type="submit" disabled>Save new password</button></form>`);
  }

  // --- data helpers ---
  async function loadLock(){ const s = await getDoc(lockRef(G.user.uid)); return s.exists() ? s.data() : null; }
  async function registerFailure(){
    let out;
    await runTransaction(db, async (tx) => {
      const d = (await tx.get(lockRef(G.user.uid))).data() || {};
      const failed = (d.failedAttempts || 0) + 1, locked = d.locked === true || failed >= MAX_ATTEMPTS;
      tx.update(lockRef(G.user.uid), { failedAttempts: failed, locked, ...(locked && !d.locked ? { lockedAt: new Date().toISOString() } : {}) });
      out = { failed, locked, remaining: Math.max(0, MAX_ATTEMPTS - failed) };
    });
    return out;
  }
  const attemptsMsg = (r) => `${r.remaining} attempt${r.remaining === 1 ? '' : 's'} remaining before this account is locked.`;

  // --- unlock session (this tab only, 30 minutes idle) ---
  const readUnlock = () => { try{ const v = JSON.parse(sessionStorage.getItem(UNLOCK_KEY) || 'null'); return v && v.uid === G.user.uid && v.until > Date.now(); } catch(e){ return false; } };
  const touchUnlock = () => { try{ sessionStorage.setItem(UNLOCK_KEY, JSON.stringify({ uid: G.user.uid, until: Date.now() + IDLE_MS })); } catch(e){} };
  const clearUnlock = () => { try{ sessionStorage.removeItem(UNLOCK_KEY); } catch(e){} };
  async function lockNow(notice){
    clearUnlock();
    try{ G.lock = await loadLock(); } catch(e){}
    if (G.lock && G.lock.locked === true) return screenLocked();
    screenUnlock(notice || 'The admin page was locked.');
  }
  function enterAdmin(){
    touchUnlock();
    loginGate.style.display = 'none'; adminApp.style.display = 'block';
    if (!G.timers){
      G.timers = true;
      let last = 0;
      ['pointerdown', 'keydown', 'scroll'].forEach(ev => window.addEventListener(ev, () => { if (G.user && adminApp.style.display === 'block' && Date.now() - last > 10000){ last = Date.now(); touchUnlock(); } }, { passive: true }));
      setInterval(() => { if (G.user && adminApp.style.display === 'block' && !readUnlock()) lockNow('Locked after 30 minutes without activity.'); }, 15000);
    }
    if (G.started) return;
    G.started = true;
    const email = G.user.email || 'Admin';
    document.getElementById('avatarCircle').textContent = email.charAt(0).toUpperCase();
    document.getElementById('profileName').textContent = email;
    document.getElementById('popEmail').textContent = email;
    initBatches();
    refreshCategoriesView();
    refreshOverview();
  }

  // --- flows ---
  async function boot(user){
    G.user = user; screenLoading();
    let isAdmin = false;
    try{ isAdmin = (await getDoc(doc(db, 'admins', user.uid))).exists(); }
    catch(err){ console.error('Admin check failed:', err); return screenError("We couldn't verify your access. Check your connection and try again."); }
    if (!isAdmin) return screenDenied(user);      // regular users never see the admin page (only this notice)
    try{ G.lock = await loadLock(); }
    catch(err){ console.error(err); return screenError("We couldn't load your admin security settings. Check your connection and try again."); }
    if (!G.lock){ G.st = { pw: '', pw2: '', qs: [{ sel: '', custom: '', ans: '' }, { sel: '', custom: '', ans: '' }, { sel: '', custom: '', ans: '' }] }; return screenSetup1(); }
    if (G.lock.locked === true) return screenLocked();
    if (readUnlock()) return enterAdmin();
    screenUnlock('');
  }
  async function afterFailure(prefix){
    const r = await registerFailure();
    if (r.locked) return screenLocked();
    gErr(`${prefix} ${attemptsMsg(r)}`);
  }
  const forms = {
    setup1(){ if (pwOk(G.st.pw) && G.st.pw === G.st.pw2) screenSetup2(); },
    setup2(){
      const qs = G.st.qs, seen = new Set();
      for (let i = 0; i < qs.length; i++){
        const t = qText(qs[i]);
        if (!qs[i].sel) return gErr(`Choose a question for #${i + 1}.`);
        if (qs[i].sel === '__custom' && t.length < 10) return gErr(`Your own question #${i + 1} needs at least 10 characters.`);
        if (seen.has(t.toLowerCase())) return gErr('Each question must be different.');
        seen.add(t.toLowerCase());
        if (normAnswer(qs[i].ans).length < 3) return gErr(`Answer #${i + 1} needs at least 3 characters.`);
      }
      screenSetup3();
    },
    async unlock(){
      if (G.busy) return; const email = document.getElementById('uEmail').value, pw = document.getElementById('uPw').value;
      if (!email.trim() || !pw) return gErr('Enter your email address and password.');
      G.busy = true; const btn = document.getElementById('gGo'); btn.disabled = true; btn.textContent = 'Checking…';
      try{
        G.lock = await loadLock();
        if (!G.lock) return boot(G.user);
        if (G.lock.locked === true) return screenLocked();
        const pwGood = await hashMatches(pw, { hash: G.lock.pwHash, salt: G.lock.pwSalt, iter: G.lock.pwIter });
        if (pwGood && isMe(email) && isMe(G.lock.email)){
          await updateDoc(lockRef(G.user.uid), { failedAttempts: 0, lastUnlockAt: new Date().toISOString() });
          return enterAdmin();
        }
        await afterFailure('Incorrect email or password.');
      } catch(err){ console.error(err); gErr('Something went wrong. Check your connection and try again.'); }
      finally { G.busy = false; const b = document.getElementById('gGo'); if (b){ b.disabled = false; b.textContent = 'Unlock'; } }
    },
    async forgot1(){
      if (G.busy) return; const email = document.getElementById('fEmail').value, pw = document.getElementById('fPw').value;
      if (!email.trim() || !pw) return gErr('Enter your email address and the last password you remember.');
      G.busy = true;
      try{
        G.lock = await loadLock(); if (G.lock.locked === true) return screenLocked();
        const recs = [{ hash: G.lock.pwHash, salt: G.lock.pwSalt, iter: G.lock.pwIter }, ...(G.lock.history || [])];
        let good = false; for (const r of recs){ if (await hashMatches(pw, r)) good = true; }
        if (good && isMe(email) && isMe(G.lock.email)) return screenForgot2();
        await afterFailure("That email and password don't match our records.");
      } catch(err){ console.error(err); gErr('Something went wrong. Check your connection and try again.'); }
      finally { G.busy = false; }
    },
    async forgot2(){
      if (G.busy) return; G.busy = true;
      try{
        const qs = G.lock.questions || []; let correct = 0;
        for (let i = 0; i < qs.length; i++){ const v = normAnswer(document.getElementById('fans' + i).value); if (v && await hashMatches(v, qs[i])) correct++; }
        if (correct >= 2){ G.forgotOk = true; return screenForgot3(); }
        const r = await registerFailure();
        if (r.locked) return screenLocked();
        screenUnlock(`We couldn't verify your identity, so the password was not reset. ${attemptsMsg(r)}`);
      } catch(err){ console.error(err); gErr('Something went wrong. Check your connection and try again.'); }
      finally { G.busy = false; }
    },
    async forgot3(){
      if (G.busy || !G.forgotOk || !(pwOk(G.st.pw) && G.st.pw === G.st.pw2)) return; G.busy = true;
      try{
        if (await hashMatches(G.st.pw, { hash: G.lock.pwHash, salt: G.lock.pwSalt, iter: G.lock.pwIter })) return gErr('Choose a password you have not used before.');
        const h = await makeHash(G.st.pw), old = { hash: G.lock.pwHash, salt: G.lock.pwSalt, iter: G.lock.pwIter };
        await updateDoc(lockRef(G.user.uid), { pwHash: h.hash, pwSalt: h.salt, pwIter: h.iter, history: [old, ...(G.lock.history || [])].slice(0, HISTORY_KEEP),
          failedAttempts: 0, locked: false, updatedAt: new Date().toISOString() });
        G.forgotOk = false; G.st = null;
        G.lock = await loadLock();
        screenUnlock('Password updated. Sign in with your email and your new password.');
      } catch(err){ console.error(err); gErr('Could not save the new password. Try again.'); }
      finally { G.busy = false; }
    }
  };
  gateBox.addEventListener('submit', (e) => { const f = e.target.closest('[data-form]'); if (f){ e.preventDefault(); forms[f.dataset.form](); } });
  gateBox.addEventListener('input', (e) => {
    const id = e.target.id, st = G.st;
    if (id === 'pw' || id === 'pw2'){ st[id] = e.target.value; refreshSetup1(); return; }
    const m = /^q(cus|ans)(\d)$/.exec(id); if (m && st && st.qs) st.qs[+m[2]][m[1] === 'cus' ? 'custom' : 'ans'] = e.target.value;
  });
  gateBox.addEventListener('change', (e) => {
    const m = /^qsel(\d)$/.exec(e.target.id); if (m){ G.st.qs[+m[1]].sel = e.target.value; screenSetup2(); const n = document.getElementById('qsel' + m[1]); if (n) n.focus(); }
  });
  gateBox.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'eye'){ const i = document.getElementById(b.dataset.for); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; b.textContent = show ? 'Hide' : 'Show'; }
    else if (act === 'retry') boot(G.user);
    else if (act === 'forgot') screenForgot1();
    else if (act === 'cancel-forgot'){ G.forgotOk = false; screenUnlock(''); }
    else if (act === 'setup-back1') screenSetup1();
    else if (act === 'setup-back2') screenSetup2();
    else if (act === 'signout') doSignOut();
    else if (act === 'setup-save'){
      if (G.busy) return; G.busy = true; b.disabled = true; b.textContent = 'Saving…';
      try{
        const st = G.st, now = new Date().toISOString(), p = await makeHash(st.pw), questions = [];
        for (const q of st.qs){ const h = await makeHash(normAnswer(q.ans)); questions.push({ q: qText(q), hash: h.hash, salt: h.salt, iter: h.iter }); }
        await setDoc(lockRef(G.user.uid), { email: G.user.email || '', pwHash: p.hash, pwSalt: p.salt, pwIter: p.iter, history: [], questions,
          failedAttempts: 0, locked: false, createdAt: now, updatedAt: now });
        G.lock = await loadLock(); G.st = null;
        screenUnlock('Admin lock is set. Now sign in with the email and password you just created.');
      } catch(err){ console.error(err); b.disabled = false; b.textContent = 'Save & secure my account'; gErr('Could not save. Check your connection and try again.'); }
      finally { G.busy = false; }
    }
  });

  function doSignOut(){ G.signingOut = true; clearUnlock(); signOut(auth).finally(() => location.replace('/')); }
  document.getElementById('signOutBtn').addEventListener('click', doSignOut);
  document.getElementById('lockBtn').addEventListener('click', () => {
    if (!confirmDiscard() || !confirmDiscardBatch() || !confirmDiscardSettings()) return;
    lockNow('Admin page locked.');
  });

  onAuthStateChanged(auth, (user) => {
    if (G.signingOut) return;
    if (!user){ location.replace('/auth?redirect=/admin'); return; }
    boot(user);
  });

  // ---------- modular navigation: top module tabs + contextual sub-tabs ----------
  const MODULE_OF = { overview: 'overview', dashboard: 'batches', batches: 'batches', products: 'products', 'category-detail': 'products', 'product-search': 'products', shipments: 'shipments', settings: 'settings' };
  const subBar = document.getElementById('subBar');

  function switchView(viewName){
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    document.getElementById('view-' + viewName).classList.add('active');
    document.querySelector('.wrap').classList.toggle('wide', viewName === 'category-detail' || viewName === 'product-search');
    const mod = MODULE_OF[viewName] || 'overview';
    document.querySelectorAll('.mod-tab').forEach(t => t.classList.toggle('active', t.dataset.module === mod));
    let any = false;
    document.querySelectorAll('.subgroup').forEach(g => { const on = g.dataset.module === mod; g.classList.toggle('show', on); any = any || on; });
    subBar.classList.toggle('show', any);
    { const ss = document.getElementById('subSearch'); if (ss) ss.hidden = mod !== 'products'; }
    document.documentElement.style.setProperty('--subbar-h', any ? subBar.offsetHeight + 'px' : '0px');
    document.querySelectorAll('.sub-tab[data-view]').forEach(t => t.classList.toggle('active', t.dataset.view === viewName));
    document.getElementById('subAllCats').classList.toggle('active', viewName === 'products');
    if (!/jsdom/i.test(navigator.userAgent)) window.scrollTo({ top: 0 });
  }
  function goView(viewName){
    switchView(viewName);
    if (viewName === 'overview') refreshOverview();
    if (viewName === 'products') refreshCategoriesView();
    if (viewName === 'dashboard') refreshHotFromProducts();
    if (viewName === 'batches') refreshBatchSearch();
    if (viewName === 'settings') refreshSettingsView();
    if (viewName === 'shipments') loadShipments();
  }
  const canLeave = () => confirmDiscard() && confirmDiscardBatch() && confirmDiscardSettings();
  document.querySelectorAll('.nav-item[data-view]').forEach(item => {
    const open = () => { if (canLeave()) goView(item.dataset.view); };
    item.addEventListener('click', open);
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' '){ e.preventDefault(); open(); } });
  });
  const allCatsTab = document.getElementById('subAllCats');
  const openAllCats = () => { if (!canLeave()) return; currentCategoryId = null; selectedId = null; draft = null; dirty = false; goView('products'); renderCategorySidebar(); };
  allCatsTab.addEventListener('click', openAllCats);
  allCatsTab.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' '){ e.preventDefault(); openAllCats(); } });

  // settings sub-tabs show one pane at a time
  function setSettingsPane(name){
    document.querySelectorAll('.sub-tab[data-pane]').forEach(t => t.classList.toggle('active', t.dataset.pane === name));
    document.querySelectorAll('#view-settings [data-pane]').forEach(el => { el.hidden = !el.dataset.pane.split(' ').includes(name); });
  }
  document.querySelectorAll('.sub-tab[data-pane]').forEach(t => {
    t.addEventListener('click', () => setSettingsPane(t.dataset.pane));
    t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' '){ e.preventDefault(); setSettingsPane(t.dataset.pane); } });
  });
  setSettingsPane('defaults');

  // account menu
  const userBtn = document.getElementById('userBtn'), userPop = document.getElementById('userPop');
  const setPop = (open) => { userPop.classList.toggle('open', open); userBtn.setAttribute('aria-expanded', String(open)); };
  userBtn.addEventListener('click', (e) => { e.stopPropagation(); setPop(!userPop.classList.contains('open')); });
  document.addEventListener('click', (e) => { if (!e.target.closest('#userPop')) setPop(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setPop(false); });
  userPop.addEventListener('click', () => setPop(false));

  // =====================================================================
  //  Batches — every drop is its own record with an automatic Control No.
  //
  //  batches/{id}        one document per batch. Holds IDs only (no private data), so it is public-readable.
  //  counters/batches    { next, numbers:{}, names:{} } — the Control No. counter AND the unique
  //                      Batch-Number / Batch-Name index. It is changed in the SAME transaction as the
  //                      batch itself, so a duplicate can never slip through.
  //  vestige/liveBatch   a copy of the CURRENT batch (newest Active) in the old shape, so home.html
  //                      keeps working unchanged.
  //
  //  Status rules
  //    In Process  a new batch that has not been saved yet (never stored)
  //    Active      saved; its Available items show on the shop. Newest Active = "This Week's Batch"
  //    Closed      its items leave the shop and become available for new batches again
  //  An item can sit in only ONE Active batch at a time.
  // =====================================================================
  const DEFAULT_HOT_LIMIT = 3;
  const MAX_HOT_LIMIT = 30;
  const TZ = 'Asia/Manila';
  const batchesCol = collection(db, 'batches');
  const counterRef = doc(db, 'counters', 'batches');
  const STATUS_CLASS = { 'In Process': 'status-upcoming', 'Active': 'status-live', 'Closed': 'status-ended' };

  function blankBatch(){
    return {
      id: null, controlNo: null, status: 'In Process', savedStatus: null,
      batchNumber: '', batchName: '', listingAt: '', biddingStart: '', biddingEnd: '',
      hotLimit: DEFAULT_HOT_LIMIT,
      items: [],          // Hot Items (featured on home.html)
      batchItems: []      // the rest of this batch (shown on the shop's batch page)
    };
  }
  // ---------- settings (stored in counters/settings, admin-only — no extra Firestore rules needed) ----------
  const SETTINGS_DEFAULTS = {
    hotLimit: DEFAULT_HOT_LIMIT, autoNumber: true, numberPad: 3, nameTemplate: '',
    autoDates: false, startOffsetDays: 1, startTime: '12:00', durationHours: 72,
    confirmStatus: true, autoCloseEnded: false, sizeCharts: cloneJson(DEFAULT_SIZE_CHARTS)
  };
  let settings = { ...SETTINGS_DEFAULTS };
  const settingsRef = doc(db, 'counters', 'settings');
  function sanitizeSettings(o){
    const d = SETTINGS_DEFAULTS, n = (v, lo, hi, def) => { v = Math.round(Number(v)); return v >= lo && v <= hi ? v : def; };
    o = o || {};
    return {
      hotLimit: n(o.hotLimit, 1, MAX_HOT_LIMIT, d.hotLimit),
      autoNumber: o.autoNumber !== false, numberPad: n(o.numberPad, 1, 6, d.numberPad),
      nameTemplate: String(o.nameTemplate || '').slice(0, 120),
      autoDates: o.autoDates === true, startOffsetDays: n(o.startOffsetDays, 0, 30, d.startOffsetDays),
      startTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(o.startTime) ? o.startTime : d.startTime,
      durationHours: n(o.durationHours, 1, 720, d.durationHours),
      confirmStatus: o.confirmStatus !== false, autoCloseEnded: o.autoCloseEnded === true,
      sizeCharts: sanitizeCharts(o.sizeCharts)
    };
  }
  async function loadSettings(){
    try{ const s = await getDoc(settingsRef); settings = sanitizeSettings(s.exists() ? s.data() : {}); }
    catch(err){ console.error('Could not load settings:', err); settings = { ...SETTINGS_DEFAULTS, sizeCharts: cloneJson(DEFAULT_SIZE_CHARTS) }; }
    applySizeCharts(settings.sizeCharts);
  }
  function nextBatchNumberStr(cfg = settings){
    let max = 0;
    allBatches.forEach(b => { const t = String(b.batchNumber || '').trim(); if (/^\d+$/.test(t)) max = Math.max(max, Number(t)); });
    return String(max + 1).padStart(cfg.numberPad, '0');
  }
  function templateName(cfg, number){ return cfg.nameTemplate ? cfg.nameTemplate.replace(/\{n\}/gi, number) : ''; }
  // Bidding Start/End (Manila, "YYYY-MM-DDTHH:mm") from the defaults; Start is always in the future.
  function defaultBiddingDates(cfg = settings){
    const o = manilaParts(new Date());
    const base = new Date(Date.UTC(Number(o.year), Number(o.month) - 1, Number(o.day)));
    base.setUTCDate(base.getUTCDate() + cfg.startOffsetDays);
    const pad = (x) => String(x).padStart(2, '0');
    const day = () => `${base.getUTCFullYear()}-${pad(base.getUTCMonth() + 1)}-${pad(base.getUTCDate())}`;
    let start = `${day()}T${cfg.startTime}`;
    if (localToDate(start) <= new Date()){ base.setUTCDate(base.getUTCDate() + 1); start = `${day()}T${cfg.startTime}`; }
    const e = manilaParts(new Date(localToDate(start).getTime() + cfg.durationHours * 3600000));
    return { start, end: `${e.year}-${e.month}-${e.day}T${e.hour}:${e.minute}` };
  }
  function newBatchDraft(){
    const b = blankBatch();
    b.hotLimit = settings.hotLimit;
    if (settings.autoNumber) b.batchNumber = nextBatchNumberStr();
    b.batchName = templateName(settings, b.batchNumber);
    if (settings.autoDates){ const d = defaultBiddingDates(); b.biddingStart = d.start; b.biddingEnd = d.end; }
    return b;
  }

  let state = blankBatch();
  let allBatches = [];          // saved batches, newest Control No. first
  let hotProducts = [];         // fresh copy of every product
  let batchDirty = false;       // unsaved edits on the Dashboard
  let nextControlPreview = 1;   // what the next Control No. will most likely be (shown before saving)
  let batchesBlocked = false;   // true when the Firestore rules for batches are missing
  let saving = false;

  // ---------- small helpers ----------
  function fmtControl(n){ return n == null ? '—' : String(n).padStart(2, '0'); }
  function batchDocId(n){ return 'control-' + String(n).padStart(2, '0'); }
  function manilaParts(d){
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const o = {}; f.formatToParts(d).forEach(p => { o[p.type] = p.value; }); return o;
  }
  function nowLocalInput(){ const o = manilaParts(new Date()); return `${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}`; }
  function nowListingIso(){ return nowLocalInput() + ':00+08:00'; }             // to the minute, Manila time
  function localToDate(v){ return v ? new Date(v + ':00+08:00') : null; }        // datetime-local value -> Date
  function isoToLocal(s){ return String(s || '').slice(0, 16); }
  function fmtManila(iso){                                                      // 13/08/2026 04:58 PM
    const d = new Date(iso);
    if (!iso || isNaN(d)) return '—';
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true });
    const o = {}; f.formatToParts(d).forEach(p => { o[p.type] = p.value; });
    return `${o.day}/${o.month}/${o.year} ${o.hour}:${o.minute} ${String(o.dayPeriod || '').toUpperCase()}`;
  }
  // "004" and "4" are the same batch number; names ignore case and extra spaces.
  function normNumber(s){ const t = String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); return /^\d+$/.test(t) ? String(Number(t)) : t; }
  function normName(s){ return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); }
  function regKey(k){ return 'k' + encodeURIComponent(k); }
  function codeErr(code){ const e = new Error(code); e.batchCode = code; return e; }

  // ---------- products (for hot / batch items) ----------
  function toHotItem(p){
    // the size saved with the product is the source of truth (it was worked out with the right sizing type)
    const s = p.size || computeSize(p.length, p.width, profileOfProduct(p));
    return {
      productId: p.id,
      code: p.sku || '',
      brand: p.brand || p.productName || '',
      item: p.item || (p.brand ? p.productName : '') || '',
      size: (s && s !== 'OVER') ? s : '',
      price: Number(p.price) || 0,
      status: normStatus(p.status),
      claimedAt: p.claimedAt || '',
      claimedBatch: p.claimedBatch || null,
      image: (p.images && p.images[0]) || ''
    };
  }

  // The only shape that ever reaches the public home page.
  function publicHotItem(it){
    return {
      productId: it.productId || '',
      code: it.code || '',
      brand: it.brand || '',
      item: it.item || '',
      size: it.size || '—',
      price: Number(it.price) || 0,
      status: normStatus(it.status),
      image: it.image || ''
    };
  }

  async function fetchAllProducts(force){
    const { docs, privMap } = await readCatalog(force);
    hotProducts = docs.map(d => withPrivate(d, privMap));
    return hotProducts;
  }

  // Re-reads each linked item (hot + batch) from Products. Returns the items whose product no longer exists.
  function refreshHotSnapshots(){
    const gone = [];
    const relink = (it) => {
      if (!it.productId) return it;
      const p = hotProducts.find(x => x.id === it.productId);
      if (!p){ gone.push(it); return { ...it, missing: true }; }
      return toHotItem(p);
    };
    state.items = state.items.map(relink);
    state.batchItems = state.batchItems.map(relink);
    return gone;
  }

  // ---------- batches: load / index ----------
  async function fetchBatches(){
    const snap = await cached('batches', () => getDocs(batchesCol));
    allBatches = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.controlNo || 0) - (a.controlNo || 0));
    return allBatches;
  }
  function itemIdsOf(b){ return [...(b.hotItemIds || []), ...(b.batchItemIds || [])]; }

  // productId -> the OTHER Active batch that already holds it
  function lockedElsewhere(){
    const m = new Map();
    allBatches.forEach(b => {
      if (b.status === 'Active' && b.id !== state.id) itemIdsOf(b).forEach(id => { if (!m.has(id)) m.set(id, b); });
    });
    return m;
  }
  function lockFlag(productId){
    if (state.status === 'Closed') return '';
    const b = lockedElsewhere().get(productId);
    return b ? `<span class="hot-flag bad">In Batch ${esc(b.batchNumber || '—')} · Control No. ${esc(fmtControl(b.controlNo))}</span>` : '';
  }

  async function refreshControlPreview(){
    let next = 1;
    try{ const s = await getDoc(counterRef); if (s.exists()) next = Number(s.data().next) || 1; } catch(e){ /* preview only */ }
    const maxC = allBatches.reduce((m, b) => Math.max(m, b.controlNo || 0), 0);
    nextControlPreview = Math.max(next, maxC + 1);
  }

  // One-time import of the single batch you had before this feature (vestige/liveBatch) as Control No. 01.
  async function migrateLegacyBatch(){
    if (allBatches.length) return null;
    const [cSnap, lSnap] = await Promise.all([getDoc(counterRef), getDoc(batchRef)]);
    if (cSnap.exists() || !lSnap.exists()) return null;
    const old = lSnap.data(), b = old.batch || {};
    const number = String(b.number || '').trim(), name = String(b.name || '').trim();
    if (!number && !name) return null;
    const hotIds = [...new Set((old.hotItems || []).map(i => i.productId).filter(Boolean))];
    const skipped = (old.hotItems || []).filter(i => !i.productId).length;
    const batchIds = [...new Set((old.batchItemIds || []).filter(id => id && !hotIds.includes(id)))];
    const id = batchDocId(1);
    const now = new Date().toISOString();
    const data = {
      controlNo: 1, batchNumber: number, batchName: name, status: 'Active', timezone: TZ,
      listingAt: b.listingDate || nowListingIso(),
      biddingStart: b.biddingStart || '', biddingEnd: b.biddingEnd || '',
      hotItemLimit: Number(b.hotItemLimit) >= 1 ? Math.min(Number(b.hotItemLimit), MAX_HOT_LIMIT) : Math.min(Math.max(hotIds.length, DEFAULT_HOT_LIMIT), MAX_HOT_LIMIT),
      hotItemIds: hotIds, batchItemIds: batchIds, createdAt: now, updatedAt: now
    };
    await runTransaction(db, async (tx) => {
      const c = await tx.get(counterRef);
      if (c.exists()) throw codeErr('already-migrated');
      tx.set(doc(db, 'batches', id), data);
      tx.set(counterRef, {
        next: 2,
        numbers: number ? { [regKey(normNumber(number))]: id } : {},
        names: name ? { [regKey(normName(name))]: id } : {}
      });
    });
    return { skipped };
  }

  function loadBatchIntoState(b){
    const lim = Number(b.hotItemLimit);
    state = {
      id: b.id, controlNo: b.controlNo, status: b.status || 'Active', savedStatus: b.status || 'Active',
      batchNumber: b.batchNumber || '', batchName: b.batchName || '', listingAt: b.listingAt || '',
      biddingStart: isoToLocal(b.biddingStart), biddingEnd: isoToLocal(b.biddingEnd),
      hotLimit: lim >= 1 ? Math.min(lim, MAX_HOT_LIMIT) : DEFAULT_HOT_LIMIT,
      items: (b.hotItemIds || []).map(id => ({ productId: id })),
      batchItems: (b.batchItemIds || []).map(id => ({ productId: id }))
    };
    refreshHotSnapshots();
    batchDirty = false;
    clearFieldErrors();
    setBStep(1);
    renderAll();
  }

  async function initBatches(){
    document.getElementById('rulesBanner').style.display = 'none';
    batchesBlocked = false;
    try{ await fetchAllProducts(); } catch(err){ console.error('Could not load products:', err); }
    try{
      await fetchBatches();
      if (!allBatches.length){
        const r = await migrateLegacyBatch();
        if (r){
          await fetchBatches();
          showToast({ type: 'ok', title: 'Existing Batch Imported', message: `Your current batch was imported as Control No. 01 (Active).${r.skipped ? ` ${r.skipped} hand-typed hot item${r.skipped === 1 ? ' was' : 's were'} left out — re-add ${r.skipped === 1 ? 'it' : 'them'} from Products.` : ''}`, duration: 9000 });
        }
      }
    } catch(err){
      console.error('Could not load batches:', err);
      if (err && err.code === 'permission-denied'){
        batchesBlocked = true;
        document.getElementById('rulesBanner').style.display = 'block';
      } else {
        showToast({ type: 'err', title: 'Could Not Load Batches', message: 'Check your connection, then reload the page.' });
      }
    }
    await loadSettings();
    await refreshControlPreview();
    if (settings.autoCloseEnded && !batchesBlocked) await closeEndedBatches(true);
    if (allBatches.length) loadBatchIntoState(allBatches[0]);
    else { state = newBatchDraft(); batchDirty = false; renderAll(); }
  }

  async function refreshHotFromProducts(){
    try{
      await Promise.all([fetchAllProducts(), fetchBatches()]);
      refreshHotSnapshots();
      renderHotItems();
      renderBatchItems();
    } catch(err){
      console.error('Could not refresh hot items:', err);
    }
  }

  // ---------- Dashboard form ----------
  function markBatchDirty(){
    batchDirty = true;
    const b = document.getElementById('batchDirtyBadge');
    if (b) b.style.display = 'inline-flex';
  }
  function confirmDiscardBatch(){
    if (!batchDirty) return true;
    if (confirm('You have unsaved changes to this batch. Discard them?')){ batchDirty = false; return true; }
    return false;
  }

  function setFieldError(field, msg){
    const p = document.getElementById('err-' + field), inp = document.getElementById(field);
    if (p) p.textContent = msg || '';
    if (inp) inp.classList.toggle('invalid', !!msg);
  }
  function clearFieldError(field){ setFieldError(field, ''); }
  function clearFieldErrors(){ ['batchNumber', 'batchName', 'biddingStart', 'biddingEnd'].forEach(clearFieldError); }

  function updateDateLimits(){
    const listingLocal = state.id ? isoToLocal(state.listingAt) : nowLocalInput();
    const bs = document.getElementById('biddingStart'), be = document.getElementById('biddingEnd');
    bs.min = listingLocal;
    if (state.biddingEnd) bs.max = state.biddingEnd; else bs.removeAttribute('max');
    be.min = state.biddingStart || listingLocal;
  }

  function renderBatchForm(){
    const isNew = !state.id;
    document.getElementById('bhControl').textContent = 'Control ' + (isNew ? fmtControl(nextControlPreview) : fmtControl(state.controlNo));
    document.getElementById('bhName').textContent = state.batchName.trim() ? `${state.batchName.trim()}${state.batchNumber.trim() ? ' · Batch ' + state.batchNumber.trim() : ''}` : (isNew ? 'New batch' : 'Untitled batch');
    document.getElementById('batchNumber').value = state.batchNumber;
    document.getElementById('batchName').value = state.batchName;
    document.getElementById('biddingStart').value = state.biddingStart;
    document.getElementById('biddingEnd').value = state.biddingEnd;
    document.getElementById('hotLimit').value = state.hotLimit;

    document.getElementById('controlNoBox').innerHTML = isNew
      ? `${esc(fmtControl(nextControlPreview))} <span class="muted-inline">· assigned on save</span>`
      : esc(fmtControl(state.controlNo));
    const lb = document.getElementById('listingBox');
    lb.textContent = isNew ? 'Set automatically when you save' : fmtManila(state.listingAt);
    lb.classList.toggle('empty', isNew);

    const pending = !isNew && state.status !== state.savedStatus;
    document.getElementById('statusBox').innerHTML =
      `<span class="status-pill ${STATUS_CLASS[state.status] || ''}">${esc(state.status)}</span>${pending ? '<span class="pending-tag">unsaved change</span>' : ''}`;
    const pill = document.getElementById('batchStatusPill');
    pill.textContent = state.status.toUpperCase();
    pill.className = 'status-pill ' + (STATUS_CLASS[state.status] || '');
    document.getElementById('statusHint').textContent =
      isNew ? 'Shows In Process until you save. Saving makes it Active.'
      : state.status === 'Closed' ? "Closed: this batch's items are hidden from the shop and free to use in new batches."
      : "Active: this batch's Available items show on the shop.";
    const menuBtn = document.getElementById('statusMenuBtn');
    menuBtn.disabled = isNew || batchesBlocked;
    menuBtn.title = isNew ? 'Save the batch first to change its status' : 'Change status';
    closeStatusMenu();
    document.querySelectorAll('#statusMenu [data-set-status]').forEach(b => {
      b.classList.toggle('current', b.dataset.setStatus === state.status);
    });

    updateDateLimits();
    document.getElementById('batchDirtyBadge').style.display = batchDirty ? 'inline-flex' : 'none';

    const btn = document.getElementById('saveBatchBtn');
    btn.disabled = batchesBlocked;
    document.getElementById('saveBatchLabel').textContent = isNew ? 'Save Batch' : 'Save Changes';
    document.getElementById('saveNote').textContent = isNew
      ? `Saving creates Control No. ${fmtControl(nextControlPreview)}, stamps the Listing Date & Time, and makes the batch Active on your live site.`
      : state.status === 'Closed'
        ? `Control No. ${fmtControl(state.controlNo)} is Closed. Saving keeps it Closed — its items stay off the shop.`
        : `Saving updates Control No. ${fmtControl(state.controlNo)} on your live site.`;
  }

  function renderTiles(){
    const total = hotProducts.length;
    const avail = hotProducts.filter(p => (p.status || 'Available') === 'Available').length;
    const claimed = hotProducts.filter(p => p.status === 'Claimed').length;
    const inBatch = state.items.length + state.batchItems.length;
    const tile = (label, value, sub, accent) => `<div class="tile${accent ? ' accent' : ''}"><div class="t-label">${esc(label)}</div><div class="t-value">${value}</div><div class="t-sub">${sub}</div></div>`;
    const cur = allBatches.find(b => b.status === 'Active');
    document.getElementById('dashTiles').innerHTML =
      tile('Live batch', cur ? 'Control ' + esc(fmtControl(cur.controlNo)) : 'None', cur ? esc(cur.batchName || '') : 'No Active batch', true) +
      tile('Available', String(avail), `of ${total} product${total === 1 ? '' : 's'}`) +
      tile('Claimed', String(claimed), 'sold or reserved') +
      tile('In this batch', String(inBatch), `${state.items.length} hot · ${state.batchItems.length} more`);
  }

  function renderAll(){
    renderTiles();
    renderBatchForm();
    renderHotItems();
    renderBatchItems();
    renderBidSummary();
    renderSteps();
  }

  // ---------- guided steps ----------
  let bStep = 1;
  function setBStep(n){
    bStep = Math.min(4, Math.max(1, n));
    document.querySelectorAll('[data-bpanel]').forEach(p => p.classList.toggle('active', Number(p.dataset.bpanel) === bStep));
    document.querySelectorAll('[data-bstep]').forEach(b => b.classList.toggle('active', Number(b.dataset.bstep) === bStep));
    if (bStep === 4) renderReview();
  }
  document.getElementById('bSteps').addEventListener('click', (e) => { const b = e.target.closest('[data-bstep]'); if (b) setBStep(Number(b.dataset.bstep)); });
  document.getElementById('view-dashboard').addEventListener('click', (e) => {
    const g = e.target.closest('[data-bgo]'); if (g){ setBStep(Number(g.dataset.bgo)); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  });
  function renderSteps(){
    const probs = validateFields(), f = probs.length;
    const set = (n, text, cls) => { document.getElementById('bsSub' + n).textContent = text; const b = document.querySelector(`[data-bstep="${n}"]`); b.classList.toggle('done', cls === 'done'); b.classList.toggle('warn', cls === 'warn'); };
    set(1, f ? `${f} to fix` : 'Ready', f ? 'warn' : 'done');
    set(2, `${state.items.length} of ${state.hotLimit} chosen`, state.items.length && state.items.length <= state.hotLimit ? 'done' : 'warn');
    set(3, `${state.batchItems.length} item${state.batchItems.length === 1 ? '' : 's'}`, state.batchItems.length ? 'done' : '');
    set(4, f ? 'Not ready yet' : 'Ready to publish', f ? '' : 'done');
    if (bStep === 4) renderReview();
  }
  function renderReview(){
    const probs = validateFields(), items = [...state.items, ...state.batchItems].filter(i => i.productId && !i.missing);
    const claimedI = items.filter(i => i.status === 'Claimed'), availN = items.length - claimedI.length;
    const soldHere = state.controlNo != null ? items.filter(i => i.status === 'Claimed' && i.claimedBatch && i.claimedBatch.controlNo === state.controlNo) : [];
    const locked = state.status !== 'Closed' ? items.filter(i => lockedElsewhere().has(i.productId)) : [];
    const stat = (l, v) => `<div class="rv-stat"><div class="l">${esc(l)}</div><div class="v">${v}</div></div>`;
    document.getElementById('rvStats').innerHTML = stat('Hot items', `${state.items.length} / ${state.hotLimit}`) + stat('Batch items', state.batchItems.length) + stat('Available', availN) + stat('Claimed', `${claimedI.length}${soldHere.length ? ` <small style="font-size:.7rem;font-weight:400;">(${soldHere.length} sold in this batch)</small>` : ''}`);
    const row = (cls, title, sub, step) => `<li class="${cls}"><i>${cls === 'ok' ? '✓' : cls === 'warn' ? '!' : '✕'}</i><div><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>${step ? `<button type="button" class="btn btn-outline" data-bgo="${step}">Fix</button>` : ''}</li>`;
    const idProb = probs.find(p => p[0] === 'batchNumber' || p[0] === 'batchName'), dateProb = probs.find(p => p[0] === 'biddingStart' || p[0] === 'biddingEnd');
    const out = [];
    out.push(idProb ? row('bad', 'Batch number and name', idProb[1], 1) : row('ok', 'Batch number and name', `Batch ${state.batchNumber.trim()} · ${state.batchName.trim()}`));
    out.push(dateProb ? row('bad', 'Bidding window', dateProb[1], 1) : state.status === 'Closed' && !state.biddingStart ? row('warn', 'Bidding window', 'No dates set — fine for a Closed batch.', 1) : row('ok', 'Bidding window', document.getElementById('bidSummary').textContent.replace(/\s+/g, ' ').trim()));
    out.push(state.items.length > state.hotLimit ? row('bad', 'Hot items', `${state.items.length} chosen but the limit is ${state.hotLimit}.`, 2) : state.items.length ? row('ok', 'Hot items', `${state.items.length} of ${state.hotLimit} slots filled.`) : row('warn', 'Hot items', 'No hot items — the home page will show none for this batch.', 2));
    out.push(state.batchItems.length || state.items.length ? row('ok', 'Items on the shop batch page', `${state.items.length + state.batchItems.length} item${state.items.length + state.batchItems.length === 1 ? '' : 's'} (${state.items.length} hot + ${state.batchItems.length} more).`) : row('warn', 'Items on the shop batch page', 'This batch has no items yet.', 3));
    if (claimedI.length) out.push(row('warn', `${claimedI.length} item${claimedI.length === 1 ? ' is' : 's are'} already claimed`, 'They stay listed and show as claimed. Remove them if they should not appear.', 3));
    if (locked.length) out.push(row('bad', `${locked.length} item${locked.length === 1 ? ' is' : 's are'} in another Active batch`, 'Remove them, or Close the other batch first.', 3));
    if (state.items.some(i => i.missing) || state.batchItems.some(i => i.missing)) out.push(row('warn', 'Some items were deleted from Products', 'They are dropped when you save.', 3));
    document.getElementById('reviewBody').innerHTML = out.join('');
  }
  document.getElementById('rvSave').addEventListener('click', () => saveBatch());

  // ---------- bidding window helpers ----------
  const addHoursLocal = (local, h) => { const o = manilaParts(new Date(localToDate(local).getTime() + h * 3600000)); return `${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}`; };
  function fmtSpan(ms){
    const m = Math.max(0, Math.round(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mi = m % 60;
    return [d && `${d} day${d === 1 ? '' : 's'}`, h && `${h} hour${h === 1 ? '' : 's'}`, !d && mi && `${mi} min`].filter(Boolean).join(' ') || '0 min';
  }
  function fmtBid(local){ const d = localToDate(local); return new Intl.DateTimeFormat('en-PH', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(d); }
  function renderBidSummary(){
    const box = document.getElementById('bidSummary');
    if (!state.biddingStart || !state.biddingEnd){ box.innerHTML = '<span class="muted">Set the start and end — or use a Quick set button above.</span>'; return; }
    const st = localToDate(state.biddingStart), en = localToDate(state.biddingEnd), now = new Date();
    const phase = now < st ? `<b>Upcoming</b> — starts in ${fmtSpan(st - now)}` : now < en ? `<b>Bidding live</b> — ends in ${fmtSpan(en - now)}` : `<b>Ended</b> ${fmtSpan(now - en)} ago`;
    box.innerHTML = `Opens <b>${esc(fmtBid(state.biddingStart))}</b> · closes <b>${esc(fmtBid(state.biddingEnd))}</b> · runs ${esc(fmtSpan(en - st))}<br><span class="muted">${phase}</span>`;
  }
  function setBidding(start, end){
    state.biddingStart = start; state.biddingEnd = end;
    document.getElementById('biddingStart').value = start; document.getElementById('biddingEnd').value = end;
    clearFieldError('biddingStart'); clearFieldError('biddingEnd');
    markBatchDirty(); updateDateLimits(); renderBidSummary(); renderSteps();
  }
  document.getElementById('quickDates').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.qd === 'now'){
      const start = nowLocalInput(), hrs = state.biddingStart && state.biddingEnd ? (localToDate(state.biddingEnd) - localToDate(state.biddingStart)) / 3600000 : settings.durationHours;
      setBidding(start, addHoursLocal(start, hrs > 0 ? hrs : settings.durationHours)); return;
    }
    if (b.dataset.qd === 'defaults'){ const d = defaultBiddingDates(); setBidding(d.start, d.end); return; }
    if (b.dataset.qdH){
      const start = state.biddingStart || defaultBiddingDates().start, end = addHoursLocal(start, Number(b.dataset.qdH));
      const msg = dateProblem('biddingStart', start, start, end);
      if (msg){ showToast({ type: 'err', title: 'Date not allowed', message: msg, duration: 6000 }); return; }
      setBidding(start, end);
    }
  });
  // run after the field handlers below have copied the new value into `state`
  ['biddingStart', 'biddingEnd'].forEach(id => document.getElementById(id).addEventListener('change', () => queueMicrotask(() => { renderBidSummary(); renderSteps(); })));
  ['batchNumber', 'batchName'].forEach(id => document.getElementById(id).addEventListener('input', () => queueMicrotask(() => { renderSteps(); document.getElementById('bhName').textContent = state.batchName.trim() ? `${state.batchName.trim()}${state.batchNumber.trim() ? ' · Batch ' + state.batchNumber.trim() : ''}` : 'New batch'; })));


  // ---------- status menu (the three dots) ----------
  const statusMenu = document.getElementById('statusMenu');
  const statusMenuBtn = document.getElementById('statusMenuBtn');
  function closeStatusMenu(){ statusMenu.hidden = true; statusMenuBtn.setAttribute('aria-expanded', 'false'); }
  statusMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (statusMenuBtn.disabled) return;
    const open = statusMenu.hidden;
    statusMenu.hidden = !open;
    statusMenuBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.status-field')) closeStatusMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeStatusMenu(); });
  statusMenu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-set-status]');
    if (!b || !state.id) return;
    const v = b.dataset.setStatus;
    closeStatusMenu();
    if (v === state.status) return;
    state.status = v;
    markBatchDirty();
    renderAll();
  });

  // ---------- field handlers ----------
  const batchNumberEl = document.getElementById('batchNumber');
  const batchNameEl = document.getElementById('batchName');
  function findDup(field){
    const mine = state.id;
    if (field === 'batchNumber'){
      const k = normNumber(state.batchNumber);
      return k ? (allBatches.find(b => b.id !== mine && normNumber(b.batchNumber) === k) || null) : null;
    }
    const k = normName(state.batchName);
    return k ? (allBatches.find(b => b.id !== mine && normName(b.batchName) === k) || null) : null;
  }
  function dupMessage(field, other){
    return field === 'batchNumber'
      ? `Batch Number already exists — ${other.batchNumber} is used by Control No. ${fmtControl(other.controlNo)} (${other.batchName || 'untitled'}).`
      : `Batch Name already exists — “${other.batchName}” is used by Control No. ${fmtControl(other.controlNo)} (Batch ${other.batchNumber || '—'}).`;
  }
  function reportDup(field){
    const other = findDup(field);
    if (!other) return false;
    const msg = dupMessage(field, other);
    setFieldError(field, msg);
    showToast({ type: 'err', title: field === 'batchNumber' ? 'Batch Number already exists' : 'Batch Name already exists', message: msg, duration: 7000 });
    return true;
  }
  batchNumberEl.addEventListener('input', () => { state.batchNumber = batchNumberEl.value; clearFieldError('batchNumber'); markBatchDirty(); });
  batchNameEl.addEventListener('input', () => { state.batchName = batchNameEl.value; clearFieldError('batchName'); markBatchDirty(); });
  batchNumberEl.addEventListener('change', () => reportDup('batchNumber'));
  batchNameEl.addEventListener('change', () => reportDup('batchName'));

  // Date rules: Bidding Start is never earlier than the Listing Date & Time, never later than Bidding End;
  // Bidding End is never earlier than Bidding Start.
  function listingBoundary(){ return state.id ? new Date(state.listingAt) : localToDate(nowLocalInput()); }
  function listingLabel(){ return state.id ? fmtManila(state.listingAt) : 'the moment you save'; }
  function dateProblem(field, val, start = state.biddingStart, end = state.biddingEnd){
    if (!val) return '';
    const d = localToDate(val), listing = listingBoundary();
    if (field === 'biddingStart'){
      if (d < listing) return `Bidding Start can't be earlier than the Listing Date & Time (${listingLabel()}).`;
      if (end && d > localToDate(end)) return "Bidding Start can't be later than Bidding End.";
    } else {
      if (start && d < localToDate(start)) return "Bidding End can't be earlier than Bidding Start.";
      if (d < listing) return `Bidding End can't be earlier than the Listing Date & Time (${listingLabel()}).`;
    }
    return '';
  }
  ['biddingStart', 'biddingEnd'].forEach(field => {
    const el = document.getElementById(field);
    el.addEventListener('change', () => {
      const msg = dateProblem(field, el.value);
      if (msg){
        el.value = state[field];            // put back the last valid value
        setFieldError(field, msg);
        showToast({ type: 'err', title: 'Date not allowed', message: msg, duration: 7000 });
        return;
      }
      state[field] = el.value;
      clearFieldError('biddingStart'); clearFieldError('biddingEnd');
      markBatchDirty();
      updateDateLimits();
    });
  });

  // ---------- new batch / switch batch ----------
  async function startNewBatch(){
    if (!confirmDiscardBatch()) return;
    try{ await Promise.all([fetchBatches(), fetchAllProducts()]); } catch(err){ console.error(err); }
    await refreshControlPreview();
    state = newBatchDraft();
    batchDirty = false;
    clearFieldErrors();
    setBStep(1);
    renderAll();
    batchNumberEl.focus();
  }
  document.getElementById('newBatchBtn').addEventListener('click', startNewBatch);
  document.getElementById('browseBatchesBtn').addEventListener('click', () => {
    document.querySelector('.nav-item[data-view="batches"]').click();
  });

  // ---------- live copy for home.html ----------
  async function publishLiveMirror(){
    const cur = allBatches.find(b => b.status === 'Active');     // newest Active (list is newest-first)
    let payload;
    if (cur){
      const hotIds = new Set(cur.hotItemIds || []);
      payload = {
        shop: { name: "Vestige Thrift Shop", timezone: TZ, currency: "PHP" },
        batch: {
          number: cur.batchNumber || '', name: cur.batchName || '', listingDate: cur.listingAt || '',
          biddingStart: cur.biddingStart || '', biddingEnd: cur.biddingEnd || '',
          hotItemLimit: cur.hotItemLimit || DEFAULT_HOT_LIMIT, controlNo: cur.controlNo
        },
        hotItems: (cur.hotItemIds || []).map(id => hotProducts.find(p => p.id === id)).filter(Boolean)
          .map(p => publicHotItem(toHotItem(p))),
        batchItemIds: (cur.batchItemIds || []).filter(id => !hotIds.has(id)),
        controlNo: cur.controlNo,
        updatedAt: new Date().toISOString()
      };
    } else {
      // no Active batch: tell home.html the drop is over rather than leaving a stale one up
      payload = {
        shop: { name: "Vestige Thrift Shop", timezone: TZ, currency: "PHP" },
        batch: { number: '', name: 'Last batch', listingDate: '', biddingStart: '', biddingEnd: '', hotItemLimit: DEFAULT_HOT_LIMIT, controlNo: null },
        hotItems: [], batchItemIds: [], controlNo: null, updatedAt: new Date().toISOString()
      };
    }
    await setDoc(batchRef, payload);
  }

  // Keeps the live copy and the batch records in step when a product is edited or deleted.
  async function syncLiveBatchProduct(product, removed){
    try{
      if (removed) hotProducts = hotProducts.filter(p => p.id !== product.id);
      else { const i = hotProducts.findIndex(p => p.id === product.id); if (i >= 0) hotProducts[i] = product; else hotProducts.push(product); }
      // mirror into the Dashboard's working copy first, whether or not it is saved
      if (removed){
        state.items = state.items.filter(i => i.productId !== product.id);
        state.batchItems = state.batchItems.filter(i => i.productId !== product.id);
      } else {
        const relink = (i) => i.productId === product.id ? toHotItem(product) : i;
        state.items = state.items.map(relink);
        state.batchItems = state.batchItems.map(relink);
      }
      renderHotItems();
      renderBatchItems();

      await fetchBatches();
      const affected = allBatches.filter(b => itemIdsOf(b).includes(product.id));
      if (!affected.length) return false;
      if (removed){
        for (const b of affected){
          await updateDoc(doc(db, 'batches', b.id), {
            hotItemIds: (b.hotItemIds || []).filter(id => id !== product.id),
            batchItemIds: (b.batchItemIds || []).filter(id => id !== product.id),
            updatedAt: new Date().toISOString()
          });
        }
        await fetchBatches();
      }
      const touchesLive = affected.some(b => b.status === 'Active');
      if (touchesLive) await publishLiveMirror();
      return touchesLive;
    } catch(err){
      console.error('Live batch sync failed:', err);
      showToast({ type: 'err', title: 'Live Batch Not Updated', message: 'The product was saved, but the live batch could not be updated. Open the Dashboard and save the batch again.', duration: 8000 });
      return false;
    }
  }

  // =====================================================================
  //  Batch Search — find any batch, open it, or close / reactivate it (one or many)
  // =====================================================================
  const bsq = { q: '', status: 'all', when: 'any', sort: 'controlNo', dir: 'desc', sel: new Set(), busy: false, loaded: false };
  const BID_LABEL = { tba: 'No dates', upcoming: 'Upcoming', live: 'Bidding live', ended: 'Ended' };
  function bidState(b){
    const st = new Date(b.biddingStart), en = new Date(b.biddingEnd), now = new Date();
    if (isNaN(st) || isNaN(en)) return 'tba';
    return now < st ? 'upcoming' : now < en ? 'live' : 'ended';
  }
  // Understands "control 3", "batch 004", "#4", plain words (name) and numbers.
  // A number with 3+ digits and a leading zero (004) is treated as a Batch Number, not a Control No.
  function batchMatches(b, q){
    q = q.trim().toLowerCase();
    if (!q) return true;
    const ctl = q.match(/control(?:\s*no\.?)?\s*#?\s*(\d+)/);
    if (ctl){ if (String(b.controlNo) !== String(Number(ctl[1]))) return false; q = q.replace(ctl[0], ' '); }
    const bat = q.match(/batch(?:\s*(?:no\.?|number))?\s*#?\s*(\d+)/);
    if (bat){ if (normNumber(b.batchNumber) !== String(Number(bat[1]))) return false; q = q.replace(bat[0], ' '); }
    return q.split(/\s+/).every(tok => {
      const t = tok.replace(/^#/, '');
      if (!t || t === 'control' || t === 'batch') return true;
      if (/^\d+$/.test(t)){
        const n = String(Number(t));
        const batchHit = normNumber(b.batchNumber) === n || String(b.batchNumber || '').toLowerCase().includes(t);
        if (t.length >= 3 && t[0] === '0') return batchHit;
        return String(b.controlNo) === n || batchHit || normName(b.batchName).includes(t);
      }
      return normName(b.batchName).includes(t) || String(b.batchNumber || '').toLowerCase().includes(t) ||
             String(b.status).toLowerCase().startsWith(t);
    });
  }
  const BS_COLS = [
    { key: 'controlNo', label: 'Control No.', get: b => b.controlNo || 0 },
    { key: 'batchNumber', label: 'Batch No.', get: b => String(b.batchNumber || '') },
    { key: 'batchName', label: 'Batch Name', get: b => normName(b.batchName) },
    { key: 'status', label: 'Status', get: b => b.status },
    { key: 'listingAt', label: 'Listing Date & Time', get: b => b.listingAt || '' },
    { key: 'biddingStart', label: 'Bidding Window', get: b => b.biddingStart || '' },
    { key: 'items', label: 'Items', num: true, get: b => itemIdsOf(b).length }
  ];
  function bsVisible(){
    const col = BS_COLS.find(c => c.key === bsq.sort) || BS_COLS[0];
    const list = allBatches.filter(b =>
      (bsq.status === 'all' || b.status === bsq.status) &&
      (bsq.when === 'any' || bidState(b) === bsq.when) &&
      batchMatches(b, bsq.q));
    list.sort((a, b) => {
      const x = col.get(a), y = col.get(b);
      const r = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return (bsq.dir === 'asc' ? r : -r) || ((b.controlNo || 0) - (a.controlNo || 0));
    });
    return list;
  }
  function renderBatchSearch(){
    const total = allBatches.length;
    const cnt = { all: total, Active: 0, Closed: 0 };
    allBatches.forEach(b => { if (cnt[b.status] != null) cnt[b.status]++; });
    document.getElementById('bsChips').innerHTML = [['all', 'All'], ['Active', 'Active'], ['Closed', 'Closed']].map(([k, l]) =>
      `<button type="button" class="bs-chip ${bsq.status === k ? 'active' : ''}" data-bs-status="${k}" role="tab" aria-selected="${bsq.status === k}">${l}<b>${cnt[k]}</b></button>`).join('');

    const list = bsVisible();
    bsq.sel.forEach(id => { if (!allBatches.some(b => b.id === id)) bsq.sel.delete(id); });
    const allOn = list.length > 0 && list.every(b => bsq.sel.has(b.id));
    document.getElementById('bsHead').innerHTML =
      `<th class="chk"><input type="checkbox" class="bs-chk" id="bsAll" ${allOn ? 'checked' : ''} aria-label="Select all shown"></th>` +
      BS_COLS.map(c => `<th data-sort="${c.key}" class="${c.num ? 'num' : ''}">${c.label}${bsq.sort === c.key ? `<span class="arrow">${bsq.dir === 'asc' ? '▲' : '▼'}</span>` : ''}</th>`).join('') + '<th></th>';

    const body = document.getElementById('bsBody');
    if (!list.length){
      body.innerHTML = `<tr><td class="empty-state" colspan="9">${!total
        ? (batchesBlocked ? 'Batches could not be loaded.' : 'No batches yet. Click “+ Add New Batch” to create your first one.')
        : 'No batches match your search. Try fewer words, or clear the filters.'}</td></tr>`;
    } else {
      body.innerHTML = list.map(b => {
        const hot = (b.hotItemIds || []).length, rest = (b.batchItemIds || []).length;
        const bs_ = bidState(b);
        const isClosed = b.status === 'Closed';
        const win = (b.biddingStart && b.biddingEnd) ? `${esc(fmtManila(b.biddingStart))}<br><span class="muted-inline">to ${esc(fmtManila(b.biddingEnd))}</span>` : '<span class="muted-inline">—</span>';
        let html = `<tr data-id="${esc(b.id)}" class="${bsq.sel.has(b.id) ? 'selected' : ''}">
          <td class="chk"><input type="checkbox" class="bs-chk" data-bs-sel="${esc(b.id)}" ${bsq.sel.has(b.id) ? 'checked' : ''} aria-label="Select Control No. ${esc(fmtControl(b.controlNo))}"></td>
          <td class="sku">${esc(fmtControl(b.controlNo))}</td>
          <td>${esc(b.batchNumber || '—')}</td>
          <td class="nm">${esc(b.batchName || 'Untitled')}<small>${esc(b.updatedAt ? 'Updated ' + fmtManila(b.updatedAt) : '')}</small></td>
          <td><span class="status-pill ${STATUS_CLASS[b.status] || ''}">${esc(b.status)}</span>${b.status === 'Active' ? `<span class="bid-tag ${bs_ === 'live' ? 'live' : ''}">${BID_LABEL[bs_]}</span>` : ''}</td>
          <td>${esc(fmtManila(b.listingAt))}</td>
          <td>${win}</td>
          <td class="num">${hot + rest}<br><span class="muted-inline">${hot} hot · ${rest} more</span></td>
          <td><div class="bs-actions">
            <button type="button" class="btn btn-outline" data-bs-items="${esc(b.id)}">Items (${hot + rest})</button>
            <button type="button" class="btn btn-dark" data-bs-open="${esc(b.id)}">Open</button>
            <button type="button" class="btn btn-outline ${isClosed ? '' : 'btn-danger-outline'}" data-bs-toggle="${esc(b.id)}">${isClosed ? 'Reactivate' : 'Close'}</button>
          </div></td></tr>`;
        return html;
      }).join('');
    }

    const n = bsq.sel.size;
    document.getElementById('bsBulk').hidden = n === 0;
    document.getElementById('bsBulkText').innerHTML = `<strong>${n}</strong> batch${n === 1 ? '' : 'es'} selected`;
    document.getElementById('bsHint').textContent = total
      ? `Showing ${list.length} of ${total} batch${total === 1 ? '' : 'es'} · click a column header to sort · press / to search · “Items” shows the full item table`
      : '';
    document.getElementById('bsBlocked').style.display = batchesBlocked ? 'block' : 'none';
  }

  async function refreshBatchSearch(){
    try{
      await Promise.all([fetchBatches(), fetchAllProducts()]);
      batchesBlocked = false;
    } catch(err){
      console.error(err);
      if (err && err.code === 'permission-denied') batchesBlocked = true;
      else showToast({ type: 'err', title: 'Could Not Load Batches', message: 'Check your connection, then press Reload.' });
    }
    bsq.loaded = true;
    renderBatchSearch();
  }

  function goToDashboard(){
    document.querySelectorAll('.nav-item[data-view]').forEach(i => i.classList.toggle('active', i.dataset.view === 'dashboard'));
    document.querySelectorAll('.nav-subitem').forEach(x => x.classList.remove('active'));
    switchView('dashboard');
    window.scrollTo({ top: 0 });
  }
  function openBatchInDashboard(id){
    const b = allBatches.find(x => x.id === id);
    if (!b) return;
    if (!confirmDiscardBatch()) return;
    goToDashboard();
    loadBatchIntoState(b);
  }

  // Close / reactivate one or many batches. Reactivating is all-or-nothing and refuses
  // when an item already sits in another Active batch (an item lives in one Active batch only).
  async function changeBatchStatus(ids, target, opts = {}){
    if (bsq.busy || !ids.length) return;
    if (state.id && ids.includes(state.id) && batchDirty){
      showToast({ type: 'err', title: 'Unsaved changes', message: `Control No. ${fmtControl(state.controlNo)} has unsaved edits on the Dashboard. Save or discard them first.`, duration: 7000 });
      return;
    }
    bsq.busy = true;
    try{
      await Promise.all([fetchAllProducts(), fetchBatches()]);
      const chosen = ids.map(id => allBatches.find(b => b.id === id)).filter(b => b && b.status !== target);
      if (!chosen.length){
        showToast({ type: 'ok', title: 'Nothing to change', message: `The selected batch${ids.length === 1 ? ' is' : 'es are'} already ${target}.` });
        return;
      }
      if (target === 'Active'){
        const chosenIds = new Set(chosen.map(c => c.id));
        const taken = new Map();
        allBatches.forEach(b => { if (b.status === 'Active' && !chosenIds.has(b.id)) itemIdsOf(b).forEach(id => { if (!taken.has(id)) taken.set(id, b); }); });
        const seen = new Map(), problems = [];
        for (const b of chosen){
          const label = `Control No. ${fmtControl(b.controlNo)}`;
          if (!b.biddingStart || !b.biddingEnd){ problems.push(`${label} has no bidding dates — open it and set them first.`); continue; }
          const clash = itemIdsOf(b).filter(id => taken.has(id) || seen.has(id));
          if (clash.length){
            const other = taken.get(clash[0]) || seen.get(clash[0]);
            problems.push(`${label} shares ${clash.length} item${clash.length === 1 ? '' : 's'} with Control No. ${fmtControl(other.controlNo)} (Active). Close that one first or remove the items.`);
          } else itemIdsOf(b).forEach(id => seen.set(id, b));
        }
        if (problems.length){
          showToast({ type: 'err', title: 'Can’t reactivate', message: problems.slice(0, 2).join(' ') + (problems.length > 2 ? ` (+${problems.length - 2} more)` : ''), duration: 10000 });
          return;
        }
      }
      const verb = target === 'Closed' ? 'Close' : 'Reactivate';
      const names = chosen.slice(0, 3).map(b => 'Control No. ' + fmtControl(b.controlNo)).join(', ') + (chosen.length > 3 ? ` and ${chosen.length - 3} more` : '');
      if (!opts.silent && settings.confirmStatus && !confirm(`${verb} ${names}?${target === 'Closed' ? '\n\nTheir items will leave the shop and become free for new batches.' : '\n\nTheir Available items will show on the shop again.'}`)) return;

      const now = new Date().toISOString();
      for (const b of chosen){
        await updateDoc(doc(db, 'batches', b.id), { status: target, updatedAt: now, closedAt: target === 'Closed' ? now : '' });
      }
      await fetchBatches();
      let mirrored = true;
      try{ await publishLiveMirror(); } catch(err){ console.error(err); mirrored = false; }
      await refreshControlPreview();
      const cur = state.id && allBatches.find(b => b.id === state.id);
      if (cur && ids.includes(cur.id)) loadBatchIntoState(cur); else renderBatchForm();
      bsq.sel.clear();
      showToast({ type: mirrored ? 'ok' : 'err', title: mirrored ? `Batch${chosen.length === 1 ? '' : 'es'} ${target === 'Closed' ? 'Closed' : 'Reactivated'}` : 'Saved, but home page not updated',
        message: `${names} ${chosen.length === 1 ? 'is' : 'are'} now ${target}.${mirrored ? '' : ' The home-page copy could not be written.'}`, duration: 6000 });
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Could not change status', message: err && err.code === 'permission-denied' ? 'Firestore rules for batches are missing.' : 'Check your connection and try again.', duration: 7000 });
    } finally {
      bsq.busy = false;
      renderBatchSearch();
    }
  }

  function exportBatchesCsv(){
    const rows = bsVisible();
    if (!rows.length){ showToast({ type: 'err', title: 'Nothing to export', message: 'No batches match the current filters.' }); return; }
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const head = ['Control No.', 'Batch Number', 'Batch Name', 'Status', 'Listing Date & Time', 'Bidding Start', 'Bidding End', 'Hot Items', 'Other Items', 'Total Items'];
    const lines = [head.map(q).join(',')].concat(rows.map(b => [
      fmtControl(b.controlNo), b.batchNumber, b.batchName, b.status, fmtManila(b.listingAt),
      b.biddingStart ? fmtManila(b.biddingStart) : '', b.biddingEnd ? fmtManila(b.biddingEnd) : '',
      (b.hotItemIds || []).length, (b.batchItemIds || []).length, itemIdsOf(b).length].map(q).join(',')));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'vestige-batches-' + nowLocalInput().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  document.getElementById('bsSearch').addEventListener('input', (e) => { bsq.q = e.target.value; renderBatchSearch(); });
  document.getElementById('bsWhen').addEventListener('change', (e) => { bsq.when = e.target.value; renderBatchSearch(); });
  document.getElementById('bsChips').addEventListener('click', (e) => {
    const c = e.target.closest('[data-bs-status]'); if (!c) return;
    bsq.status = c.dataset.bsStatus; renderBatchSearch();
  });
  document.getElementById('bsHead').addEventListener('click', (e) => {
    if (e.target.id === 'bsAll'){
      const list = bsVisible();
      if (e.target.checked) list.forEach(b => bsq.sel.add(b.id)); else list.forEach(b => bsq.sel.delete(b.id));
      renderBatchSearch(); return;
    }
    const th = e.target.closest('th[data-sort]'); if (!th) return;
    const k = th.dataset.sort;
    if (bsq.sort === k) bsq.dir = bsq.dir === 'asc' ? 'desc' : 'asc'; else { bsq.sort = k; bsq.dir = k === 'controlNo' ? 'desc' : 'asc'; }
    renderBatchSearch();
  });
  document.getElementById('bsBody').addEventListener('click', (e) => {
    const sel = e.target.closest('[data-bs-sel]');
    if (sel){ if (sel.checked) bsq.sel.add(sel.dataset.bsSel); else bsq.sel.delete(sel.dataset.bsSel); renderBatchSearch(); return; }
    const it = e.target.closest('[data-bs-items]');
    if (it){ openBatchItems(it.dataset.bsItems); return; }
    const op = e.target.closest('[data-bs-open]');
    if (op){ openBatchInDashboard(op.dataset.bsOpen); return; }
    const tg = e.target.closest('[data-bs-toggle]');
    if (tg){ const b = allBatches.find(x => x.id === tg.dataset.bsToggle); if (b) changeBatchStatus([b.id], b.status === 'Closed' ? 'Active' : 'Closed'); }
  });
  // =====================================================================
  //  Batch items table — every item in a batch with its full details, filterable, sortable, exportable
  // =====================================================================
  const imOverlay = document.getElementById('itemsOverlay');
  const im = { batchId: null, rows: [], q: '', role: 'all', status: 'all', sort: null, dir: 'asc' };
  const numOrBlank = (v) => (v === '' || v === null || v === undefined || isNaN(Number(v))) ? '' : Number(v);
  const IM_COLS = [
    { key: 'n', label: '#', num: true, val: r => r.n, show: r => r.n },
    { key: 'role', label: 'Role', val: r => r.hot ? 'Hot' : 'Regular', html: r => r.hot ? '<span class="role-hot">HOT</span>' : '<span class="role-reg">Regular</span>' },
    { key: 'sku', label: 'SKU', cls: 'sku', val: r => r.p ? r.p.sku : '' },
    { key: 'name', label: 'Product Name', val: r => r.p ? (r.p.productName || '') : 'Deleted product' },
    { key: 'brand', label: 'Brand', val: r => r.p ? (r.p.brand || '') : '' },
    { key: 'item', label: 'Item', val: r => r.p ? (r.p.item || '') : '' },
    { key: 'category', label: 'Category', val: r => r.p ? categoryName(r.p.categoryId) : '' },
    { key: 'measure', label: 'Measurements', val: r => r.p ? measureText(r.p) : '' },
    { key: 'size', label: 'Size', val: r => r.p ? sizeText(r.p) : '' },
    { key: 'qty', label: 'Qty on Hand', num: true, val: r => r.p ? numOrBlank(r.p.quantity) : '' },
    { key: 'status', label: 'Status', val: r => r.p ? (r.p.status || 'Available') : '', html: r => r.p ? statusPill(r.p.status || 'Available') : '' },
    { key: 'claimed', label: 'Claimed In', val: r => r.p && r.p.status === 'Claimed' ? [r.p.claimedBatch ? fmtRef(r.p.claimedBatch) : 'Batch not recorded', r.p.claimedAt ? fmtManila(r.p.claimedAt) : ''].filter(Boolean).join(' · ') : '' },
    { key: 'invest', label: 'Investment Price', num: true, money: true, val: r => r.p ? numOrBlank(r.p.investmentPrice) : '' },
    { key: 'bid', label: 'Starting Bid', num: true, money: true, val: r => r.p ? numOrBlank(r.p.price) : '' },
    { key: 'soldTo', label: 'Sold To', val: r => r.p ? (r.p.soldTo || '') : '' },
    { key: 'priceSold', label: 'Price Sold', num: true, money: true, val: r => r.p ? numOrBlank(r.p.priceSold) : '' },
    { key: 'waybill', label: 'Waybill No.', val: r => r.p ? (r.p.waybill || '') : '' },
    { key: 'remarks', label: 'Remarks', val: r => r.p ? (r.p.remarks || '') : '' }
  ];
  function imBuildRows(b){
    const hotIds = b.hotItemIds || [], rest = (b.batchItemIds || []).filter(id => !hotIds.includes(id));
    return hotIds.map(id => ({ id, hot: true })).concat(rest.map(id => ({ id, hot: false })))
      .map((r, i) => ({ ...r, n: i + 1, p: hotProducts.find(x => x.id === r.id) || null }));
  }
  function imVisible(){
    const q = im.q.trim().toLowerCase();
    let rows = im.rows.filter(r =>
      (im.role === 'all' || (im.role === 'hot') === r.hot) &&
      (im.status === 'all' || (r.p && (r.p.status || 'Available') === im.status)) &&
      (!q || IM_COLS.some(c => c.key !== 'n' && String(c.val(r)).toLowerCase().includes(q))));
    const col = IM_COLS.find(c => c.key === im.sort);
    if (col){
      rows = rows.slice().sort((a, b) => {
        const x = col.val(a), y = col.val(b);
        if (x === '' && y !== '') return 1; if (y === '' && x !== '') return -1;
        const r = col.num ? Number(x) - Number(y) : String(x).localeCompare(String(y), undefined, { numeric: true });
        return im.dir === 'asc' ? r : -r;
      });
    }
    return rows;
  }
  const sumOf = (rows, key) => rows.reduce((t, r) => t + (Number(IM_COLS.find(c => c.key === key).val(r)) || 0), 0);
  function renderItemsModal(){
    const b = allBatches.find(x => x.id === im.batchId);
    if (!b) return;
    const all = im.rows, rows = imVisible();
    const cnt = (st) => all.filter(r => r.p && (r.p.status || 'Available') === st).length;
    const stat = (l, v) => `<div class="im-stat"><div class="l">${esc(l)}</div><div class="v">${v}</div></div>`;
    document.getElementById('itemsTitle').innerHTML = `Control No. ${esc(fmtControl(b.controlNo))} · ${esc(b.batchName || 'Untitled')} <span class="status-pill ${STATUS_CLASS[b.status] || ''}">${esc(b.status)}</span>`;
    document.getElementById('itemsSub').textContent = `Batch ${b.batchNumber || '—'} · Bidding ${b.biddingStart ? fmtManila(b.biddingStart) + ' → ' + fmtManila(b.biddingEnd) : 'dates not set'}`;
    document.getElementById('imStats').innerHTML =
      stat('Items', all.length) + stat('Hot', all.filter(r => r.hot).length) + stat('Available', cnt('Available')) + stat('Claimed', cnt('Claimed')) +
      stat('Investment', peso(sumOf(all, 'invest')) || '₱0') + stat('Starting bids', peso(sumOf(all, 'bid')) || '₱0') + stat('Sold', peso(sumOf(all, 'priceSold')) || '₱0');
    document.getElementById('imHead').innerHTML = IM_COLS.map(c =>
      `<th data-im-sort="${c.key}" class="${c.num ? 'num' : ''}">${c.label}${im.sort === c.key ? `<span class="arrow">${im.dir === 'asc' ? '▲' : '▼'}</span>` : ''}</th>`).join('');
    const body = document.getElementById('imBody');
    if (!rows.length){
      body.innerHTML = `<tr><td class="empty-state" colspan="${IM_COLS.length}">${all.length ? 'No items match your filters.' : 'This batch has no items yet. Open it in the Manager to add some.'}</td></tr>`;
    } else {
      body.innerHTML = rows.map(r => `<tr class="${r.p ? '' : 'gone'}">` + IM_COLS.map(c => {
        if (c.html){ const h = c.html(r); if (h) return `<td>${h}</td>`; }
        const v = c.val(r);
        if (v === '' || v === null) return `<td class="${c.num ? 'num ' : ''}muted">—</td>`;
        const t = c.money ? peso(v) : String(v);
        return `<td class="${c.num ? 'num ' : ''}${c.cls || ''}" title="${esc(t)}">${esc(t)}</td>`;
      }).join('') + '</tr>').join('');
    }
    document.getElementById('imFoot').innerHTML = rows.length ? '<tr>' + IM_COLS.map((c, i) => {
      if (i === 0) return `<td colspan="2">TOTAL · ${rows.length}</td>`;
      if (i === 1) return '';
      if (c.key === 'qty') return `<td class="num">${sumOf(rows, 'qty')}</td>`;
      if (c.money) return `<td class="num">${peso(sumOf(rows, c.key)) || '₱0'}</td>`;
      return '<td></td>';
    }).join('') + '</tr>' : '';
    document.getElementById('imHint').textContent = `Showing ${rows.length} of ${all.length} item${all.length === 1 ? '' : 's'} · click a column header to sort · totals follow your filters`;
  }
  async function openBatchItems(id){
    const btn = [...document.querySelectorAll('[data-bs-items]')].find(x => x.dataset.bsItems === id);
    if (btn) btn.disabled = true;
    try{
      await Promise.all([fetchBatches(), fetchAllProducts()]);
      if (!categories.length) await refreshCategoriesView();
    } catch(err){ console.error(err); showToast({ type: 'err', title: 'Could not load items', message: 'Check your connection and try again.' }); }
    finally { if (btn) btn.disabled = false; }
    const b = allBatches.find(x => x.id === id);
    if (!b) return;
    Object.assign(im, { batchId: id, rows: imBuildRows(b), q: '', role: 'all', status: 'all', sort: null, dir: 'asc' });
    document.getElementById('imSearch').value = ''; document.getElementById('imRole').value = 'all'; document.getElementById('imStatus').value = 'all';
    imOverlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    renderItemsModal();
    document.getElementById('imSearch').focus();
  }
  function closeItemsModal(){ imOverlay.classList.remove('open'); document.body.style.overflow = ''; }
  function exportItemsCsv(){
    const b = allBatches.find(x => x.id === im.batchId), rows = imVisible();
    if (!b || !rows.length){ showToast({ type: 'err', title: 'Nothing to export', message: 'No items match the current filters.' }); return; }
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const cols = IM_COLS.filter(c => c.key !== 'n');
    const head = ['Control No.', 'Batch Number', 'Batch Name', 'Batch Status', '#'].concat(cols.map(c => c.label));
    const lines = [head.map(q).join(',')].concat(rows.map(r =>
      [fmtControl(b.controlNo), b.batchNumber, b.batchName, b.status, r.n].concat(cols.map(c => c.val(r))).map(q).join(',')));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vestige-batch-${fmtControl(b.controlNo)}-items-${nowLocalInput().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    showToast({ type: 'ok', title: 'Items exported', message: `${rows.length} item${rows.length === 1 ? '' : 's'} from Control No. ${fmtControl(b.controlNo)} saved as CSV.` });
  }
  document.getElementById('itemsClose').addEventListener('click', closeItemsModal);
  imOverlay.addEventListener('mousedown', (e) => { if (e.target === imOverlay) closeItemsModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && imOverlay.classList.contains('open')) closeItemsModal(); });
  document.getElementById('imSearch').addEventListener('input', (e) => { im.q = e.target.value; renderItemsModal(); });
  document.getElementById('imRole').addEventListener('change', (e) => { im.role = e.target.value; renderItemsModal(); });
  document.getElementById('imStatus').addEventListener('change', (e) => { im.status = e.target.value; renderItemsModal(); });
  document.getElementById('imHead').addEventListener('click', (e) => {
    const th = e.target.closest('[data-im-sort]'); if (!th) return;
    const k = th.dataset.imSort;
    if (im.sort === k) im.dir = im.dir === 'asc' ? 'desc' : 'asc'; else { im.sort = k; im.dir = 'asc'; }
    renderItemsModal();
  });
  document.getElementById('imExport').addEventListener('click', exportItemsCsv);
  document.getElementById('imOpen').addEventListener('click', () => { const id = im.batchId; closeItemsModal(); openBatchInDashboard(id); });

  document.getElementById('bsBulkClose').addEventListener('click', () => changeBatchStatus([...bsq.sel], 'Closed'));
  document.getElementById('bsBulkOpen').addEventListener('click', () => changeBatchStatus([...bsq.sel], 'Active'));
  document.getElementById('bsBulkClear').addEventListener('click', () => { bsq.sel.clear(); renderBatchSearch(); });
  document.getElementById('bsExport').addEventListener('click', exportBatchesCsv);
  document.getElementById('bsReload').addEventListener('click', refreshBatchSearch);
  document.getElementById('bsNewBtn').addEventListener('click', async () => { goToDashboard(); await startNewBatch(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!document.getElementById('view-batches').classList.contains('active')) return;
    const t = e.target; if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    e.preventDefault(); document.getElementById('bsSearch').focus();
  });

  // =====================================================================
  //  Batch Settings — defaults for new batches, behavior, and maintenance tools
  // =====================================================================
  let settingsDirty = false;
  const $s = (id) => document.getElementById(id);
  // ---------- size chart editor ----------
  let chartDraft = cloneJson(settings.sizeCharts), chartTab = 'tops';
  const CHART_NAMES = { tops: 'Tops & Jackets', asia: 'Asia sizes (Tops & Jackets)', bottoms: 'Shorts & Pants', caps: 'Caps & Hats' };
  function renderChartEditor(){
    $s('chartTabs').innerHTML = Object.keys(CHART_NAMES).map(k => `<button type="button" class="bs-chip ${chartTab === k ? 'active' : ''}" data-chart-tab="${k}">${CHART_NAMES[k]}</button>`).join('');
    const rows = chartDraft[chartTab], tops = chartTab === 'tops' || chartTab === 'asia';
    const lim = tops ? ['Width (in)', 'Length (in)'] : [chartTab === 'caps' ? 'Head circumference up to (in)' : 'Waist up to (in)'];
    $s('chartEditor').innerHTML = `<div class="table-scroll" style="border:none;max-height:none;"><table class="chart-table"><thead><tr><th>Size label</th>${lim.map(l => `<th>${l}</th>`).join('')}<th></th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr data-ci="${i}"><td><input type="text" data-c="size" value="${esc(r.size)}" maxlength="12" aria-label="Size label"></td>
        ${tops ? `<td><input type="number" step="0.1" min="0" data-c="w" value="${esc(r.w)}"></td><td><input type="number" step="0.1" min="0" data-c="l" value="${esc(r.l)}"></td>` : `<td><input type="number" step="0.1" min="0" data-c="max" value="${esc(r.max)}"></td>`}
        <td><button type="button" class="btn btn-outline btn-danger-outline" data-c-del="${i}" aria-label="Remove row">✕</button></td></tr>`).join('')}
      </tbody></table></div>
      <div class="chart-foot"><button type="button" class="btn btn-outline" id="chartAdd">+ Add size</button><button type="button" class="btn btn-outline" id="chartReset">Reset this chart</button></div>`;
  }
  function chartProblem(c){
    for (const k of Object.keys(CHART_NAMES)){
      const rows = c[k];
      if (!rows.length) return `${CHART_NAMES[k]} chart needs at least one size.`;
      const seen = new Set();
      for (let i = 0; i < rows.length; i++){
        const r = rows[i], label = String(r.size || '').trim();
        if (!label) return `${CHART_NAMES[k]} chart: a size label is empty.`;
        if (seen.has(label.toLowerCase())) return `${CHART_NAMES[k]} chart: size “${label}” appears twice.`;
        seen.add(label.toLowerCase());
        const vals = (k === 'tops' || k === 'asia') ? [r.w, r.l] : [r.max];
        if (vals.some(v => !(Number(v) > 0))) return `${CHART_NAMES[k]} chart (${label}): limits must be numbers above 0.`;
        if (i && ((k === 'tops' || k === 'asia') ? (r.w < rows[i - 1].w || r.l < rows[i - 1].l) : r.max <= rows[i - 1].max)) return `${CHART_NAMES[k]} chart: limits must keep increasing (check “${label}”).`;
      }
    }
    return '';
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-chart-tab]');
    if (t){ chartTab = t.dataset.chartTab; renderChartEditor(); return; }
    if (!e.target.closest('#view-settings')) return;
    const del = e.target.closest('[data-c-del]');
    if (del){ chartDraft[chartTab].splice(Number(del.dataset.cDel), 1); renderChartEditor(); markSettingsDirty(); return; }
    if (e.target.closest('#chartAdd')){
      const rows = chartDraft[chartTab], last = rows[rows.length - 1] || {};
      rows.push((chartTab === 'tops' || chartTab === 'asia') ? { w: (last.w || 18) + 1, l: (last.l || 25) + 1, size: '' } : { max: (last.max || 20) + (chartTab === 'caps' ? 1 : 3), size: '' });
      renderChartEditor(); markSettingsDirty(); return;
    }
    if (e.target.closest('#chartReset')){
      if (!confirm(`Reset the ${CHART_NAMES[chartTab]} chart to the default sizes?`)) return;
      chartDraft[chartTab] = cloneJson(DEFAULT_SIZE_CHARTS[chartTab]); renderChartEditor(); markSettingsDirty();
    }
  });
  $s('chartEditor').addEventListener('input', (e) => {
    const k = e.target.dataset.c, tr = e.target.closest('tr[data-ci]');
    if (!k || !tr) return;
    const row = chartDraft[chartTab][Number(tr.dataset.ci)];
    row[k] = k === 'size' ? e.target.value : Number(e.target.value);
    markSettingsDirty();
  });


  function confirmDiscardSettings(){
    if (!settingsDirty) return true;
    if (confirm('You have unsaved changes to your settings. Discard them?')){ settingsDirty = false; fillSettingsForm(settings); return true; }
    return false;
  }
  (function buildOffsetOptions(){
    $s('setOffset').innerHTML = ['Today', 'Tomorrow'].concat(Array.from({ length: 29 }, (_, i) => `In ${i + 2} days`))
      .map((t, i) => `<option value="${i}">${t}</option>`).join('');
  })();
  function fillSettingsForm(c){
    $s('setHotLimit').value = c.hotLimit; $s('setPad').value = c.numberPad; $s('setTemplate').value = c.nameTemplate;
    $s('setAutoNumber').checked = c.autoNumber; $s('setAutoDates').checked = c.autoDates;
    $s('setOffset').value = c.startOffsetDays; $s('setStartTime').value = c.startTime; $s('setHours').value = c.durationHours;
    $s('setConfirm').checked = c.confirmStatus; $s('setAutoClose').checked = c.autoCloseEnded;
    chartDraft = cloneJson(c.sizeCharts || DEFAULT_SIZE_CHARTS); renderChartEditor();
    $s('setDirtyBadge').style.display = settingsDirty ? 'inline-flex' : 'none';
    renderSettingsPreview();
  }
  function readSettingsForm(){
    return {
      hotLimit: Number($s('setHotLimit').value), numberPad: Number($s('setPad').value), nameTemplate: $s('setTemplate').value.trim(),
      autoNumber: $s('setAutoNumber').checked, autoDates: $s('setAutoDates').checked,
      startOffsetDays: Number($s('setOffset').value), startTime: $s('setStartTime').value, durationHours: Number($s('setHours').value),
      confirmStatus: $s('setConfirm').checked, autoCloseEnded: $s('setAutoClose').checked,
      sizeCharts: cloneJson(chartDraft)
    };
  }
  function settingsProblem(c){
    if (!(c.hotLimit >= 1 && c.hotLimit <= MAX_HOT_LIMIT)) return `Max hot items must be between 1 and ${MAX_HOT_LIMIT}.`;
    const cp = chartProblem(c.sizeCharts); if (cp) return cp;
    if (c.nameTemplate.length > 120) return 'The Batch Name template is too long (120 characters max).';
    if (c.autoDates){
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.startTime)) return 'Enter a valid start time.';
      if (!(c.durationHours >= 1 && c.durationHours <= 720)) return 'Bidding length must be between 1 and 720 hours.';
    }
    return '';
  }
  function renderSettingsPreview(){
    const c = readSettingsForm();
    $s('setDatesGrid').classList.toggle('off', !c.autoDates);
    const cfg = sanitizeSettings({ ...c, startTime: c.startTime || '12:00' });
    const num = c.autoNumber ? nextBatchNumberStr(cfg) : '(typed by you)';
    const name = templateName(cfg, c.autoNumber ? nextBatchNumberStr(cfg) : '…') || '(typed by you)';
    let dates = '<b>(typed by you)</b>';
    if (c.autoDates && /^([01]\d|2[0-3]):[0-5]\d$/.test(c.startTime) && c.durationHours >= 1){
      const d = defaultBiddingDates(cfg);
      dates = `<b>${esc(fmtManila(d.start + ':00+08:00'))}</b> → <b>${esc(fmtManila(d.end + ':00+08:00'))}</b>`;
    }
    $s('setPreview').innerHTML = `Your next new batch will start as — Batch Number: <b>${esc(num)}</b> · Name: <b>${esc(name)}</b> · Hot items up to <b>${esc(c.hotLimit || '—')}</b><br>Bidding: ${dates}`;
  }
  function renderSettingsOverview(){
    const act = allBatches.filter(b => b.status === 'Active'), ended = act.filter(b => bidState(b) === 'ended');
    const t = (label, value, sub, accent) => `<div class="tile${accent ? ' accent' : ''}"><div class="t-label">${esc(label)}</div><div class="t-value">${value}</div><div class="t-sub">${sub}</div></div>`;
    $s('setTiles').innerHTML =
      t('Next Control No.', esc(fmtControl(nextControlPreview)), 'assigned on save', true) +
      t('Batches', String(allBatches.length), 'saved in total') +
      t('Active', String(act.length), 'items live on the shop') +
      t('Ended, still Active', String(ended.length), ended.length ? 'ready to close' : 'all up to date');
    $s('toolEndedInfo').textContent = ended.length
      ? `${ended.length} Active batch${ended.length === 1 ? ' has' : 'es have'} passed ${ended.length === 1 ? 'its' : 'their'} Bidding End: ${ended.slice(0, 4).map(b => 'Control No. ' + fmtControl(b.controlNo)).join(', ')}${ended.length > 4 ? '…' : ''}. Closing releases their items.`
      : 'No Active batch has passed its Bidding End.';
    $s('toolEnded').disabled = !ended.length;
  }
  // ---------- private data: move cost / buyer / sale price / waybill / remarks out of the public catalog ----------
  async function exposedProducts(){
    const snap = await getDocs(productsCol);
    return snap.docs.filter(d => PRIVATE_FIELDS.some(k => k in d.data()));
  }
  async function refreshSecureInfo(){
    const info = $s('toolSecureInfo'); if (!info) return;
    try{
      const n = (await exposedProducts()).length;
      info.innerHTML = n ? `<strong style="color:var(--danger,#a33);">${n} item${n === 1 ? '' : 's'} still store cost, buyer or waybill details in the public catalog.</strong> Move them to the admin-only vault.`
        : '✓ All private details are stored in the admin-only vault.';
      $s('toolSecure').disabled = !n;
    } catch(err){ info.textContent = 'Could not check (permissions or connection).'; }
  }
  async function securePrivateData(){
    const rows = await exposedProducts();
    let moved = 0;
    for (const d of rows){
      const data = d.data(), { priv } = splitPrivate(data);
      const existing = await getDoc(doc(db, 'productPrivate', d.id));
      const merged = { ...priv, ...(existing.exists() ? existing.data() : {}), updatedAt: new Date().toISOString() };
      await runTransaction(db, async (tx) => {
        tx.set(doc(db, 'productPrivate', d.id), merged);
        tx.update(doc(db, 'products', d.id), dropPrivateFields());
      });
      moved++;
    }
    return moved;
  }
  async function oneLeftProducts(){ return (await getDocs(productsCol)).docs.filter(d => d.data().status === '1 Left'); }
  async function refreshOneLeftInfo(){
    const info = $s('toolOneLeftInfo'); if (!info) return;
    try{ const n = (await oneLeftProducts()).length; info.textContent = n ? `${n} item${n === 1 ? ' still has' : 's still have'} the old “1 Left” status. Only Available and Claimed are used now.` : '✓ No items use the old “1 Left” status.'; $s('toolOneLeft').disabled = !n; }
    catch(err){ info.textContent = 'Could not check (permissions or connection).'; }
  }
  $s('toolOneLeft').addEventListener('click', async () => {
    const btn = $s('toolOneLeft'); btn.disabled = true;
    try{
      const rows = await oneLeftProducts();
      for (const d of rows) await updateDoc(doc(db, 'products', d.id), { status: 'Available', updatedAt: new Date().toISOString() });
      await fetchAllProducts(); await syncLiveAfterBulk();
      showToast({ type: 'ok', title: 'Converted', message: `${rows.length} item${rows.length === 1 ? '' : 's'} set to Available.` });
    } catch(err){ console.error(err); showToast({ type: 'err', title: 'Not converted', message: 'Check your connection and Firestore rules.' }); }
    refreshOneLeftInfo();
  });
  async function syncLiveAfterBulk(){ try{ await fetchBatches(); await publishLiveMirror(); } catch(err){ console.error(err); } }
  async function refreshSettingsView(){
    refreshSecureInfo(); refreshOneLeftInfo();
    try{ await Promise.all([fetchBatches(), loadSettings()]); await refreshControlPreview(); } catch(err){ console.error(err); }
    if (!settingsDirty) fillSettingsForm(settings);
    renderSettingsOverview();
  }
  function markSettingsDirty(){ settingsDirty = true; $s('setDirtyBadge').style.display = 'inline-flex'; renderSettingsPreview(); }
  ['setHotLimit', 'setPad', 'setTemplate', 'setAutoNumber', 'setAutoDates', 'setOffset', 'setStartTime', 'setHours', 'setConfirm', 'setAutoClose'].forEach(id => {
    $s(id).addEventListener(id === 'setTemplate' || id === 'setHotLimit' || id === 'setHours' ? 'input' : 'change', markSettingsDirty);
  });

  async function saveSettings(){
    const c = readSettingsForm();
    const p = settingsProblem(c);
    if (p){ showToast({ type: 'err', title: 'Check your settings', message: p, duration: 7000 }); return; }
    const clean = sanitizeSettings(c), btn = $s('setSave');
    btn.dataset.loading = 'true';
    try{
      await setDoc(settingsRef, { ...clean, updatedAt: new Date().toISOString() });
      const chartsChanged = JSON.stringify(settings.sizeCharts) !== JSON.stringify(clean.sizeCharts);
      settings = clean; settingsDirty = false;
      applySizeCharts(settings.sizeCharts);
      fillSettingsForm(settings);
      showToast({ type: 'ok', title: 'Settings Saved', message: 'New batches will start with these defaults.' });
      if (chartsChanged && confirm('Your size charts changed.\n\nRecalculate the saved size of existing items now? (Items keep their old size until you do.)')){
        const n = await recalcSizes();
        showToast({ type: 'ok', title: 'Sizes Recalculated', message: `${n} item size${n === 1 ? '' : 's'} updated.` });
      }
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Save Failed', message: err && err.code === 'permission-denied' ? 'Firestore rules for counters are missing.' : 'Check your connection and try again.', duration: 7000 });
    } finally { btn.dataset.loading = 'false'; }
  }
  $s('setSave').addEventListener('click', saveSettings);
  $s('setReset').addEventListener('click', () => { fillSettingsForm({ ...SETTINGS_DEFAULTS }); markSettingsDirty(); });
  document.addEventListener('keydown', (e) => {
    if (!((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's')) return;
    if (!$s('view-settings').classList.contains('active') || $s('adminApp').style.display === 'none') return;
    e.preventDefault();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    saveSettings();
  });

  // =====================================================================
  //  Shipments (J&T Express tracking)
  //   shipments/{orderNo}     public, get-only  → what the buyer sees (no buyer info)
  //   shipmentIndex/{TRACKNO} public, get-only  → tracking number → orderNo
  //   shipmentPrivate/{no}    admin-only        → linked products + buyer name(s)
  // =====================================================================
  const shipCol = collection(db, 'shipments'), shipPrivCol = collection(db, 'shipmentPrivate');
  const SHIP_STAGES = [
    { key: 'confirmed', title: 'Order Confirmed', src: 'vestige', text: 'Your order is confirmed.' },
    { key: 'preparing', title: 'Preparing Your Order', src: 'vestige', text: 'Your piece is being checked and packed.' },
    { key: 'picked_up', title: 'Shipment Picked Up', src: 'jnt', text: 'J&T Express picked up your parcel.' },
    { key: 'in_transit', title: 'In Transit', src: 'jnt', text: 'Your parcel is in transit.' },
    { key: 'out_for_delivery', title: 'Out for Delivery', src: 'jnt', text: 'Your parcel is out for delivery.' },
    { key: 'delivered', title: 'Delivered', src: 'jnt', text: 'Your parcel was delivered.' }
  ];
  const stageIdx = (k) => SHIP_STAGES.findIndex(x => x.key === k);
  const stageTitle = (k) => (SHIP_STAGES[stageIdx(k)] || SHIP_STAGES[0]).title;
  const trackKey = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const stagePill = (k) => `<span class="pill ${k === 'delivered' ? 'pill-available' : stageIdx(k) >= 2 ? 'pill-left' : 'pill-claimed'}">${esc(stageTitle(k))}</span>`;
  function newOrderNo(){
    const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return 'VST-' + Array.from(b, x => A[x % A.length]).join('');
  }
  const toLocalInput = (iso) => {
    const d = new Date(iso); if (!iso || isNaN(d)) return '';
    return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(' ', 'T');
  };
  const fromLocalInput = (v) => v ? v + ':00+08:00' : '';
  const trackUrl = (no) => new URL('/track?o=' + encodeURIComponent(no), location.origin).href;

  let ships = [], shipPriv = {}, shipChip = '', shipQ = '', sh = null;

  // ----- status catalogue, locations and default-step templates -----
  const COURIER = 'J&T Express';
  const STATUS_CATALOG = [
    { stage: 'confirmed', items: ['Order confirmed', 'Payment received — order confirmed'] },
    { stage: 'preparing', items: ['Item checked and being packed', 'Packed and ready for pickup', 'Waiting for courier pickup'] },
    { stage: 'picked_up', items: ['Picked up by ' + COURIER, 'Received at origin hub'] },
    { stage: 'in_transit', items: ['Departed origin hub', 'Arrived at sorting hub', 'Departed sorting hub', 'Arrived at destination hub', 'In transit to next facility', 'Delayed — weather or high parcel volume'] },
    { stage: 'out_for_delivery', items: ['Out for delivery', 'Delivery attempted — recipient unavailable', 'Delivery rescheduled', 'On hold — delivery address needs confirmation'] },
    { stage: 'delivered', items: ['Delivered', 'Delivered — received by recipient', 'Delivered — left with authorized representative'] }
  ];
  const FACILITIES = ['Hub', 'Sorting Center', 'Delivery Station', 'Branch'];
  const FACILITY_RE = /(hub|sorting\s*cent(er|re)|delivery\s*station|branch|depot|warehouse|facility|station)\s*$/i;
  // Cities and provinces across Luzon, Visayas and Mindanao. These are PLACES, not an official J&T hub list —
  // pick a place + facility type, or type the exact name shown on J&T's tracking page.
  const PH_PLACES = [
    'Manila','Quezon City','Caloocan','Las Piñas','Makati','Malabon','Mandaluyong','Marikina','Muntinlupa','Navotas','Parañaque','Pasay','Pasig','San Juan','Taguig','Valenzuela','Pateros',
    'Angeles, Pampanga','San Fernando, Pampanga','Mabalacat, Pampanga','Olongapo, Zambales','Iba, Zambales','Balanga, Bataan','Malolos, Bulacan','Meycauayan, Bulacan','San Jose del Monte, Bulacan','Baliuag, Bulacan',
    'Cabanatuan, Nueva Ecija','Gapan, Nueva Ecija','San Jose, Nueva Ecija','Tarlac City, Tarlac','Dagupan, Pangasinan','San Carlos, Pangasinan','Urdaneta, Pangasinan','Alaminos, Pangasinan','Lingayen, Pangasinan',
    'Baguio, Benguet','La Trinidad, Benguet','Laoag, Ilocos Norte','Vigan, Ilocos Sur','San Fernando, La Union','Tuguegarao, Cagayan','Aparri, Cagayan','Ilagan, Isabela','Santiago, Isabela','Cauayan, Isabela','Bayombong, Nueva Vizcaya',
    'Batangas City, Batangas','Lipa, Batangas','Tanauan, Batangas','Calamba, Laguna','Santa Rosa, Laguna','Biñan, Laguna','San Pablo, Laguna','Los Baños, Laguna','Cabuyao, Laguna','San Pedro, Laguna','Santa Cruz, Laguna',
    'Dasmariñas, Cavite','Bacoor, Cavite','Imus, Cavite','Cavite City, Cavite','General Trias, Cavite','Tagaytay, Cavite','Trece Martires, Cavite','Antipolo, Rizal','Cainta, Rizal','Taytay, Rizal','Rodriguez, Rizal',
    'Lucena, Quezon','Tayabas, Quezon','Calapan, Oriental Mindoro','San Jose, Occidental Mindoro','Puerto Princesa, Palawan','Romblon, Romblon','Naga, Camarines Sur','Iriga, Camarines Sur','Legazpi, Albay','Tabaco, Albay','Sorsogon City, Sorsogon','Masbate City, Masbate','Daet, Camarines Norte','Virac, Catanduanes',
    'Cebu City, Cebu','Mandaue, Cebu','Lapu-Lapu, Cebu','Talisay, Cebu','Danao, Cebu','Toledo, Cebu','Carcar, Cebu','Bogo, Cebu','Tagbilaran, Bohol','Dumaguete, Negros Oriental','Bais, Negros Oriental',
    'Bacolod, Negros Occidental','Silay, Negros Occidental','Bago, Negros Occidental','Kabankalan, Negros Occidental','Sagay, Negros Occidental','Iloilo City, Iloilo','Passi, Iloilo','Roxas City, Capiz','Kalibo, Aklan','Malay (Boracay), Aklan','San Jose, Antique',
    'Tacloban, Leyte','Ormoc, Leyte','Baybay, Leyte','Maasin, Southern Leyte','Calbayog, Samar','Catbalogan, Samar','Borongan, Eastern Samar','Catarman, Northern Samar',
    'Davao City, Davao del Sur','Digos, Davao del Sur','Tagum, Davao del Norte','Panabo, Davao del Norte','Mati, Davao Oriental','General Santos, South Cotabato','Koronadal, South Cotabato','Kidapawan, Cotabato','Cotabato City, Maguindanao',
    'Tacurong, Sultan Kudarat','Isulan, Sultan Kudarat','Zamboanga City, Zamboanga del Sur','Pagadian, Zamboanga del Sur','Dipolog, Zamboanga del Norte','Dapitan, Zamboanga del Norte','Oroquieta, Misamis Occidental','Ozamiz, Misamis Occidental',
    'Cagayan de Oro, Misamis Oriental','Gingoog, Misamis Oriental','Iligan, Lanao del Norte','Marawi, Lanao del Sur','Valencia, Bukidnon','Malaybalay, Bukidnon','Butuan, Agusan del Norte','Cabadbaran, Agusan del Norte',
    'Surigao City, Surigao del Norte','Bislig, Surigao del Sur','Tandag, Surigao del Sur','Jolo, Sulu','Bongao, Tawi-Tawi','Lamitan, Basilan'
  ];
  const BUILTIN_TEMPLATE = { id: 'standard', name: 'Standard ' + COURIER + ' delivery', steps: [
    { stage: 'confirmed', description: 'Order confirmed' }, { stage: 'preparing', description: 'Item checked and being packed' },
    { stage: 'preparing', description: 'Packed and ready for pickup' }, { stage: 'picked_up', description: 'Picked up by ' + COURIER },
    { stage: 'in_transit', description: 'Arrived at sorting hub' }, { stage: 'in_transit', description: 'Departed sorting hub' },
    { stage: 'in_transit', description: 'Arrived at destination hub' }, { stage: 'out_for_delivery', description: 'Out for delivery' }, { stage: 'delivered', description: 'Delivered' }
  ] };
  const presetsRef = doc(db, 'counters', 'shipmentPresets');   // admin-only (covered by the counters rule)
  let shipPresets = { templates: null, locations: [] };
  const cleanTemplates = (arr) => (Array.isArray(arr) ? arr : []).slice(0, 20).map((t, i) => ({
    id: String(t && t.id || 't' + i).slice(0, 30), name: String(t && t.name || 'Default steps').slice(0, 40),
    steps: (Array.isArray(t && t.steps) ? t.steps : []).slice(0, 30).filter(x => x && stageIdx(x.stage) >= 0).map(x => ({ stage: x.stage, description: String(x.description || '').slice(0, 160) }))
  })).filter(t => t.steps.length);
  async function loadShipPresets(){
    try{
      const d = (await getDoc(presetsRef)).data() || {};
      const t = cleanTemplates(d.templates);
      shipPresets = { templates: t.length ? t : null, locations: (Array.isArray(d.locations) ? d.locations : []).filter(x => typeof x === 'string' && x.trim()).slice(0, 200) };
    } catch(err){ console.error('Shipment presets unavailable:', err); }
  }
  const templatesList = () => shipPresets.templates || [BUILTIN_TEMPLATE];
  async function persistPresets(){
    await setDoc(presetsRef, { templates: templatesList(), locations: shipPresets.locations, updatedAt: new Date().toISOString() });
  }
  function composeLocation(place, facility){
    const p = String(place || '').trim(); if (!p) return '';
    if (!facility || FACILITY_RE.test(p)) return p;
    return p + ' ' + facility;
  }


  const DEFAULT_TEXT = ['Order confirmed', 'Item checked and being packed', 'Picked up by ' + COURIER, 'In transit to next facility', 'Out for delivery', 'Delivered'];
  const SHORT = ['Confirmed', 'Preparing', 'Picked up', 'In transit', 'Out for delivery', 'Delivered'];
  const srcFor = (stage, m) => (stageIdx(stage) <= 1 || (m && m !== 'jnt')) ? 'vestige' : 'jnt';
  // ----- delivery method: J&T Express (default), Handover / meet-up, or another courier -----
  const METHOD_LABEL = { jnt: 'J&T Express', handover: 'Handover / meet-up', other: 'Other courier' };
  const methodOf = (x) => (x && x.deliveryMethod) || 'jnt';
  const stageList = (m) => m === 'handover' ? [0, 1, 5] : [0, 1, 2, 3, 4, 5];
  const labelFor = (m, k) => m === 'handover' ? (k === 5 ? 'Handed over' : k === 1 ? 'Ready for handover' : SHORT[k]) : SHORT[k];
  const defText = (k, m, cn) => {
    if (m === 'handover'){ if (k === 1) return 'Item checked and packed — ready for handover'; if (k === 5) return 'Handed over to buyer'; }
    const t = DEFAULT_TEXT[k]; return m === 'other' ? t.split(COURIER).join(cn || 'the courier') : t;
  };
  function catalogFor(k, m, cn){
    const g = STATUS_CATALOG[k].items;
    if (m === 'handover'){ if (k === 1) return ['Item checked and packed — ready for handover', 'Waiting for the meet-up / pickup']; if (k === 5) return ['Handed over to buyer', 'Handed over — received by authorized representative']; }
    return m === 'other' ? g.map(t => t.split(COURIER).join(cn || 'the courier')) : g;
  }
  const isOpen = (x) => x.status !== 'delivered';
  const pName = (p) => [p.brand, p.productName].filter(Boolean).join(' ') || p.sku || 'Vestige piece';
  let readyItems = [], readyGroups = [], claimedList = [], claimMap = new Map();

  // ---- Lean loading: nothing is read until it is needed ----
  //   Ready to ship  → only the Claimed products + the few shipments that contain them
  //   In progress    → only shipments that are not delivered (a short list)
  //   Delivered      → loaded only when that tab is opened; its count is a cheap aggregate
  //   Search         → loads everything once (cached for 5 minutes, cleared after any save)
  const shipStore = new Map(), chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
  let shipCounts = { delivered: null }, shipSets = {}, shipSearchReady = false, shipLoading = false;
  const syncShips = () => { ships = [...shipStore.values()].sort((x, y) => String(y.lastUpdated || '').localeCompare(String(x.lastUpdated || ''))); };
  async function privFor(ids){
    const need = ids.filter(id => !shipPriv[id]);
    for (const part of chunk(need, 30)){
      const snap = await getDocs(query(shipPrivCol, where(documentId(), 'in', part)));
      snap.docs.forEach(d => { shipPriv[d.id] = d.data(); });
    }
  }
  async function loadShipSet(kind){            // 'active' | 'delivered'
    const docs = await cached('shipset:' + kind, async () => (await getDocs(query(shipCol, where('status', kind === 'active' ? '!=' : '==', 'delivered')))).docs);
    docs.forEach(d => shipStore.set(d.id, { ...d.data(), orderNo: d.id }));
    await cached('shipsetpriv:' + kind, () => privFor(docs.map(d => d.id)));
    shipSets[kind] = docs.map(d => d.id); syncShips();
  }
  async function loadClaimed(){
    const c = _cache.catalog;
    if (c && c.ver === WRITE_VER && Date.now() - c.at < CACHE_MS){ return (await fetchAllProducts()).filter(p => p.status === 'Claimed'); }   // already in memory: free
    return cached('claimedProducts', async () => {
      const snap = await getDocs(query(productsCol, where('status', '==', 'Claimed')));
      const privMap = {};
      for (const part of chunk(snap.docs.map(d => d.id), 30)){
        (await getDocs(query(privateCol, where(documentId(), 'in', part)))).docs.forEach(d => { privMap[d.id] = d.data(); });
      }
      return snap.docs.map(d => withPrivate(d, privMap));
    });
  }
  async function loadReady(){
    const claimed = await loadClaimed(), used = new Set();
    await cached('claimedUsed', async () => {
      for (const part of chunk(claimed.map(p => p.id), 30)){
        const snap = await getDocs(query(shipPrivCol, where('productIds', 'array-contains-any', part)));
        snap.docs.forEach(d => { shipPriv[d.id] = d.data(); });
      }
    });
    claimedList = claimed; claimMap = new Map(claimed.map(p => [p.id, p]));
    Object.values(shipPriv).forEach(p => (p.productIds || []).forEach(id => used.add(id)));
    readyItems = claimed.filter(p => !used.has(p.id));
  }
  function recomputeReady(){
    const used = new Set(); Object.values(shipPriv).forEach(p => (p.productIds || []).forEach(id => used.add(id)));
    readyItems = claimedList.filter(p => !used.has(p.id));
  }
  // Apply a save/removal to what is already on screen — no re-read, so the card updates on the first click.
  function localSave(pub, priv, prevStatus){
    shipStore.set(pub.orderNo, pub); shipPriv[pub.orderNo] = priv;
    const del = pub.status === 'delivered', was = prevStatus === 'delivered';
    ['active', 'delivered'].forEach(k => { if (!shipSets[k]) return; shipSets[k] = shipSets[k].filter(id => id !== pub.orderNo); if ((k === 'delivered') === del) shipSets[k].push(pub.orderNo); });
    if (shipCounts.delivered != null){ if (del && !was) shipCounts.delivered++; if (!del && was) shipCounts.delivered = Math.max(0, shipCounts.delivered - 1); }
    recomputeReady(); syncShips();
  }
  function localRemove(no){
    const was = (shipStore.get(no) || {}).status === 'delivered';
    shipStore.delete(no); delete shipPriv[no];
    ['active', 'delivered'].forEach(k => { if (shipSets[k]) shipSets[k] = shipSets[k].filter(id => id !== no); });
    if (was && shipCounts.delivered != null) shipCounts.delivered = Math.max(0, shipCounts.delivered - 1);
    recomputeReady(); syncShips();
  }
  // Light refresh used when the view opens, after a save, and by the Overview.
  async function loadShipments(){
    if (shipLoading) return; shipLoading = true;
    try{
      await Promise.all([loadReady(), loadShipSet('active')]);
      try{ shipCounts.delivered = (await cached('deliveredCount', async () => (await getCountFromServer(query(shipCol, where('status', '==', 'delivered')))).data().count)); } catch(err){ shipCounts.delivered = shipSets.delivered ? shipSets.delivered.length : null; }
      document.getElementById('shipBlocked').style.display = 'none';
    } catch(err){
      console.error('Shipments unavailable:', err);
      document.getElementById('shipBlocked').style.display = 'block';
    } finally { shipLoading = false; }
    try{ if (shipChip === 'delivered') await loadShipSet('delivered'); } catch(err){ console.error(err); }
    renderShipments();
  }
  async function loadEverything(){               // for search / the All tab
    await Promise.all([loadShipments(), cached('shipsAll', async () => {
      const [a, b] = await readShips();
      a.docs.forEach(d => shipStore.set(d.id, { ...d.data(), orderNo: d.id }));
      b.docs.forEach(d => { shipPriv[d.id] = d.data(); });
    })]);
    syncShips(); shipSearchReady = true;
  }

  function resetShipData(){ shipStore.clear(); shipPriv = {}; shipSets = {}; shipSearchReady = false; shipCounts.delivered = null; ships = []; }
  // ----- claim date / batch of a shipment or item, filters and sorting -----
  let shipFilter = { from: '', to: '', batch: 'all', sort: 'new' };
  const dayOf = (iso) => iso ? toLocalInput(iso).slice(0, 10) : '';
  const batchKey = (b) => b ? String(b.controlNo != null ? b.controlNo : 'n' + (b.batchNumber || '')) : 'none';
  const batchLabel = (b) => b ? `${b.batchName || 'Batch ' + (b.batchNumber || '—')} · Control ${fmtControl(b.controlNo)}` : 'No batch (direct sale)';
  const filtersOn = () => !!(shipFilter.from || shipFilter.to || shipFilter.batch !== 'all');
  function passes(at, b){
    const d = dayOf(at);
    if (shipFilter.from && (!d || d < shipFilter.from)) return false;
    if (shipFilter.to && (!d || d > shipFilter.to)) return false;
    return shipFilter.batch === 'all' || batchKey(b) === shipFilter.batch;
  }
  function claimOf(no){
    const pv = shipPriv[no] || {}, ps = (pv.productIds || []).map(id => claimMap.get(id)).filter(Boolean);
    const at = ps.map(p => p.claimedAt).filter(Boolean).sort()[0] || pv.claimedAt || '';
    const b = (ps.find(p => p.claimedBatch) || {}).claimedBatch || pv.batch || null;
    return { at, batch: b };
  }
  const cmpAt = (a, b, dir) => !a && !b ? 0 : !a ? 1 : !b ? -1 : (dir === 'old' ? a.localeCompare(b) : b.localeCompare(a));
  function shipCard(x){
    const m = methodOf(x), list = stageList(m), cur = Math.max(0, stageIdx(x.status)), nowK = Math.max(...list.filter(k => k <= cur)), nextK = list.find(k => k > cur);
    const buyer = (shipPriv[x.orderNo] || {}).buyer || '', cl = claimOf(x.orderNo);
    const names = (x.items || []).map(it => it.name), shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '');
    const steps = list.map(k => `<li class="${k < nowK ? 'done' : k === nowK ? 'now' : ''}"><i></i><span>${esc(labelFor(m, k))}</span></li>`).join('');
    const o = esc(x.orderNo), courier = m === 'other' ? (x.courier || 'Other courier') : 'J&T';
    const track = m === 'handover' ? '<span>Handover — no tracking number needed</span>' : x.trackingNumber ? `${esc(courier)} ${esc(x.trackingNumber)}` : '<span class="sc-warn">No tracking number yet</span>';
    return `<article class="sc" data-ship="${o}">
      <div class="sc-top"><div><span class="sku">${o}</span> &nbsp;${stagePill(x.status)}<span class="mtd mtd-${m}">${esc(m === 'handover' ? 'Handover' : m === 'other' ? (x.courier || 'Other courier') : 'J&T Express')}</span></div><small>Updated ${esc(fmtManila(x.lastUpdated))}</small></div>
      <div class="sc-title">${esc(shown || 'Shipment')}</div>
      <div class="sc-meta">${buyer ? 'Buyer: ' + esc(buyer) + ' · ' : ''}${track}</div>
      <div class="sc-claim">${cl.at ? 'Claimed ' + esc(fmtManila(cl.at)) + ' · ' : ''}${esc(batchLabel(cl.batch))}</div>
      <ol class="stepper" aria-label="Progress" style="grid-template-columns:repeat(${list.length},1fr)">${steps}</ol>
      <div class="sc-foot">${nextK !== undefined ? `<button type="button" class="btn btn-gold" data-next="${o}">Mark as ${esc(labelFor(m, nextK))}</button>` : `<span class="sc-done">✓ ${m === 'handover' ? 'Handed over' : 'Delivered'}${x.deliveredAt ? ' · ' + esc(fmtManila(x.deliveredAt)) : ''}</span>`}
        <div class="acts"><button type="button" class="btn btn-outline" data-open="${o}">Details &amp; history</button>${nextK !== undefined ? `<button type="button" class="btn btn-outline sc-undo" data-undo="${o}" title="Created by mistake? Put these items back in Ready to ship">↩ Back to Ready to ship</button>` : ''}</div></div>
    </article>`;
  }
  function groupHtml(items){
    const by = new Map();
    items.forEach(p => { const k = (p.soldTo || '').trim().toLowerCase(); if (!by.has(k)) by.set(k, { buyer: (p.soldTo || '').trim(), items: [] }); by.get(k).items.push(p); });
    const stamp = (g, dir) => { const a = g.items.map(p => p.claimedAt || '').filter(Boolean).sort(); return a.length ? a[dir === 'old' ? 0 : a.length - 1] : ''; };
    readyGroups = [...by.values()].sort((a, b) => shipFilter.sort === 'buyer' ? a.buyer.localeCompare(b.buyer) : cmpAt(stamp(a, shipFilter.sort), stamp(b, shipFilter.sort), shipFilter.sort));
    readyGroups.forEach(g => g.items.sort((a, b) => cmpAt(a.claimedAt, b.claimedAt, shipFilter.sort === 'old' ? 'old' : 'new')));
    const bar = `<div class="rd-bar"><label class="rd-all"><input type="checkbox" id="rdAllGlobal"> Select all (${items.length})</label><span class="cnt" id="rdCount">0 selected</span><button type="button" class="btn btn-outline btn-xs" id="rdClear" disabled>Unselect all</button></div>`;
    return bar + readyGroups.map((g, gi) => `<section class="rd-card" data-grp="${gi}">
      <div class="rd-head"><div><b>${esc(g.buyer || 'No buyer name')}</b><small>${g.items.length} claimed item${g.items.length === 1 ? '' : 's'} · tick the items that ship together as one parcel</small></div>
        <label class="rd-all"><input type="checkbox" data-rd-all> Select all</label></div>
      ${g.items.map(p => `<label class="rd-item"><input type="checkbox" data-rd="${esc(p.id)}">${(p.images || [])[0] ? `<img src="${esc(p.images[0])}" alt="" loading="lazy">` : '<span class="noimg"></span>'}<span><b>${esc(pName(p))}</b><small>${esc(p.sku || '')}</small><small class="when">${p.claimedAt ? 'Claimed ' + esc(fmtManila(p.claimedAt)) + ' · ' : ''}${esc(batchLabel(p.claimedBatch))}</small></span></label>`).join('')}
      <div class="rd-foot"><div class="rd-opts">
          <select class="rd-method" aria-label="Delivery method"><option value="jnt">J&amp;T Express</option><option value="handover">Handover / meet-up</option><option value="other">Other courier</option></select>
          <input class="rd-courier" type="text" maxlength="30" autocomplete="off" placeholder="Courier name (e.g. LBC)" aria-label="Courier name" hidden>
          <input class="rd-track" type="text" maxlength="30" autocomplete="off" placeholder="J&amp;T tracking number (optional — add it later)" aria-label="Tracking number"></div>
        <button type="button" class="btn btn-gold" data-rd-create="${gi}" disabled>Select items to ship</button></div>
    </section>`).join('');
  }
  const readyHtml = () => {
    const list = readyItems.filter(p => passes(p.claimedAt, p.claimedBatch));
    if (!readyItems.length) return '<div class="empty-state">Nothing is waiting to ship. Items marked <b>Claimed</b> (with a buyer) in Products show up here.</div>';
    return list.length ? groupHtml(list) : '<div class="empty-state">No claimed items match these filters. <button type="button" class="btn btn-outline btn-xs" data-sf-clear>Clear filters</button></div>';
  };
  const shipHaystack = (x) => { const c = claimOf(x.orderNo); return [x.orderNo, x.trackingNumber, x.courier, (x.items || []).map(i => i.name + ' ' + (i.sku || '')).join(' '), (shipPriv[x.orderNo] || {}).buyer, batchLabel(c.batch)].join(' ').toLowerCase(); };
  const readyHay = (p) => [p.sku, p.brand, p.productName, p.soldTo, batchLabel(p.claimedBatch)].join(' ').toLowerCase();
  const shipPass = (x) => { const c = claimOf(x.orderNo); return passes(c.at, c.batch); };
  function shipSort(rows){
    const k = shipFilter.sort, v = (x) => claimOf(x.orderNo).at || x.orderedAt || '';
    return [...rows].sort((a, b) => k === 'buyer' ? String((shipPriv[a.orderNo] || {}).buyer || '~').localeCompare(String((shipPriv[b.orderNo] || {}).buyer || '~')) : k === 'updated' ? String(b.lastUpdated || '').localeCompare(String(a.lastUpdated || '')) : cmpAt(v(a), v(b), k));
  }
  let shipTimer = null, batchSig = '';
  function syncFilterBar(shown, total){
    const bar = document.getElementById('shipFilters');
    bar.hidden = !(shipChip || shipQ.trim());
    if (bar.hidden) return;
    const seen = new Map();
    [...claimedList.map(p => p.claimedBatch), ...Object.values(shipPriv).map(p => p.batch)].forEach(b => { if (b) seen.set(batchKey(b), b); });
    const opts = [...seen.entries()].sort((a, b) => (b[1].controlNo || 0) - (a[1].controlNo || 0));
    const sig = opts.map(o => o[0]).join('|') + '#' + shipFilter.batch;
    if (sig !== batchSig){
      batchSig = sig;
      document.getElementById('sfBatch').innerHTML = '<option value="all">All batches</option>' + opts.map(([k, b]) => `<option value="${esc(k)}">${esc(batchLabel(b))}</option>`).join('') + '<option value="none">No batch (direct sale)</option>';
      document.getElementById('sfBatch').value = shipFilter.batch;
    }
    document.getElementById('sfFrom').value = shipFilter.from; document.getElementById('sfTo').value = shipFilter.to; document.getElementById('sfSort').value = shipFilter.sort;
    document.getElementById('sfSum').textContent = total == null ? '' : (filtersOn() ? `Showing ${shown} of ${total}` : `${total} shown`);
    document.getElementById('sfClear').disabled = !filtersOn();
  }
  function renderShipments(){
    const delN = shipCounts.delivered, actN = (shipSets.active || []).length;
    const chips = [['ready', 'Ready to ship', readyItems.length], ['active', 'In progress', actN], ['delivered', 'Delivered', delN], ['all', 'All', delN === null ? null : actN + delN]];
    document.getElementById('shipChips').innerHTML = chips.map(([k, l, n]) => `<button type="button" class="bs-chip ${shipChip === k ? 'active' : ''}" data-ship-chip="${k}">${l}${n === null ? '' : `<b>${n}</b>`}</button>`).join('');
    const body = document.getElementById('shipBody'), q = shipQ.trim().toLowerCase();
    if (q){
      if (!shipSearchReady){ body.innerHTML = '<div class="empty-state">Searching…</div>'; syncFilterBar(0, null); return; }
      const ri = readyItems.filter(p => readyHay(p).includes(q) && passes(p.claimedAt, p.claimedBatch)), rows = shipSort(ships.filter(x => shipHaystack(x).includes(q) && shipPass(x)));
      syncFilterBar(ri.length + rows.length, ri.length + rows.length);
      body.innerHTML = (ri.length ? '<h3 class="ship-h">Ready to ship — pick the items, choose how it goes, then create the shipment</h3>' + groupHtml(ri) : '')
        + (rows.length ? '<h3 class="ship-h">Shipments</h3>' + rows.map(shipCard).join('') : '')
        + (!ri.length && !rows.length ? '<div class="empty-state">No claimed item or shipment matches “' + esc(shipQ.trim()) + '”' + (filtersOn() ? ' with these filters.' : '.') + '</div>' : '');
      return;
    }
    if (!shipChip){ syncFilterBar(); body.innerHTML = '<div class="empty-state ship-hint">Search a buyer name, SKU, product name or batch above, or open a list: <b>Ready to ship</b>, <b>In progress</b>, <b>Delivered</b> or <b>All</b>.</div>'; return; }
    if (shipChip === 'ready'){
      const n = readyItems.filter(p => passes(p.claimedAt, p.claimedBatch)).length; syncFilterBar(n, readyItems.length);
      body.innerHTML = readyHtml(); return;
    }
    const base = shipChip === 'active' ? ships.filter(isOpen) : shipChip === 'delivered' ? ships.filter(x => !isOpen(x)) : ships;
    const pool = shipSort(base.filter(shipPass)); syncFilterBar(pool.length, base.length);
    body.innerHTML = pool.length ? pool.map(shipCard).join('') : `<div class="empty-state">${base.length ? 'Nothing matches these filters. <button type="button" class="btn btn-outline btn-xs" data-sf-clear>Clear filters</button>' : 'Nothing here yet.'}</div>`;
  }
  async function pickChip(k){
    shipChip = k; shipQ = ''; document.getElementById('shipSearch').value = ''; renderShipments();
    try{
      if (k === 'delivered' && !(shipSets.delivered)) { document.getElementById('shipBody').innerHTML = '<div class="empty-state">Loading…</div>'; await loadShipSet('delivered'); }
      if (k === 'all'){ document.getElementById('shipBody').innerHTML = '<div class="empty-state">Loading…</div>'; await loadEverything(); }
    } catch(err){ console.error(err); document.getElementById('shipBlocked').style.display = 'block'; }
    if (shipChip === k) renderShipments();
  }
  document.getElementById('shipChips').addEventListener('click', (e) => { const b = e.target.closest('[data-ship-chip]'); if (b) pickChip(b.dataset.shipChip); });
  document.getElementById('shipSearch').addEventListener('input', (e) => {
    shipQ = e.target.value; clearTimeout(shipTimer);
    if (!shipQ.trim()){ renderShipments(); return; }
    shipTimer = setTimeout(async () => {
      if (!shipSearchReady){ renderShipments(); try{ await loadEverything(); } catch(err){ console.error(err); document.getElementById('shipBlocked').style.display = 'block'; } }
      renderShipments();
    }, 350);
  });
  document.getElementById('shipReload').addEventListener('click', async () => {
    Object.keys(_cache).forEach(k => delete _cache[k]); resetShipData();
    await loadShipments();
    if (shipChip === 'delivered' || shipChip === 'all') await pickChip(shipChip);
  });
  document.getElementById('shipNewBtn').addEventListener('click', () => pickChip('ready'));
  // filters
  const sfEl = (id) => document.getElementById(id);
  const clearFilters = () => { shipFilter = { ...shipFilter, from: '', to: '', batch: 'all' }; renderShipments(); };
  sfEl('shipFilters').addEventListener('change', (e) => {
    if (e.target.id === 'sfFrom') shipFilter.from = e.target.value;
    else if (e.target.id === 'sfTo') shipFilter.to = e.target.value;
    else if (e.target.id === 'sfBatch') shipFilter.batch = e.target.value;
    else if (e.target.id === 'sfSort') shipFilter.sort = e.target.value;
    if (shipFilter.from && shipFilter.to && shipFilter.from > shipFilter.to){ [shipFilter.from, shipFilter.to] = [shipFilter.to, shipFilter.from]; }
    renderShipments();
  });
  sfEl('shipFilters').addEventListener('click', (e) => {
    const r = e.target.closest('[data-sf-range]');
    if (r){ const today = dayOf(new Date().toISOString()), n = Number(r.dataset.sfRange); shipFilter.to = today; shipFilter.from = n ? dayOf(new Date(new Date(today + 'T00:00:00+08:00').getTime() - n * 864e5).toISOString()) : today; renderShipments(); return; }
    if (e.target.closest('#sfClear')) clearFilters();
  });

  // ----- ready-to-ship selection -----
  const shipBodyEl = document.getElementById('shipBody');
  function syncReady(){
    const cards = [...shipBodyEl.querySelectorAll('.rd-card')]; let total = 0, sel = 0;
    cards.forEach(card => {
      const boxes = [...card.querySelectorAll('[data-rd]')], n = boxes.filter(c => c.checked).length, all = card.querySelector('[data-rd-all]');
      total += boxes.length; sel += n;
      boxes.forEach(c => c.closest('.rd-item').classList.toggle('rd-sel', c.checked));
      if (all){ all.checked = n === boxes.length && n > 0; all.indeterminate = n > 0 && n < boxes.length; }
      const btn = card.querySelector('[data-rd-create]'); btn.disabled = !n;
      btn.textContent = !n ? 'Select items to ship' : n > 1 ? `Create shipment (${n} items)` : 'Create shipment (1 item)';
    });
    const g = document.getElementById('rdAllGlobal'), c = document.getElementById('rdCount'), x = document.getElementById('rdClear');
    if (g){ g.checked = total > 0 && sel === total; g.indeterminate = sel > 0 && sel < total; }
    if (c) c.textContent = sel ? `${sel} of ${total} selected` : 'None selected';
    if (x) x.disabled = !sel;
  }
  shipBodyEl.addEventListener('change', (e) => {
    if (e.target.id === 'rdAllGlobal') shipBodyEl.querySelectorAll('[data-rd]').forEach(c => { c.checked = e.target.checked; });
    else if (e.target.matches('[data-rd-all]')) e.target.closest('.rd-card').querySelectorAll('[data-rd]').forEach(c => { c.checked = e.target.checked; });
    else if (e.target.matches('.rd-method')){
      const card = e.target.closest('.rd-card'), m = e.target.value, tr = card.querySelector('.rd-track'), cn = card.querySelector('.rd-courier');
      tr.hidden = m === 'handover'; cn.hidden = m !== 'other';
      tr.placeholder = (m === 'other' ? 'Tracking number' : 'J&T tracking number') + ' (optional — add it later)';
    }
    else if (!e.target.matches('[data-rd]')) return;
    syncReady();
  });
  shipBodyEl.addEventListener('click', async (e) => {
    let el;
    if (e.target.closest('#rdClear')){ shipBodyEl.querySelectorAll('[data-rd]').forEach(c => { c.checked = false; }); syncReady(); return; }
    if (e.target.closest('[data-sf-clear]')){ clearFilters(); return; }
    if ((el = e.target.closest('[data-rd-create]'))){
      const card = el.closest('.rd-card'), ids = [...card.querySelectorAll('[data-rd]:checked')].map(c => c.dataset.rd);
      if (!ids.length) return;
      const method = card.querySelector('.rd-method').value;
      const s = { isNew: true, orderNo: '', method, courierName: method === 'other' ? card.querySelector('.rd-courier').value.trim() : '', trackingNumber: method === 'handover' ? '' : card.querySelector('.rd-track').value, eta: '', events: [], items: [], productIds: [], buyer: '', orderedAt: new Date().toISOString(), picks: new Set(ids), pickList: readyItems };
      const no = await persistShipment(s, el, 'created');
      if (no){ shipChip = 'active'; shipQ = ''; document.getElementById('shipSearch').value = ''; renderShipments(); }
    }
    else if ((el = e.target.closest('[data-next]'))) quickAdvance(el.dataset.next, el);
    else if ((el = e.target.closest('[data-undo]'))) undoShipment(el.dataset.undo, el);
    else if ((el = e.target.closest('[data-open]'))) openShipment(el.dataset.open);
  });

  // ----- status helpers -----
  function buildShipObj(orderNo){
    const base = ships.find(x => x.orderNo === orderNo); if (!base) return null;
    const m = methodOf(base);
    return { isNew: false, orderNo, method: m, courierName: m === 'other' ? (base.courier || '') : '', trackingNumber: base.trackingNumber || '', eta: base.estimatedDelivery ? toLocalInput(base.estimatedDelivery).slice(0, 10) : '',
      events: (base.events || []).map(e => ({ ...e })), items: (base.items || []).map(i => ({ ...i })), productIds: (shipPriv[orderNo] || {}).productIds || [],
      buyer: (shipPriv[orderNo] || {}).buyer || '', orderedAt: base.orderedAt, picks: new Set(), pickList: [] };
  }
  const topStage = (evs) => evs.length ? Math.max(...evs.map(e => stageIdx(e.stage))) : -1;
  function applyStatus(s, { stage, text, location, when, fill }){
    const k = stageIdx(stage), list = stageList(s.method);
    if (fill) for (let i = 0; i < k; i++){
      if (list.includes(i) && !s.events.some(e => stageIdx(e.stage) === i)) s.events.push({ stage: SHIP_STAGES[i].key, description: defText(i, s.method, s.courierName), location: null, timestamp: null, source: srcFor(SHIP_STAGES[i].key, s.method) });
    }
    s.events.push({ stage, description: text, location: location || null, timestamp: when, source: srcFor(stage, s.method) });
  }
  const busyShip = new Set();
  async function quickAdvance(orderNo, btn){
    if (busyShip.has(orderNo)) return; busyShip.add(orderNo);
    try{
      const s = buildShipObj(orderNo); if (!s) return;
      const cur = topStage(s.events), next = stageList(s.method).find(k => k > cur); if (next === undefined) return;
      if (next >= 2 && s.method !== 'handover' && !trackKey(s.trackingNumber)){
        await openShipment(orderNo, { focusTrack: true });
        showToast({ type: 'err', title: 'Tracking number needed', message: 'Add the tracking number, or switch this shipment to Handover, then press Post update.', duration: 6000 }); return;
      }
      applyStatus(s, { stage: SHIP_STAGES[next].key, text: defText(next, s.method, s.courierName), when: new Date().toISOString(), fill: true });
      await persistShipment(s, btn, 'updated', `Marked as ${labelFor(s.method, next)}`);
    } finally { busyShip.delete(orderNo); }
  }
  // Put a shipment's items back into Ready to ship (for a Create shipment pressed by mistake).
  async function undoShipment(no, btn){
    const x = ships.find(v => v.orderNo === no); if (!x || busyShip.has(no)) return;
    const pv = shipPriv[no] || {}, ids = pv.productIds || [], n = ids.length || (x.items || []).length;
    if (!confirm(`Return ${n} item${n === 1 ? '' : 's'} to Ready to ship?\n\nShipment ${no} will be removed and its tracking link will stop working. The items stay Claimed, and you can create the shipment again.`)) return;
    busyShip.add(no); const label = btn ? btn.textContent : ''; if (btn){ btn.disabled = true; btn.textContent = 'Returning…'; }
    try{
      const t = trackKey(x.trackingNumber);
      await runTransaction(db, async (tx) => {
        const priv = []; if (t) for (const id of ids) priv.push([id, await tx.get(doc(db, 'productPrivate', id))]);
        tx.delete(doc(db, 'shipments', no)); tx.delete(doc(db, 'shipmentPrivate', no)); if (t) tx.delete(doc(db, 'shipmentIndex', t));
        const now = new Date().toISOString();
        for (const [id, snap] of priv) if (snap.exists()){ const d = { ...snap.data() }; delete d.waybill; d.updatedAt = now; tx.set(doc(db, 'productPrivate', id), d); }
      });
      if (sh) closeShipment();
      localRemove(no); shipChip = 'ready'; shipQ = ''; document.getElementById('shipSearch').value = ''; renderShipments();
      showToast({ type: 'ok', title: 'Back in Ready to ship', message: `${n} item${n === 1 ? ' is' : 's are'} ready to ship again. ${no} was removed.`, duration: 6000 });
    } catch(err){
      console.error(err); showToast({ type: 'err', title: 'Could not undo', message: err && err.code === 'permission-denied' ? 'Firestore rules do not allow this.' : 'Check your connection and try again.', duration: 7000 });
      if (btn && btn.isConnected){ btn.disabled = false; btn.textContent = label; }
    } finally { busyShip.delete(no); }
  }

  // ----- details modal -----
  const shipOverlay = document.getElementById('shipOverlay');
  async function openShipment(orderNo, opts = {}){
    const s = buildShipObj(orderNo); if (!s) return;
    sh = s;
    const cur = topStage(sh.events);
    sh.sel = SHIP_STAGES[stageList(sh.method).find(k => k > cur) ?? 5].key; sh.dirty = false;
    await loadShipPresets();
    document.getElementById('shipTitle').textContent = `Shipment ${sh.orderNo}`;
    document.getElementById('shipSub').textContent = 'Post a status update, fix the tracking number, or review the history.';
    document.getElementById('shipDelete').style.display = '';
    document.getElementById('shipCopy').style.display = '';
    renderShipDetail();
    shipOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
    if (opts.focusTrack) setTimeout(() => { const t = document.getElementById('shTrack'); if (t) t.focus(); }, 30);
  }
  function closeShipment(){ shipOverlay.classList.remove('open'); document.body.style.overflow = ''; sh = null; }
  function renderShipDetail(){
    const cur = topStage(sh.events);
    const evs = [...sh.events].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
    document.getElementById('shipBodyForm').innerHTML = `
      <div class="ship-sec"><h3>Items</h3><div class="ship-pick">${sh.items.map(i => `<label style="cursor:default;"><span><b>${esc(i.name)}</b><small>${esc(i.sku || '')}${sh.buyer ? ' · Buyer: ' + esc(sh.buyer) : ''}</small></span></label>`).join('')}</div></div>
      <div class="ship-sec"><h3>Update status</h3>
        <p class="fld-note" style="margin:0;">Now: ${cur >= 0 ? stagePill(SHIP_STAGES[cur].key) : '—'} &nbsp;Pick the new status:</p>
        <div class="stg-row" id="stgRow" ${sh.method === 'handover' ? 'style="grid-template-columns:repeat(3,1fr)"' : ''}>${SHIP_STAGES.map((st, k) => stageList(sh.method).includes(k) ? `<button type="button" class="stg-btn ${st.key === sh.sel ? 'on' : ''} ${k === cur ? 'cur' : ''}" data-stage="${st.key}" aria-pressed="${st.key === sh.sel}">${esc(labelFor(sh.method, k))}</button>` : '').join('')}</div>
        <label for="evStatus">What happened</label><select id="evStatus"></select>
        <div id="evCustomRow" hidden style="margin-top:10px;"><label for="evCustomText">Your status text</label><input id="evCustomText" type="text" maxlength="160" placeholder="e.g. Parcel rerouted due to typhoon"></div>
        <details class="more"><summary>Add a location or change the time (optional)</summary>
          <div class="ship-add">
            <div class="span3 loc-row">
              <div><label for="evPlace">Location <span style="text-transform:none;letter-spacing:0;">(search city or province, or type your own)</span></label>
                <input id="evPlace" type="text" list="phPlaces" maxlength="80" autocomplete="off" placeholder="e.g. Quezon City"></div>
              <div><label for="evFac">Facility</label><select id="evFac">${FACILITIES.map((f, i) => `<option value="${esc(f)}" ${i === 0 ? 'selected' : ''}>${esc(f)}</option>`).join('')}<option value="">(use text as typed)</option></select></div>
              <div class="loc-save"><button type="button" class="btn btn-outline" id="evSaveLoc" title="Save this location for next time">☆ Save</button></div>
            </div>
            <datalist id="phPlaces">${[...shipPresets.locations, ...PH_PLACES].map(p => `<option value="${esc(p)}"></option>`).join('')}</datalist>
            <div class="span3"><label for="evWhen">Date &amp; time (Manila)</label><input id="evWhen" type="datetime-local" value="${esc(toLocalInput(new Date().toISOString()))}"></div>
          </div>
        </details>
        <label class="chk"><input type="checkbox" id="evFill" checked> Fill in skipped steps automatically</label>
        <button type="button" class="btn btn-gold" id="stPost">Post update</button>
      </div>
      <div class="ship-sec"><h3>Delivery method</h3>
        <div class="mtd-seg" role="radiogroup" aria-label="Delivery method">${Object.keys(METHOD_LABEL).map(k => `<button type="button" class="mtd-opt ${sh.method === k ? 'on' : ''}" data-method="${k}" role="radio" aria-checked="${sh.method === k}">${esc(METHOD_LABEL[k])}</button>`).join('')}</div>
        ${sh.method === 'handover' ? '<p class="fld-note" style="margin-top:0;">No tracking number needed. The buyer\'s tracking page shows Confirmed → Preparing → Handed over. Press <b>Save changes</b> after switching.</p>' : ''}
        <div class="ship-grid">
          ${sh.method === 'other' ? `<div><label for="shCourier">Courier name</label><input id="shCourier" type="text" maxlength="30" autocomplete="off" value="${esc(sh.courierName)}" placeholder="e.g. LBC, Lalamove"></div>` : ''}
          ${sh.method !== 'handover' ? `<div><label for="shTrack">${sh.method === 'other' ? 'Tracking number' : 'J&amp;T tracking number'}</label><input id="shTrack" type="text" maxlength="30" autocomplete="off" value="${esc(sh.trackingNumber)}" placeholder="Add when the courier gives you the waybill"></div>` : ''}
          <div><label for="shEta">${sh.method === 'handover' ? 'Meet-up date (optional)' : 'Estimated delivery (optional)'}</label><input id="shEta" type="date" value="${esc(sh.eta)}"></div>
        </div>
        <p class="fld-note" style="margin-top:10px;">Public link for the buyer:</p><div class="ship-url">${esc(trackUrl(sh.orderNo))}</div>
      </div>
      <div class="ship-sec"><h3>History</h3>
        <ul class="ship-ev" id="shEvents">${evs.length ? evs.map(e => `<li><div class="grow"><b>${esc(stageTitle(e.stage))}</b> — ${esc(e.description || '')}<small>${e.timestamp ? esc(fmtManila(e.timestamp)) : 'time not recorded'}${e.location ? ' · ' + esc(e.location) : ''} · ${e.source === 'jnt' ? 'From J&T' : 'Vestige'}</small></div><button type="button" class="icon-btn" data-ev-del="${sh.events.indexOf(e)}" aria-label="Remove step">✕</button></li>`).join('') : '<li><div class="grow"><small>No steps yet.</small></div></li>'}</ul>
        ${sh.dirty ? '<p class="gate-note-lite">Removed steps are saved when you press <b>Save changes</b>.</p>' : ''}
        <p class="fld-note">Don't enter buyer names, addresses or phone numbers — everything here is visible to anyone with the order number. Never invent times or locations.</p>
      </div>
      ${sh.method === 'handover' ? '' : `<details class="more ship-sec"><summary>Default step sets (advanced)</summary>
        <div class="ds-row">
          <div><label for="dsTpl">Step set</label><select id="dsTpl">${templatesList().map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select></div>
          <div><label for="dsUpTo">Current status</label><select id="dsUpTo"></select></div>
          <div class="ds-btns"><button type="button" class="btn btn-outline" id="dsApply">Apply &amp; save</button><button type="button" class="btn btn-outline" id="dsManage">Manage</button></div>
        </div>
        <p class="fld-note" style="margin-top:8px;">Adds every step of the set up to the one you choose in one go (earlier steps show no time).</p>
      </details>`}`;
    fillStatusOptions();
    const tplSel = document.getElementById('dsTpl'); if (!tplSel) return;
    const fillUpTo = () => {
      const t = templatesList().find(x => x.id === tplSel.value) || templatesList()[0];
      document.getElementById('dsUpTo').innerHTML = t.steps.map((st, i) => `<option value="${i}">${i + 1}. ${esc(st.description)}</option>`).join('');
    };
    tplSel.addEventListener('change', fillUpTo); fillUpTo();
  }
  function fillStatusOptions(){
    const items = catalogFor(stageIdx(sh.sel), sh.method, sh.courierName), sel = document.getElementById('evStatus');
    sel.innerHTML = items.map((t, i) => `<option value="${i}">${esc(t)}</option>`).join('') + '<option value="custom">✎ Custom status…</option>';
    const d = items.indexOf(defText(stageIdx(sh.sel), sh.method, sh.courierName)); sel.value = String(d < 0 ? 0 : d);
    document.getElementById('evCustomRow').hidden = true;
  }
  const shForm = document.getElementById('shipBodyForm');
  shForm.addEventListener('change', (e) => {
    if (!sh) return;
    if (e.target.id === 'evStatus') document.getElementById('evCustomRow').hidden = e.target.value !== 'custom';
  });
  shForm.addEventListener('input', (e) => {
    if (!sh) return;
    if (e.target.id === 'shTrack') sh.trackingNumber = e.target.value;
    if (e.target.id === 'shCourier') sh.courierName = e.target.value;
    if (e.target.id === 'shEta') sh.eta = e.target.value;
  });
  shForm.addEventListener('click', async (e) => {
    if (!sh) return;
    let el;
    if ((el = e.target.closest('[data-stage]'))){
      sh.sel = el.dataset.stage;
      shForm.querySelectorAll('.stg-btn').forEach(b => { const on = b.dataset.stage === sh.sel; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
      fillStatusOptions(); return;
    }
    if ((el = e.target.closest('[data-method]'))){
      sh.method = el.dataset.method; const L = stageList(sh.method);
      if (!L.includes(stageIdx(sh.sel))) sh.sel = SHIP_STAGES[L.find(k => k > topStage(sh.events)) ?? 5].key;
      renderShipDetail(); return;
    }
    if ((el = e.target.closest('[data-ev-del]'))){ sh.events.splice(Number(el.dataset.evDel), 1); sh.dirty = true; renderShipDetail(); return; }
    const place = () => composeLocation(document.getElementById('evPlace').value, document.getElementById('evFac').value);
    if (e.target.closest('#stPost')){
      const v = document.getElementById('evStatus').value;
      const text = v === 'custom' ? document.getElementById('evCustomText').value.trim() : catalogFor(stageIdx(sh.sel), sh.method, sh.courierName)[+v];
      if (!text){ showToast({ type: 'err', title: 'Status needed', message: 'Type your custom status text.' }); return; }
      const when = fromLocalInput(document.getElementById('evWhen').value) || new Date().toISOString();
      const copy = { ...sh, events: sh.events.map(x => ({ ...x })) };
      applyStatus(copy, { stage: sh.sel, text, location: place(), when, fill: document.getElementById('evFill').checked });
      await persistShipment(copy, el || e.target, 'updated', `Updated to ${stageTitle(sh.sel)}`); return;
    }
    if (e.target.closest('#evSaveLoc')){
      const loc = place(); if (!loc){ showToast({ type: 'err', title: 'Nothing to save', message: 'Enter a location first.' }); return; }
      if (shipPresets.locations.some(x => x.toLowerCase() === loc.toLowerCase())){ showToast({ type: 'ok', title: 'Already saved', message: loc }); return; }
      shipPresets.locations = [loc, ...shipPresets.locations].slice(0, 200);
      persistPresets().then(() => showToast({ type: 'ok', title: 'Location saved', message: loc + ' will appear in the search list.' })).catch(() => showToast({ type: 'err', title: 'Not saved', message: 'Check your connection and try again.' }));
      document.getElementById('phPlaces').insertAdjacentHTML('afterbegin', `<option value="${esc(loc)}"></option>`); return;
    }
    if (e.target.closest('#dsApply')){
      const t = templatesList().find(x => x.id === document.getElementById('dsTpl').value) || templatesList()[0], upTo = +document.getElementById('dsUpTo').value;
      const when = new Date().toISOString(), copy = { ...sh, events: sh.events.map(x => ({ ...x })) };
      let added = 0;
      t.steps.slice(0, upTo + 1).forEach((st, i) => {
        if (copy.events.some(ev => ev.stage === st.stage && ev.description === st.description)) return;
        copy.events.push({ stage: st.stage, description: st.description, location: null, timestamp: i === upTo ? when : null, source: srcFor(st.stage, sh.method) }); added++;
      });
      if (!added){ showToast({ type: 'err', title: 'Nothing new', message: 'Those steps are already on this shipment.' }); return; }
      await persistShipment(copy, e.target, 'updated', `${added} step${added === 1 ? '' : 's'} added up to “${t.steps[upTo].description}”`); return;
    }
    if (e.target.closest('#dsManage')){ openPresetManager(); return; }
  });

  // ----- manage default steps + saved locations -----
  const pmOverlay = document.getElementById('presetOverlay');
  let pm = null;
  const stageOptions = (sel) => SHIP_STAGES.map(st => `<option value="${st.key}" ${st.key === sel ? 'selected' : ''}>${esc(st.title)}</option>`).join('');
  function openPresetManager(){
    pm = { templates: JSON.parse(JSON.stringify(templatesList())), locations: [...shipPresets.locations], idx: 0 };
    renderPresetManager(); pmOverlay.classList.add('open');
  }
  function renderPresetManager(){
    const t = pm.templates[pm.idx];
    document.getElementById('pmBody').innerHTML = `
      <div class="ship-sec"><h3>Default step sets</h3>
        <div class="ds-row" style="grid-template-columns:1fr auto auto;"><div><label for="pmTpl">Set</label><select id="pmTpl">${pm.templates.map((x, i) => `<option value="${i}" ${i === pm.idx ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
          <button type="button" class="btn btn-outline" id="pmNew">+ New set</button><button type="button" class="btn btn-outline" id="pmDelTpl" ${pm.templates.length < 2 ? 'disabled' : ''} style="color:var(--danger);">Delete</button></div>
        <label for="pmName" style="margin-top:12px;">Set name</label><input id="pmName" type="text" maxlength="40" value="${esc(t.name)}">
        <p class="fld-note">Steps run in this order. When you apply a set to a shipment, you choose how far along it is.</p>
        ${t.steps.map((st, i) => `<div class="pm-step" data-pm-step="${i}"><select data-pm="stage" aria-label="Stage">${stageOptions(st.stage)}</select>
          <input data-pm="desc" type="text" maxlength="160" value="${esc(st.description)}" aria-label="Step text">
          <button type="button" class="icon-btn" data-pm-up="${i}" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>↑</button><button type="button" class="icon-btn" data-pm-down="${i}" aria-label="Move down" ${i === t.steps.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="icon-btn" data-pm-del="${i}" aria-label="Remove step">✕</button></div>`).join('')}
        <button type="button" class="btn btn-outline" id="pmAddStep">+ Add step</button></div>
      <div class="ship-sec"><h3>Saved locations</h3>${pm.locations.length ? pm.locations.map((l, i) => `<span class="pm-chip">${esc(l)}<button type="button" data-pm-loc="${i}" aria-label="Remove ${esc(l)}">✕</button></span>`).join('') : '<p class="fld-note">None yet — use “☆ Save” next to the location field to keep a location you use often.</p>'}</div>`;
  }
  const pmBody = document.getElementById('pmBody');
  pmBody.addEventListener('change', (e) => { if (e.target.id === 'pmTpl'){ pm.idx = +e.target.value; renderPresetManager(); } });
  pmBody.addEventListener('input', (e) => {
    const t = pm.templates[pm.idx];
    if (e.target.id === 'pmName'){ t.name = e.target.value; return; }
    const row = e.target.closest('[data-pm-step]'); if (!row) return;
    const st = t.steps[+row.dataset.pmStep]; if (e.target.dataset.pm === 'desc') st.description = e.target.value; if (e.target.dataset.pm === 'stage') st.stage = e.target.value;
  });
  pmBody.addEventListener('click', (e) => {
    const t = pm.templates[pm.idx], q = (a) => e.target.closest(`[${a}]`);
    let el;
    if ((el = q('data-pm-up'))){ const i = +el.dataset.pmUp; [t.steps[i - 1], t.steps[i]] = [t.steps[i], t.steps[i - 1]]; renderPresetManager(); }
    else if ((el = q('data-pm-down'))){ const i = +el.dataset.pmDown; [t.steps[i + 1], t.steps[i]] = [t.steps[i], t.steps[i + 1]]; renderPresetManager(); }
    else if ((el = q('data-pm-del'))){ t.steps.splice(+el.dataset.pmDel, 1); renderPresetManager(); }
    else if ((el = q('data-pm-loc'))){ pm.locations.splice(+el.dataset.pmLoc, 1); renderPresetManager(); }
    else if (e.target.closest('#pmAddStep')){ t.steps.push({ stage: 'in_transit', description: '' }); renderPresetManager(); }
    else if (e.target.closest('#pmNew')){ pm.templates.push({ id: 't' + Date.now().toString(36), name: 'My default steps', steps: [{ stage: 'confirmed', description: 'Order confirmed' }, { stage: 'picked_up', description: 'Picked up by ' + COURIER }, { stage: 'delivered', description: 'Delivered' }] }); pm.idx = pm.templates.length - 1; renderPresetManager(); }
    else if (e.target.closest('#pmDelTpl')){ if (pm.templates.length > 1 && confirm(`Delete “${t.name}”?`)){ pm.templates.splice(pm.idx, 1); pm.idx = 0; renderPresetManager(); } }
  });
  const closePm = () => { pmOverlay.classList.remove('open'); pm = null; };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pmOverlay.classList.contains('open')) closePm(); });
  document.getElementById('pmClose').addEventListener('click', closePm);
  document.getElementById('pmCancel').addEventListener('click', closePm);
  document.getElementById('pmReset').addEventListener('click', () => { if (confirm('Replace your default step sets with the built-in set?')){ pm.templates = [JSON.parse(JSON.stringify(BUILTIN_TEMPLATE))]; pm.idx = 0; renderPresetManager(); } });
  document.getElementById('pmSave').addEventListener('click', async () => {
    for (const t of pm.templates){
      if (!t.name.trim()) return showToast({ type: 'err', title: 'Name needed', message: 'Give every step set a name.' });
      if (!t.steps.length) return showToast({ type: 'err', title: 'Empty set', message: `“${t.name}” needs at least one step.` });
      if (t.steps.some(x => !x.description.trim())) return showToast({ type: 'err', title: 'Step text needed', message: `Fill in or remove the blank step in “${t.name}”.` });
    }
    shipPresets = { templates: cleanTemplates(pm.templates), locations: pm.locations };
    try{ await persistPresets(); } catch(err){ console.error(err); return showToast({ type: 'err', title: 'Not saved', message: 'Check your connection and Firestore rules.' }); }
    closePm();
    if (sh) renderShipDetail();
    showToast({ type: 'ok', title: 'Defaults saved', message: 'Your step sets and locations are ready to use.' });
  });
  document.getElementById('shipClose').addEventListener('click', closeShipment);
  document.getElementById('shipCancel').addEventListener('click', closeShipment);
  shipOverlay.addEventListener('mousedown', (e) => { if (e.target === shipOverlay) closeShipment(); });
  document.getElementById('shipCopy').addEventListener('click', async () => {
    if (!sh) return;
    try{ await navigator.clipboard.writeText(trackUrl(sh.orderNo)); showToast({ type: 'ok', title: 'Link copied', message: 'Send it to the buyer.' }); }
    catch(e){ showToast({ type: 'err', title: 'Copy failed', message: trackUrl(sh.orderNo) , duration: 9000 }); }
  });

  function shipProblem(s){
    if (s.isNew && !s.picks.size) return 'Select at least one item for this shipment.';
    if (s.method === 'handover') return '';
    const t = trackKey(s.trackingNumber);
    if (s.method === 'other' && !String(s.courierName || '').trim() && (s.isNew || topStage(s.events) >= 2)) return 'Type the courier name (for example LBC).';
    if (s.trackingNumber.trim() && (t.length < 6 || t.length > 30)) return 'The tracking number looks wrong — use 6 to 30 letters and numbers.';
    if (topStage(s.events) >= 2 && !t) return 'Add the tracking number before posting a courier step (picked up, in transit…), or switch to Handover.';
    return '';
  }
  // Saves one shipment atomically (shipment + private + tracking index + waybill sync). Returns the order number, or null.
  async function persistShipment(s, btn, kind, message){
    const problem = shipProblem(s);
    if (problem){ showToast({ type: 'err', title: 'Check the shipment', message: problem, duration: 6000 }); return null; }
    const label = btn ? btn.textContent : ''; if (btn){ btn.disabled = true; btn.textContent = 'Saving…'; }
    try{
      const method = s.method || 'jnt', tn = method === 'handover' ? '' : s.trackingNumber.trim();
      const courier = method === 'handover' ? 'Handover' : method === 'other' ? (String(s.courierName || '').trim() || 'Other courier') : 'J&T Express';
      const prevStatus = s.isNew ? null : (ships.find(x => x.orderNo === s.orderNo) || {}).status;
      const now = new Date().toISOString(), track = trackKey(tn);
      const chosen = s.isNew ? s.pickList.filter(p => s.picks.has(p.id)) : [];
      const orderNo = s.isNew ? newOrderNo() : s.orderNo;
      const items = s.isNew ? chosen.map(p => ({ name: pName(p), image: (p.images || [])[0] || '', qty: 1, sku: p.sku || '' })) : s.items;
      const productIds = s.isNew ? chosen.map(p => p.id) : s.productIds;
      const buyer = s.isNew ? [...new Set(chosen.map(p => (p.soldTo || '').trim()).filter(Boolean))].join(', ') : s.buyer;
      let events = s.events.map(e => ({ stage: e.stage, description: e.description, location: e.location || null, timestamp: e.timestamp || null, source: e.source }));
      if (!events.some(e => e.stage === 'confirmed') && (s.isNew || events.length)){
        const earliest = events.map(e => e.timestamp).filter(Boolean).sort()[0];
        events.push({ stage: 'confirmed', description: SHIP_STAGES[0].text, location: null, timestamp: earliest && earliest < now ? earliest : now, source: 'vestige' });
      }
      events.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
      const top = topStage(events);
      const firstOf = (k) => (events.find(e => e.stage === k) || {}).timestamp || null;
      const pub = {
        orderNo, trackingNumber: tn, courier, deliveryMethod: method, status: SHIP_STAGES[Math.max(0, top)].key,
        items, orderedAt: s.orderedAt || now,
        shippedAt: firstOf('picked_up') || events.filter(e => e.timestamp && stageIdx(e.stage) >= 2).map(e => e.timestamp).sort()[0] || null,
        estimatedDelivery: s.eta ? s.eta + 'T00:00:00+08:00' : null, deliveredAt: firstOf('delivered'),
        lastUpdated: now, events
      };
      const oldPriv = shipPriv[orderNo] || {};
      const claimTimes = chosen.map(p => p.claimedAt).filter(Boolean).sort();
      const privDoc = { productIds, buyer, createdAt: s.isNew ? now : (oldPriv.createdAt || now), updatedAt: now,
        ...(s.isNew ? { claimedAt: claimTimes[0] || null, batch: (chosen.find(p => p.claimedBatch) || {}).claimedBatch || null } : { claimedAt: oldPriv.claimedAt || null, batch: oldPriv.batch || null }) };
      const oldTrack = s.isNew ? '' : trackKey((ships.find(x => x.orderNo === orderNo) || {}).trackingNumber);
      await runTransaction(db, async (tx) => {
        const existing = await tx.get(doc(db, 'shipments', orderNo));
        if (s.isNew && existing.exists()) throw new Error('Order number collision — try again.');
        if (track){ const idxSnap = await tx.get(doc(db, 'shipmentIndex', track)); if (idxSnap.exists() && idxSnap.data().orderNo !== orderNo){ const e = new Error('dup'); e.code = 'dup-tracking'; throw e; } }
        const priv = [];
        if (track) for (const id of productIds){ priv.push([id, await tx.get(doc(db, 'productPrivate', id))]); }
        tx.set(doc(db, 'shipments', orderNo), pub);
        tx.set(doc(db, 'shipmentPrivate', orderNo), privDoc);
        if (oldTrack && oldTrack !== track) tx.delete(doc(db, 'shipmentIndex', oldTrack));
        if (track) tx.set(doc(db, 'shipmentIndex', track), { orderNo });
        for (const [id, snap] of priv) tx.set(doc(db, 'productPrivate', id), { ...(snap.exists() ? snap.data() : {}), waybill: tn, updatedAt: now });
      });
      if (sh) closeShipment();
      localSave(pub, privDoc, prevStatus); renderShipments();
      showToast({ type: 'ok', title: s.isNew ? 'Shipment Created' : 'Shipment Updated', message: message || (s.isNew ? `${orderNo} is live on the Track Order page. Find it under In progress.` : `${orderNo} was saved.`), duration: 6000 });
      return orderNo;
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Could Not Save', message: err && err.code === 'dup-tracking' ? 'That tracking number already belongs to another shipment.' : err && err.code === 'permission-denied' ? 'Firestore rules are missing for shipments.' : 'Check your connection and try again.', duration: 7000 });
      return null;
    } finally { if (btn && btn.isConnected){ btn.disabled = false; btn.textContent = label; } }
  }
  document.getElementById('shipSave').addEventListener('click', () => { if (sh) persistShipment({ ...sh, events: sh.events.map(x => ({ ...x })) }, document.getElementById('shipSave'), 'updated'); });
  document.getElementById('shipDelete').addEventListener('click', () => { if (sh && !sh.isNew) undoShipment(sh.orderNo, null); });

  // =====================================================================
  //  Overview module — read-only summary + shortcuts. Each module below still works on its own.
  // =====================================================================
  const OV_ICONS = {
    batches: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
    products: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.2"/></svg>',
    shipments: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>',
    settings: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2" fill="#fff"/><circle cx="15" cy="12" r="2" fill="#fff"/><circle cx="8" cy="18" r="2" fill="#fff"/></svg>'
  };
  let ovBusy = false;
  async function refreshOverview(){
    if (ovBusy) return; ovBusy = true;
    const el = (id) => document.getElementById(id);
    el('ovDate').textContent = new Intl.DateTimeFormat('en-PH', { timeZone: TZ, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date()) + ' · Philippine time';
    let products = null, batches = null, shipOk = true;
    try{ [products, batches] = await Promise.all([fetchAllProducts(), fetchBatches()]); } catch(err){ console.error('Overview data:', err); }
    try{ await loadShipments(); shipOk = !document.getElementById('shipBlocked') || document.getElementById('shipBlocked').style.display === 'none'; } catch(err){ shipOk = false; }
    ovBusy = false;
    products = products || []; batches = batches || allBatches || [];
    const avail = products.filter(p => (p.status || 'Available') === 'Available').length;
    const claimed = products.filter(p => p.status === 'Claimed');
    const unshipped = readyItems;
    const live = batches.find(b => b.status === 'Active');
    const open = ships.filter(s => s.status !== 'delivered');
    const noTrack = ships.filter(s => !s.trackingNumber && methodOf(s) !== 'handover' && s.status !== 'delivered');
    const noPhoto = products.filter(p => (p.status || 'Available') === 'Available' && !(p.images || []).length);
    const cats = new Set(products.map(p => p.categoryId).filter(Boolean)).size;
    const tile = (l, v, sub, acc) => `<div class="tile${acc ? ' accent' : ''}"><div class="t-label">${esc(l)}</div><div class="t-value">${v}</div><div class="t-sub">${sub}</div></div>`;
    el('ovTiles').innerHTML =
      tile('Live batch', live ? 'Control ' + esc(fmtControl(live.controlNo)) : 'None', live ? esc(live.batchName || '') : 'No Active batch', true) +
      tile('Available', String(avail), `of ${products.length} product${products.length === 1 ? '' : 's'}`) +
      tile('To ship', String(unshipped.length), 'claimed, no shipment yet') +
      tile('In delivery', String(open.length), `${open.length + (shipCounts.delivered || 0)} shipment${open.length + (shipCounts.delivered || 0) === 1 ? '' : 's'} total`);

    const items = [];
    const add = (cls, text, go, label) => items.push(`<li><span class="dot ${cls}"></span><span class="txt">${text}</span>${go ? `<button type="button" class="go" data-ov-go="${go}">${label}</button>` : ''}</li>`);
    if (!live) add('warn', 'There is no <strong>Active</strong> batch — the shop is showing no current drop.', 'batches', 'Open Batches');
    else {
      const end = live.biddingEnd ? new Date(live.biddingEnd) : null, ms = end ? end - Date.now() : null;
      if (ms !== null && ms < 0) add('warn', `<strong>${esc(live.batchName || 'Live batch')}</strong> has ended but is still Active.`, 'batches', 'Close it');
      else if (ms !== null && ms < 24 * 3600 * 1000) add('', `<strong>${esc(live.batchName || 'Live batch')}</strong> closes in under 24 hours.`, 'batches', 'View batch');
    }
    if (unshipped.length) add('warn', `<strong>${unshipped.length}</strong> claimed item${unshipped.length === 1 ? ' is' : 's are'} not in a shipment yet.`, 'shipments', 'Create shipment');
    if (noTrack.length) add('', `<strong>${noTrack.length}</strong> shipment${noTrack.length === 1 ? ' is' : 's are'} waiting for a J&amp;T tracking number.`, 'shipments', 'Add tracking');
    if (noPhoto.length) add('', `<strong>${noPhoto.length}</strong> available item${noPhoto.length === 1 ? ' has' : 's have'} no photo.`, 'products', 'Open Products');
    if (!shipOk) add('warn', 'Shipments can’t be read — publish the Firestore rules for shipments.', 'settings', 'Settings');
    if (!items.length) add('ok', 'All clear — nothing needs your attention right now.');
    el('ovAttn').innerHTML = items.join('');

    const mod = (key, title, desc, stat, view) => `<button type="button" class="mod-card" data-ov-go="${view}"><span class="mi">${OV_ICONS[key]}</span><h3>${title}</h3><p>${desc}</p><span class="stat">${stat}</span></button>`;
    el('ovMods').innerHTML =
      mod('batches', 'Batches', 'Create, schedule and search your weekly drops.', `${batches.length} batch${batches.length === 1 ? '' : 'es'}`, 'batches') +
      mod('products', 'Products', 'Categories, items, photos, sizes and imports.', `${products.length} items · ${cats} categor${cats === 1 ? 'y' : 'ies'}`, 'products') +
      mod('shipments', 'Shipments', 'Track claimed items through J&amp;T delivery.', `${open.length} in progress`, 'shipments') +
      mod('settings', 'Settings', 'Batch defaults, size charts and maintenance tools.', 'Defaults · Size charts · Tools', 'settings');
  }
  document.getElementById('view-overview').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ov-go]'); if (!b || !canLeave()) return;
    const t = b.dataset.ovGo;
    if (t === 'new-batch'){ goView('dashboard'); document.getElementById('newBatchBtn').click(); }
    else if (t === 'new-ship'){ goView('shipments'); document.getElementById('shipNewBtn').click(); }
    else goView(t === 'batches' ? 'dashboard' : t);
  });

  // ---------- tools ----------
  async function runTool(btnId, fn){
    const btn = $s(btnId), label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Working…';
    try{ await fn(); } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Tool failed', message: err && err.code === 'permission-denied' ? 'Firestore rules are missing for this action.' : 'Check your connection and try again.', duration: 7000 });
    } finally { btn.textContent = label; btn.disabled = false; renderSettingsOverview(); }
  }
  async function closeEndedBatches(silent){
    await fetchBatches();
    const ids = allBatches.filter(b => b.status === 'Active' && bidState(b) === 'ended').map(b => b.id);
    if (!ids.length){ if (!silent) showToast({ type: 'ok', title: 'Nothing to close', message: 'No Active batch has passed its Bidding End.' }); return; }
    await changeBatchStatus(ids, 'Closed', { silent });
  }
  $s('toolEnded').addEventListener('click', () => runTool('toolEnded', () => closeEndedBatches(false)));
  $s('toolSecure').addEventListener('click', () => runTool('toolSecure', async () => {
    const n = await securePrivateData();
    await fetchAllProducts();
    if (currentCategoryId) await loadProductsForCategory(currentCategoryId);
    showToast({ type: 'ok', title: 'Private Data Secured', message: n ? `${n} item${n === 1 ? '' : 's'} moved to the admin-only vault. The public catalog no longer holds cost, buyer or waybill.` : 'Nothing to move.', duration: 7000 });
  }).then(refreshSecureInfo));
  $s('toolSizes').addEventListener('click', () => runTool('toolSizes', async () => {
    const n = await recalcSizes();
    if (currentCategoryId) await loadProductsForCategory(currentCategoryId);
    showToast({ type: 'ok', title: 'Sizes Recalculated', message: n ? `${n} item size${n === 1 ? '' : 's'} updated.` : 'Every item already has the right size.' });
  }));
  $s('toolSync').addEventListener('click', () => runTool('toolSync', async () => {
    await Promise.all([fetchAllProducts(), fetchBatches()]);
    await publishLiveMirror();
    const cur = allBatches.find(b => b.status === 'Active');
    showToast({ type: 'ok', title: 'Home page synced', message: cur ? `Now showing Control No. ${fmtControl(cur.controlNo)} — ${cur.batchName}.` : 'No Active batch — the home page shows the drop as over.' });
  }));
  $s('toolRepair').addEventListener('click', () => runTool('toolRepair', async () => {
    await fetchBatches();
    const numbers = {}, names = {}, dups = [];
    [...allBatches].sort((a, b) => (a.controlNo || 0) - (b.controlNo || 0)).forEach(b => {
      const nk = normNumber(b.batchNumber), mk = normName(b.batchName);
      if (nk){ const k = regKey(nk); if (numbers[k]) dups.push(`Batch Number ${b.batchNumber} (Control No. ${fmtControl(b.controlNo)} and ${fmtControl(allBatches.find(x => x.id === numbers[k]).controlNo)})`); else numbers[k] = b.id; }
      if (mk){ const k = regKey(mk); if (names[k]) dups.push(`Batch Name “${b.batchName}” (Control No. ${fmtControl(b.controlNo)} and ${fmtControl(allBatches.find(x => x.id === names[k]).controlNo)})`); else names[k] = b.id; }
    });
    const cur = await getDoc(counterRef);
    const maxC = allBatches.reduce((m, b) => Math.max(m, b.controlNo || 0), 0);
    const next = Math.max(cur.exists() ? Number(cur.data().next) || 1 : 1, maxC + 1);
    await setDoc(counterRef, { next, numbers, names });
    await refreshControlPreview();
    showToast({ type: dups.length ? 'err' : 'ok', title: dups.length ? 'Index repaired — duplicates found' : 'Index repaired',
      message: dups.length ? `Rename one of each pair: ${dups.slice(0, 2).join('; ')}${dups.length > 2 ? '…' : ''}.` : `Control No. counter is at ${fmtControl(next)} and all ${allBatches.length} batch${allBatches.length === 1 ? '' : 'es'} are indexed.`, duration: dups.length ? 12000 : 5000 });
  }));
  $s('toolBackup').addEventListener('click', () => runTool('toolBackup', async () => {
    await fetchBatches();
    const c = await getDoc(counterRef);
    const data = { exportedAt: new Date().toISOString(), settings, counter: c.exists() ? c.data() : null, batches: allBatches };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'vestige-batches-backup-' + nowLocalInput().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    showToast({ type: 'ok', title: 'Backup downloaded', message: `${allBatches.length} batch${allBatches.length === 1 ? '' : 'es'} saved to a JSON file.` });
  }));

  // ---------- save ----------
  function validateFields(){
    const problems = [];
    if (!state.batchNumber.trim()) problems.push(['batchNumber', 'Batch Number is required.']);
    if (!state.batchName.trim()) problems.push(['batchName', 'Batch Name is required.']);
    ['batchNumber', 'batchName'].forEach(f => {
      const other = (state[f].trim()) ? findDup(f) : null;
      if (other) problems.push([f, dupMessage(f, other)]);
    });
    if (state.status !== 'Closed'){
      if (!state.biddingStart) problems.push(['biddingStart', 'Bidding Start is required.']);
      if (!state.biddingEnd) problems.push(['biddingEnd', 'Bidding End is required.']);
      const ps = dateProblem('biddingStart', state.biddingStart); if (ps) problems.push(['biddingStart', ps]);
      const pe = dateProblem('biddingEnd', state.biddingEnd); if (pe) problems.push(['biddingEnd', pe]);
    }
    return problems;
  }

  async function persistBatch(){
    const isNew = !state.id;
    const status = isNew ? 'Active' : state.status;
    const hotIds = [...new Set(state.items.filter(i => i.productId && !i.missing).map(i => i.productId))];
    const hotSet = new Set(hotIds);
    const batchIds = [...new Set(state.batchItems.filter(i => i.productId && !i.missing && !hotSet.has(i.productId)).map(i => i.productId))];
    const clientMax = allBatches.reduce((m, b) => Math.max(m, b.controlNo || 0), 0);
    let result = null;
    await runTransaction(db, async (tx) => {
      const cSnap = await tx.get(counterRef);
      const reg = cSnap.exists() ? cSnap.data() : {};
      const numbers = { ...(reg.numbers || {}) }, names = { ...(reg.names || {}) };
      let controlNo = state.controlNo, id = state.id, existing = null;
      if (isNew){
        controlNo = Math.max(Number(reg.next) || 1, clientMax + 1);
        id = batchDocId(controlNo);
        const ex = await tx.get(doc(db, 'batches', id));
        if (ex.exists()) throw codeErr('control-conflict');
      } else {
        const ex = await tx.get(doc(db, 'batches', id));
        existing = ex.exists() ? ex.data() : null;
      }
      const nk = regKey(normNumber(state.batchNumber)), mk = regKey(normName(state.batchName));
      if (numbers[nk] && numbers[nk] !== id) throw codeErr('dup-number');
      if (names[mk] && names[mk] !== id) throw codeErr('dup-name');
      Object.keys(numbers).forEach(k => { if (numbers[k] === id) delete numbers[k]; });
      Object.keys(names).forEach(k => { if (names[k] === id) delete names[k]; });
      numbers[nk] = id; names[mk] = id;
      const now = new Date().toISOString();
      const data = {
        ...(existing || {}),
        controlNo, batchNumber: state.batchNumber.trim(), batchName: state.batchName.trim(),
        status, timezone: TZ,
        listingAt: existing && existing.listingAt ? existing.listingAt : (state.listingAt || nowListingIso()),
        biddingStart: state.biddingStart ? state.biddingStart + ':00+08:00' : '',
        biddingEnd: state.biddingEnd ? state.biddingEnd + ':00+08:00' : '',
        hotItemLimit: state.hotLimit, hotItemIds: hotIds, batchItemIds: batchIds,
        createdAt: (existing && existing.createdAt) || now, updatedAt: now
      };
      if (status === 'Closed') data.closedAt = (existing && existing.status === 'Closed' && existing.closedAt) || now;
      else delete data.closedAt;
      tx.set(doc(db, 'batches', id), data);
      tx.set(counterRef, { next: isNew ? controlNo + 1 : (Number(reg.next) || clientMax + 1), numbers, names });
      result = { id, controlNo, status };
    });
    return result;
  }

  async function saveBatch(){
    if (saving || batchesBlocked) return;
    clearFieldErrors();

    const problems = validateFields();
    if (problems.length){
      problems.forEach(([f, m]) => setFieldError(f, m));
      setBStep(1);
      const dupOnly = problems.every(([f, m]) => /already exists/.test(m));
      showToast({ type: 'err', title: dupOnly ? 'Batch already exists' : 'Check the batch details', message: problems[0][1], duration: 8000 });
      return;
    }
    if (state.status !== 'Closed'){
      if (!(state.hotLimit >= 1)){
        showToast({ type: 'err', title: 'Set a Hot Items Limit', message: 'Enter how many hot items this batch can show (1 or more).' });
        return;
      }
      if (state.items.length > state.hotLimit){
        setBStep(2);
        const over = state.items.length - state.hotLimit;
        showToast({ type: 'err', title: 'Too Many Hot Items', message: `This batch is limited to ${state.hotLimit}. Remove ${over} item${over === 1 ? '' : 's'} or raise the limit.`, duration: 7000 });
        return;
      }
    }

    saving = true;
    const btn = document.getElementById('saveBatchBtn');
    btn.dataset.loading = 'true';
    try{
      // fresh data: other tabs / other edits may have changed products or batches
      await Promise.all([fetchAllProducts(), fetchBatches()]);
      const again = validateFields().filter(([f, m]) => /already exists/.test(m));
      if (again.length){
        again.forEach(([f, m]) => setFieldError(f, m));
        showToast({ type: 'err', title: 'Batch already exists', message: again[0][1], duration: 8000 });
        return;
      }
      const gone = refreshHotSnapshots();
      if (state.status !== 'Closed'){
        if (gone.length){
          state.items = state.items.filter(i => !i.missing);
          state.batchItems = state.batchItems.filter(i => !i.missing);
          renderAll();
          showToast({ type: 'err', title: 'Items Removed', message: `${gone.length} item${gone.length === 1 ? ' was' : 's were'} deleted from Products and dropped from this batch. Review the list, then save again.`, duration: 8000 });
          return;
        }
        const locked = lockedElsewhere();
        const clash = [...state.items, ...state.batchItems].filter(i => i.productId && locked.has(i.productId));
        if (clash.length){
          renderAll(); setBStep(clash.some(i => state.items.includes(i)) ? 2 : 3);
          const names = clash.slice(0, 3).map(i => i.code || i.brand || 'item').join(', ');
          showToast({ type: 'err', title: 'Items already in another batch', message: `${clash.length} item${clash.length === 1 ? ' is' : 's are'} already in an Active batch (${names}${clash.length > 3 ? '…' : ''}). Remove ${clash.length === 1 ? 'it' : 'them'}, or Close the other batch first.`, duration: 9000 });
          return;
        }
      }
      const wasNew = !state.id, prevStatus = state.savedStatus;
      const saved = await persistBatch();
      await fetchBatches();
      let mirrored = true;
      try{ await publishLiveMirror(); } catch(err){ console.error('Live copy failed:', err); mirrored = false; }
      const fresh = allBatches.find(b => b.id === saved.id);
      await refreshControlPreview();
      if (fresh) loadBatchIntoState(fresh);
      const n = fmtControl(saved.controlNo);
      const msg = wasNew ? `Control No. ${n} saved as Active — its items are live on the shop and the home page.`
        : saved.status === 'Closed' && prevStatus !== 'Closed' ? `Control No. ${n} is now Closed. Its items left the shop and can be added to new batches.`
        : saved.status === 'Active' && prevStatus === 'Closed' ? `Control No. ${n} is Active again — its Available items are back on the shop.`
        : `Control No. ${n} updated.`;
      showToast({ type: mirrored ? 'ok' : 'err', title: mirrored ? 'Batch Saved' : 'Saved, but home page not updated',
        message: mirrored ? msg : msg + ' The home-page copy could not be written — check your Firestore rules for vestige/liveBatch.', duration: mirrored ? 6000 : 9000 });
    } catch(err){
      console.error(err);
      if (err && err.batchCode === 'dup-number'){ const o = allBatches.find(b => normNumber(b.batchNumber) === normNumber(state.batchNumber)); const m = o ? dupMessage('batchNumber', o) : 'Batch Number already exists.'; setFieldError('batchNumber', m); showToast({ type: 'err', title: 'Batch Number already exists', message: m, duration: 8000 }); }
      else if (err && err.batchCode === 'dup-name'){ const o = allBatches.find(b => normName(b.batchName) === normName(state.batchName)); const m = o ? dupMessage('batchName', o) : 'Batch Name already exists.'; setFieldError('batchName', m); showToast({ type: 'err', title: 'Batch Name already exists', message: m, duration: 8000 }); }
      else if (err && err.batchCode === 'control-conflict'){ showToast({ type: 'err', title: 'Control No. already used', message: 'Another save took this Control No. at the same moment. Click Save again to get the next one.', duration: 8000 }); }
      else if (err && err.code === 'permission-denied'){ document.getElementById('rulesBanner').style.display = 'block'; showToast({ type: 'err', title: 'Firestore rules needed', message: 'Add the rules for batches and counters (shown at the top of this page), publish them, then save again.', duration: 9000 }); }
      else showToast({ type: 'err', title: 'Save Failed', message: 'Could not save the batch. Check your connection and Firestore rules, then try again.', duration: 7000 });
    } finally {
      saving = false;
      btn.dataset.loading = 'false';
    }
  }
  document.getElementById('saveBatchBtn').addEventListener('click', saveBatch);

  // Ctrl + S (Cmd + S on Mac) saves the batch while the Dashboard is open
  document.addEventListener('keydown', (e) => {
    if (!((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's')) return;
    if (document.getElementById('adminApp').style.display === 'none') return;
    if (!document.getElementById('view-dashboard').classList.contains('active')) return;
    e.preventDefault();
    const a = document.activeElement;
    if (a && typeof a.blur === 'function') a.blur();     // commit a half-typed field first
    saveBatch();
  });

  const itemClaimLine = (it) => it.status === 'Claimed' && !it.missing
    ? `<div class="hot-line3">Claimed ${it.claimedAt ? esc(fmtManila(it.claimedAt)) : '(date not recorded)'}${it.claimedBatch ? ' · ' + esc(fmtRef(it.claimedBatch)) : ''}</div>` : '';
  const claimBtn = (it) => !it.productId || it.missing ? ''
    : it.status === 'Claimed' ? `<button type="button" class="btn btn-outline btn-xs" data-return-item="${esc(it.productId)}">Return</button>`
    : `<button type="button" class="btn btn-gold btn-xs" data-claim-item="${esc(it.productId)}">Claim</button>`;

  function renderHotItems(){
    const n = state.items.length, limit = state.hotLimit;
    const pill = document.getElementById('hotCount');
    pill.textContent = `${n} / ${limit}`;
    pill.classList.toggle('over', n > limit);

    const warnings = [];
    if (n > limit) warnings.push(`You have ${n} items but the limit is ${limit}. Remove ${n - limit} before saving.`);
    const gone = state.items.filter(i => i.missing).length;
    if (gone) warnings.push(`${gone} item${gone === 1 ? ' was' : 's were'} deleted from Products and will be dropped when you save.`);
    const claimed = state.items.filter(i => !i.missing && i.status === 'Claimed').length;
    if (claimed) warnings.push(`${claimed} item${claimed === 1 ? ' is' : 's are'} now Claimed. The live site shows ${claimed === 1 ? 'it' : 'them'} as claimed; remove ${claimed === 1 ? 'it' : 'them'} to free the slot${claimed === 1 ? '' : 's'}.`);
    const legacy = state.items.filter(i => !i.productId).length;
    if (legacy) warnings.push(`${legacy} item${legacy === 1 ? ' was' : 's were'} typed in before and ${legacy === 1 ? 'isn\'t' : 'aren\'t'} linked to Products. Remove and re-add from Products to keep ${legacy === 1 ? 'it' : 'them'} in sync.`);
    const warn = document.getElementById('hotWarn');
    warn.style.display = warnings.length ? 'block' : 'none';
    warn.innerHTML = warnings.map(w => `<div>${esc(w)}</div>`).join('');

    const c = document.getElementById('itemsContainer');
    const rows = state.items.map((it, i) => {
      const flag = it.missing ? '<span class="hot-flag bad">Deleted from Products</span>'
                 : !it.productId ? '<span class="hot-flag">Not linked to Products</span>' : '';
      return `
      <div class="hot-row ${it.missing ? 'is-missing' : ''}" data-i="${i}">
        ${it.image ? `<img class="hot-thumb" src="${esc(it.image)}" alt="">` : `<div class="hot-thumb none">No photo</div>`}
        <div class="hot-info">
          <div class="hot-line1">
            ${it.code ? `<span class="code-chip">${esc(it.code)}</span>` : '<span class="code-chip">NO SKU</span>'}
            <strong>${esc(it.brand || 'Untitled')}</strong>
            ${statusPill(it.status || 'Available')}
            ${flag}${lockFlag(it.productId)}
          </div>
          <div class="hot-line2">${esc(it.item || '—')} · Size ${esc(it.size || '—')} · ${peso(it.price) || '₱0'}</div>
          ${itemClaimLine(it)}
        </div>
        <div class="hot-actions">
          ${claimBtn(it)}
          <button type="button" class="icon-btn" data-hot-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
          <button type="button" class="icon-btn" data-hot-down="${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="Move down">▼</button>
          ${it.productId && !it.missing ? `<button type="button" class="btn btn-outline btn-xs" data-hot-demote="${i}" title="Keep it in the batch but not featured">To batch items</button>` : ''}
          <button type="button" class="btn btn-outline btn-danger-outline btn-xs" data-hot-remove="${i}">Remove</button>
        </div>
      </div>`;
    }).join('');
    const slots = Array.from({ length: Math.max(0, Math.min(limit, 12) - n) }, (_, k) =>
      `<button type="button" class="hot-slot" data-hot-slot>+ Add hot item<small>Slot ${n + k + 1} of ${limit}</small></button>`).join('');
    c.innerHTML = (n ? '' : `<div class="hot-empty">No hot items yet. Fill a slot below, add by SKU, or choose from Products.</div>`) + rows + slots;

    const add = document.getElementById('addItemBtn');
    const full = n >= limit;
    add.disabled = full;
    add.textContent = full ? `Limit reached (${n} / ${limit}) — remove one or raise the limit` : '+ Add from Products';
    renderTiles();
    renderSteps();
  }

  document.getElementById('itemsContainer').addEventListener('click', (e) => {
    let el;
    if ((el = e.target.closest('[data-claim-item]'))){ openClaimDialog([el.dataset.claimItem], 'claim'); return; }
    if ((el = e.target.closest('[data-return-item]'))){ openClaimDialog([el.dataset.returnItem], 'return'); return; }
    if (e.target.closest('[data-hot-slot]')){ openPicker('hot'); return; }
    const rm = e.target.closest('[data-hot-remove]');
    const up = e.target.closest('[data-hot-up]');
    const dn = e.target.closest('[data-hot-down]');
    const de = e.target.closest('[data-hot-demote]');
    if (rm){ state.items.splice(Number(rm.dataset.hotRemove), 1); }
    else if (up){ const i = Number(up.dataset.hotUp); if (i > 0) [state.items[i-1], state.items[i]] = [state.items[i], state.items[i-1]]; }
    else if (dn){ const i = Number(dn.dataset.hotDown); if (i < state.items.length - 1) [state.items[i+1], state.items[i]] = [state.items[i], state.items[i+1]]; }
    else if (de){ const [it] = state.items.splice(Number(de.dataset.hotDemote), 1); if (it && !state.batchItems.some(x => x.productId === it.productId)) state.batchItems.push(it); renderBatchItems(); }
    else return;
    markBatchDirty();
    renderHotItems();
  });

  const hotLimitEl = document.getElementById('hotLimit');
  hotLimitEl.addEventListener('input', () => {
    const v = parseInt(hotLimitEl.value, 10);
    if (v >= 1 && v <= MAX_HOT_LIMIT){ state.hotLimit = v; markBatchDirty(); renderHotItems(); }
  });
  hotLimitEl.addEventListener('change', () => { hotLimitEl.value = state.hotLimit; });

  // ---------- Batch Items: the rest of this batch (hot items are included automatically) ----------
  const bf = { q: '', st: 'all' };
   // ---- item detail lines + copy ----
  // ---- bid rules (Steal increment + automatic Lock). Saved in counters/bidRules, cached in this browser. ----
  const BID_DEFAULT = { tiers: [{ below: 1000, inc: 50 }], over: 100, lockMult: 2, lockAdd: 1, note: '' };
  const bidRef = doc(db, 'counters', 'bidRules');
  const cleanBid = (r) => {
    const tiers = (Array.isArray(r && r.tiers) ? r.tiers : []).map(t => ({ below: Number(t.below), inc: Number(t.inc) })).filter(t => t.below > 0 && t.inc > 0).sort((x, y) => x.below - y.below).slice(0, 8);
    const over = Number(r && r.over) > 0 ? Number(r.over) : (tiers.length ? tiers[tiers.length - 1].inc : BID_DEFAULT.over);
    const lockMult = Number(r && r.lockMult) > 0 ? Number(r.lockMult) : BID_DEFAULT.lockMult;
    const la = r && r.lockAdd !== undefined && r.lockAdd !== '' ? Number(r.lockAdd) : BID_DEFAULT.lockAdd;
    const lockAdd = Number.isFinite(la) && la >= 0 ? la : BID_DEFAULT.lockAdd;
    const note = String((r && r.note) || '').trim().slice(0, 300);
    return { tiers: tiers.length ? tiers : BID_DEFAULT.tiers.map(t => ({ ...t })), over, lockMult, lockAdd, note };
  };
  let bidRules = (() => { try{ const j = JSON.parse(localStorage.getItem('vestigeBidRules') || 'null'); if (j) return cleanBid(j); } catch(e){} return cleanBid(BID_DEFAULT); })();
  let bidLoaded = false;
  async function loadBidRules(){
    if (bidLoaded) return; bidLoaded = true;
    try{ const snap = await getDoc(bidRef); if (snap.exists()){ bidRules = cleanBid(snap.data()); try{ localStorage.setItem('vestigeBidRules', JSON.stringify(bidRules)); } catch(e){} renderBatchItems(); } }
    catch(err){ console.error('Bid rules unavailable:', err); }
  }
  const fmtN = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const incFor = (price) => { const t = bidRules.tiers.find(t => price < t.below); return t ? t.inc : bidRules.over; };
  function bidInfo(price, manualLock){
    const mine = Number(price);
    if (!(mine > 0)) return null;
    const inc = incFor(mine), manual = Number(manualLock) > 0;
    const lock = manual ? Number(manualLock) : Math.round((mine * bidRules.lockMult + (bidRules.lockAdd || 0)) * 100) / 100;
    return { mine, inc, steal: mine + inc, lock, manual };
  }
  function itemDetail(it){
    const p = it.productId ? hotProducts.find(x => x.id === it.productId) : null;
    const brand = (p ? p.brand : it.brand) || '', name = p ? (p.productName || '') : '', desc = (p ? p.item : it.item) || '';
    let dim = '';
    if (p){
      const lab = {}; SIZE_PROFILES[profileOfProduct(p)].measures.forEach(m => { lab[m.slot] = m.label.replace(/ \(in\)$/, ''); });
      const parts = ['width', 'length'].filter(s => lab[s] && p[s] !== '' && p[s] != null && !isNaN(Number(p[s]))).map(s => `${lab[s]} ${Number(p[s])}`);
      if (parts.length) dim = parts.join(', ') + ' in';
    }
    let size = p ? sizeText(p) : (it.size || '');
    if (size === 'Over chart') size = '';
    const cr = p ? p.colorRate : '';
    const asia = p ? (asiaText(p) || '') : '';
    const bid = bidInfo(p ? p.price : it.price, p ? p.lockPrice : '');
    return {
      sku: it.code || (p && p.sku) || '', brand, name, desc, dim, size, asia: asia === 'Over chart' ? '' : asia,
      line1: [brand, name, desc].filter(Boolean).join(' · '),
      color: (cr !== '' && cr != null && !isNaN(Number(cr))) ? `${Number(cr)}/10` : '',
      issue: p ? String(p.remarks || '').trim() : '',
      cond: p ? (p.condition || '') : '',
      mine: bid ? fmtN(bid.mine) : '',
      steal: bid ? `Increment + ${fmtN(bid.inc)}, Example ${fmtN(bid.mine)} + ${fmtN(bid.inc)} = ${fmtN(bid.steal)}` : '',
      lock: bid ? fmtN(bid.lock) : '', lockManual: !!(bid && bid.manual), note: bidRules.note || ''
    };
  }
  function itemLinesHtml(it){
    const d = itemDetail(it);
    const row = (k, v, first, tag) => `<div class="bi-l ${first ? 'first' : ''}"><span class="k">${k}</span><span class="v ${v ? '' : 'none'}">${esc(v || '—')}${v && tag ? ` <small style="opacity:.55">(${tag})</small>` : ''}</span></div>`;
    return `<div class="bi-lines">${row('Item', d.line1, true)}${row('Dimension', d.dim)}${row('Size', d.size)}${d.asia ? row('Asia size', d.asia) : ''}${row('Color rate', d.color)}${row('Issue', d.issue)}${row('Condition', d.cond)}${row('Mine', d.mine)}${row('Steal', d.steal)}${row('Lock', d.lock, false, d.lockManual ? 'set manually' : '')}${d.note ? row('Note', d.note) : ''}</div>`;
  }
  function itemCopyText(it){
    const d = itemDetail(it);
    return [d.sku || 'NO SKU', d.line1 || '—', 'Dimension: ' + (d.dim || '—'), 'Size: ' + (d.size || '—'), ...(d.asia ? ['Asia size: ' + d.asia] : []), 'Color rate: ' + (d.color || '—'),
      'Issue: ' + (d.issue || '—'), 'Condition: ' + (d.cond || '—'), 'Mine: ' + (d.mine || '—'), 'Steal: ' + (d.steal || '—'), 'Lock: ' + (d.lock || '—'), ...(d.note ? [d.note] : [])].join('\n');
  }
  async function copyText(text, okMsg){
    try{ await navigator.clipboard.writeText(text); }
    catch(e){
      const ta = document.createElement('textarea'); ta.value = text; ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(ta); ta.select(); let ok = false;
      try{ ok = document.execCommand('copy'); } catch(_){}
      ta.remove();
      if (!ok){ showToast({ type: 'err', title: 'Copy failed', message: 'Your browser blocked copying. Try again or copy manually.' }); return false; }
    }
    showToast({ type: 'ok', title: 'Copied', message: okMsg, duration: 2500 });
    return true;
  }
  // Hot items first (marked ★ Hot), then the rest of the batch. `i` is the index inside its own array.
  function batchAllItems(){
    return [...state.items.map((it, i) => ({ it, i, hot: true })), ...state.batchItems.map((it, i) => ({ it, i, hot: false }))];
  }
  function batchShownList(){
    const q = bf.q.trim().toLowerCase();
    return batchAllItems().filter(({ it }) => {
      if (!(bf.st === 'all' || (bf.st === 'Claimed') === (it.status === 'Claimed'))) return false;
      if (!q) return true;
      const d = itemDetail(it);
      return [d.sku, d.brand, d.name, d.desc, d.size, d.cond, d.color, d.issue].some(v => String(v || '').toLowerCase().includes(q));
    });
  }

  function renderBatchItems(){
    const n = state.batchItems.length, hot = state.items.length;
    const all = batchAllItems(), total = all.length;
    loadBidRules();
    document.getElementById('batchCount').textContent = String(total);
    document.getElementById('batchSummary').innerHTML =
      `<strong>${hot + n}</strong> item${hot + n === 1 ? '' : 's'} on the shop's batch page: <strong>${hot}</strong> hot item${hot === 1 ? '' : 's'} (shown below with ★) + <strong>${n}</strong> more.`;

    const warnings = [];
    const gone = state.batchItems.filter(i => i.missing).length;
    if (gone) warnings.push(`${gone} item${gone === 1 ? ' was' : 's were'} deleted from Products and will be dropped when you save.`);
    const claimed = state.batchItems.filter(i => !i.missing && i.status === 'Claimed').length;
    if (claimed) warnings.push(`${claimed} item${claimed === 1 ? ' is' : 's are'} now Claimed. ${claimed === 1 ? 'It stays' : 'They stay'} on the batch page marked as claimed.`);
    const warn = document.getElementById('batchWarn');
    warn.style.display = warnings.length ? 'block' : 'none';
    warn.innerHTML = warnings.map(w => `<div>${esc(w)}</div>`).join('');

    const nAvail = all.filter(x => x.it.status !== 'Claimed').length, nClaimed = total - nAvail;
    document.getElementById('batchFilterBar').style.display = total ? '' : 'none';
    document.getElementById('batchChips').innerHTML = [['all', 'All', total], ['Available', 'Available', nAvail], ['Claimed', 'Claimed', nClaimed]].map(([k, l, c]) => `<button type="button" class="bs-chip ${bf.st === k ? 'active' : ''}" data-bchip="${k}">${l}<b>${c}</b></button>`).join('');

    const c = document.getElementById('batchContainer');
    if (!total){
      c.innerHTML = `<div class="hot-empty">No items yet. Add by SKU above, or click “+ Add from Products” to choose which Available items belong to this batch.</div>`;
    } else {
      const shown = batchShownList();
      c.innerHTML = shown.length ? shown.map(({ it, i, hot }) => `
        <div class="hot-row ${it.missing ? 'is-missing' : ''}" data-bi="${hot ? 'h' + i : i}">
          ${it.image ? `<img class="hot-thumb" src="${esc(it.image)}" alt="">` : `<div class="hot-thumb none">No photo</div>`}
          <div class="hot-info">
            <div class="hot-line1">
              <span class="code-chip">${esc(it.code || 'NO SKU')}</span>
              ${hot ? '<span class="hot-flag">★ Hot</span>' : ''}${statusPill(it.status || 'Available')}
              <span class="hot-price">${esc(peso(it.price) || '₱0')}</span>
              ${it.missing ? '<span class="hot-flag bad">Deleted from Products</span>' : ''}${lockFlag(it.productId)}
            </div>
            ${itemLinesHtml(it)}
            ${itemClaimLine(it)}
          </div>
          <div class="hot-actions">
            <button type="button" class="btn btn-outline btn-xs" ${hot ? 'data-hot-copy' : 'data-batch-copy'}="${i}">Copy</button>
            ${claimBtn(it)}
            ${hot ? '' : it.productId && !it.missing && it.status !== 'Claimed' ? `<button type="button" class="btn btn-outline btn-xs" data-batch-promote="${i}" ${state.items.length >= state.hotLimit ? 'disabled title="No free hot slot"' : ''}>★ Make hot</button>` : ''}
            ${hot ? '' : `<button type="button" class="btn btn-outline btn-danger-outline btn-xs" data-batch-remove="${i}">Remove</button>`}
          </div>
        </div>`).join('') : '<div class="hot-empty">No items match your search or filter.</div>';
    }
    document.getElementById('clearBatchBtn').disabled = n === 0;
    document.getElementById('copyBatchBtn').disabled = total === 0;
    renderTiles();
    renderSteps();
  }

  document.getElementById('batchContainer').addEventListener('click', (e) => {
    let el;
    if ((el = e.target.closest('[data-hot-copy]'))){
      const it = state.items[Number(el.dataset.hotCopy)];
      if (it) copyText(itemCopyText(it), `${it.code || 'Item'} details copied.`);
      return;
    }
    if ((el = e.target.closest('[data-batch-copy]'))){
      const it = state.batchItems[Number(el.dataset.batchCopy)];
      if (it) copyText(itemCopyText(it), `${it.code || 'Item'} details copied.`);
      return;
    }
    if ((el = e.target.closest('[data-claim-item]'))){ openClaimDialog([el.dataset.claimItem], 'claim'); return; }
    if ((el = e.target.closest('[data-return-item]'))){ openClaimDialog([el.dataset.returnItem], 'return'); return; }
    if ((el = e.target.closest('[data-batch-promote]'))){
      if (state.items.length >= state.hotLimit) return;
      const [it] = state.batchItems.splice(Number(el.dataset.batchPromote), 1); if (it) state.items.push(it);
      markBatchDirty(); renderHotItems(); renderBatchItems(); return;
    }
    const rm = e.target.closest('[data-batch-remove]');
    if (!rm) return;
    state.batchItems.splice(Number(rm.dataset.batchRemove), 1);
    markBatchDirty();
    renderBatchItems();
  });
  document.getElementById('batchFilter').addEventListener('input', (e) => { bf.q = e.target.value; renderBatchItems(); });
  document.getElementById('batchChips').addEventListener('click', (e) => { const b = e.target.closest('[data-bchip]'); if (b){ bf.st = b.dataset.bchip; renderBatchItems(); } });
  document.getElementById('clearBatchBtn').addEventListener('click', () => {
    if (!state.batchItems.length) return;
    if (!confirm(`Remove all ${state.batchItems.length} extra items from this batch? Hot items are not affected.`)) return;
    state.batchItems = [];
    markBatchDirty();
    renderBatchItems();
  });


  // ---------- Bid rules dialog ----------
  const bidOverlay = document.getElementById('bidOverlay'), bidBody = document.getElementById('bidBody');
  let bidDraft = null;
  function bidDraftRead(){
    const q = (sel) => [...bidBody.querySelectorAll(sel)];
    const tiers = q('[data-bt]').map(r => ({ below: Number(r.querySelector('[data-bt-below]').value), inc: Number(r.querySelector('[data-bt-inc]').value) }));
    const over = Number((bidBody.querySelector('[data-bt-over]') || {}).value), lockMult = Number((bidBody.querySelector('[data-bt-mult]') || {}).value);
    const laEl = bidBody.querySelector('[data-bt-add2]'), noteEl = bidBody.querySelector('[data-bt-note]');
    return { tiers, over, lockMult, lockAdd: laEl && laEl.value !== '' ? Number(laEl.value) : 0, note: noteEl ? noteEl.value : '' };
  }
  function bidExample(){
    const ex = Number((bidBody.querySelector('[data-bt-ex]') || {}).value) || 0, keep = bidRules;
    const d = bidDraftRead(); bidRules = { tiers: d.tiers.filter(t => t.below > 0 && t.inc > 0).sort((a, b) => a.below - b.below), over: d.over > 0 ? d.over : 0, lockMult: d.lockMult > 0 ? d.lockMult : 0, lockAdd: d.lockAdd >= 0 ? d.lockAdd : 0, note: '' };
    let out = 'Enter a starting bid to preview.';
    if (ex > 0 && bidRules.over > 0 && bidRules.lockMult > 0){ const b = bidInfo(ex); out = `Mine: ${fmtN(b.mine)}<br>Steal: Increment + ${fmtN(b.inc)}, Example ${fmtN(b.mine)} + ${fmtN(b.inc)} = ${fmtN(b.steal)}<br>Lock: ${fmtN(b.lock)}`; }
    bidRules = keep; return out;
  }
  function bidRender(){
    const d = bidDraft, ex = (bidBody.querySelector('[data-bt-ex]') || {}).value || 349;
    bidBody.innerHTML = `
      <div class="grid2" style="display:block;">
        <label>Steal — increment by price</label>
        <p class="fld-note">The Steal price is the starting bid <b>plus</b> the increment that matches the item's starting bid.</p>
        ${d.tiers.map((t, i) => `<div class="bt-row" data-bt style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0;">
          <span>Starting bid below ₱</span><input type="number" min="1" step="1" data-bt-below value="${esc(t.below)}" style="width:110px;">
          <span>→ add ₱</span><input type="number" min="1" step="1" data-bt-inc value="${esc(t.inc)}" style="width:90px;">
          <button type="button" class="btn btn-outline btn-xs btn-danger-outline" data-bt-del="${i}" ${d.tiers.length < 2 ? 'disabled' : ''}>Remove</button></div>`).join('')}
        <button type="button" class="btn btn-outline btn-xs" data-bt-add ${d.tiers.length >= 8 ? 'disabled' : ''}>+ Add another range</button>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0 0;"><span>All higher starting bids → add ₱</span><input type="number" min="1" step="1" data-bt-over value="${esc(d.over)}" style="width:90px;"></div>
        <label style="margin-top:22px;display:block;">Lock — automatic price</label>
        <p class="fld-note">Lock = starting bid × the number below, plus the small amount after it (for example 499 → 999). To override one item, type its own <b>Lock Price</b> on the product (Products → Attribute view); that manual price wins.</p>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><span>Starting bid ×</span><input type="number" min="0.1" step="0.1" data-bt-mult value="${esc(d.lockMult)}" style="width:80px;"><span>then + ₱</span><input type="number" min="0" step="1" data-bt-add2 value="${esc(d.lockAdd)}" style="width:80px;"></div>
        <p class="fld-note">Example: × 2 then + 1 turns 499 into 999 (499 × 2 = 998, + 1 = 999). Use + 0 for a plain multiple.</p>
        <label style="margin-top:22px;display:block;">Custom note</label>
        <p class="fld-note">Added at the bottom of every item's copied details in Batch items. Leave empty for no note.</p>
        <textarea data-bt-note rows="2" maxlength="300" placeholder="DM for more item pictures and Videos" style="width:100%;">${esc(d.note || '')}</textarea>
        <label style="margin-top:22px;display:block;">Preview</label>
        <div style="display:flex;gap:8px;align-items:center;margin:6px 0;"><span>Starting bid ₱</span><input type="number" min="1" data-bt-ex value="${esc(ex)}" style="width:110px;"></div>
        <div class="fld-note" id="bidPreview" style="font-size:.9rem;line-height:1.6;color:var(--green-deep);"></div>
      </div>`;
    document.getElementById('bidPreview').innerHTML = bidExample();
  }
  document.getElementById('bidRulesBtn').addEventListener('click', () => { bidDraft = JSON.parse(JSON.stringify(bidRules)); bidRender(); bidOverlay.classList.add('open'); });
  const bidClose = () => bidOverlay.classList.remove('open');
  document.getElementById('bidClose').addEventListener('click', bidClose);
  document.getElementById('bidCancel').addEventListener('click', bidClose);
  bidOverlay.addEventListener('mousedown', (e) => { if (e.target === bidOverlay) bidClose(); });
  bidBody.addEventListener('input', () => { document.getElementById('bidPreview').innerHTML = bidExample(); });
  bidBody.addEventListener('click', (e) => {
    if (e.target.closest('[data-bt-add]')){ bidDraft = bidDraftRead(); const last = bidDraft.tiers[bidDraft.tiers.length - 1]; bidDraft.tiers.push({ below: last ? (Number(last.below) || 0) * 2 || 2000 : 1000, inc: last ? Number(last.inc) || 50 : 50 }); bidRender(); return; }
    const del = e.target.closest('[data-bt-del]');
    if (del){ bidDraft = bidDraftRead(); bidDraft.tiers.splice(Number(del.dataset.btDel), 1); bidRender(); }
  });
  document.getElementById('bidReset').addEventListener('click', () => { bidDraft = JSON.parse(JSON.stringify(BID_DEFAULT)); bidRender(); });
  document.getElementById('bidSave').addEventListener('click', async () => {
    const d = bidDraftRead();
    if (d.tiers.some(t => !(t.below > 0) || !(t.inc > 0)) || !(d.over > 0) || !(d.lockMult > 0)){ showToast({ type: 'err', title: 'Check the rules', message: 'Every amount and the Lock multiplier must be greater than 0.', duration: 6000 }); return; }
    const below = d.tiers.map(t => t.below); if (new Set(below).size !== below.length){ showToast({ type: 'err', title: 'Check the rules', message: 'Two ranges use the same “below” amount.', duration: 6000 }); return; }
    const btn = document.getElementById('bidSave'); btn.disabled = true;
    try{
      const clean = cleanBid(d);
      await setDoc(bidRef, { ...clean, updatedAt: new Date().toISOString() });
      bidRules = clean; try{ localStorage.setItem('vestigeBidRules', JSON.stringify(clean)); } catch(e){}
      bidClose(); renderBatchItems();
      showToast({ type: 'ok', title: 'Bid rules saved', message: 'Copied details now use these rules.' });
    } catch(err){ console.error(err); showToast({ type: 'err', title: 'Could not save', message: err && err.code === 'permission-denied' ? 'Firestore rules do not allow saving to counters/bidRules.' : 'Check your connection and try again.', duration: 7000 }); }
    finally { btn.disabled = false; }
  });

  document.getElementById('copyBatchBtn').addEventListener('click', () => {
    const list = batchShownList().map(({ it }) => it).filter(it => !it.missing);
    if (!list.length){ showToast({ type: 'err', title: 'Nothing to copy', message: 'No items match the current search or filter.' }); return; }
    copyText(list.map(itemCopyText).join('\n\n'), `${list.length} item${list.length === 1 ? '' : 's'} copied.`);
  });


  
  // ---------- quick add by SKU ----------
  function quickAddBySku(mode, raw){
    const codes = [...new Set(String(raw || '').toUpperCase().split(/[\s,;]+/).filter(Boolean))];
    if (!codes.length) return false;
    pickerMode = mode;
    const added = [], bad = [];
    for (const code of codes){
      const p = hotProducts.find(x => String(x.sku || '').toUpperCase() === code);
      if (!p){ bad.push(`${code}: not found`); continue; }
      if (!isAvailable(p)){ bad.push(`${code}: already claimed`); continue; }
      const why = lockReason(p);
      if (why){ bad.push(`${code}: ${why}`); continue; }
      if (mode === 'hot'){
        if (state.items.length >= state.hotLimit){ bad.push(`${code}: no free hot slot`); continue; }
        state.items.push(toHotItem(p)); state.batchItems = state.batchItems.filter(i => i.productId !== p.id);
      } else state.batchItems.push(toHotItem(p));
      added.push(code);
    }
    if (added.length){ markBatchDirty(); renderHotItems(); renderBatchItems(); }
    showToast({ type: added.length && !bad.length ? 'ok' : 'err', title: added.length ? `${added.length} item${added.length === 1 ? '' : 's'} added` : 'Nothing added',
      message: bad.length ? esc(bad.slice(0, 4).join(' · ')) + (bad.length > 4 ? ` · +${bad.length - 4} more` : '') : 'Save the batch to publish the change.', duration: 7000 });
    return added.length > 0;
  }
  const skuBind = (inputId, btnId, mode) => {
    const inp = document.getElementById(inputId), go = () => { if (quickAddBySku(mode, inp.value)) inp.value = ''; };
    document.getElementById(btnId).addEventListener('click', go);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (mode === 'hot' || !e.shiftKey)){ e.preventDefault(); go(); } });
  };
  skuBind('hotSku', 'hotSkuBtn', 'hot'); skuBind('batchSku', 'batchSkuBtn', 'batch');

  // ---------- Picker: Available products only (shared by Hot Items and Batch Items) ----------
  const pickerOverlay = document.getElementById('pickerOverlay');
  let pickerSel = new Set();
  let pickerMode = 'hot';

  function hotIdSet(){ return new Set(state.items.map(i => i.productId).filter(Boolean)); }
  function batchIdSet(){ return new Set(state.batchItems.map(i => i.productId).filter(Boolean)); }
  function isAvailable(p){ return (p.status || 'Available') === 'Available'; }
  function categoryName(id){ const c = categories.find(x => x.id === id); return c ? c.name : 'Uncategorized'; }
  function pickerSlots(){ return pickerMode === 'hot' ? state.hotLimit - state.items.length : Infinity; }
  function lockReason(p){
    if (hotIdSet().has(p.id)) return 'Already a hot item';
    if (pickerMode === 'batch' && batchIdSet().has(p.id)) return 'Already in this batch';
    if (state.status !== 'Closed'){
      const b = lockedElsewhere().get(p.id);
      if (b) return `In Batch ${b.batchNumber || '—'} · Control No. ${fmtControl(b.controlNo)}`;
    }
    return '';
  }

  async function openPicker(mode){
    if (mode === 'hot' && state.items.length >= state.hotLimit) return;
    const btn = document.getElementById(mode === 'hot' ? 'addItemBtn' : 'addBatchBtn');
    btn.dataset.loading = 'true';
    try{
      await fetchAllProducts();
      if (!categories.length) await refreshCategoriesView();
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Could Not Load Products', message: 'Check your connection and Firestore rules, then try again.' });
      return;
    } finally {
      btn.dataset.loading = 'false';
    }
    pickerMode = mode;
    pickerSel = new Set();
    document.getElementById('pickerTitle').textContent = mode === 'hot' ? 'Add Hot Items from Products' : 'Add Batch Items from Products';
    document.getElementById('pickerSelectAll').style.display = mode === 'batch' ? 'inline-flex' : 'none';
    document.getElementById('pickerSearch').value = '';
    const sel = document.getElementById('pickerCategory');
    sel.innerHTML = `<option value="all">All categories</option>` +
      categories.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    pickerOverlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    renderPicker();
    document.getElementById('pickerSearch').focus();
  }

  function closePicker(){
    pickerOverlay.classList.remove('open');
    document.body.style.overflow = '';
  }

  function pickerRows(){
    const q = document.getElementById('pickerSearch').value.trim().toLowerCase();
    const cat = document.getElementById('pickerCategory').value;
    return hotProducts.filter(isAvailable).filter(p => {
      if (cat !== 'all' && p.categoryId !== cat) return false;
      if (document.getElementById('pickerFree').checked && lockReason(p)) return false;
      if (!q) return true;
      return [p.sku, p.productName, p.item, p.brand, categoryName(p.categoryId)]
        .some(v => String(v || '').toLowerCase().includes(q));
    }).sort((a, b) =>
      categoryName(a.categoryId).localeCompare(categoryName(b.categoryId)) ||
      String(a.sku || '~').localeCompare(String(b.sku || '~'), undefined, { numeric: true }));
  }

  function renderPicker(){
    const slots = pickerSlots();
    const left = slots - pickerSel.size;
    const list = pickerRows();
    const poolSize = hotProducts.filter(isAvailable).length;

    document.getElementById('pickerSub').textContent = pickerMode === 'hot'
      ? `Only items with status Available are listed · ${slots} slot${slots === 1 ? '' : 's'} open in the hot items`
      : 'Only items with status Available are listed · hot items are already part of the batch';

    const body = document.getElementById('pickerList');
    if (!list.length){
      body.innerHTML = `<div class="hot-empty">${poolSize === 0
        ? 'No Available products yet. Add products (or set their status back to Available) in Products.'
        : 'No Available products match your search.'}</div>`;
    } else {
      body.innerHTML = list.map(p => {
        const reason = lockReason(p);
        const checked = pickerSel.has(p.id);
        const blocked = !!reason || (!checked && left <= 0);
        const s = p.size || computeSize(p.length, p.width, profileOfProduct(p));
        const size = (s && s !== 'OVER') ? s : '—';
        return `
        <label class="pick-row ${blocked ? 'blocked' : ''} ${checked ? 'checked' : ''}">
          <input type="checkbox" data-pid="${esc(p.id)}" ${checked ? 'checked' : ''} ${blocked ? 'disabled' : ''}>
          ${(p.images && p.images[0]) ? `<img class="hot-thumb" src="${esc(p.images[0])}" alt="">` : `<div class="hot-thumb none">No photo</div>`}
          <div class="hot-info">
            <div class="hot-line1">
              <span class="code-chip">${esc(p.sku || 'NO SKU')}</span>
              <strong>${esc(p.productName || p.brand || 'Untitled')}</strong>
              ${reason ? `<span class="hot-flag">${esc(reason)}</span>` : ''}
            </div>
            <div class="hot-line2">${esc(categoryName(p.categoryId))}${p.brand && p.productName ? ' · ' + esc(p.brand) : ''} · Size ${esc(size)} · ${peso(p.price) || '₱0'}</div>
          </div>
        </label>`;
      }).join('');
    }

    document.getElementById('pickerCount').textContent = pickerMode === 'hot'
      ? `${pickerSel.size} selected · ${Math.max(left, 0)} slot${left === 1 ? '' : 's'} left`
      : `${pickerSel.size} selected`;
    document.getElementById('pickerAdd').disabled = pickerSel.size === 0;
  }

  document.getElementById('addItemBtn').addEventListener('click', () => openPicker('hot'));
  document.getElementById('addBatchBtn').addEventListener('click', () => openPicker('batch'));
  document.getElementById('pickerClose').addEventListener('click', closePicker);
  document.getElementById('pickerCancel').addEventListener('click', closePicker);
  pickerOverlay.addEventListener('mousedown', (e) => { if (e.target === pickerOverlay) closePicker(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pickerOverlay.classList.contains('open')) closePicker(); });
  document.getElementById('pickerSearch').addEventListener('input', renderPicker);
  document.getElementById('pickerCategory').addEventListener('change', renderPicker);
  document.getElementById('pickerFree').addEventListener('change', renderPicker);
  document.getElementById('pickerList').addEventListener('change', (e) => {
    const id = e.target.dataset.pid;
    if (!id) return;
    if (e.target.checked){
      if (pickerSlots() - pickerSel.size <= 0){ e.target.checked = false; return; }
      pickerSel.add(id);
    } else pickerSel.delete(id);
    renderPicker();
  });
  document.getElementById('pickerSelectAll').addEventListener('click', () => {
    pickerRows().forEach(p => { if (!lockReason(p)) pickerSel.add(p.id); });
    renderPicker();
  });
  document.getElementById('pickerAdd').addEventListener('click', () => {
    const chosen = [...pickerSel].map(id => hotProducts.find(p => p.id === id)).filter(p => p && isAvailable(p) && !lockReason(p));
    if (pickerMode === 'hot'){
      const take = chosen.slice(0, Math.max(state.hotLimit - state.items.length, 0));
      take.forEach(p => state.items.push(toHotItem(p)));
      // a hot item is already part of the batch, so drop any duplicate from the extra list
      const hot = hotIdSet();
      state.batchItems = state.batchItems.filter(i => !hot.has(i.productId));
      closePicker();
      if (take.length) markBatchDirty();
      renderHotItems();
      renderBatchItems();
      showToast({ type: 'ok', title: 'Hot Items Added', message: `${take.length} item${take.length === 1 ? '' : 's'} added. Save the batch to show ${take.length === 1 ? 'it' : 'them'} on the live site.` });
    } else {
      chosen.forEach(p => state.batchItems.push(toHotItem(p)));
      closePicker();
      if (chosen.length) markBatchDirty();
      renderBatchItems();
      showToast({ type: 'ok', title: 'Batch Items Added', message: `${chosen.length} item${chosen.length === 1 ? '' : 's'} added. Save the batch to show ${chosen.length === 1 ? 'it' : 'them'} on the shop's batch page.` });
    }
  });

  // =====================================================================
  //  Status changes: Available <-> Claimed, with buyer, price, batch and date recorded in a timeline
  // =====================================================================
  const fmtRef = (r) => r ? `Batch ${r.batchNumber || '—'} · Control ${fmtControl(r.controlNo)}` : 'No batch (direct sale)';
  const batchRefOf = (b) => b ? { controlNo: b.controlNo, batchNumber: b.batchNumber || '', batchName: b.batchName || '' } : null;
  const batchesOfProduct = (id) => allBatches.filter(b => itemIdsOf(b).includes(id));
  const listedInText = (id) => { const l = batchesOfProduct(id); return l.length ? l.map(b => `Batch ${b.batchNumber || '—'}`).join(', ') : 'no batch'; };

  function timelineHtml(p){
    const hist = [...(p.statusHistory || [])].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const rows = hist.map(e => e.status === 'Claimed'
      ? `<li class="tl-claim"><b>Claimed</b><span>${esc(fmtManila(e.at))}</span><em>${esc(fmtRef(e.batch))}</em><small>${[e.soldTo && 'Sold to ' + e.soldTo, e.priceSold !== null && e.priceSold !== undefined && e.priceSold !== '' && peso(e.priceSold), e.note].filter(Boolean).map(esc).join(' · ')}</small></li>`
      : `<li class="tl-avail"><b>Returned to Available</b><span>${esc(fmtManila(e.at))}</span>${e.note ? `<small>${esc(e.note)}</small>` : ''}</li>`);
    if (!hist.length && p.status === 'Claimed') rows.push(`<li class="tl-claim"><b>Claimed</b><span>${p.claimedAt ? esc(fmtManila(p.claimedAt)) : 'date not recorded'}</span><em>${esc(fmtRef(p.claimedBatch))}</em></li>`);
    if (p.createdAt) rows.push(`<li><b>Added to Products</b><span>${esc(fmtManila(p.createdAt))}</span></li>`);
    const listed = batchesOfProduct(p.id);
    return `<ol class="tl">${rows.join('') || '<li><small>No history yet.</small></li>'}</ol>
      <p class="fld-note" style="margin:6px 0 0;">Listed in: ${listed.length ? listed.map(b => `Batch ${esc(b.batchNumber || '—')} (Control ${esc(fmtControl(b.controlNo))}, ${esc(b.status)})`).join(' · ') : 'no batch yet'}</p>`;
  }

  // Writes the status change for each product in its own transaction (private vault keeps buyer, price and history).
  async function commitStatus(list, o){
    const updated = [];
    for (const p of list){
      let out = null;
      await runTransaction(db, async (tx) => {
        const pRef = doc(db, 'products', p.id), vRef = doc(db, 'productPrivate', p.id);
        const pSnap = await tx.get(pRef), vSnap = await tx.get(vRef);
        if (!pSnap.exists()) throw codeErr('gone');
        const cur = normalizeProduct(p.id, { ...pSnap.data(), ...(vSnap.exists() ? vSnap.data() : {}) });
        if (o.status === 'Claimed' && cur.status === 'Claimed') throw codeErr('already');
        if (o.status === 'Available' && cur.status !== 'Claimed') throw codeErr('already-available');
        const priv = {};
        PRIVATE_FIELDS.forEach(k => { const v = cur[k]; if (v !== '' && v !== undefined && v !== null && !(Array.isArray(v) && !v.length)) priv[k] = v; });
        const entry = o.status === 'Claimed'
          ? { status: 'Claimed', at: o.at, batch: o.batch || null, soldTo: o.soldTo, priceSold: o.prices[p.id], note: o.note || '', by: (G.user && G.user.email) || '' }
          : { status: 'Available', at: o.at, note: o.note || '', by: (G.user && G.user.email) || '' };
        const history = [...cur.statusHistory, entry].slice(-40);
        if (o.status === 'Claimed'){
          Object.assign(priv, { soldTo: o.soldTo, priceSold: o.prices[p.id], claimedAt: o.at, claimedBatch: o.batch || null, statusHistory: history });
        } else {
          ['soldTo', 'priceSold', 'waybill', 'claimedAt', 'claimedBatch'].forEach(k => { delete priv[k]; });
          priv.statusHistory = history;
        }
        const now = new Date().toISOString();
        tx.update(pRef, { status: o.status, updatedAt: now, ...dropPrivateFields() });
        tx.set(vRef, { ...priv, updatedAt: now });
        out = normalizeProduct(p.id, { ...cur, status: o.status, ...(o.status === 'Claimed' ? {} : { soldTo: '', priceSold: '', waybill: '', claimedAt: '', claimedBatch: null }), ...priv });
      });
      updated.push(out);
    }
    return updated;
  }

  async function afterStatusChange(updated){
    let live = false;
    updated.forEach(p => {
      const hi = hotProducts.findIndex(x => x.id === p.id); if (hi >= 0) hotProducts[hi] = p;
      const ci = categoryProducts.findIndex(x => x.id === p.id); if (ci >= 0) categoryProducts[ci] = { ...categoryProducts[ci], ...p };
      const ai = allProductsForCounts.findIndex(x => x.id === p.id); if (ai >= 0) allProductsForCounts[ai] = { ...allProductsForCounts[ai], status: p.status };
      folderSel.delete(p.id);
      if (draft && draft.id === p.id) draft = { ...draft, status: p.status, soldTo: p.soldTo, priceSold: p.priceSold, waybill: p.waybill, claimedAt: p.claimedAt, claimedBatch: p.claimedBatch, statusHistory: p.statusHistory };
    });
    if (draft && document.getElementById('attributePanel').style.display !== 'none') renderAttribute();
    if (currentCategoryId) renderFolder();
    for (const p of updated){ if (await syncLiveBatchProduct(p, false)) live = true; }
    if (qsOverlay.classList.contains('open')) renderQs();
    renderTiles();
    return live;
  }

  // ----- the claim / return dialog -----
  const claimOverlay = document.getElementById('claimOverlay');
  let cl = null;
  async function openClaimDialog(ids, mode){
    try{ await Promise.all([fetchAllProducts(), fetchBatches()]); } catch(err){ console.error(err); }
    const items = ids.map(id => hotProducts.find(p => p.id === id)).filter(p => p && (mode === 'claim' ? p.status !== 'Claimed' : p.status === 'Claimed'));
    if (!items.length){ showToast({ type: 'err', title: 'Nothing to update', message: mode === 'claim' ? 'Those items are already claimed.' : 'Those items are already available.' }); return; }
    cl = { mode, items, inShip: {} };
    if (mode === 'return'){
      try{ (await readShips())[1].docs.forEach(d => (d.data().productIds || []).forEach(id => { if (items.some(p => p.id === id)) cl.inShip[id] = d.id; })); } catch(err){ /* shipments are optional */ }
    }
    renderClaim();
    claimOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
    setTimeout(() => { const f = document.getElementById(mode === 'claim' ? 'clBuyer' : 'clNote'); if (f) f.focus(); }, 30);
  }
  function closeClaim(){ claimOverlay.classList.remove('open'); if (!qsOverlay.classList.contains('open')) document.body.style.overflow = ''; cl = null; }
  function renderClaim(){
    const claim = cl.mode === 'claim', n = cl.items.length;
    document.getElementById('claimTitle').textContent = claim ? (n === 1 ? 'Mark as claimed' : `Mark ${n} items as claimed`) : (n === 1 ? 'Return to Available' : `Return ${n} items to Available`);
    document.getElementById('claimSub').textContent = claim ? 'Record who bought it, for how much, and in which batch listing it sold.' : 'The buyer and sale price are cleared from the item. They stay in its timeline.';
    document.getElementById('claimConfirm').textContent = claim ? 'Mark claimed' : 'Return to Available';
    const live = allBatches.find(b => b.status === 'Active');
    const buyers = [...new Set(hotProducts.map(p => p.soldTo).filter(Boolean))].slice(0, 200);
    const ordered = [...allBatches.filter(b => b.status === 'Active'), ...allBatches.filter(b => b.status !== 'Active')];
    const row = (p) => `<div class="cl-row">${(p.images || [])[0] ? `<img class="hot-thumb" src="${esc(p.images[0])}" alt="">` : '<div class="hot-thumb none">No photo</div>'}
      <div class="hot-info"><div class="hot-line1"><span class="code-chip">${esc(p.sku || 'NO SKU')}</span><strong>${esc(p.productName || p.brand || 'Untitled')}</strong></div>
        <div class="hot-line2">Listed in: ${esc(listedInText(p.id))}${!claim && p.soldTo ? ' · Buyer: ' + esc(p.soldTo) : ''}</div></div>
      ${claim ? `<input type="number" min="0" step="0.01" data-cl-price="${esc(p.id)}" value="${esc(Number(p.price) || '')}" aria-label="Price sold for ${esc(p.sku || 'item')}" placeholder="Price ₱">` : ''}</div>`;
    const warn = Object.keys(cl.inShip).length ? `<div class="hot-warn" style="display:block;">${Object.entries(cl.inShip).map(([id, no]) => `${esc((cl.items.find(p => p.id === id) || {}).sku || 'Item')} is already in shipment ${esc(no)}. Returning it does not cancel that shipment — edit or delete the shipment too.`).join('<br>')}</div>` : '';
    document.getElementById('claimBody').innerHTML = `
      <div class="ship-sec"><h3>${n === 1 ? 'Item' : 'Items'}${claim ? ' <small style="font-weight:400;color:rgba(20,32,28,.55);">· price sold (₱)</small>' : ''}</h3>${cl.items.map(row).join('')}${warn}</div>
      <div class="ship-sec"><h3>${claim ? 'Sale' : 'Details'}</h3>
        <div class="ship-grid">
          ${claim ? `<div><label for="clBuyer">Sold to *</label><input id="clBuyer" type="text" list="clBuyers" maxlength="60" autocomplete="off" placeholder="Buyer name"><datalist id="clBuyers">${buyers.map(b => `<option value="${esc(b)}"></option>`).join('')}</datalist></div>
          <div><label for="clBatch">Which batch listing was it sold in?</label><select id="clBatch">${ordered.map(b => `<option value="${esc(b.id)}" ${live && b.id === live.id ? 'selected' : ''}>Batch ${esc(b.batchNumber || '—')} · Control ${esc(fmtControl(b.controlNo))} · ${esc(b.status)}${cl.items.some(p => itemIdsOf(b).includes(p.id)) ? ' · item listed here' : ''}</option>`).join('')}<option value="" ${live ? '' : 'selected'}>No batch (direct sale)</option></select></div>` : ''}
          <div><label for="clWhen">Date &amp; time (Manila)</label><input id="clWhen" type="datetime-local" value="${esc(nowLocalInput())}" max="${esc(nowLocalInput())}"></div>
          <div><label for="clNote">Note (optional)</label><input id="clNote" type="text" maxlength="80" placeholder="${claim ? 'e.g. paid via GCash' : 'e.g. buyer backed out'}"></div>
        </div>
        ${claim ? '<p class="fld-note" id="clHint" style="margin-top:10px;"></p>' : ''}
      </div>`;
    if (claim) syncClaimHint();
  }
  function syncClaimHint(){
    const sel = document.getElementById('clBatch'), hint = document.getElementById('clHint'); if (!sel || !hint) return;
    const b = allBatches.find(x => x.id === sel.value);
    const off = b ? cl.items.filter(p => !itemIdsOf(b).includes(p.id)) : [];
    hint.textContent = !b ? 'This sale is recorded without a batch.'
      : off.length ? `Heads-up: ${off.length === 1 ? 'this item is' : off.length + ' items are'} listed in ${[...new Set(off.flatMap(p => batchesOfProduct(p.id).map(x => 'Batch ' + (x.batchNumber || '—'))))].join(', ') || 'no batch'}, but the sale will be recorded under Batch ${b.batchNumber || '—'}. Both stay visible in the item's timeline.`
      : `Recorded under Batch ${b.batchNumber || '—'} · Control ${fmtControl(b.controlNo)}.`;
  }
  document.getElementById('claimBody').addEventListener('change', (e) => { if (e.target.id === 'clBatch') syncClaimHint(); });
  document.getElementById('claimClose').addEventListener('click', closeClaim);
  document.getElementById('claimCancel').addEventListener('click', closeClaim);
  claimOverlay.addEventListener('mousedown', (e) => { if (e.target === claimOverlay) closeClaim(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && claimOverlay.classList.contains('open')) closeClaim(); });
  document.getElementById('claimConfirm').addEventListener('click', async () => {
    if (!cl) return;
    const claim = cl.mode === 'claim', btn = document.getElementById('claimConfirm');
    const whenV = document.getElementById('clWhen').value, when = localToDate(whenV);
    if (!when || isNaN(when)){ showToast({ type: 'err', title: 'Date needed', message: 'Enter the date and time.' }); return; }
    if (when.getTime() > Date.now() + 120000){ showToast({ type: 'err', title: 'Date is in the future', message: 'Use the real date and time of the sale.' }); return; }
    const o = { status: claim ? 'Claimed' : 'Available', at: when.toISOString(), note: document.getElementById('clNote').value.trim(), prices: {} };
    if (claim){
      o.soldTo = document.getElementById('clBuyer').value.trim();
      if (!o.soldTo){ showToast({ type: 'err', title: 'Buyer needed', message: 'Enter who the item was sold to.' }); document.getElementById('clBuyer').focus(); return; }
      for (const p of cl.items){
        const v = document.getElementById('claimBody').querySelector(`[data-cl-price="${p.id}"]`).value;
        if (v === '' || isNaN(Number(v)) || Number(v) < 0){ showToast({ type: 'err', title: 'Price needed', message: `Enter the price ${p.sku || 'the item'} sold for.` }); return; }
        o.prices[p.id] = Number(v);
      }
      o.batch = batchRefOf(allBatches.find(b => b.id === document.getElementById('clBatch').value));
    }
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Saving…';
    try{
      const items = cl.items, updated = await commitStatus(items, o);
      closeClaim();
      const live = await afterStatusChange(updated);
      const n = updated.length;
      showToast({ type: 'ok', title: claim ? 'Marked as Claimed' : 'Returned to Available',
        message: claim ? `${n} item${n === 1 ? '' : 's'} claimed by ${o.soldTo} · ${fmtRef(o.batch)}.${live ? ' The live batch was updated.' : ''}` : `${n} item${n === 1 ? ' is' : 's are'} Available again.${live ? ' The live batch was updated.' : ''}`, duration: 6000 });
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Not Updated', message: err && err.batchCode === 'already' ? 'One of these items was claimed in the meantime. Reload and check.' : err && err.batchCode === 'already-available' ? 'One of these items is no longer claimed.' : err && err.code === 'permission-denied' ? 'Firestore Rules are blocking the private product data (buyer, price, history). In Firebase Console → Firestore → Rules, add the productPrivate rule (admins only) and click Publish.' : 'Check your connection and try again.', duration: 12000 });
    } finally { btn.disabled = false; btn.textContent = label; }
  });

  // ----- quick status tool: search any item, claim / return it, see recent activity -----
  const qsOverlay = document.getElementById('qsOverlay');
  const qs = { tab: 'update', sel: new Set() };
  async function openQuickStatus(){
    try{ await Promise.all([fetchAllProducts(), fetchBatches()]); if (!categories.length) await refreshCategoriesView(); } catch(err){ console.error(err); }
    qs.sel = new Set(); qs.tab = 'update';
    document.getElementById('qsSearch').value = ''; document.getElementById('qsFilter').value = 'Available';
    qsOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
    renderQs(); setTimeout(() => document.getElementById('qsSearch').focus(), 30);
  }
  function closeQs(){ qsOverlay.classList.remove('open'); if (!claimOverlay.classList.contains('open')) document.body.style.overflow = ''; }
  function qsRows(){
    const toks = document.getElementById('qsSearch').value.trim().toLowerCase().split(/\s+/).filter(Boolean), f = document.getElementById('qsFilter').value;
    return hotProducts.filter(p => (f === 'all' || p.status === f) &&
      toks.every(t => [p.sku, p.productName, p.brand, p.item, p.soldTo, categoryName(p.categoryId)].some(v => String(v || '').toLowerCase().includes(t))))
      .sort((a, b) => String(a.sku || '~').localeCompare(String(b.sku || '~'), undefined, { numeric: true }));
  }
  function renderQs(){
    const body = document.getElementById('qsBody'), activity = qs.tab === 'activity';
    document.querySelectorAll('[data-qs-tab]').forEach(b => b.classList.toggle('active', b.dataset.qsTab === qs.tab));
    document.getElementById('qsTools').style.display = activity ? 'none' : '';
    document.getElementById('qsClaimSel').style.display = activity ? 'none' : '';
    if (activity){
      const ev = hotProducts.flatMap(p => (p.statusHistory || []).map(e => ({ p, e }))).sort((a, b) => String(b.e.at).localeCompare(String(a.e.at))).slice(0, 80);
      body.innerHTML = ev.length ? `<ol class="tl" style="margin-top:0;">${ev.map(({ p, e }) => e.status === 'Claimed'
        ? `<li class="tl-claim"><b>${esc(p.sku || 'Item')} claimed</b><span>${esc(fmtManila(e.at))}</span><em>${esc(fmtRef(e.batch))}</em><small>${esc(p.productName || p.brand || '')}${e.soldTo ? ' · Sold to ' + esc(e.soldTo) : ''}${e.priceSold !== undefined && e.priceSold !== null ? ' · ' + esc(peso(e.priceSold)) : ''}${e.note ? ' · ' + esc(e.note) : ''}</small></li>`
        : `<li class="tl-avail"><b>${esc(p.sku || 'Item')} returned to Available</b><span>${esc(fmtManila(e.at))}</span><small>${esc(p.productName || p.brand || '')}${e.note ? ' · ' + esc(e.note) : ''}</small></li>`).join('')}</ol>`
        : '<div class="hot-empty">No status changes recorded yet. Claims you make from now on appear here with their batch and date.</div>';
      document.getElementById('qsCount').textContent = ev.length ? `Last ${ev.length} change${ev.length === 1 ? '' : 's'}` : '';
      return;
    }
    const all = qsRows(), rows = all.slice(0, 60);
    body.innerHTML = rows.length ? rows.map(p => {
      const av = p.status !== 'Claimed', s = p.size || computeSize(p.length, p.width, profileOfProduct(p));
      return `<div class="qs-row">${av ? `<input type="checkbox" data-qs-sel="${esc(p.id)}" ${qs.sel.has(p.id) ? 'checked' : ''} aria-label="Select ${esc(p.sku || 'item')}">` : '<span class="qs-gap"></span>'}
        ${(p.images || [])[0] ? `<img class="hot-thumb" src="${esc(p.images[0])}" alt="">` : '<div class="hot-thumb none">No photo</div>'}
        <div class="hot-info"><div class="hot-line1"><span class="code-chip">${esc(p.sku || 'NO SKU')}</span><strong>${esc(p.productName || p.brand || 'Untitled')}</strong>${statusPill(p.status)}</div>
          <div class="hot-line2">${esc(categoryName(p.categoryId))} · Size ${esc((s && s !== 'OVER') ? s : '—')} · ${esc(peso(p.price) || '₱0')} · Listed in: ${esc(listedInText(p.id))}</div>
          ${av ? '' : `<div class="hot-line2 qs-claim">Claimed ${p.claimedAt ? esc(fmtManila(p.claimedAt)) : '(date not recorded)'} · ${esc(fmtRef(p.claimedBatch))}${p.soldTo ? ' · ' + esc(p.soldTo) : ''}</div>`}</div>
        <button type="button" class="btn ${av ? 'btn-gold' : 'btn-outline'} btn-xs" data-qs-act="${esc(p.id)}">${av ? 'Claim' : 'Return'}</button></div>`;
    }).join('') : '<div class="hot-empty">No items match.</div>';
    document.getElementById('qsCount').textContent = all.length > 60 ? `Showing 60 of ${all.length} — refine your search` : `${all.length} item${all.length === 1 ? '' : 's'}`;
    const n = qs.sel.size, b = document.getElementById('qsClaimSel'); b.disabled = !n; b.textContent = n ? `Claim selected (${n})` : 'Claim selected';
  }
  document.querySelectorAll('[data-qs-tab]').forEach(b => b.addEventListener('click', () => { qs.tab = b.dataset.qsTab; renderQs(); }));
  document.getElementById('qsSearch').addEventListener('input', renderQs);
  document.getElementById('qsFilter').addEventListener('change', renderQs);
  document.getElementById('qsBody').addEventListener('click', (e) => {
    const a = e.target.closest('[data-qs-act]'); if (!a) return;
    const p = hotProducts.find(x => x.id === a.dataset.qsAct); if (p) openClaimDialog([p.id], p.status === 'Claimed' ? 'return' : 'claim');
  });
  document.getElementById('qsBody').addEventListener('change', (e) => {
    const c = e.target.closest('[data-qs-sel]'); if (!c) return;
    c.checked ? qs.sel.add(c.dataset.qsSel) : qs.sel.delete(c.dataset.qsSel); renderQs();
  });
  document.getElementById('qsClaimSel').addEventListener('click', () => { const ids = [...qs.sel]; qs.sel = new Set(); openClaimDialog(ids, 'claim'); });
  document.getElementById('qsClose').addEventListener('click', closeQs);
  document.getElementById('qsDone').addEventListener('click', closeQs);
  qsOverlay.addEventListener('mousedown', (e) => { if (e.target === qsOverlay) closeQs(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && qsOverlay.classList.contains('open') && !claimOverlay.classList.contains('open')) closeQs(); });
  ['qsOpenProducts', 'qsOpenCat', 'qsOpenBatch'].forEach(id => document.getElementById(id).addEventListener('click', openQuickStatus));

  function showToast({ type = 'ok', title, message, duration = 4500 }){
    const layer = document.getElementById('toastLayer');
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `
      <span class="toast-icon">${type === 'ok' ? '✓' : '!'}</span>
      <div class="toast-body">
        <p class="toast-title">${title}</p>
        <p class="toast-msg">${message}</p>
      </div>
      <button class="toast-close" aria-label="Dismiss">✕</button>
    `;
    layer.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('in'));

    function dismiss(){
      toast.classList.remove('in');
      toast.classList.add('out');
      setTimeout(() => toast.remove(), 450);
    }
    toast.querySelector('.toast-close').addEventListener('click', dismiss);
    if (duration) setTimeout(dismiss, duration);
  }

  let categories = [];
  let allProductsForCounts = [];
  let currentCategoryId = null;
  let categoryProducts = [];

  async function refreshCategoriesView(){
    try{
      const [catSnap, cat] = await Promise.all([cached('categories', () => getDocs(categoriesCol)), readCatalog().catch(() => ({ docs: [], privMap: {} }))]);
      categories = catSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      allProductsForCounts = cat.docs.map(d => withPrivate(d, cat.privMap));
      // Older categories (made before SKUs) get their code once, automatically.
      for (const cat of categories){
        if (!cat.code){ try{ await ensureCategoryCode(cat); } catch(e){ console.error('Category code failed:', e); } }
      }
      renderCategorySidebar();
      renderCategoryGrid();
    } catch(err){
      console.error('Could not load categories/products:', err);
    }
  }

  function renderCategorySidebar(){
    const nav = document.getElementById('categorySubNav');
    nav.innerHTML = categories.map(cat => `
      <div class="nav-subitem ${cat.id === currentCategoryId ? 'active' : ''}" data-cat-id="${cat.id}">${cat.name}</div>
    `).join('');
    nav.querySelectorAll('.nav-subitem').forEach(el => {
      el.addEventListener('click', () => {
        const cat = categories.find(c => c.id === el.dataset.catId);
        if (cat) openCategoryDetail(cat);
      });
    });
  }

  function renderProdStats(){
    const el = document.getElementById('prodStats'); if (!el) return;
    const av = allProductsForCounts.filter(p => normStatus(p.status) === 'Available').length;
    const box = (n, l) => `<div class="ps-stat"><b>${n}</b><span>${l}</span></div>`;
    el.innerHTML = box(categories.length, categories.length === 1 ? 'category' : 'categories') + box(allProductsForCounts.length, 'products') + box(av, 'available') + box(allProductsForCounts.length - av, 'claimed');
    el.style.display = categories.length ? '' : 'none';
  }
  let justAddedCatId = null;
  function renderCategoryGrid(){
    renderProdStats();
    const grid = document.getElementById('categoryGrid');
    if (categories.length === 0){
      const quick = QUICK_CATS.slice(0, 6).map(q => `<button type="button" class="cat-chip" data-quick-cat="${esc(q.name)}">${esc(q.name)}</button>`).join('');
      grid.innerHTML = `<div class="cat-empty"><svg class="i big-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg><h3>Welcome — let’s set up your first category</h3>
        <p>Categories keep your catalog organised — one for each kind of item you sell.</p>
        <ol><li>Create a category (for example <b>Jackets</b>).</li><li>Add products inside it — scan a photo or add them one by one.</li><li>Put them in a batch when you’re ready to sell.</li></ol>
        <button type="button" class="btn btn-gold" id="emptyNewCat"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg> Create my first category</button>
        <p style="margin:16px 0 8px;font-size:.8rem;">Or start from a common one:</p><div class="cat-quick" style="margin:0;">${quick}</div></div>`;
      return;
    }
    grid.innerHTML = categories.map(cat => {
      const mine = allProductsForCounts.filter(p => p.categoryId === cat.id), count = mine.length;
      const av = mine.filter(p => normStatus(p.status) === 'Available').length;
      const prof = SIZE_PROFILES[profileKeyOfCat(cat)];
      return `
        <div class="category-card ${cat.id === justAddedCatId ? 'just-added' : ''}" data-cat-id="${cat.id}" role="button" tabindex="0" aria-label="Open ${esc(cat.name)}">
          <div class="cc-top"><h3>${esc(cat.name)}</h3>${cat.code ? `<span class="code-chip" title="SKU prefix">${SKU_PREFIX}-${esc(cat.code)}</span>` : ''}</div>
          <div class="cc-counts"><b>${count}</b>product${count === 1 ? '' : 's'}${count ? `<span class="mini">${av} available · ${count - av} claimed</span>` : '<span class="mini">Nothing here yet</span>'}</div>
          <span class="size-chip" title="${esc(prof.name)}" style="align-self:flex-start;">Sizing: ${esc(prof.short)}</span>
          <div class="cc-open">${count ? 'Open category' : 'Open &amp; add products'} <svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></div>
        </div>`;
    }).join('');
    if (justAddedCatId){ const el = grid.querySelector('.just-added'); if (el && el.scrollIntoView && !/jsdom/i.test(navigator.userAgent)) el.scrollIntoView({ block: 'center', behavior: 'smooth' }); justAddedCatId = null; }
  }

  document.getElementById('categoryGrid').addEventListener('click', async (e) => {
    const t = e.target;
    const quick = t.closest('[data-quick-cat]'); if (quick){ openCatDialog({ name: quick.dataset.quickCat }); return; }
    if (t.closest('#emptyNewCat')){ openCatDialog(); return; }
    const card = t.closest('.category-card[data-cat-id]');
    if (card){ const cat = categories.find(c => c.id === card.dataset.catId); if (cat) openCategoryDetail(cat); }
  });
  document.getElementById('categoryGrid').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.category-card')){ e.preventDefault(); e.target.click(); }
  });

  // ---- New / rename category dialog ----
  const QUICK_CATS = [
    { name: 'Jackets', profile: 'tops' }, { name: 'Hoodies', profile: 'tops' }, { name: 'Shirts', profile: 'tops' },
    { name: 'Shorts', profile: 'bottoms' }, { name: 'Pants', profile: 'bottoms' }, { name: 'Caps', profile: 'caps' },
    { name: 'Shoes', profile: 'manual' }, { name: 'Bags', profile: 'manual' }
  ];
  const SIZE_CHOICES = [
    { k: 'tops', t: 'Jackets, hoodies, shirts', d: 'You enter Length and Width. The size (S, M, L…) is worked out for you.' },
    { k: 'bottoms', t: 'Shorts, pants, jeans', d: 'You enter the Waist and Length. The size is worked out for you.' },
    { k: 'caps', t: 'Caps, hats, beanies', d: 'You enter the head circumference. The size is worked out for you.' },
    { k: 'manual', t: 'Shoes, bags, other', d: 'You type the size yourself, like 42, US 9 or One Size.' }
  ];
  const catOverlay = document.getElementById('catOverlay'), catName = document.getElementById('newCategoryName'), catSel = document.getElementById('newCategoryProfile');
  let catRename = null, profileTouched = false;
  function renderCatDialog(){
    const k = catSel.value;
    document.getElementById('catSizeOpts').innerHTML = SIZE_CHOICES.map(c => `<button type="button" class="size-opt ${c.k === k ? 'on' : ''}" data-size-pick="${c.k}" aria-pressed="${c.k === k}"><b>${c.t}</b><small>${c.d}</small></button>`).join('');
    document.getElementById('newCategoryNote').textContent = SIZE_PROFILES[k] ? `Chosen: ${SIZE_PROFILES[k].name}.${profileTouched ? '' : ' (Suggested from the name — change it if it’s wrong.)'}` : '';
    const have = new Set(categories.map(c => String(c.name).trim().toLowerCase()));
    document.getElementById('catQuick').innerHTML = catRename ? '' : '<span class="fld-note" style="width:100%;margin:0;">Quick picks:</span>' + QUICK_CATS.filter(q => !have.has(q.name.toLowerCase())).map(q => `<button type="button" class="cat-chip" data-quick-pick="${esc(q.name)}">${esc(q.name)}</button>`).join('');
    const name = catName.value.trim(), taken = new Set(categories.map(c => c.code).filter(Boolean));
    document.getElementById('catPreview').innerHTML = catRename ? '' : (name ? `Product numbers (SKUs) for this category will look like <code>${SKU_PREFIX}-${esc(makeCategoryCode(name, taken))}-0001</code>.` : 'Type a name and you’ll see what the product numbers (SKUs) will look like.');
  }
  function catError(msg){ const e = document.getElementById('catErr'); e.textContent = msg || ''; e.style.display = msg ? '' : 'none'; }
  function openCatDialog({ name = '', rename = null } = {}){
    catRename = rename; profileTouched = false; catError('');
    document.getElementById('catTitle').textContent = rename ? 'Rename category' : 'New category';
    document.getElementById('catSub').textContent = rename ? 'The SKU prefix and sizing stay the same.' : 'Takes about 10 seconds.';
    document.getElementById('catSizeSec').style.display = rename ? 'none' : '';
    document.getElementById('addCategoryBtn').textContent = rename ? 'Save name' : 'Create category';
    catName.value = rename ? rename.name : name;
    catSel.value = name ? suggestProfile(name) : 'tops';
    const q = QUICK_CATS.find(x => x.name.toLowerCase() === name.toLowerCase()); if (q) catSel.value = q.profile;
    renderCatDialog();
    catOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
    setTimeout(() => { try{ catName.focus(); catName.select(); } catch(e){} }, 50);
  }
  function closeCatDialog(){ catOverlay.classList.remove('open'); document.body.style.overflow = ''; }
  catName.addEventListener('input', () => {
    catError('');
    if (!profileTouched && !catRename) catSel.value = catName.value.trim() ? suggestProfile(catName.value) : 'tops';
    renderCatDialog();
  });
  catName.addEventListener('keydown', (e) => { if (e.key === 'Enter'){ e.preventDefault(); document.getElementById('addCategoryBtn').click(); } });
  catSel.addEventListener('change', () => { profileTouched = true; renderCatDialog(); });
  catOverlay.addEventListener('click', (e) => {
    const pick = e.target.closest('[data-size-pick]');
    if (pick){ catSel.value = pick.dataset.sizePick; profileTouched = true; renderCatDialog(); return; }
    const qp = e.target.closest('[data-quick-pick]');
    if (qp){ catName.value = qp.dataset.quickPick; catSel.value = (QUICK_CATS.find(x => x.name === qp.dataset.quickPick) || {}).profile || 'tops'; profileTouched = false; catError(''); renderCatDialog(); return; }
    if (e.target === catOverlay) closeCatDialog();
  });
  document.getElementById('catClose').addEventListener('click', closeCatDialog);
  document.getElementById('catCancel').addEventListener('click', closeCatDialog);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && catOverlay.classList.contains('open')) closeCatDialog(); });
  document.getElementById('newCatBtn').addEventListener('click', () => openCatDialog());

  document.getElementById('addCategoryBtn').addEventListener('click', async () => {
    const name = catName.value.trim().replace(/\s+/g, ' ');
    if (!name){ catError('Please type a category name, like Hoodies.'); catName.focus(); return; }
    if (categories.some(c => c.name.trim().toLowerCase() === name.toLowerCase() && (!catRename || c.id !== catRename.id))){ catError(`You already have a category called “${name}”.`); return; }
    const btn = document.getElementById('addCategoryBtn'); btn.disabled = true;
    try{
      if (catRename){
        const used = await getDocs(query(productsCol, where('categoryId', '==', catRename.id)));
        if (used.docs.length){ catError('This category has products now, so it can’t be renamed.'); btn.disabled = false; return; }
        await updateDoc(doc(db, 'categories', catRename.id), { name });
        if (currentCategoryId === catRename.id) document.getElementById('categoryDetailName').textContent = name;
        closeCatDialog(); showToast({ type: 'ok', title: 'Category Renamed', message: `Now called “${name}”.` });
      } else {
        const taken = new Set(categories.map(c => c.code).filter(Boolean));
        const ref = await addDoc(categoriesCol, { name, code: makeCategoryCode(name, taken), nextSeq: 1, sizeProfile: catSel.value, createdAt: new Date().toISOString() });
        justAddedCatId = ref && ref.id;
        closeCatDialog(); showToast({ type: 'ok', title: 'Category Added', message: `“${name}” is ready — open it to add your first product.`, duration: 6000 });
      }
      await refreshCategoriesView();
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: catRename ? 'Could Not Rename' : 'Could Not Add Category', message: 'Check your connection and Firestore rules, then try again.' });
    } finally { btn.disabled = false; }
  });

  // ---- Product search (SKU / name / brand) ----
  const compactKey = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function searchProducts(q){
    const raw = String(q || '').trim().toLowerCase(); if (!raw) return [];
    const tokens = raw.split(/\s+/).filter(Boolean), ck = compactKey(raw);
    const catName = (id) => (categories.find(c => c.id === id) || {}).name || '';
    const rows = [];
    for (const p of allProductsForCounts){
      const sku = String(p.sku || '').toLowerCase(), name = String(p.productName || '').toLowerCase();
      const hay = `${sku} ${name} ${String(p.brand || '').toLowerCase()} ${String(p.item || '').toLowerCase()} ${String(p.soldTo || '').toLowerCase()} ${String(p.waybill || '').toLowerCase()} ${catName(p.categoryId).toLowerCase()}`;
      const hayC = compactKey(hay);
      const all = tokens.every(t => hay.includes(t) || (compactKey(t).length >= 3 && hayC.includes(compactKey(t))));
      if (!all && !(ck.length >= 3 && compactKey(sku).includes(ck))) continue;
      let score = 5;
      if (compactKey(sku) === ck) score = 0; else if (name === raw) score = 1; else if (compactKey(sku).endsWith(ck) && ck.length >= 4) score = 2; else if (sku.startsWith(raw) || name.startsWith(raw)) score = 3; else if (hay.includes(raw)) score = 4;
      rows.push({ p, score });
    }
    return rows.sort((a, b) => a.score - b.score || String(a.p.sku).localeCompare(String(b.p.sku))).map(r => r.p);
  }
  const markHit = (text, q) => {
    const t = String(text || ''), tokens = String(q || '').trim().split(/\s+/).filter(x => x.length > 1).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!tokens.length) return esc(t);
    return esc(t).replace(new RegExp('(' + tokens.map(x => esc(x)).join('|') + ')', 'ig'), '<mark>$1</mark>');
  };
  function psThumb(p){ const u = (p.images || [])[0]; return u ? `<img src="${esc(u)}" alt="" loading="lazy">` : '<span class="ph"></span>'; }
  async function openProductById(id){
    const p = allProductsForCounts.find(x => x.id === id); if (!p) return;
    const cat = categories.find(c => c.id === p.categoryId);
    if (!cat){ showToast({ type: 'err', title: 'No Category', message: 'That product has no category, so it can’t be opened here.' }); return; }
    document.querySelectorAll('.ps-sugg').forEach(x => { x.hidden = true; });
    await openCategoryDetail(cat);
    if (currentCategoryId !== cat.id) return;          // admin chose to keep unsaved changes
    await loadProductsForCategory(cat.id);
    if (!categoryProducts.some(x => x.id === id)){ showToast({ type: 'err', title: 'Product Not Found', message: 'It may have been deleted. Search again.' }); return; }
    openAttribute(id);
  }
  function showResults(q, list){
    document.getElementById('psTitle').textContent = `Results for “${q}”`;
    document.getElementById('psInput').value = q; document.getElementById('psStatus').value = 'all';
    psResults = list; psQuery = q; renderResults();
    document.querySelectorAll('.ps-sugg').forEach(x => { x.hidden = true; });
    if (!confirmDiscard()) return;
    switchView('product-search');
  }
  let psResults = [], psQuery = '';
  function renderResults(){
    const st = document.getElementById('psStatus').value, q = psQuery;
    const list = psResults.filter(p => st === 'all' || normStatus(p.status) === st);
    document.getElementById('psLead').textContent = `${list.length} item${list.length === 1 ? '' : 's'} found${st === 'all' ? '' : ' (' + st + ' only)'}. Tap a row to open it.`;
    const catN = (id) => (categories.find(c => c.id === id) || {}).name || '—';
    document.getElementById('psBody').innerHTML = list.length ? list.map(p => {
      const sz = p.size && p.size !== 'OVER' ? p.size : '—', s = normStatus(p.status);
      return `<tr data-ps-open="${esc(p.id)}" tabindex="0"><td class="sku" data-l="SKU">${markHit(p.sku || '—', q)}</td><td class="ps-photo">${(p.images || [])[0] ? `<img class="thumb" src="${esc(p.images[0])}" alt="" loading="lazy">` : '<span class="thumb"></span>'}</td><td class="ps-name">${markHit(p.productName || '(no name)', q)}</td><td data-l="Brand:">${markHit(p.brand || '—', q)}</td><td data-l="Category:">${esc(catN(p.categoryId))}</td><td data-l="Size:">${esc(sz)}</td><td class="num" data-l="Price:">${esc(peso(p.price) || '₱0')}</td><td><span class="pill ${s === 'Claimed' ? 'pill-claimed' : 'pill-available'}">${s}</span></td><td class="ps-open"><button type="button" class="btn btn-outline" style="padding:6px 12px;">Open</button></td></tr>`;
    }).join('') : `<tr><td colspan="9" class="empty-state">No items to show. Try another word, or set the status filter to All.</td></tr>`;
  }
  function bindSearch(psInputEl, psSugg, psMsg, goBtn){
    let psHl = -1, psList = [];
    const PS_HELP = psMsg ? psMsg.textContent : '';
    const setMsg = (cls, text) => { if (psMsg){ psMsg.className = cls; psMsg.textContent = text; } else if (/warn/.test(cls)) showToast({ type: 'err', title: 'Search', message: text }); };
  function renderSuggest(){
    const q = psInputEl.value.trim();
    if (!q){ psSugg.hidden = true; psInputEl.setAttribute('aria-expanded', 'false'); psList = []; return; }
    psList = searchProducts(q);
    const top = psList.slice(0, 6), catN = (id) => (categories.find(c => c.id === id) || {}).name || 'Uncategorized';
    psHl = -1;
    psSugg.innerHTML = top.length
      ? top.map((p, i) => `<div class="ps-opt" role="option" data-ps-open="${esc(p.id)}" data-i="${i}">${psThumb(p)}<div class="t"><b>${markHit(p.productName || p.brand || '(no name)', q)}</b><small><span class="sku">${markHit(p.sku || '—', q)}</span> · ${esc(catN(p.categoryId))} · ${normStatus(p.status)}</small></div></div>`).join('')
        + (psList.length > 1 ? `<div class="ps-all" data-ps-all="1" data-i="${top.length}">See all ${psList.length} matches as a list →</div>` : '')
      : `<div class="ps-opt" style="cursor:default;"><div class="t"><b>No product matches “${esc(q)}”</b><small>Check the spelling, or try just the brand or part of the SKU.</small></div></div>`;
    psSugg.hidden = false; psInputEl.setAttribute('aria-expanded', 'true');
  }
  function moveHl(d){
    const items = [...psSugg.querySelectorAll('[data-ps-open],[data-ps-all]')]; if (!items.length) return;
    psHl = (psHl + d + items.length) % items.length;
    items.forEach((el, i) => el.classList.toggle('hl', i === psHl)); items[psHl].scrollIntoView && items[psHl].scrollIntoView({ block: 'nearest' });
  }
  async function runProductSearch(){
    const q = psInputEl.value.trim();
    setMsg('ps-help', PS_HELP);
    if (!q){ setMsg('ps-help warn', 'Type a SKU or a product name first.'); psInputEl.focus(); return; }
    if (!allProductsForCounts.length){ try{ await refreshCategoriesView(); } catch(e){} }
    const list = searchProducts(q);
    if (!list.length){ setMsg('ps-help warn', `No product matches “${q}”. Check the spelling, or try just the brand or part of the SKU.`); renderSuggest(); return; }
    const ck = compactKey(q), exactSku = list.filter(p => compactKey(p.sku) === ck), exactName = list.filter(p => String(p.productName || '').trim().toLowerCase() === q.toLowerCase());
    if (exactSku.length === 1) return openProductById(exactSku[0].id);
    if (list.length === 1) return openProductById(list[0].id);
    if (exactName.length === 1 && !exactSku.length) return openProductById(exactName[0].id);
    showResults(q, list);
  }
  psInputEl.addEventListener('input', renderSuggest);
  psInputEl.addEventListener('focus', () => { if (psInputEl.value.trim()) renderSuggest(); });
  psInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown'){ e.preventDefault(); if (psSugg.hidden) renderSuggest(); moveHl(1); }
    else if (e.key === 'ArrowUp'){ e.preventDefault(); moveHl(-1); }
    else if (e.key === 'Escape'){ psSugg.hidden = true; }
    else if (e.key === 'Enter'){
      e.preventDefault();
      const hl = psHl >= 0 ? [...psSugg.querySelectorAll('[data-ps-open],[data-ps-all]')][psHl] : null;
      if (hl && hl.dataset.psOpen) openProductById(hl.dataset.psOpen);
      else if (hl && hl.dataset.psAll) showResults(psInputEl.value.trim(), psList);
      else runProductSearch();
    }
  });
  if (goBtn) goBtn.addEventListener('click', runProductSearch);
  psSugg.addEventListener('mousedown', (e) => e.preventDefault());
  psSugg.addEventListener('click', (e) => {
    const o = e.target.closest('[data-ps-open]'); if (o){ openProductById(o.dataset.psOpen); return; }
    if (e.target.closest('[data-ps-all]')) showResults(psInputEl.value.trim(), psList);
  });
  document.addEventListener('click', (e) => { if (!psInputEl.parentElement.parentElement.contains(e.target)) psSugg.hidden = true; });
  }
    bindSearch(document.getElementById('subProdSearch'), document.getElementById('subSuggest'), null, document.getElementById('subProdGo'));

  document.getElementById('psBody').addEventListener('click', (e) => { const r = e.target.closest('[data-ps-open]'); if (r) openProductById(r.dataset.psOpen); });
  document.getElementById('psBody').addEventListener('keydown', (e) => { if (e.key === 'Enter'){ const r = e.target.closest('[data-ps-open]'); if (r) openProductById(r.dataset.psOpen); } });
  document.getElementById('psInput').addEventListener('input', (e) => { psQuery = e.target.value.trim(); psResults = psQuery ? searchProducts(psQuery) : []; document.getElementById('psTitle').textContent = psQuery ? `Results for “${psQuery}”` : 'Search results'; renderResults(); });
  document.getElementById('psInput').addEventListener('keydown', (e) => { if (e.key === 'Enter'){ e.preventDefault(); if (psResults.length === 1) openProductById(psResults[0].id); } });
  document.getElementById('psStatus').addEventListener('change', renderResults);
  document.getElementById('psBack').addEventListener('click', () => { switchView('products'); refreshCategoriesView(); });

  // =====================================================================
  //  Category codes + SKUs
  //  SKU format:  VG-<CATEGORY CODE>-<0001...>   e.g. VG-WIN-0001
  //  Each category keeps its own counter (categories/{id}.nextSeq) that only
  //  ever goes up, and it is advanced inside a Firestore transaction, so two
  //  products can never receive the same number — even if one is deleted later.
  // =====================================================================
  const SKU_PREFIX = 'VG';

  function makeCategoryCode(name, taken){
    const letters = String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const base = (letters + 'XXX').slice(0, 3);
    if (!taken.has(base)) return base;
    // Name collision (e.g. "Windbreaker" vs "Wind Pants"): keep the first letter, vary the next two.
    for (let i = 1; i < letters.length; i++){
      for (let j = i + 1; j < letters.length; j++){
        const c = letters[0] + letters[i] + letters[j];
        if (!taken.has(c)) return c;
      }
    }
    for (let n = 2; n < 10; n++){
      const c = base.slice(0, 2) + n;
      if (!taken.has(c)) return c;
    }
    return base.slice(0, 1) + Date.now().toString(36).slice(-2).toUpperCase();
  }

  function formatSku(code, seq){
    return `${SKU_PREFIX}-${code}-${String(seq).padStart(4, '0')}`;
  }

  // Gives older categories (created before SKUs existed) a code and a counter.
  async function ensureCategoryCode(cat){
    if (cat.code) return cat.code;
    const taken = new Set(categories.filter(c => c.id !== cat.id && c.code).map(c => c.code));
    const code = makeCategoryCode(cat.name, taken);
    await updateDoc(doc(db, 'categories', cat.id), { code, nextSeq: cat.nextSeq || 1 });
    cat.code = code;
    cat.nextSeq = cat.nextSeq || 1;
    return code;
  }

  async function createProductWithSku(catId){
    const catRef = doc(db, 'categories', catId);
    const newRef = doc(productsCol);
    let sku = '';
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(catRef);
      if (!snap.exists()) throw new Error('Category not found.');
      const cd = snap.data();
      if (!cd.code) throw new Error('Category has no code yet.');
      const seq = cd.nextSeq || 1;
      sku = formatSku(cd.code, seq);
      tx.set(newRef, {
        categoryId: catId, sku, skuSeq: seq,
        productName: '', brand: '', item: '',
        length: null, width: null, size: '',
        quantity: 1, price: 0,
        status: 'Available',
        images: [], video: '', createdAt: new Date().toISOString()
      });
      tx.update(catRef, { nextSeq: seq + 1 });
    });
    return { id: newRef.id, sku };
  }

  // ---------- change a category's sizing type ----------
  const sizingOverlay = document.getElementById('sizingOverlay');
  let sizingCat = null, sizingPick = null;
  function renderSizingOptions(){
    document.getElementById('sizingOptions').innerHTML = Object.values(SIZE_PROFILES).map(p => `
      <label class="size-opt ${sizingPick === p.key ? 'on' : ''}"><input type="radio" name="sizingType" value="${p.key}" ${sizingPick === p.key ? 'checked' : ''}>
        <div><strong>${esc(p.name)}</strong><span>${esc(p.desc)}</span></div></label>`).join('');
    const n = sizingCat ? allProductsForCounts.filter(x => x.categoryId === sizingCat.id).length : 0;
    const w = document.getElementById('sizingWarn');
    const changed = sizingCat && sizingPick !== profileKeyOfCat(sizingCat);
    w.style.display = changed && n ? 'block' : 'none';
    w.textContent = changed && n ? `${n} existing item${n === 1 ? '' : 's'} in this category will have ${n === 1 ? 'its' : 'their'} size recalculated from the measurements already entered. The numbers stay in the same fields (Length stays Length; Width becomes Waist or Head circumference), so please review them.` : '';
  }
  function openSizingDialog(cat){
    sizingCat = cat; sizingPick = profileKeyOfCat(cat);
    document.getElementById('sizingSub').textContent = `Category: ${cat.name}`;
    renderSizingOptions();
    sizingOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
  }
  function closeSizingDialog(){ sizingOverlay.classList.remove('open'); document.body.style.overflow = ''; }
  document.getElementById('sizingOptions').addEventListener('change', (e) => { if (e.target.name === 'sizingType'){ sizingPick = e.target.value; renderSizingOptions(); } });
  document.getElementById('sizingClose').addEventListener('click', closeSizingDialog);
  document.getElementById('sizingCancel').addEventListener('click', closeSizingDialog);
  sizingOverlay.addEventListener('mousedown', (e) => { if (e.target === sizingOverlay) closeSizingDialog(); });
  document.getElementById('categorySizingBtn').addEventListener('click', () => { const c = currentCategory(); if (c) openSizingDialog(c); });

  // Re-works the saved size of products (all, or one category) from their measurements.
  async function recalcSizes(catId){
    await fetchAllProducts();
    if (!categories.length) await refreshCategoriesView();
    let n = 0;
    for (const p of hotProducts){
      if (catId && p.categoryId !== catId) continue;
      const pk = profileKeyOfCat(p.categoryId);
      if (pk === 'manual') continue;
      const c = computeSize(p.length, p.width, pk), next = c === 'OVER' ? '' : c;
      if ((p.size || '') !== next){ await updateDoc(doc(db, 'products', p.id), { size: next }); p.size = next; n++; }
    }
    if (n){
      try{ await fetchBatches(); if (allBatches.some(b => b.status === 'Active')) await publishLiveMirror(); } catch(err){ console.error('Live copy not refreshed:', err); }
    }
    return n;
  }
  document.getElementById('sizingSave').addEventListener('click', async () => {
    if (!sizingCat) return;
    const cat = sizingCat, pick = sizingPick, btn = document.getElementById('sizingSave');
    if (pick === profileKeyOfCat(cat)){ closeSizingDialog(); return; }
    btn.disabled = true; btn.textContent = 'Saving…';
    try{
      await updateDoc(doc(db, 'categories', cat.id), { sizeProfile: pick });
      cat.sizeProfile = pick;
      const n = await recalcSizes(cat.id);
      closeSizingDialog();
      showCategoryChip(cat);
      renderCategoryGrid();
      if (currentCategoryId === cat.id){ draft = null; dirty = false; await loadProductsForCategory(cat.id); setProductView('folder'); }
      showToast({ type: 'ok', title: 'Sizing Updated', message: `${cat.name} now uses “${SIZE_PROFILES[pick].name}”.${n ? ` ${n} item size${n === 1 ? '' : 's'} recalculated.` : ''}`, duration: 7000 });
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Could Not Change Sizing', message: 'Check your Firestore rules and try again.' });
    } finally { btn.disabled = false; btn.textContent = 'Save sizing type'; }
  });

  // Backfills SKUs for products that were added before this feature, oldest first.
  async function assignMissingSkus(){
    const cat = currentCategory();
    if (!cat) return 0;
    await ensureCategoryCode(cat);
    const missing = categoryProducts
      .filter(p => !p.sku)
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    if (!missing.length) return 0;
    const catRef = doc(db, 'categories', cat.id);
    let assigned = [];
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(catRef);
      const cd = snap.data();
      let seq = cd.nextSeq || 1;
      assigned = [];
      for (const p of missing){
        const sku = formatSku(cd.code, seq);
        tx.update(doc(db, 'products', p.id), { sku, skuSeq: seq });
        assigned.push({ id: p.id, sku, skuSeq: seq });
        seq++;
      }
      tx.update(catRef, { nextSeq: seq });
    });
    assigned.forEach(a => {
      const p = categoryProducts.find(x => x.id === a.id);
      if (p){ p.sku = a.sku; p.skuSeq = a.skuSeq; }
    });
    return assigned.length;
  }

  // =====================================================================
  //  Inventory: shared state + helpers
  // =====================================================================
  let selectedId = null;       // row selected in Folder View
  let draft = null;            // working copy of the product open in Attribute View
  let dirty = false;           // unsaved edits in Attribute View
  let folderSel = new Set();   // ticked rows in Folder View (bulk status changes)
  let sortKey = 'sku';
  let sortDir = 'asc';

  function currentCategory(){ return categories.find(c => c.id === currentCategoryId) || null; }

  function confirmDiscard(){
    if (!dirty) return true;
    if (confirm('You have unsaved changes on this product. Discard them?')){ dirty = false; return true; }
    return false;
  }
  window.addEventListener('beforeunload', (e) => { if (dirty || batchDirty || settingsDirty){ e.preventDefault(); e.returnValue = ''; } });

  function cloneProduct(p){ return { ...p, images: [...(p.images || [])] }; }

  function normalizeProduct(id, data){
    const images = Array.isArray(data.images) ? data.images : (data.image ? [data.image] : []);
    return {
      id, ...data, images, video: data.video || '',
      sku: data.sku || '', skuSeq: data.skuSeq ?? null,
      remarks: data.remarks || '',
      colorRate: data.colorRate ?? '',
      lockPrice: data.lockPrice ?? '',
      condition: data.condition || '',
      productName: data.productName || '',
      length: data.length ?? '',
      width: data.width ?? '',
      quantity: data.quantity ?? 1,
      investmentPrice: data.investmentPrice ?? '',
      soldTo: data.soldTo || '',
      priceSold: data.priceSold ?? '',
      waybill: data.waybill || '',
      status: normStatus(data.status),
      statusHistory: Array.isArray(data.statusHistory) ? data.statusHistory : [],
      claimedAt: data.claimedAt || '',
      claimedBatch: data.claimedBatch || null
    };
  }

  function peso(v){
    if (v === '' || v === null || v === undefined || isNaN(Number(v))) return '';
    return '₱' + Number(v).toLocaleString('en-PH', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }
  function sizeText(p){
    const prof = profileOfProduct(p);
    if (prof === 'manual') return p.size || '';
    const s = computeSize(p.length, p.width, prof);
    return s === 'OVER' ? 'Over chart' : s;
  }
  function statusPill(s){
    const st = normStatus(s);
    return `<span class="pill ${st === 'Claimed' ? 'pill-claimed' : 'pill-available'}">${esc(st)}</span>`;
  }

  // =====================================================================
  //  Folder View (default) — one row per item, columns follow the inventory sheet
  // =====================================================================
  const COLUMNS = [
    { key:'sku',       label:'SKU',              type:'text', cls:'sku', val:p => p.sku },
    { key:'name',      label:'Product Name',     type:'text', val:p => p.productName || p.item },
    { key:'brand',     label:'Brand',            type:'text', val:p => p.brand },
    { key:'length',    label:'Length',           type:'num',  val:p => p.length, fmt:v => `${v} in` },
    { key:'width',     label:'Width',            type:'num',  val:p => p.width,  fmt:v => `${v} in` },
    { key:'size',      label:'Size',             type:'text', val:p => sizeText(p) },
    { key:'colorRate', label:'Color Rate',       type:'num',  val:p => p.colorRate, fmt:v => `${v}/10` },
    { key:'condition', label:'Condition',        type:'text', val:p => p.condition },
    { key:'category',  label:'Category',         type:'text', val:() => (currentCategory() || {}).name || '' },
    { key:'qty',       label:'Qty on Hand',      type:'num',  val:p => p.quantity },
    { key:'status',    label:'Status',           type:'text', val:p => p.status || 'Available', html:p => statusPill(p.status || 'Available') },
    { key:'invest',    label:'Investment Price', type:'num',  val:p => p.investmentPrice, fmt:peso },
    { key:'bid',       label:'Starting Bid',     type:'num',  val:p => p.price, fmt:peso },
    { key:'soldTo',    label:'Sold To',          type:'text', val:p => p.soldTo },
    { key:'priceSold', label:'Price Sold',       type:'num',  val:p => p.priceSold, fmt:peso },
    { key:'waybill',   label:'Waybill No.',      type:'text', val:p => p.waybill },
    { key:'remarks',   label:'Remarks',          type:'text', val:p => p.remarks }
  ];

  // The two measurement columns follow the category's sizing type (Waist/Length, Head circumference…).
  function folderColumns(){
    const prof = SIZE_PROFILES[curProfileKey()];
    const meas = prof.measures.map(m => ({ key: m.slot, label: m.label, type: 'num', val: p => p[m.slot], fmt: v => `${v} in` }));
    const out = COLUMNS.filter(c => c.key !== 'length' && c.key !== 'width');
    out.splice(out.findIndex(c => c.key === 'size'), 0, ...meas);
    return out;
  }

  function isEmptyVal(col, v){
    if (v === '' || v === null || v === undefined) return true;
    if (col.type === 'num' && isNaN(Number(v))) return true;
    return false;
  }

  function cellHtml(col, p){
    if (col.html) return `<td>${col.html(p)}</td>`;
    const v = col.val(p);
    const numCls = col.type === 'num' ? 'num' : '';
    const text = isEmptyVal(col, v) ? '' : (col.fmt ? col.fmt(v) : String(v));
    if (text === '') return `<td class="${numCls} muted">—</td>`;
    return `<td class="${numCls} ${col.cls || ''}" title="${esc(text)}">${esc(text)}</td>`;
  }

  function visibleProducts(){
    const q = '';
    const st = document.getElementById('folderStatus').value;
    const list = categoryProducts.filter(p => {
      if (st !== 'all' && (p.status || 'Available') !== st) return false;
      if (!q) return true;
      return [p.sku, p.productName, p.item, p.brand, p.soldTo, p.waybill, p.remarks, sizeText(p)]
        .some(v => String(v || '').toLowerCase().includes(q));
    });
    const FC = folderColumns();
    const col = FC.find(c => c.key === sortKey) || FC[0];
    const dir = sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      const va = col.val(a), vb = col.val(b);
      const ea = isEmptyVal(col, va), eb = isEmptyVal(col, vb);
      if (ea && eb) return 0;
      if (ea) return 1;          // blanks always sink to the bottom
      if (eb) return -1;
      if (col.type === 'num') return (Number(va) - Number(vb)) * dir;
      return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' }) * dir;
    });
    return list;
  }

  function renderFolder(){
    updateCatManage();
    const FC = folderColumns();
    document.getElementById('folderThead').innerHTML = '<th class="fchk"><input type="checkbox" id="folderAll" aria-label="Select all shown"></th>' + FC.map(c =>
      `<th class="${c.type === 'num' ? 'num' : ''}" data-sort="${c.key}">${c.label}${
        sortKey === c.key ? `<span class="arrow">${sortDir === 'asc' ? '▲' : '▼'}</span>` : ''
      }</th>`).join('') + '<th>Quick</th>';

    const list = visibleProducts();
    const tbody = document.getElementById('folderTbody');
    if (!list.length){
      const msg = categoryProducts.length === 0
        ? 'No products in this category yet. Click “+ Add Product” to create the first one — its SKU is assigned automatically.'
        : 'No items match your search or filter.';
      tbody.innerHTML = `<tr><td class="empty-state" colspan="${FC.length + 2}">${msg}</td></tr>`;
    } else {
      tbody.innerHTML = list.map(p =>
        `<tr tabindex="0" data-id="${p.id}" class="${p.id === selectedId ? 'selected' : ''}"><td class="fchk"><input type="checkbox" data-fsel="${esc(p.id)}" ${folderSel.has(p.id) ? 'checked' : ''} aria-label="Select ${esc(p.sku || 'item')}"></td>${FC.map(c => cellHtml(c, p)).join('')}<td>${p.status === 'Claimed' ? `<button type="button" class="btn btn-outline btn-xs" data-freturn="${esc(p.id)}">Return</button>` : `<button type="button" class="btn btn-gold btn-xs" data-fclaim="${esc(p.id)}">Claim</button>`}</td></tr>`
      ).join('');
      const all = document.getElementById('folderAll'); if (all) all.checked = list.length > 0 && list.every(p => folderSel.has(p.id));
    }
    renderFolderBulk();

    const count = s => categoryProducts.filter(p => (p.status || 'Available') === s).length;
    const units = categoryProducts.reduce((n, p) => n + (Number(p.quantity) || 0), 0);
    const shown = list.length !== categoryProducts.length ? `Showing ${list.length} of ${categoryProducts.length} · ` : '';
    document.getElementById('folderStats').textContent = categoryProducts.length
      ? `${shown}${categoryProducts.length} item${categoryProducts.length === 1 ? '' : 's'} · ${count('Available')} available · ${count('Claimed')} claimed · ${units} unit${units === 1 ? '' : 's'} on hand`
      : '';

    const missing = categoryProducts.filter(p => !p.sku).length;
    const assignBtn = document.getElementById('assignSkuBtn');
    assignBtn.style.display = missing ? 'inline-flex' : 'none';
    assignBtn.textContent = `Assign SKUs (${missing})`;
    syncSelectionButtons();
  }

  function renderFolderBulk(){
    folderSel = new Set([...folderSel].filter(id => categoryProducts.some(p => p.id === id)));
    const sel = categoryProducts.filter(p => folderSel.has(p.id)), a = sel.filter(p => p.status !== 'Claimed').length, c = sel.length - a;
    document.getElementById('folderBulk').hidden = !sel.length;
    document.getElementById('fbText').textContent = `${sel.length} selected`;
    const b1 = document.getElementById('fbClaim'), b2 = document.getElementById('fbReturn');
    b1.style.display = a ? '' : 'none'; b1.textContent = `Mark claimed (${a})`;
    b2.style.display = c ? '' : 'none'; b2.textContent = `Return to Available (${c})`;
  }
  function syncSelectionButtons(){
    document.getElementById('openAttrBtn').disabled = !selectedId;
    const tab = document.getElementById('attrTab');
    tab.disabled = !selectedId;
    tab.title = selectedId ? '' : 'Select an item in Folder View first';
  }

  function selectRow(id){
    selectedId = id;
    document.querySelectorAll('#folderTbody tr[data-id]').forEach(tr => tr.classList.toggle('selected', tr.dataset.id === id));
    syncSelectionButtons();
  }

  function setProductView(view){
    document.getElementById('folderPanel').style.display = view === 'folder' ? 'block' : 'none';
    document.getElementById('attributePanel').style.display = view === 'attribute' ? 'block' : 'none';
    document.querySelectorAll('.view-tab').forEach(t => t.classList.toggle('active', t.dataset.pview === view));
  }

  function showFolder(){
    if (!confirmDiscard()) return;
    draft = null;
    dirty = false;
    setProductView('folder');
    renderFolder();
    const row = selectedId && document.querySelector(`#folderTbody tr[data-id="${selectedId}"]`);
    if (row) row.focus({ preventScroll: false });
  }

  function openAttribute(id){
    const p = categoryProducts.find(x => x.id === id);
    if (!p) return;
    selectedId = id;
    draft = cloneProduct(p);
    dirty = false;
    setProductView('attribute');
    renderAttribute();
    syncSelectionButtons();
    window.scrollTo({ top: 0 });
  }

  // --- Folder View events (wired once) ---
  document.getElementById('folderThead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const k = th.dataset.sort;
    if (sortKey === k) sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    else { sortKey = k; sortDir = 'asc'; }
    renderFolder();
  });
  const folderBody = document.getElementById('folderTbody');
  folderBody.addEventListener('click', (e) => {
    let el;
    if ((el = e.target.closest('[data-fclaim]'))){ openClaimDialog([el.dataset.fclaim], 'claim'); return; }
    if ((el = e.target.closest('[data-freturn]'))){ openClaimDialog([el.dataset.freturn], 'return'); return; }
    if ((el = e.target.closest('[data-fsel]'))){ el.checked ? folderSel.add(el.dataset.fsel) : folderSel.delete(el.dataset.fsel); renderFolderBulk(); return; }
    const tr = e.target.closest('tr[data-id]');
    if (tr) selectRow(tr.dataset.id);
  });
  folderBody.addEventListener('dblclick', (e) => {
    if (e.target.closest('button,input')) return;
    const tr = e.target.closest('tr[data-id]');
    if (tr) openAttribute(tr.dataset.id);
  });
  document.getElementById('folderThead').addEventListener('change', (e) => {
    if (e.target.id !== 'folderAll') return;
    visibleProducts().forEach(p => e.target.checked ? folderSel.add(p.id) : folderSel.delete(p.id));
    renderFolder();
  });
  document.getElementById('fbClaim').addEventListener('click', () => openClaimDialog(categoryProducts.filter(p => folderSel.has(p.id) && p.status !== 'Claimed').map(p => p.id), 'claim'));
  document.getElementById('fbReturn').addEventListener('click', () => openClaimDialog(categoryProducts.filter(p => folderSel.has(p.id) && p.status === 'Claimed').map(p => p.id), 'return'));
  document.getElementById('fbClear').addEventListener('click', () => { folderSel = new Set(); renderFolder(); });
  folderBody.addEventListener('keydown', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    if (e.key === 'Enter'){ e.preventDefault(); openAttribute(tr.dataset.id); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling;
      if (next && next.dataset.id){ next.focus(); selectRow(next.dataset.id); }
    }
  });
  document.getElementById('folderStatus').addEventListener('change', renderFolder);
  document.getElementById('openAttrBtn').addEventListener('click', () => { if (selectedId) openAttribute(selectedId); });
  document.querySelectorAll('.view-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      if (tab.disabled) return;
      if (tab.dataset.pview === 'folder') { if (document.getElementById('folderPanel').style.display === 'none') showFolder(); }
      else if (selectedId && !draft) openAttribute(selectedId);
    });
  });

  document.getElementById('assignSkuBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.dataset.loading = 'true';
    try{
      const n = await assignMissingSkus();
      showToast({ type: 'ok', title: 'SKUs Assigned', message: `${n} existing item${n === 1 ? '' : 's'} numbered, oldest first.` });
      renderFolder();
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Could Not Assign SKUs', message: 'Check your Firestore rules and try again.' });
    } finally {
      btn.dataset.loading = 'false';
    }
  });

  // =====================================================================
  //  Import products (CSV / Excel) into the open category — SKUs are always auto-generated
  // =====================================================================
  const IMP_MAX_ROWS = 1000, IMP_CHUNK = 100;
  // Columns follow the category's sizing type: Tops = Length/Width · Bottoms = Waist/Length · Caps = Head circumference · Manual = Length/Width/Size
  function impFields(){
    const prof = curProfileKey();
    const L = { key: 'length', label: 'Length (in)', aliases: ['lengthin', 'length', 'lengthinches', 'outseam', 'outseamin', 'inseam', 'inseamin'] };
    const W = { key: 'width', label: 'Width (in)', aliases: ['widthin', 'width', 'widthinches', 'waist', 'waistin', 'waistinches', 'headcircumference', 'headcircumferencein', 'headsize', 'circumference', 'circumferencein', 'pittopit'] };
    const meas = prof === 'bottoms' ? [{ ...W, label: 'Waist (in)' }, { ...L, label: 'Length (in)' }]
      : prof === 'caps' ? [{ ...W, label: 'Head Circumference (in)' }] : [L, W];
    return [
      { key: 'sku', label: 'SKU (leave blank)', aliases: ['sku', 'skuleaveblank', 'productcode'] },
      { key: 'productName', label: 'Product Name', aliases: ['productname', 'name', 'product', 'title'] },
      { key: 'brand', label: 'Brand', aliases: ['brand'] },
      { key: 'item', label: 'Item', aliases: ['item', 'itemdescription', 'description'] },
      ...meas,
      { key: 'size', label: 'Size', aliases: ['size', 'sizing'], onlyManual: true },
      { key: 'quantity', label: 'Quantity on Hand', aliases: ['quantityonhand', 'quantity', 'qty', 'qtyonhand'] },
      { key: 'status', label: 'Status', aliases: ['status'] },
      { key: 'investmentPrice', label: 'Investment Price', aliases: ['investmentprice', 'investment', 'cost', 'costprice'] },
      { key: 'price', label: 'Starting Bid', aliases: ['startingbid', 'startingbidprice', 'startingprice', 'bid', 'price'] },
      { key: 'soldTo', label: 'Sold To', aliases: ['soldto', 'buyer'] },
      { key: 'priceSold', label: 'Price Sold', aliases: ['pricesold', 'soldprice'] },
      { key: 'waybill', label: 'Waybill No.', aliases: ['waybillno', 'waybill', 'waybillnumber'] },
      { key: 'remarks', label: 'Remarks', aliases: ['remarks', 'notes', 'note'] }
    ];
  }
  const impLabel = (k) => (impFields().find(f => f.key === k) || { label: k }).label.replace(/ \(in\)$/, '');
  const IMP_EXAMPLE = 'EXAMPLE - delete this row';
  const impOverlay = document.getElementById('importOverlay');
  const imp = { step: 'ask', fileName: '', rows: [], unknown: [], filter: 'all', progress: 0, result: null, busy: false };

  const impNorm = (h) => String(h == null ? '' : h).toLowerCase().replace(/[^a-z0-9]/g, '');
  function impParseNum(v){
    const t = String(v == null ? '' : v).replace(/₱|php|\$|,|\s/gi, '');
    if (t === '') return null;
    const n = Number(t);
    return isNaN(n) ? NaN : n;
  }
  // Small RFC-4180 style CSV reader (quotes, escaped quotes, CRLF, BOM, comma / semicolon / tab).
  function impParseCsv(text){
    text = String(text).replace(/^﻿/, '');
    const first = text.split(/\r?\n/).find(l => l.trim()) || '';
    const delim = [',', ';', '\t'].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++){
      const c = text[i];
      if (q){
        if (c === '"'){ if (text[i + 1] === '"'){ cur += '"'; i++; } else q = false; } else cur += c;
      } else if (c === '"') q = true;
      else if (c === delim){ row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r'){ if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur !== '' || row.length){ row.push(cur); rows.push(row); }
    return rows;
  }
  function impLoadXlsx(){
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
      sc.onload = () => window.XLSX ? resolve(window.XLSX) : reject(new Error('xlsx'));
      sc.onerror = () => reject(new Error('xlsx'));
      document.head.appendChild(sc);
    });
  }
  function impReadFile(file, asBuffer){
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result); fr.onerror = () => reject(fr.error || new Error('read'));
      if (asBuffer) fr.readAsArrayBuffer(file); else fr.readAsText(file);
    });
  }
  async function impFileToMatrix(file){
    const name = file.name.toLowerCase();
    if (/\.(xlsx|xls)$/.test(name)){
      const X = await impLoadXlsx();
      const wb = X.read(new Uint8Array(await impReadFile(file, true)), { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      return X.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
    }
    if (/\.(csv|txt)$/.test(name) || file.type === 'text/csv') return impParseCsv(await impReadFile(file, false));
    throw Object.assign(new Error('type'), { impCode: 'type' });
  }

  function impStatus(v){
    const k = impNorm(v);
    if (k === '' || k === 'available') return 'Available';
    if (k === '1left' || k === 'oneleft' || k === 'lastone') return 'Available';
    if (k === 'claimed' || k === 'sold') return 'Claimed';
    return null;
  }
  function impValidate(matrix){
    let hi = matrix.findIndex(r => r.some(c => String(c).trim() !== ''));
    if (hi < 0) return { fatal: 'The file is empty.' };
    const FIELDS = impFields(), profKey = curProfileKey(), prof = SIZE_PROFILES[profKey];
    const map = {}, unknown = [];
    matrix[hi].forEach((h, i) => {
      const f = FIELDS.find(x => x.aliases.includes(impNorm(h)));
      if (f && map[f.key] == null) map[f.key] = i; else if (!f && String(h).trim()) unknown.push(String(h).trim());
    });
    if (map.productName == null) return { fatal: 'I couldn\'t find a “Product Name” column in the first row. Download the template to see the exact layout.' };
    const data = matrix.slice(hi + 1).map((r, i) => ({ r, n: hi + i + 2 })).filter(x => x.r.some(c => String(c).trim() !== ''));
    if (!data.length) return { fatal: 'The file has headers but no product rows.' };
    if (data.length > IMP_MAX_ROWS) return { fatal: `The file has ${data.length} rows. Import up to ${IMP_MAX_ROWS} at a time — split it into smaller files.` };
    const existing = new Map();
    categoryProducts.forEach(p => existing.set([p.productName, p.brand, p.item].map(impNorm).join('|'), p.sku));
    const seen = new Map(), out = [];
    data.forEach(({ r, n }) => {
      const g = (k) => map[k] == null ? '' : String(r[map[k]] == null ? '' : r[map[k]]).trim();
      const errors = [], warnings = [];
      const row = { n, errors, warnings, skip: false, p: null };
      if (g('productName').toLowerCase().startsWith('example')){ row.skip = true; out.push(row); return; }
      const name = g('productName');
      if (!name) errors.push('Product Name is required.');
      const num = (k, label, { int = false, max = Infinity, min = 0 } = {}) => {
        const v = impParseNum(g(k));
        if (v === null) return null;
        if (isNaN(v) || v < min || v > max || (int && !Number.isInteger(v))){ errors.push(`${label} must be ${int ? 'a whole number' : 'a number'}${min >= 0 ? ' ≥ 0' : ''}${max < Infinity ? ` and ≤ ${max}` : ''}.`); return null; }
        return v;
      };
      const length = num('length', impLabel('length'), { max: 200 }), width = num('width', impLabel('width'), { max: 200 });
      let quantity = num('quantity', 'Quantity on Hand', { int: true });
      if (g('quantity') === '') quantity = 1;
      const invest = num('investmentPrice', 'Investment Price'), bid = num('price', 'Starting Bid');
      if (g('price') === '') warnings.push('Starting Bid is empty — it will be ₱0.');
      const status = impStatus(g('status'));
      if (!status) errors.push(`Status “${g('status')}” isn't valid — use Available or Claimed.`);
      let soldTo = g('soldTo'), priceSold = num('priceSold', 'Price Sold'), waybill = g('waybill');
      if (status === 'Claimed'){
        if (!soldTo) errors.push('Sold To is required for Claimed items.');
        if (priceSold === null && !errors.some(e => e.startsWith('Price Sold'))) errors.push('Price Sold is required for Claimed items.');
      } else if (status && (soldTo || priceSold !== null || waybill)){
        warnings.push('Sold To / Price Sold / Waybill ignored — they are only kept for Claimed items.');
        soldTo = ''; priceSold = null; waybill = '';
      }
      if (g('sku')) warnings.push('SKU ignored — it is generated automatically.');
      const key = [g('productName'), g('brand'), g('item'), g('length'), g('width')].map(impNorm).join('|');
      if (seen.has(key)) warnings.push(`Looks like a duplicate of row ${seen.get(key)} in this file.`); else seen.set(key, n);
      const ex = existing.get([g('productName'), g('brand'), g('item')].map(impNorm).join('|'));
      if (ex) warnings.push(`Same name, brand and item as ${ex || 'an existing product'} in this category.`);
      let size;
      if (profKey === 'manual') size = g('size').slice(0, 24);
      else {
        if (g('size')) warnings.push('Size ignored — it is calculated automatically from the measurements.');
        const c = computeSize(length, width, profKey);
        size = c === 'OVER' ? '' : c;
        if (c === '' && !errors.length) warnings.push(`No size calculated — ${prof.measures.map(m => m.label.replace(/ \(in\)$/, '')).join(' / ')} missing.`);
        else if (c === 'OVER') warnings.push('Measurements are over the size chart — no size assigned.');
      }
      row.p = {
        productName: name, brand: g('brand'), item: g('item'), remarks: g('remarks'),
        length, width, size, quantity: quantity == null ? 1 : quantity,
        investmentPrice: invest, price: bid == null ? 0 : bid, status: status || g('status'),
        soldTo: status === 'Claimed' ? soldTo : '', priceSold: status === 'Claimed' ? priceSold : null,
        waybill: status === 'Claimed' ? waybill : ''
      };
      out.push(row);
    });
    const rows = out.filter(x => !x.skip);
    const skipped = out.length - rows.length;
    if (!rows.length) return { fatal: 'Only the example row was found. Fill in your products and try again.' };
    return { rows, unknown, skipped };
  }

  // ---------- template ----------
  function impTemplateCsv(){
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const prof = curProfileKey();
    const fields = impFields().filter(f => !f.onlyManual || prof === 'manual');
    const sample = {
      tops: [{ brand: 'Nike', item: 'Windbreaker jacket, blue', length: 26, width: 19 }, { brand: 'Adidas', item: 'Track jacket, black', length: 27, width: 20 }],
      bottoms: [{ brand: 'Levi\'s', item: 'Denim shorts, blue', length: 18, width: 32 }, { brand: 'Dickies', item: 'Work pants, khaki', length: 31, width: 34 }],
      caps: [{ brand: 'New Era', item: '59Fifty fitted cap, black', length: '', width: 22.5 }, { brand: 'Nike', item: 'Dri-FIT cap, white', length: '', width: 21.5 }],
      manual: [{ brand: 'Nike', item: 'Air Force 1, white', length: '', width: '', size: 'US 9' }, { brand: 'Coach', item: 'Leather crossbody bag', length: 10, width: 8, size: 'One Size' }]
    }[prof];
    const base1 = { sku: '', productName: IMP_EXAMPLE, quantity: 1, status: 'Available', investmentPrice: 350, price: 800, soldTo: '', priceSold: '', waybill: '', remarks: 'Minor wear' };
    const base2 = { sku: '', productName: IMP_EXAMPLE, quantity: 1, status: 'Claimed', investmentPrice: 300, price: 900, soldTo: 'Juan Dela Cruz', priceSold: 950, waybill: '', remarks: 'Sold via Messenger' };
    const rowOf = (o) => fields.map(f => o[f.key] == null ? '' : o[f.key]);
    return '﻿' + [fields.map(f => f.label), rowOf({ ...base1, ...sample[0] }), rowOf({ ...base2, ...sample[1] })].map(r => r.map(q).join(',')).join('\r\n');
  }
  function impDownloadTemplate(){
    const cat = currentCategory();
    const blob = new Blob([impTemplateCsv()], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vestige-product-import-template${cat ? '-' + String(cat.name).toLowerCase().replace(/[^a-z0-9]+/g, '-') : ''}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---------- UI ----------
  function impSetStep(step){
    imp.step = step;
    const cat = currentCategory();
    impOverlay.querySelector('#impModal').classList.toggle('wide', step === 'preview');
    document.getElementById('impSub').textContent = cat ? `Importing into ${cat.name} · SKUs are generated automatically (${SKU_PREFIX}-${cat.code || '###'}-####)` : '';
    renderImport();
  }
  function openImport(){
    if (!currentCategory()) return;
    imp.rows = []; imp.unknown = []; imp.fileName = ''; imp.result = null; imp.progress = 0; imp.filter = 'all';
    impOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
    impSetStep('ask');
  }
  function closeImport(){ if (imp.busy) return; impOverlay.classList.remove('open'); document.body.style.overflow = ''; }

  function impGuideMeasureRows(){
    const k = curProfileKey(), p = SIZE_PROFILES[k];
    const names = p.measures.map(m => m.label.replace(/ \(in\)$/, '')).join(' · ');
    return k === 'manual'
      ? [[names, 'Optional', 'Inches.'], ['Size', 'Optional', 'Type the size yourself (One Size, 42, US 9…).']]
      : [[names, 'Needed for the size', `Inches. The Size is calculated for you from the ${p.name} chart.`]];
  }
  function impGuideHtml(){
    const cat = currentCategory();
    const rows = [
      ['SKU', 'Leave blank', `Generated automatically for ${esc(cat ? cat.name : 'this category')} (${SKU_PREFIX}-${esc(cat && cat.code || '###')}-0001, 0002…). Anything typed here is ignored.`],
      ['Product Name', 'Required', 'The item\'s name.'],
      ['Brand · Item', 'Optional', 'Brand and a short description.'],
      ...impGuideMeasureRows(),
      ['Quantity on Hand', 'Optional', 'Whole number. Blank = 1.'],
      ['Status', 'Optional', 'Available or Claimed. Blank = Available.'],
      ['Investment Price · Starting Bid', 'Optional', 'Numbers only (₱ and commas are fine).'],
      ['Sold To · Price Sold', 'Claimed only', 'Required when Status is Claimed.'],
      ['Waybill No. · Remarks', 'Optional', 'Waybill can be added later.']
    ];
    return `<table class="imp-guide"><thead><tr><th>Column</th><th>Needed?</th><th>Notes</th></tr></thead><tbody>${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td><td>${r[2]}</td></tr>`).join('')}</tbody></table>
      <p class="imp-p" style="margin:10px 0 0;">Photos and videos are added afterwards in Attribute View. Delete the two EXAMPLE rows (or leave them — they are skipped).</p>`;
  }

  function renderImport(){
    const el = document.getElementById('impBody'), cat = currentCategory();
    if (imp.step === 'ask'){
      el.innerHTML = `
        <div class="imp-q">Do you already have your import file ready?</div>
        <p class="imp-p">Use a CSV or Excel file in the system layout. You'll see a preview and any problems before anything is saved.</p>
        <div class="imp-choices">
          <button type="button" class="imp-choice" data-imp="yes"><strong>Yes, I have my file</strong><span>Choose a .csv or .xlsx file and review it before importing.</span></button>
          <button type="button" class="imp-choice" data-imp="no"><strong>No, I need the template</strong><span>Download a CSV template with every needed column, fill it in, then come back.</span></button>
        </div>`;
    } else if (imp.step === 'template'){
      el.innerHTML = `
        <div class="imp-ok">✓ Template downloaded — <strong>${esc('vestige-product-import-template.csv')}</strong></div>
        <div class="imp-q" style="margin-top:0;">Fill it in, then import</div>
        <p class="imp-p">Open the file in Excel or Google Sheets, add one product per row, and save it as CSV (or Excel). Then click <strong>Import Products</strong> again and answer <strong>Yes</strong>.</p>
        ${impGuideHtml()}
        <div class="imp-actions">
          <button type="button" class="btn btn-outline" data-imp="download">Download again</button>
          <button type="button" class="btn btn-outline" data-imp="close">Close</button>
          <button type="button" class="btn btn-gold" data-imp="yes">My file is ready →</button>
        </div>`;
    } else if (imp.step === 'pick'){
      el.innerHTML = `
        <div class="imp-q">Choose your file</div>
        <p class="imp-p">CSV or Excel (.xlsx). Up to ${IMP_MAX_ROWS} products per file. Leave the SKU column blank — the system numbers every item for you.</p>
        <div class="drop" id="impDrop" tabindex="0" role="button"><strong>Click to choose a file</strong><span>or drag and drop it here · .csv .xlsx</span></div>
        <div class="imp-actions">
          <button type="button" class="btn btn-outline" data-imp="back">Back</button>
          <button type="button" class="btn btn-outline" data-imp="no">Need the template?</button>
        </div>`;
    } else if (imp.step === 'parsing'){
      el.innerHTML = `<div class="imp-q">Reading ${esc(imp.fileName)}…</div><div class="imp-bar"><div style="width:60%"></div></div>`;
    } else if (imp.step === 'preview'){
      const rows = imp.rows, ok = rows.filter(r => !r.errors.length), bad = rows.length - ok.length, warn = ok.filter(r => r.warnings.length).length;
      const shown = rows.filter(r => imp.filter === 'all' || (imp.filter === 'ok' ? !r.errors.length : r.errors.length));
      const next = ((cat && cat.nextSeq) || 1) + categoryProducts.filter(p => !p.sku).length;
      const range = ok.length ? `${formatSku(cat.code, next)}${ok.length > 1 ? ' → ' + formatSku(cat.code, next + ok.length - 1) : ''}` : '';
      const stat = (l, v) => `<div class="im-stat"><div class="l">${l}</div><div class="v">${v}</div></div>`;
      el.innerHTML = `
        <p class="imp-p" style="margin-bottom:10px;"><strong>${esc(imp.fileName)}</strong>${imp.skipped ? ` · ${imp.skipped} example row skipped` : ''}${imp.unknown.length ? ` · ignored columns: ${esc(imp.unknown.join(', '))}` : ''}</p>
        <div class="imp-stats">${stat('Rows read', rows.length)}${stat('Ready', ok.length)}${stat('With errors', bad)}${stat('Warnings', warn)}</div>
        <div class="bs-chips" style="padding:0 0 10px;">${[['all', 'All', rows.length], ['ok', 'Ready', ok.length], ['bad', 'Errors', bad]].map(([k, l, c]) => `<button type="button" class="bs-chip ${imp.filter === k ? 'active' : ''}" data-imp-filter="${k}">${l}<b>${c}</b></button>`).join('')}</div>
        <div class="table-scroll imp-scroll"><table class="inv-table imp-table"><thead><tr>
          <th>Row</th><th>Result</th><th>Product Name</th><th>Brand</th><th>Item</th><th class="num">Length</th><th class="num">Width</th><th>Size</th><th class="num">Qty</th><th>Status</th><th class="num">Investment</th><th class="num">Starting Bid</th><th>Sold To</th><th class="num">Price Sold</th><th>Waybill</th><th>Remarks</th><th>Notes</th></tr></thead><tbody>
          ${shown.map(r => { const p = r.p, e = r.errors.length, c = (v) => v === '' || v == null ? '<td class="muted">—</td>' : `<td>${esc(v)}</td>`, nm = (v, f) => v === '' || v == null ? '<td class="num muted">—</td>' : `<td class="num">${esc(f ? peso(v) : v)}</td>`;
            return `<tr class="${e ? 'bad' : ''}"><td>${r.n}</td><td><span class="pill ${e ? 'pill-err' : r.warnings.length ? 'pill-warn' : 'pill-available'}">${e ? 'Error' : r.warnings.length ? 'Warning' : 'Ready'}</span></td>
            ${c(p.productName)}${c(p.brand)}${c(p.item)}${nm(p.length)}${nm(p.width)}${c(p.size)}${nm(p.quantity)}${c(p.status)}${nm(p.investmentPrice, 1)}${nm(p.price, 1)}${c(p.soldTo)}${nm(p.priceSold, 1)}${c(p.waybill)}${c(p.remarks)}
            <td class="notes">${r.errors.map(x => `<span class="e">✕ ${esc(x)}</span>`).join('')}${r.warnings.map(x => `<span class="w">! ${esc(x)}</span>`).join('')}</td></tr>`; }).join('') || '<tr><td class="empty-state" colspan="17">Nothing to show for this filter.</td></tr>'}
        </tbody></table></div>
        <p class="folder-hint" style="margin:10px 0 0;">${ok.length ? `${ok.length} item${ok.length === 1 ? '' : 's'} will be numbered <strong>${esc(range)}</strong>.` : 'Nothing can be imported yet — fix the errors in your file and choose it again.'}${bad ? ` Rows with errors are skipped.` : ''}</p>
        <div class="imp-actions">
          ${bad ? '<button type="button" class="btn btn-outline" data-imp="errors">Download error report</button>' : ''}
          <button type="button" class="btn btn-outline" data-imp="pick">Choose another file</button>
          <button type="button" class="btn btn-gold" data-imp="run" ${ok.length ? '' : 'disabled'}>Import ${ok.length} item${ok.length === 1 ? '' : 's'}</button>
        </div>`;
    } else if (imp.step === 'importing'){
      el.innerHTML = `<div class="imp-q">Importing…</div><p class="imp-p">Please keep this window open. Numbering SKUs and saving your products.</p><div class="imp-bar"><div id="impBar" style="width:${imp.progress}%"></div></div><p class="imp-p" id="impProg">${imp.progress}%</p>`;
    } else if (imp.step === 'done'){
      const r = imp.result;
      el.innerHTML = `<div class="imp-result"><div class="big">${r.done}</div><div class="imp-q" style="margin-top:4px;">product${r.done === 1 ? '' : 's'} imported</div>
        ${r.done ? `<p class="imp-p">SKUs <strong>${esc(r.first)}${r.done > 1 ? ' → ' + esc(r.last) : ''}</strong> in ${esc(cat ? cat.name : '')}. Add photos and videos in Attribute View.</p>` : ''}
        ${r.failed ? `<div class="hot-warn" style="text-align:left;">${r.failed} item${r.failed === 1 ? ' was' : 's were'} not imported: ${esc(r.error)} Nothing was partly saved for ${r.failed === 1 ? 'it' : 'them'} — fix the cause and import ${r.failed === 1 ? 'it' : 'them'} again.</div>` : ''}</div>
        <div class="imp-actions"><button type="button" class="btn btn-outline" data-imp="again">Import another file</button><button type="button" class="btn btn-gold" data-imp="close">Done</button></div>`;
    }
  }

  async function impHandleFile(file){
    if (!file) return;
    imp.fileName = file.name; impSetStep('parsing');
    try{
      const matrix = await impFileToMatrix(file);
      const v = impValidate(matrix);
      if (v.fatal){ impSetStep('pick'); document.getElementById('impBody').insertAdjacentHTML('afterbegin', `<div class="hot-warn" style="margin-bottom:12px;">${esc(v.fatal)}</div>`); return; }
      Object.assign(imp, { rows: v.rows, unknown: v.unknown, skipped: v.skipped, filter: v.rows.some(r => r.errors.length) ? 'all' : 'all' });
      impSetStep('preview');
    } catch(err){
      console.error(err);
      impSetStep('pick');
      const msg = err && err.impCode === 'type' ? 'That file type isn\'t supported. Choose a .csv or .xlsx file.'
        : err && err.message === 'xlsx' ? 'Couldn\'t load the Excel reader (offline or blocked). In Excel use File → Save As → CSV UTF-8, then choose that file.'
        : 'Couldn\'t read that file. Try saving it again as CSV UTF-8.';
      document.getElementById('impBody').insertAdjacentHTML('afterbegin', `<div class="hot-warn" style="margin-bottom:12px;">${esc(msg)}</div>`);
    }
  }

  async function impRun(){
    const cat = currentCategory(), todo = imp.rows.filter(r => !r.errors.length);
    if (!cat || !todo.length || imp.busy) return;
    imp.busy = true; imp.progress = 0; impSetStep('importing');
    const result = { done: 0, failed: 0, first: '', last: '', error: '' };
    try{
      await ensureCategoryCode(cat);
      await assignMissingSkus();                       // keep older un-numbered items first in the sequence
      const catRef = doc(db, 'categories', cat.id), now = new Date().toISOString();
      for (let i = 0; i < todo.length; i += IMP_CHUNK){
        const chunk = todo.slice(i, i + IMP_CHUNK);
        let skus = [];
        try{
          await runTransaction(db, async (tx) => {
            const snap = await tx.get(catRef);
            if (!snap.exists()) throw new Error('Category not found.');
            const cd = snap.data();
            let seq = cd.nextSeq || 1; skus = [];
            for (const r of chunk){
              const sku = formatSku(cd.code, seq);
              const { pub, priv } = splitPrivate(r.p), pref = doc(productsCol);
              tx.set(pref, { ...pub, categoryId: cat.id, sku, skuSeq: seq, images: [], video: '', createdAt: now, importedAt: now });
              if (hasPrivateData(priv)) tx.set(doc(db, 'productPrivate', pref.id), { ...priv, updatedAt: now });
              skus.push(sku); seq++;
            }
            tx.update(catRef, { nextSeq: seq });
          });
        } catch(err){
          console.error(err);
          result.failed = todo.length - result.done;
          result.error = err && err.code === 'permission-denied' ? 'Firestore rules blocked the write.' : 'The connection failed.';
          break;
        }
        if (!result.first) result.first = skus[0];
        result.last = skus[skus.length - 1]; result.done += chunk.length;
        imp.progress = Math.round(result.done / todo.length * 100);
        const bar = document.getElementById('impBar'); if (bar) bar.style.width = imp.progress + '%';
        const pr = document.getElementById('impProg'); if (pr) pr.textContent = imp.progress + '%';
      }
    } catch(err){
      console.error(err);
      result.failed = todo.length - result.done; result.error = 'Could not prepare the category numbering.';
    }
    imp.busy = false; imp.result = result;
    try{ await loadProductsForCategory(currentCategoryId); const c2 = categories.find(c => c.id === cat.id); if (c2) c2.nextSeq = (c2.nextSeq || 1); } catch(e){ /* list refresh is best effort */ }
    try{ const cs = await getDoc(doc(db, 'categories', cat.id)); if (cs.exists()){ cat.nextSeq = cs.data().nextSeq; } } catch(e){ /* ignore */ }
    impSetStep('done');
    if (result.done) showToast({ type: result.failed ? 'err' : 'ok', title: 'Products Imported', message: `${result.done} item${result.done === 1 ? '' : 's'} added to ${cat.name}${result.failed ? `, ${result.failed} failed` : ''}.` });
  }

  function impErrorReport(){
    const bad = imp.rows.filter(r => r.errors.length);
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [['Row', 'Product Name', 'Brand', 'Problems'].map(q).join(',')].concat(bad.map(r => [r.n, r.p.productName, r.p.brand, r.errors.join(' ')].map(q).join(',')));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    a.download = 'vestige-import-errors.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  document.getElementById('importBtn').addEventListener('click', openImport);
  document.getElementById('impClose').addEventListener('click', closeImport);
  impOverlay.addEventListener('mousedown', (e) => { if (e.target === impOverlay) closeImport(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && impOverlay.classList.contains('open')) closeImport(); });
  document.getElementById('impFile').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; impHandleFile(f); });
  document.getElementById('impBody').addEventListener('click', (e) => {
    const f = e.target.closest('[data-imp-filter]'); if (f){ imp.filter = f.dataset.impFilter; renderImport(); return; }
    if (e.target.closest('#impDrop')){ document.getElementById('impFile').click(); return; }
    const b = e.target.closest('[data-imp]'); if (!b) return;
    const a = b.dataset.imp;
    if (a === 'yes' || a === 'pick' || a === 'again') impSetStep('pick');
    else if (a === 'no'){ impDownloadTemplate(); impSetStep('template'); }
    else if (a === 'download') impDownloadTemplate();
    else if (a === 'back') impSetStep('ask');
    else if (a === 'close') closeImport();
    else if (a === 'run') impRun();
    else if (a === 'errors') impErrorReport();
  });
  ['dragover', 'dragenter'].forEach(ev => impOverlay.addEventListener(ev, (e) => { if (imp.step !== 'pick') return; e.preventDefault(); const d = document.getElementById('impDrop'); if (d) d.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => impOverlay.addEventListener(ev, (e) => { const d = document.getElementById('impDrop'); if (d) d.classList.remove('over'); }));
  impOverlay.addEventListener('drop', (e) => { if (imp.step !== 'pick') return; e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; impHandleFile(f); });

  // =====================================================================
  //  Scan product photo: Gemini reads the photo -> name / brand / category -> create product -> confirm photo
  // =====================================================================
  const GEM_KEY_STORE = 'vestigeGeminiKey', GEM_MODEL_STORE = 'vestigeGeminiModel';
  const GEM_MODELS = ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  const lsGet = (k) => { try{ return localStorage.getItem(k) || ''; } catch(e){ return ''; } };
  const lsSet = (k, v) => { try{ v ? localStorage.setItem(k, v) : localStorage.removeItem(k); return true; } catch(e){ return false; } };
  const geminiKey = () => lsGet(GEM_KEY_STORE).trim();
  const geminiModel = () => lsGet(GEM_MODEL_STORE).trim();
  const gemErr = (kind, message) => Object.assign(new Error(message || kind), { gem: kind });

  async function geminiCall(model, key, parts, opts = {}){
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), opts.search ? 50000 : 25000);
    let res;
    try{
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal,
        body: JSON.stringify(opts.search
          ? { contents: [{ parts }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.2 } }   // web-search grounded (JSON mode is not allowed together with tools)
          : { contents: [{ parts }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } })
      });
    } catch(err){ throw gemErr(err && err.name === 'AbortError' ? 'timeout' : 'network'); }
    finally { clearTimeout(timer); }
    if (!res.ok){
      let msg = ''; try{ msg = ((await res.json()).error || {}).message || ''; } catch(e){}
      if (res.status === 429) throw gemErr('quota', msg);
      if (res.status === 404 || /not found|not supported|no longer available/i.test(msg)) throw gemErr('model', msg);
      if (res.status === 400 && /api key|API_KEY/i.test(msg) || res.status === 401 || res.status === 403) throw gemErr('key', msg);
      if (res.status >= 500) throw gemErr('busy', msg);
      throw gemErr('other', msg);
    }
    const data = await res.json();
    if (data.promptFeedback && data.promptFeedback.blockReason) throw gemErr('blocked');
    const text = (((data.candidates || [])[0] || {}).content || {}).parts;
    const raw = (text || []).map(p => p.text || '').join('').trim();
    if (!raw) throw gemErr('empty');
    const meta = (((data.candidates || [])[0] || {}).groundingMetadata) || {};
    const searched = !!((meta.webSearchQueries || []).length || (meta.groundingChunks || []).length);
    try{
      const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
      const out = JSON.parse(a >= 0 && b > a ? raw.slice(a, b + 1) : raw);
      if (out && typeof out === 'object') Object.defineProperty(out, '__searched', { value: searched, enumerable: false });
      return out;
    } catch(e){ throw gemErr('empty'); }
  }
  const GEM_AUTO_STORE = 'vestigeGeminiAuto';
  // Asks Google which models this key can really use (model names change over time) and ranks the fast "flash" ones.
  async function geminiListModels(key){
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}`);
    if (!res.ok) throw gemErr(res.status === 400 || res.status === 403 ? 'key' : 'other');
    const list = ((await res.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => String(m.name).replace(/^models\//, ''));
    const rank = (n) => { const v = n.match(/gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/); return v ? parseFloat(v[1]) * 10 - (v[2] ? 5 : 0) : -1; };
    const strict = list.filter(n => rank(n) >= 0).sort((x, y) => rank(y) - rank(x));
    const loose = list.filter(n => /flash/.test(n) && !/image|tts|live|audio|embed|robotics|computer/.test(n) && !strict.includes(n));
    return [...strict, ...loose];
  }
  async function geminiRun(parts, opts = {}){
    const key = geminiKey(); if (!key) throw gemErr('nokey');
    let last = null; const tried = new Set();
    const attempt = async (m) => { tried.add(m); const out = await geminiCall(m, key, parts, opts); lsSet(GEM_AUTO_STORE, m); return out; };
    for (const m of [...new Set([geminiModel(), lsGet(GEM_AUTO_STORE), ...GEM_MODELS].filter(Boolean))]){
      try{ return await attempt(m); } catch(err){ if (err.gem === 'model' || err.gem === 'timeout'){ last = err; continue; } throw err; }
    }
    if (!last || last.gem === 'model'){
      let names = []; try{ names = await geminiListModels(key); } catch(e){ if (e.gem === 'key') throw e; }
      for (const m of names.filter(n => !tried.has(n)).slice(0, 4)){
        try{ return await attempt(m); } catch(err){ if (err.gem === 'model' || err.gem === 'timeout'){ last = err; continue; } throw err; }
      }
    }
    throw last || gemErr('model');
  }
  const gemMessage = (err) => { const base = ({
    nokey: 'Add your Gemini key first.', key: 'Google rejected the API key. Check it in Settings → Tools → Photo scan.',
    quota: 'The free Gemini limit was reached. Wait a minute and try again.', network: 'No connection to Google. Check your internet and try again.',
    timeout: 'Google took too long to answer. Try again.', busy: 'Google is busy right now. Try again in a moment.',
    model: 'Google did not accept any Gemini model for this key.',
    blocked: 'Google could not process that photo. Try a different one.', empty: 'The AI did not return a usable answer. Try again or fill it in yourself.'
  }[err && err.gem] || 'The photo could not be read. Try again or fill it in yourself.');
    const d = err && (err.gem === 'model' || err.gem === 'other') && err.message && err.message !== err.gem ? ' Google said: ' + String(err.message).slice(0, 220) : '';
    return base + d; };

  // Shrinks the photo for the AI (faster + cheaper); falls back to the raw file when the browser can't resize.
  async function prepareForAi(file){
    const readB64 = (blob) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = no; r.readAsDataURL(blob); });
    try{
      const bmp = await createImageBitmap(file), k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return { mime: 'image/jpeg', b64: c.toDataURL('image/jpeg', 0.85).split(',')[1] };
    } catch(e){ return { mime: file.type || 'image/jpeg', b64: await readB64(file) }; }
  }
  async function bigPhotoForUpload(file){
    if (file.size <= 9 * 1024 * 1024) return file;
    try{
      const bmp = await createImageBitmap(file), k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return await new Promise(ok => c.toBlob(b => ok(b || file), 'image/jpeg', 0.88));
    } catch(e){ return file; }
  }
  const matchCategory = (name) => {
    const n = String(name || '').trim().toLowerCase(); if (!n) return '';
    const hit = categories.find(c => String(c.name).trim().toLowerCase() === n) || categories.find(c => String(c.name).toLowerCase().includes(n) || n.includes(String(c.name).toLowerCase()));
    return hit ? hit.id : '';
  };

  const scanOverlay = document.getElementById('scanOverlay');
  const sc = { step: 'pick', file: null, extra: [], hint: '', url: '', f: { categoryId: '', brand: '', productName: '', description: '' }, ai: null, created: null, setupOnly: false, busy: false };
  const scanBody = document.getElementById('scanBody'), scanFoot = document.getElementById('scanFoot');
  const maskKey = (k) => k ? k.slice(0, 4) + '…' + k.slice(-3) : '';

  async function openScan({ setup = false } = {}){
    if (!categories.length){ try{ await refreshCategoriesView(); } catch(e){} }
    if (!setup && !categories.length){ showToast({ type: 'err', title: 'Create a category first', message: 'Scanned products are added to a category, such as Hoodies or Jackets.' }); return; }
    if (!setup && !confirmDiscard()) return;
    Object.assign(sc, { file: null, url: '', ai: null, created: null, busy: false, setupOnly: setup, f: { categoryId: currentCategoryId || '', brand: '', productName: '', description: '' } });
    scanOverlay.classList.add('open'); document.body.style.overflow = 'hidden';
    scanStep(setup || !geminiKey() ? 'setup' : 'pick');
  }
  function closeScan(){
    if (sc.busy) return;
    scanOverlay.classList.remove('open'); document.body.style.overflow = '';
    if (sc.url){ URL.revokeObjectURL(sc.url); sc.url = ''; }
  }
  const btn = (id, label, cls = 'btn-outline') => `<button type="button" class="btn ${cls}" id="${id}">${label}</button>`;
  function scanStep(step, extra = {}){
    sc.step = step; Object.assign(sc, extra);
    const T = (t, sub) => { document.getElementById('scanTitle').textContent = t; document.getElementById('scanSub').textContent = sub || ''; };
    const drop = (id, big, small, multi) => `<label class="scan-drop" id="${id}" for="scanFile"><div class="ico"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg></div><b>${big}</b><small>${small}</small></label><input type="file" id="scanFile" accept="image/*" ${multi ? 'multiple' : ''} hidden>`;
    if (step === 'setup'){
      T('Set up photo scan', 'One-time setup — the key stays in this browser only.');
      const k = geminiKey();
      scanBody.innerHTML = `<div class="ship-sec"><h3>Gemini API key</h3>
        <p class="fld-note" style="margin:0 0 10px;">Get a free key at <b>aistudio.google.com/app/apikey</b> (sign in with Google → “Create API key”), then paste it here. In Google Cloud Console you can also restrict the key to your website's address.</p>
        <label for="scanKey">API key</label><input id="scanKey" type="password" autocomplete="off" placeholder="${k ? 'Saved: ' + esc(maskKey(k)) + ' — paste a new one to replace' : 'Paste your key'}">
        <details class="more"><summary>Advanced: model name</summary><label for="scanModel">Model (leave empty for automatic)</label><input id="scanModel" type="text" autocomplete="off" value="${esc(geminiModel())}" placeholder="gemini-3.8-flash"></details>
        <p class="fld-note" id="scanSetupMsg"></p>
        <p class="fld-note">Photos are sent to Google for reading. On the free tier Google may use submissions to improve its products — fine for catalog photos, but don't scan photos with people's faces or personal details.</p></div>`;
      scanFoot.innerHTML = (k ? btn('scanRemoveKey', 'Remove key', 'btn-outline btn-danger-outline') : '') + '<span style="margin-right:auto"></span>' + btn('scanTestKey', 'Test') + btn('scanSaveKey', sc.setupOnly ? 'Save' : 'Save &amp; continue', 'btn-gold');
    } else if (step === 'pick' || step === 'repick'){
      const re = step === 'repick';
      T(re ? 'Choose the item photo' : 'Scan product photo', re ? 'Pick the photo to use for this item, or skip for now.' : 'Upload a photo of the item — name, brand and category are filled in for you.');
      scanBody.innerHTML = drop('scanDrop', re ? 'Choose the item photo' : 'Take or choose a photo of the item', re ? 'A clear photo of the whole item works best.' : 'You can pick up to 3 photos at once: the whole item first, then the brand tag, the care label or a close-up of the print. More photos = better details.', !re)
        + (re ? '' : `<div class="ship-sec" style="margin-top:14px;"><label for="scanHint" style="display:block;margin-bottom:4px;">What do you already know? <small style="font-weight:400;opacity:.6;">optional</small></label><input id="scanHint" type="text" maxlength="160" autocomplete="off" value="${esc(sc.hint)}" placeholder="e.g. Supreme x The North Face, 2009 · or what Google Lens found"><p class="fld-note" style="margin-top:6px;">Anything you type here is trusted and used to write a more exact name and description.</p></div>`);
      scanFoot.innerHTML = re ? '<span style="margin-right:auto"></span>' + btn('scanSkipPhoto', 'Skip for now') : (btn('scanKeyBtn', 'Key settings') + '<span style="margin-right:auto"></span>' + btn('scanManual', 'Skip scan — fill in myself'));
    } else if (step === 'busy' || step === 'creating' || step === 'uploading'){
      const msg = { busy: 'Reading the photo…', creating: 'Creating the product…', uploading: 'Uploading the photo…' }[step];
      scanBody.innerHTML = `<div class="scan-center"><div class="scan-spin"></div><b>${msg}</b>${step === 'busy' && sc.url ? `<div style="margin-top:14px;"><img src="${esc(sc.url)}" alt="" style="width:120px;height:120px;object-fit:cover;border-radius:14px;"></div>` : ''}</div>`;
      scanFoot.innerHTML = '';
    } else if (step === 'review'){
      const ai = sc.ai, low = !ai || ai.confidence === 'low' || (!sc.f.brand && !sc.f.productName);
      T('Check the details', 'Fix anything that looks off, then create the product.');
      const brands = [...new Set(hotProducts.map(p => p.brand).concat(allProductsForCounts.map(p => p.brand)).filter(Boolean))].sort().slice(0, 300);
      scanBody.innerHTML = `${sc.error ? `<div class="scan-conf low">${esc(sc.error)} You can fill the fields in yourself.</div>` : ai ? `<div class="scan-conf ${low ? 'low' : ''}">${ai.searched ? 'Matched using a web search. ' : ''}${low ? 'The AI was not sure — please check every field.' : 'Filled in by AI from your photo — please double-check, it can be wrong.'}</div>` : ''}
        <div class="scan-prev">${sc.url ? `<img src="${esc(sc.url)}" alt="Your photo">` : ''}
          <div class="scan-fields">
            <div><label for="scCat">Category${ai && sc.f.categoryId && matchCategory(ai.category) === sc.f.categoryId ? '<span class="tag">AI</span>' : ''}</label><select id="scCat"><option value="">Choose a category…</option>${categories.map(c => `<option value="${esc(c.id)}" ${c.id === sc.f.categoryId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
            <div><label for="scBrand">Brand${ai && ai.brand && sc.f.brand === ai.brand ? '<span class="tag">AI</span>' : ''}</label><input id="scBrand" type="text" list="scBrands" maxlength="60" autocomplete="off" value="${esc(sc.f.brand)}" placeholder="e.g. Fila Heritage"><datalist id="scBrands">${brands.map(b => `<option value="${esc(b)}"></option>`).join('')}</datalist></div>
            <div><label for="scName">Product name${ai && ai.productName && sc.f.productName === ai.productName ? '<span class="tag">AI</span>' : ''}</label><input id="scName" type="text" maxlength="100" autocomplete="off" value="${esc(sc.f.productName)}" placeholder="e.g. Fila Heritage Crewneck"></div>
            <div><label for="scDesc">Description${ai && ai.description && sc.f.description === ai.description ? '<span class="tag">AI</span>' : ''}</label><textarea id="scDesc" rows="4" maxlength="400" autocomplete="off" placeholder="e.g. Embroidered crewneck · Black/Gold" style="width:100%;resize:vertical;">${esc(sc.f.description)}</textarea></div>
          </div></div>`;
      scanFoot.innerHTML = btn('scanRetry', sc.file ? 'Choose another photo' : 'Back') + '<span style="margin-right:auto"></span>' + btn('scanCreate', 'Create product', 'btn-gold');
    } else if (step === 'photo'){
      T('Use this photo?', `Product ${sc.created.sku} was created. Is this the photo you want to use for it?`);
      scanBody.innerHTML = `${sc.url ? `<img class="scan-big" src="${esc(sc.url)}" alt="Your photo">` : ''}<div class="scan-ask">${btn('scanYes', 'Yes, use this photo', 'btn-gold')}${btn('scanNo', 'No, choose another photo')}${btn('scanSkipPhoto', 'Skip for now')}</div>`;
      scanFoot.innerHTML = '';
    }
  }
  const scanSet = () => { const g = (id) => { const e = document.getElementById(id); return e ? e.value.trim() : ''; }; if (document.getElementById('scName')) sc.f = { categoryId: document.getElementById('scCat').value, brand: g('scBrand'), productName: g('scName'), description: g('scDesc') }; };

  async function scanHandleFile(file, more = []){
    if (!file) return;
    if (!/^image\//.test(file.type)){ showToast({ type: 'err', title: 'Not a photo', message: 'Choose an image file (JPG, PNG, WEBP).' }); return; }
    more = (more || []).filter(f => /^image\//.test(f.type)).slice(0, 2);
    const hintEl = document.getElementById('scanHint'); if (hintEl) sc.hint = hintEl.value.trim().slice(0, 160);
    if (sc.step === 'repick'){ return scanUploadPhoto(file); }
    if (sc.url) URL.revokeObjectURL(sc.url);
    sc.file = file; sc.extra = more; sc.url = URL.createObjectURL(file); sc.ai = null; sc.error = '';
    scanStep('busy'); sc.busy = true;
    try{
      const img = await prepareForAi(file);
      const cats = categories.map(c => c.name);
      const brands = [...new Set(hotProducts.map(p => p.brand).filter(Boolean))].slice(0, 60);
      const extraImgs = []; for (const f of sc.extra) extraImgs.push(await prepareForAi(f));
      const prompt =
        `You are an expert authenticator and cataloguer of second-hand (thrift), streetwear and vintage clothing for an online shop. Identify the ONE item shown as exactly as you can.\n` +
        `The first image is the item; ${extraImgs.length ? 'the other image(s) are the brand tag / label / close-ups of the same item. ' : ''}Read every visible logo, tag, label and printed text. Use web search to match the item to its exact release (collaboration, line, model name, season/year) the way Google Lens would.\n` +
        (sc.hint ? `The seller says: "${sc.hint}". Treat this as true and use it.\n` : '') +
        `Reply with ONLY this JSON, nothing else: {"brand":"","productName":"","category":"","description":"","confidence":"high|medium|low"}\n` +
        `- brand: the clothing brand; for a collaboration write both, e.g. "Supreme x The North Face". Only if you can see it, recognise the design, or the web match is solid; otherwise "". Normal capitalisation.\n` +
        (brands.length ? `  Brands already in the shop (reuse the same spelling when it matches): ${brands.join(', ')}.\n` : '') +
        `- productName: the exact product name as sold, without repeating the brand twice: brand + line/model + garment type, e.g. "Supreme x The North Face Summit Series Day Jacket" or "Nike Windrunner Jacket". Maximum 10 words. If the exact model is unknown use brand + garment type. No colours, sizes or prices.\n` +
        `- category: choose EXACTLY one of these shop categories, copied exactly: ${cats.map(c => '"' + c + '"').join(', ')}. If none fits, "".\n` +
        `- description: a detailed, factual listing description, 150-300 characters, written as short phrases separated by " · ". Include, when known or visible: the release/season/year (e.g. SS09), collaboration or special edition, the print or design (e.g. all-over New York City skyline print), colourway, construction (full zip, hood, pockets, lining), fabric/material, and distinctive logos or embroidery. Do not mention size, price, condition or the shop. Never invent facts you cannot see or verify; leave a detail out instead.\n` +
        `- confidence: how sure you are about brand and product name.`;
      const parts = [{ text: prompt }, { inline_data: { mime_type: img.mime, data: img.b64 } }, ...extraImgs.map(x => ({ inline_data: { mime_type: x.mime, data: x.b64 } }))];
      let out;
      try{ out = await geminiRun(parts, { search: true }); }                       // web-search grounded, like Google Lens
      catch(e){ if (e.gem === 'key' || e.gem === 'nokey' || e.gem === 'blocked') throw e; out = await geminiRun(parts); }   // otherwise fall back to a plain read
      sc.ai = { brand: String(out.brand || '').trim().slice(0, 60), productName: String(out.productName || '').trim().slice(0, 100), category: String(out.category || ''), description: String(out.description || '').trim().slice(0, 400), searched: !!out.__searched, confidence: ['high', 'medium', 'low'].includes(out.confidence) ? out.confidence : 'medium' };
      const mc = matchCategory(sc.ai.category);
      sc.f = { categoryId: mc || sc.f.categoryId || '', brand: sc.ai.brand, productName: sc.ai.productName, description: sc.ai.description };
      sc.error = '';
    } catch(err){
      console.error(err);
      sc.ai = null; sc.error = gemMessage(err);
      if (err.gem === 'key' || err.gem === 'nokey'){ sc.busy = false; scanStep('setup'); document.getElementById('scanSetupMsg').textContent = gemMessage(err); return; }
    }
    sc.busy = false; scanStep('review');
  }

  async function scanCreate(){
    scanSet();
    const { categoryId, brand, productName, description } = sc.f;
    if (!categoryId){ showToast({ type: 'err', title: 'Category needed', message: 'Choose which category this item belongs to.' }); return; }
    if (!productName && !brand){ showToast({ type: 'err', title: 'Add a name or brand', message: 'Fill in at least the product name or the brand.' }); return; }
    const cat = categories.find(c => c.id === categoryId);
    sc.busy = true; scanStep('creating');
    try{
      await ensureCategoryCode(cat);
      const created = await createProductWithSku(cat.id);
      await updateDoc(doc(db, 'products', created.id), { brand, productName, item: description, updatedAt: new Date().toISOString() });
      sc.created = { ...created, categoryId: cat.id };
      sc.busy = false;
      if (sc.file) scanStep('photo'); else scanFinish();
    } catch(err){
      console.error(err); sc.busy = false;
      showToast({ type: 'err', title: 'Could Not Create Product', message: 'Check your connection and Firestore rules, then try again.' });
      scanStep('review');
    }
  }
  async function scanUploadPhoto(file){
    const prev = sc.step; sc.busy = true; scanStep('uploading');
    try{
      const url = await uploadToCloudinary(await bigPhotoForUpload(file));
      await updateDoc(doc(db, 'products', sc.created.id), { images: [url], updatedAt: new Date().toISOString() });
      sc.busy = false; await scanFinish('Photo added.');
    } catch(err){
      console.error(err); sc.busy = false;
      showToast({ type: 'err', title: 'Photo Upload Failed', message: 'Try again, or skip and add the photo from the product page.' });
      scanStep(prev === 'repick' ? 'repick' : 'photo');
    }
  }
  async function scanFinish(extra = ''){
    const c = sc.created; sc.busy = false;
    closeScan();
    const cat = categories.find(x => x.id === c.categoryId);
    showToast({ type: 'ok', title: 'Product Created', message: `${c.sku} is ready — ${extra ? extra + ' ' : ''}fill in the other details.`, duration: 6000 });
    if (!cat) return;
    await openCategoryDetail(cat);
    await loadProductsForCategory(cat.id);
    openAttribute(c.id);
  }

  scanBody.addEventListener('change', (e) => { if (e.target.id === 'scanFile'){ const all = [...(e.target.files || [])]; e.target.value = ''; scanHandleFile(all[0], all.slice(1)); } });
  scanBody.addEventListener('dragover', (e) => { if (e.target.closest('#scanDrop')){ e.preventDefault(); document.getElementById('scanDrop').classList.add('over'); } });
  scanBody.addEventListener('dragleave', () => { const d = document.getElementById('scanDrop'); if (d) d.classList.remove('over'); });
  scanBody.addEventListener('drop', (e) => { if (!e.target.closest('#scanDrop')) return; e.preventDefault(); { const all = [...((e.dataTransfer && e.dataTransfer.files) || [])]; scanHandleFile(all[0], all.slice(1)); } });
  const scanClick = async (e) => {
    const id = (e.target.closest('button') || {}).id; if (!id) return;
    if (id === 'scanSaveKey' || id === 'scanTestKey'){
      const typed = document.getElementById('scanKey').value.trim(), model = document.getElementById('scanModel').value.trim(), msg = document.getElementById('scanSetupMsg');
      const key = typed || geminiKey();
      if (!key){ msg.textContent = 'Paste your API key first.'; return; }
      if (id === 'scanTestKey'){
        msg.textContent = 'Testing…';
        const old = [geminiKey(), geminiModel()]; lsSet(GEM_KEY_STORE, key); lsSet(GEM_MODEL_STORE, model);
        try{ await geminiRun([{ text: 'Reply with only this JSON: {"ok":true}' }]); msg.textContent = '✓ The key works.'; }
        catch(err){ msg.textContent = gemMessage(err); lsSet(GEM_KEY_STORE, old[0]); lsSet(GEM_MODEL_STORE, old[1]); }
        return;
      }
      if (!lsSet(GEM_KEY_STORE, key)){ msg.textContent = 'This browser blocked saving the key (private window?).'; return; }
      lsSet(GEM_MODEL_STORE, model); refreshScanInfo();
      if (sc.setupOnly){ closeScan(); showToast({ type: 'ok', title: 'Key saved', message: 'Use “Scan Photo” in Products to try it.' }); } else scanStep('pick');
    }
    else if (id === 'scanRemoveKey'){ lsSet(GEM_KEY_STORE, ''); refreshScanInfo(); closeScan(); showToast({ type: 'ok', title: 'Key removed', message: 'Photo scan is off until you add a key again.' }); }
    else if (id === 'scanKeyBtn') scanStep('setup', { setupOnly: false });
    else if (id === 'scanManual'){ sc.file = null; sc.ai = null; sc.error = ''; if (sc.url){ URL.revokeObjectURL(sc.url); sc.url = ''; } scanStep('review'); }
    else if (id === 'scanRetry'){ scanSet(); sc.file = null; sc.ai = null; sc.error = ''; scanStep('pick'); }
    else if (id === 'scanCreate') scanCreate();
    else if (id === 'scanYes') scanUploadPhoto(sc.file);
    else if (id === 'scanNo') scanStep('repick');
    else if (id === 'scanSkipPhoto') scanFinish('Add its photo later from the product page.');
  };
  scanBody.addEventListener('click', scanClick); scanFoot.addEventListener('click', scanClick);
  document.getElementById('scanClose').addEventListener('click', () => { if (sc.created && !sc.busy && (sc.step === 'photo' || sc.step === 'repick')) scanFinish(); else closeScan(); });
  scanOverlay.addEventListener('mousedown', (e) => { if (e.target === scanOverlay && sc.step !== 'photo' && sc.step !== 'repick') closeScan(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && scanOverlay.classList.contains('open') && sc.step !== 'photo' && sc.step !== 'repick') closeScan(); });
  ['scanOpenProducts', 'scanBtn'].forEach(id => document.getElementById(id).addEventListener('click', () => openScan()));
  function refreshScanInfo(){
    const k = geminiKey(), i = document.getElementById('toolScanInfo'); if (!i) return;
    i.textContent = k ? `Key saved in this browser (${maskKey(k)}). Use “Scan Photo” in Products.` : 'Not set up. Add a free Gemini key to fill name, brand and category from a photo.';
    document.getElementById('toolScanKey').textContent = k ? 'Change key' : 'Set up';
  }
  document.getElementById('toolScanKey').addEventListener('click', () => openScan({ setup: true }));
  refreshScanInfo();

  document.getElementById('addProductBtn').addEventListener('click', async (e) => {
    if (!currentCategoryId) return;
    const btn = e.currentTarget;
    btn.dataset.loading = 'true';
    try{
      const cat = currentCategory();
      await ensureCategoryCode(cat);
      await assignMissingSkus();   // number any older items first so the sequence stays in order
      const created = await createProductWithSku(cat.id);
      await loadProductsForCategory(currentCategoryId);
      showToast({ type: 'ok', title: 'Product Created', message: `${created.sku} is ready — fill in its details.` });
      openAttribute(created.id);
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Could Not Add Product', message: 'Check your Firestore rules and try again.' });
    } finally {
      btn.dataset.loading = 'false';
    }
  });

  // =====================================================================
  //  Attribute View — a single item: details, photos, video, sale info
  // =====================================================================
  const attrPanel = document.getElementById('attributePanel');

  function renderAttribute(){
    const d = draft;
    if (!d) return;
    const cat = currentCategory();
    const profKey = curProfileKey(), prof = SIZE_PROFILES[profKey];
    const sd = sizeDisplay(computeSize(d.length, d.width, profKey), profKey);
    const isClaimed = d.status === 'Claimed';
    const imgs = d.images || [];

    attrPanel.innerHTML = `
      <div class="attr-bar">
        <div class="attr-bar-left">
          <button type="button" class="btn btn-outline" id="attrBack">← Folder View</button>
          <span class="code-chip big">${esc(d.sku || 'NO SKU')}</span>
          <h2 class="attr-title" id="attrTitle">${esc(d.productName || d.item || 'Untitled product')}</h2>
          <span class="dirty-badge" id="dirtyBadge" style="display:${dirty ? 'inline-flex' : 'none'};">Unsaved changes</span>
        </div>
        <div class="attr-bar-right">
          <button type="button" class="btn btn-outline btn-danger-outline" id="attrDelete">Delete</button>
          <button type="button" class="btn btn-gold" id="attrSave">
            <span class="btn-spinner"></span>
            <span class="btn-label-default">Save changes</span>
            <span class="btn-spinner-label">Saving…</span>
          </button>
        </div>
      </div>

      <div class="attr-layout">
        <div>
          <div class="attr-card">
            <h3>Photos <span class="meta">${imgs.length}/${MAX_PRODUCT_IMAGES}</span></h3>
            <div class="media-grid">
              ${imgs.map((img, i) => `
                <div class="media-thumb">
                  <img src="${esc(img)}" alt="Product photo ${i + 1}">
                  ${i === 0 ? '<span class="cover-tag">Cover</span>' : ''}
                  <span class="x" data-a-remove-img="${i}" title="Remove photo">✕</span>
                </div>`).join('')}
            </div>
            ${imgs.length === 0 ? '<p class="media-empty">No photos yet.</p>' : ''}
            ${imgs.length < MAX_PRODUCT_IMAGES ? `
              <label class="btn btn-outline add-media">+ Add Photo
                <input type="file" accept="image/*" multiple id="attrPhotoInput" style="display:none;">
              </label>` : ''}
            <span class="media-status" id="attrPhotoStatus"></span>
          </div>

          <div class="attr-card">
            <h3>Video <span class="meta">MP4 · max ${MAX_VIDEO_SIZE_MB}MB</span></h3>
            ${d.video ? `
              <video src="${esc(d.video)}" controls preload="metadata"></video>
              <button type="button" class="btn btn-outline btn-danger-outline add-media" id="attrRemoveVideo">Remove Video</button>
            ` : `
              <p class="media-empty">No video yet.</p>
              <label class="btn btn-outline add-media">+ Add Video
                <input type="file" accept="video/mp4" id="attrVideoInput" style="display:none;">
              </label>
            `}
            <span class="media-status" id="attrVideoStatus"></span>
          </div>
        </div>

        <div>
          <div class="attr-card">
            <h3>Product details</h3>
            <div class="grid2">
              <div><label>Product Name</label><input type="text" data-a-field="productName" value="${esc(d.productName)}" placeholder="Fila Heritage Crewneck"></div>
              <div><label>Brand</label><input type="text" data-a-field="brand" value="${esc(d.brand)}" placeholder="Fila Heritage"></div>
              <div class="span2"><label>Description</label><textarea data-a-field="item" rows="3" maxlength="400" style="width:100%;resize:vertical;" placeholder="Embroidered crewneck · Black/Gold">${esc(d.item)}</textarea></div>
              <div class="span2"><label>Remarks</label><input type="text" data-a-field="remarks" value="${esc(d.remarks)}" placeholder="Condition notes, flaws, etc."></div>
            </div>
          </div>

          <div class="attr-card">
            <h3>Identification &amp; measurements</h3>
            <div class="grid2">
              <div><label>SKU</label><div class="readonly-box mono">${esc(d.sku || 'Not assigned yet')}</div></div>
              <div><label>Category</label><div class="readonly-box">${esc(cat ? cat.name : '—')}</div></div>
            </div>
            <div class="${prof.measures.length === 2 ? 'grid3' : 'grid2'}">
              ${prof.measures.map(m => `<div><label>${esc(m.label)}</label><input type="number" min="0" step="0.1" data-a-field="${m.slot}" value="${esc(d[m.slot])}" placeholder="${esc(m.ph || '')}"></div>`).join('')}
              ${prof.auto
                ? `<div><label>Size (auto)</label><div class="readonly-box ${sd.empty ? 'empty' : ''}" id="attrSize">${esc(sd.text)}</div>${profKey === 'tops' ? `<label style="margin-top:8px;display:block;">Asia size (auto)</label><div class="readonly-box ${computeAsiaSize(d.length, d.width, profKey) ? '' : 'empty'}" id="attrAsia">${esc(asiaLabel(d.length, d.width, profKey))}</div>` : ''}</div>`
                : `<div><label>Size</label><input type="text" list="sizeSuggest" data-a-field="size" value="${esc(d.size)}" placeholder="One Size, 42, US 9…" maxlength="24"><datalist id="sizeSuggest">${['XS', 'S', 'M', 'L', 'XL', '2XL', 'One Size', 'Free Size'].map(x => `<option value="${x}">`).join('')}</datalist></div>`}
            </div>
            <p class="fld-note" style="margin-top:-6px;">Sizing: <strong>${esc(prof.name)}</strong>${prof.auto ? ' — size is calculated from the measurements' : ' — type the size yourself'}. Change it from the category's <em>Sizing</em> button.</p>
          </div>

          <div class="attr-card">
            <h3>Condition &amp; color</h3>
            <div class="grid2">
              <div><label>Color Rate (1–10)</label><input type="number" min="1" max="10" step="0.5" data-a-field="colorRate" value="${esc(d.colorRate)}" placeholder="9"><p class="fld-note" style="margin-top:-8px;">Shown as ${d.colorRate !== '' && d.colorRate != null ? esc(d.colorRate) : '9'}/10</p></div>
              <div><label>Condition</label><select data-a-field="condition"><option value="">Not set</option>${CONDITIONS.map(c => `<option value="${esc(c)}" ${d.condition === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
            </div>
          </div>


          <div class="attr-card">
            <h3>Inventory &amp; pricing</h3>
            <div class="grid2">
              <div><label>Quantity on Hand</label><input type="number" min="0" step="1" data-a-field="quantity" value="${esc(d.quantity)}" placeholder="1"></div>
              <div>
                <label>Status</label>
                <div class="st-line">${statusPill(d.status)}<button type="button" class="btn btn-outline btn-xs" ${isClaimed ? 'data-a-return' : 'data-a-claim'}>${isClaimed ? 'Return to Available…' : 'Mark as claimed…'}</button></div>
                <p class="fld-note" style="margin:6px 0 0;">${isClaimed ? `Claimed ${d.claimedAt ? esc(fmtManila(d.claimedAt)) : '(date not recorded)'}${d.claimedBatch ? ' · ' + esc(fmtRef(d.claimedBatch)) : ''}` : 'Status changes are recorded in the timeline below.'}</p>
              </div>
              <div><label>Investment Price (₱)</label><input type="number" min="0" step="0.01" data-a-field="investmentPrice" value="${esc(d.investmentPrice)}" placeholder="What you paid for it"></div>
              <div><label>Starting Bid Price (₱)</label><input type="number" min="0" step="0.01" data-a-field="price" value="${esc(d.price)}" placeholder="1450"></div>
              <div><label>Lock Price (₱) <small style="font-weight:400;opacity:.6;">optional</small></label><input type="number" min="0" step="0.01" data-a-field="lockPrice" value="${esc(d.lockPrice)}" placeholder="Auto from Bid rules"><p class="fld-note" style="margin-top:-8px;">Leave empty to use the automatic Lock (set in Batch items → Bid rules).</p></div>
            </div>
          </div>

          <div class="sold-section ${isClaimed ? 'show' : ''}" id="attrSold">
            <p class="sold-section-title">Sale details — required for claimed items</p>
            <div class="grid3">
              <div><label>Sold To *</label><input type="text" data-a-field="soldTo" value="${esc(d.soldTo)}" placeholder="Buyer name"></div>
              <div><label>Price Sold (₱) *</label><input type="number" min="0" step="0.01" data-a-field="priceSold" value="${esc(d.priceSold)}" placeholder="1800"></div>
              <div><label>Waybill No.</label><input type="text" data-a-field="waybill" value="${esc(d.waybill)}" placeholder="Optional — add later"></div>
            </div>
          </div>

          <div class="attr-card">
            <h3>Status timeline</h3>
            ${timelineHtml(d)}
          </div>
        </div>
      </div>`;
  }

  function markDirty(){
    dirty = true;
    const b = document.getElementById('dirtyBadge');
    if (b) b.style.display = 'inline-flex';
  }

  attrPanel.addEventListener('input', (e) => {
    const f = e.target.dataset.aField;
    if (!f || !draft) return;
    draft[f] = e.target.value;
    e.target.classList.remove('invalid');
    markDirty();

    if (f === 'length' || f === 'width'){
      const pk = curProfileKey();
      const sd = sizeDisplay(computeSize(draft.length, draft.width, pk), pk);
      const box = document.getElementById('attrSize');
      if (box){ box.textContent = sd.text; box.classList.toggle('empty', sd.empty); }
      const ab = document.getElementById('attrAsia');
      if (ab){ ab.textContent = asiaLabel(draft.length, draft.width, pk); ab.classList.toggle('empty', !computeAsiaSize(draft.length, draft.width, pk)); }
    }
    if (f === 'productName' || f === 'item'){
      document.getElementById('attrTitle').textContent = draft.productName || draft.item || 'Untitled product';
    }
  });

  attrPanel.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('#attrBack')) return showFolder();
    if (t.closest('#attrSave')) return saveDraft(t.closest('#attrSave'));
    if (t.closest('#attrDelete')) return deleteDraft();
    if (t.closest('[data-a-claim]')) return openClaimDialog([draft.id], 'claim');
    if (t.closest('[data-a-return]')) return openClaimDialog([draft.id], 'return');
    const rm = t.closest('[data-a-remove-img]');
    if (rm){
      draft.images.splice(Number(rm.dataset.aRemoveImg), 1);
      markDirty();
      renderAttribute();
      return;
    }
    if (t.closest('#attrRemoveVideo')){
      draft.video = '';
      markDirty();
      renderAttribute();
    }
  });

  attrPanel.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'attrPhotoInput'){
      const files = Array.from(t.files || []);
      if (!files.length) return;
      const room = MAX_PRODUCT_IMAGES - draft.images.length;
      const batch = files.slice(0, Math.max(room, 0));
      if (files.length > batch.length){
        showToast({ type: 'err', title: 'Photo Limit Reached', message: `Products can have up to ${MAX_PRODUCT_IMAGES} photos — extra files were skipped.` });
      }
      const status = document.getElementById('attrPhotoStatus');
      let failed = 0;
      for (let i = 0; i < batch.length; i++){
        status.textContent = `Uploading ${i + 1} of ${batch.length}…`;
        try{
          draft.images.push(await uploadToCloudinary(batch[i]));
        } catch(err){
          console.error(err);
          failed++;
        }
      }
      markDirty();
      renderAttribute();
      if (failed) showToast({ type: 'err', title: 'Upload Failed', message: `${failed} photo${failed === 1 ? '' : 's'} could not be uploaded. Try again.` });
    }
    if (t.id === 'attrVideoInput'){
      const file = t.files && t.files[0];
      if (!file) return;
      const status = document.getElementById('attrVideoStatus');
      status.textContent = 'Uploading video…';
      try{
        draft.video = await uploadVideoToCloudinary(file);
        markDirty();
        renderAttribute();
      } catch(err){
        console.error(err);
        status.textContent = '';
        showToast({ type: 'err', title: 'Video Upload Failed', message: err.message || 'Could not upload the video. Try again.' });
      }
    }
  });

  async function saveDraft(btn){
    const d = draft;
    if (!d) return;
    const isClaimed = d.status === 'Claimed';

    // Claimed items need a buyer and the price they sold for. Waybill stays optional.
    if (isClaimed){
      const missing = [];
      const soldToEl = attrPanel.querySelector('[data-a-field="soldTo"]');
      const priceSoldEl = attrPanel.querySelector('[data-a-field="priceSold"]');
      if (!String(d.soldTo || '').trim()){ missing.push('Sold To'); soldToEl.classList.add('invalid'); }
      if (d.priceSold === '' || d.priceSold === null || isNaN(Number(d.priceSold))){ missing.push('Price Sold'); priceSoldEl.classList.add('invalid'); }
      if (missing.length){
        showToast({
          type: 'err', title: 'Sale Details Needed',
          message: `Fill in ${missing.join(' and ')} before saving a claimed item. Waybill No. can be added later.`,
          duration: 6500
        });
        return;
      }
    }



    if (d.colorRate !== '' && d.colorRate != null){
      const cr = Number(d.colorRate);
      if (isNaN(cr) || cr < 1 || cr > 10){
        const el = attrPanel.querySelector('[data-a-field="colorRate"]'); if (el) el.classList.add('invalid');
        showToast({ type: 'err', title: 'Color Rate', message: 'Color Rate must be a number from 1 to 10.', duration: 6000 });
        return;
      }
    }

    
    btn.dataset.loading = 'true';
    try{
      const pk = curProfileKey();
      const size = pk === 'manual' ? String(d.size || '').trim() : computeSize(d.length, d.width, pk);
      const payload = {
        productName: (d.productName || '').trim(),
        brand: d.brand || '',
        item: d.item || '',
        remarks: d.remarks || '',
        colorRate: (d.colorRate === '' || d.colorRate == null) ? null : Number(d.colorRate),
        condition: d.condition || '',
        length: d.length === '' ? null : Number(d.length),
        width: d.width === '' ? null : Number(d.width),
        size: size === 'OVER' ? '' : size,
        quantity: d.quantity === '' ? 0 : Number(d.quantity),
        investmentPrice: d.investmentPrice === '' ? null : Number(d.investmentPrice),
        price: Number(d.price) || 0,
        lockPrice: (d.lockPrice === '' || d.lockPrice == null || !(Number(d.lockPrice) > 0)) ? null : Number(d.lockPrice),
        status: normStatus(d.status),
        // Sale details are only kept while the item is Claimed
        soldTo: isClaimed ? (d.soldTo || '').trim() : '',
        priceSold: isClaimed ? Number(d.priceSold) : null,
        waybill: isClaimed ? (d.waybill || '').trim() : '',
        images: d.images || [],
        video: d.video || '',
        updatedAt: new Date().toISOString()
      };
      const { pub, priv } = splitPrivate(payload);
      await runTransaction(db, async (tx) => {
        const prevPriv = await tx.get(doc(db, 'productPrivate', d.id));
        tx.update(doc(db, 'products', d.id), { ...pub, ...dropPrivateFields() });
        tx.set(doc(db, 'productPrivate', d.id), { ...(prevPriv.exists() ? prevPriv.data() : {}), ...priv, updatedAt: payload.updatedAt });
      });

      const saved = normalizeProduct(d.id, { ...d, ...payload });
      const idx = categoryProducts.findIndex(p => p.id === d.id);
      if (idx >= 0) categoryProducts[idx] = saved;
      draft = cloneProduct(saved);
      dirty = false;
      renderAttribute();
      const synced = await syncLiveBatchProduct(saved, false);
      showToast({ type: 'ok', title: 'Product Saved', message: `${saved.sku || saved.productName || 'Product'} updated successfully.${synced ? ' The live batch was updated too.' : ''}` });
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Save Failed', message: 'Check your Firestore rules and try again.' });
      btn.dataset.loading = 'false';
    }
  }

  async function deleteDraft(){
    const d = draft;
    if (!d) return;
    const label = [d.sku, d.productName || d.brand].filter(Boolean).join(' — ') || 'this product';
    if (!confirm(`Delete "${label}"? This can't be undone. (Its SKU number will not be reused.)`)) return;
    try{
      await deleteDoc(doc(db, 'products', d.id));
      try{ await deleteDoc(doc(db, 'productPrivate', d.id)); } catch(e){ console.error('Private copy not removed:', e); }
      categoryProducts = categoryProducts.filter(p => p.id !== d.id);
      selectedId = null;
      draft = null;
      dirty = false;
      setProductView('folder');
      renderFolder();
      const synced = await syncLiveBatchProduct(d, true);
      showToast({ type: 'ok', title: 'Product Deleted', message: `Removed from this category.${synced ? ' It was also removed from the live batch.' : ''}` });
    } catch(err){
      console.error(err);
      showToast({ type: 'err', title: 'Delete Failed', message: 'Check your Firestore rules and try again.' });
    }
  }

  // =====================================================================
  //  Category detail: open / load / back
  // =====================================================================
  let catLoaded = false;
  function updateCatManage(){
    const box = document.getElementById('catManage'); if (!box) return;
    box.hidden = !(catLoaded && currentCategoryId && categoryProducts.length === 0);
  }
  async function loadProductsForCategory(categoryId){
    try{
      const { docs, privMap } = await readCatalog();   // shared list, no extra reads
      if (categoryId !== currentCategoryId) return;   // user already moved to another category
      categoryProducts = docs.filter(d => d.data().categoryId === categoryId).map(d => withPrivate(d, privMap));
      catLoaded = true;
      renderFolder();
    } catch(err){
      console.error('Could not load products:', err);
      showToast({ type: 'err', title: 'Could Not Load Products', message: 'Check your connection and Firestore rules, then reopen the category.' });
    }
  }

  function showCategoryChip(cat){
    document.getElementById('categoryCodeChip').textContent = cat.code ? `${SKU_PREFIX}-${cat.code}-####` : '…';
    document.getElementById('categorySizingBtn').innerHTML = `Sizing: ${esc(SIZE_PROFILES[profileKeyOfCat(cat)].short)} <svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`;
  }

  async function openCategoryDetail(cat){
    if (!confirmDiscard()) return;
    currentCategoryId = cat.id;
    folderSel = new Set();
    selectedId = null;
    draft = null;
    dirty = false;
    sortKey = 'sku';
    sortDir = 'asc';
    document.getElementById('folderStatus').value = 'all';
    document.getElementById('categoryDetailName').textContent = cat.name;
    showCategoryChip(cat);
    renderCategorySidebar();
    switchView('category-detail');
    setProductView('folder');
    categoryProducts = [];
    catLoaded = false;
    renderFolder();
    ensureCategoryCode(cat).then(() => showCategoryChip(cat)).catch(err => console.error('Could not assign category code:', err));
    loadProductsForCategory(cat.id);
  }

  document.getElementById('catRenameBtn').addEventListener('click', () => {
    const cat = categories.find(c => c.id === currentCategoryId);
    if (cat && categoryProducts.length === 0) openCatDialog({ rename: cat });
  });
  document.getElementById('catDeleteBtn').addEventListener('click', async () => {
    const cat = categories.find(c => c.id === currentCategoryId); if (!cat) return;
    try{
      const check = await getDocs(query(productsCol, where('categoryId', '==', cat.id)));
      if (check.docs.length){ showToast({ type: 'err', title: 'Category Not Empty', message: 'It has products now, so it can’t be deleted.' }); loadProductsForCategory(cat.id); return; }
      if (!confirm(`Delete the empty category "${cat.name}"?`)) return;
      await deleteDoc(doc(db, 'categories', cat.id));
      showToast({ type: 'ok', title: 'Category Deleted', message: `"${cat.name}" was removed.` });
      currentCategoryId = null; selectedId = null; draft = null; dirty = false; catLoaded = false;
      switchView('products'); refreshCategoriesView();
    } catch(err){ console.error(err); showToast({ type: 'err', title: 'Could Not Delete', message: 'Check your connection and Firestore rules, then try again.' }); }
  });
  document.getElementById('backToProductsBtn').addEventListener('click', () => {
    if (!confirmDiscard()) return;
    currentCategoryId = null;
    selectedId = null;
    draft = null;
    renderCategorySidebar();
    switchView('products');
    refreshCategoriesView();
  });
