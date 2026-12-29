/* ==========================================================================
   UDCP — app.js (Auth, Master Portal SSO, Hospital View, Group Link View,
   Evidence Upload, Checklists, Master Cards, Excel Bulk Grid & Agreements)
   ========================================================================== */

const STORAGE_KEY = "udcp_session_v3";
const OPS_AUTH_KEY = "udcp_ops_auth_v3";

let session = {
  role: null,
  subRole: "",
  sheetColumn: "",
  fullName: "",
  userId: "",
  password: "",
  mpUid: "",
  mpMob: "",
  isAdminImpersonating: false,
  adminCredentials: null,
  hospital: null,
  ncs: [],
  adminData: {
    hospitals: [],
    ncs: [],
    inputSheetUrl: "",
    associates: [],
    paymentRequests: [],
    otherPayments: [],
    expenses: [],
    agreements: [],
    commissions: {}
  }
};

let pendingDirectHospId = "";
let hospStageFilter = "ALL";
let activeSmartChip = "ACTIVE_UDCP";
let activeStageChip = "ALL";
let opsPublicViewData = {
  hospital: null,
  ncs: [],
  viewerRole: "",
  canSeeFee: false,
  canUpload: false,
  canSeeAgreement: false,
  paymentRequests: [],
  otherPayments: [],
  agreements: []
};
let opsUnlockedUser = null;

let activeNc = null;
let activeUploadContext = "HOSPITAL";
let cameraStream = null;
let facingMode = "environment";
let currentCoords = "Location Verified";
let evidenceQueue = [];
let lastShareText = "";

let activeTemplateStageKey = "STAGE_1";
let loadedTemplateItems = [];
let tickedTemplateCodes = {};

let dirViewMode = "card";
let dirPage = 1;
const DIR_PAGE_SIZE = 30;
let dirtyHospitals = {};
let selectedHospKeys = {};

/* ================= BACKGROUND UPLOAD QUEUE (IndexedDB + 1-by-1 Worker) ================= */

const UPLOAD_DB_NAME = "udcp_upload_queue_db_v1";
const UPLOAD_STORE_NAME = "pending_uploads";
let bgUploadQueue = [];
let isBgUploadRunning = false;
let bgUploadDoneToastTimer = null;

function openUploadQueueDB() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return resolve(null);
    try {
      const req = indexedDB.open(UPLOAD_DB_NAME, 1);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(UPLOAD_STORE_NAME)) {
          db.createObjectStore(UPLOAD_STORE_NAME, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
}

async function idbPutUploadJob(job) {
  const db = await openUploadQueueDB();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(UPLOAD_STORE_NAME, "readwrite");
      tx.objectStore(UPLOAD_STORE_NAME).put(job);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch (e) { resolve(false); }
  });
}

async function idbGetAllUploadJobs() {
  const db = await openUploadQueueDB();
  if (!db) return [];
  return new Promise(resolve => {
    try {
      const tx = db.transaction(UPLOAD_STORE_NAME, "readonly");
      const req = tx.objectStore(UPLOAD_STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch (e) { resolve([]); }
  });
}

async function idbDeleteUploadJob(id) {
  const db = await openUploadQueueDB();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(UPLOAD_STORE_NAME, "readwrite");
      tx.objectStore(UPLOAD_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch (e) { resolve(false); }
  });
}

function getQueuedJobForNc(ncId) {
  return bgUploadQueue.find(j => j.ncId === ncId && (j.status === "queued" || j.status === "uploading" || j.status === "failed"));
}

function updateBgUploadBarUI(doneMessage = "") {
  const bar = document.getElementById("bgUploadQueueBar");
  const spinner = document.getElementById("bgUploadSpinner");
  const title = document.getElementById("bgUploadTitle");
  const sub = document.getElementById("bgUploadSub");
  const actions = document.getElementById("bgUploadActions");
  if (!bar) return;

  if (bgUploadDoneToastTimer) { clearTimeout(bgUploadDoneToastTimer); bgUploadDoneToastTimer = null; }

  const activeJobs = bgUploadQueue.filter(j => j.status === "queued" || j.status === "uploading");
  const failedJobs = bgUploadQueue.filter(j => j.status === "failed");

  if (activeJobs.length > 0) {
    const current = activeJobs.find(j => j.status === "uploading") || activeJobs[0];
    bar.classList.remove("hidden");
    spinner.classList.remove("hidden");
    title.className = "font-extrabold text-amber-300 truncate";
    title.innerText = `⏳ Uploading Sr. ${current.srNo || current.ncId} (${activeJobs.length} in queue)`;
    sub.innerText = "Saved locally • Continue next uploads freely";
    actions.innerHTML = "";
    return;
  }

  if (failedJobs.length > 0) {
    bar.classList.remove("hidden");
    spinner.classList.add("hidden");
    title.className = "font-extrabold text-red-400 truncate";
    title.innerText = `⚠️ ${failedJobs.length} Upload(s) Pending Retry`;
    sub.innerText = "Saved locally on device (network issue)";
    actions.innerHTML = `
      <button type="button" onclick="retryFailedBgUploads()" class="bg-amber-400 hover:bg-amber-300 text-slate-950 font-extrabold px-2.5 py-1 rounded-lg text-[11px]">↻ Retry</button>
      <button type="button" onclick="clearFailedBgUploads()" class="bg-white/10 hover:bg-white/20 text-slate-200 font-bold px-2 py-1 rounded-lg text-[11px]">✕</button>`;
    return;
  }

  if (doneMessage) {
    bar.classList.remove("hidden");
    spinner.classList.add("hidden");
    title.className = "font-extrabold text-emerald-400 truncate";
    title.innerText = doneMessage;
    sub.innerText = "Synced to Google Drive & Sheet";
    actions.innerHTML = "";
    bgUploadDoneToastTimer = setTimeout(() => { bar.classList.add("hidden"); }, 3500);
    return;
  }

  bar.classList.add("hidden");
}

function silentFetchApi(payload) {
  const jsonStr = JSON.stringify(payload);
  const b64 = btoa(unescape(encodeURIComponent(jsonStr))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return fetch(`${SCRIPT_URL}?payload=${b64}`, { method: "GET", redirect: "follow" })
    .then(r => r.json())
    .catch(() => null);
}

async function restoreAndResumeBgUploads() {
  const savedJobs = await idbGetAllUploadJobs();
  if (!savedJobs.length) return;
  savedJobs.forEach(j => {
    if (j.status === "uploading") j.status = "queued";
    if (!bgUploadQueue.some(x => x.id === j.id)) bgUploadQueue.push(j);
  });
  updateBgUploadBarUI();
  processBackgroundUploadQueue();
}

async function enqueueBackgroundUpload(job) {
  bgUploadQueue.push(job);
  await idbPutUploadJob(job);
  updateBgUploadBarUI();
  if (job.isOpsContext) renderDirectHospitalOpsView();
  else renderHospitalDashboard();
  processBackgroundUploadQueue();
}

async function retryFailedBgUploads() {
  for (const j of bgUploadQueue) {
    if (j.status === "failed") {
      j.status = "queued";
      j.error = "";
      await idbPutUploadJob(j);
    }
  }
  updateBgUploadBarUI();
  processBackgroundUploadQueue();
}

async function clearFailedBgUploads() {
  const failed = bgUploadQueue.filter(j => j.status === "failed");
  for (const j of failed) await idbDeleteUploadJob(j.id);
  bgUploadQueue = bgUploadQueue.filter(j => j.status !== "failed");
  updateBgUploadBarUI();
}

async function processBackgroundUploadQueue() {
  if (isBgUploadRunning) return;
  isBgUploadRunning = true;
  let completedCount = 0;

  try {
    while (true) {
      const nextJob = bgUploadQueue.find(j => j.status === "queued");
      if (!nextJob) break;

      nextJob.status = "uploading";
      await idbPutUploadJob(nextJob);
      updateBgUploadBarUI();

      try {
        await fetch(SCRIPT_URL, { method: "POST", mode: "no-cors", body: JSON.stringify(nextJob.payload) });
        let confirmedRes = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          await new Promise(r => setTimeout(r, attempt === 1 ? 2000 : 1600));
          if (nextJob.isOpsContext) {
            confirmedRes = await silentFetchApi({
              action: "getPublicHospitalView",
              hospId: nextJob.payload.targetHospId,
              userId: nextJob.payload.userId,
              password: nextJob.payload.password,
              mpUid: nextJob.payload.mpUid || session.mpUid,
              mpMob: nextJob.payload.mpMob || session.mpMob
            });
          } else {
            const useHospLogin = Boolean(session.userId && session.password) && (session.isAdminImpersonating || session.role === "hospital");
            confirmedRes = useHospLogin
              ? await silentFetchApi({ action: "login", userId: session.userId, password: session.password })
              : ((session.mpUid || session.mpMob)
                  ? await silentFetchApi({ action: "masterHandshake", mpUid: session.mpUid, mpMob: session.mpMob })
                  : await silentFetchApi({ action: "login", userId: session.userId, password: session.password }));
          }
          if (confirmedRes && confirmedRes.status === "ok" && Array.isArray(confirmedRes.ncs) &&
              confirmedRes.ncs.some(x => x.ncId === nextJob.ncId && x.status === "Submitted")) {
            break;
          }
        }

        // Remove completed job from local storage & queue
        await idbDeleteUploadJob(nextJob.id);
        bgUploadQueue = bgUploadQueue.filter(j => j.id !== nextJob.id);
        completedCount++;

        // Silently update UI data without disrupting open modals
        if (confirmedRes && confirmedRes.status === "ok") {
          if (nextJob.isOpsContext && opsPublicViewData.hospital && normKey(opsPublicViewData.hospital.userId) === normKey(nextJob.payload.targetHospId)) {
            opsPublicViewData.hospital = confirmedRes.hospital || opsPublicViewData.hospital;
            if (Array.isArray(confirmedRes.ncs)) opsPublicViewData.ncs = confirmedRes.ncs;
            renderDirectHospitalOpsView();
          } else if (!nextJob.isOpsContext && Array.isArray(confirmedRes.ncs)) {
            session.ncs = confirmedRes.ncs;
            renderHospitalDashboard();
          }
        } else {
          if (nextJob.isOpsContext) renderDirectHospitalOpsView();
          else renderHospitalDashboard();
        }
      } catch (err) {
        nextJob.status = "failed";
        nextJob.error = err && err.message ? err.message : "Network error";
        await idbPutUploadJob(nextJob);
      }
      updateBgUploadBarUI();
    }
  } finally {
    isBgUploadRunning = false;
    if (completedCount > 0 && !bgUploadQueue.some(j => j.status === "queued" || j.status === "failed")) {
      updateBgUploadBarUI(`✓ ${completedCount} PDF${completedCount > 1 ? "s" : ""} Uploaded Successfully!`);
    } else {
      updateBgUploadBarUI();
    }
  }
}

setInterval(updateAllCountdowns, 1000);

function normKey(str) { return String(str || "").trim().toUpperCase(); }
function normStr(v) { return String(v || "").trim().toUpperCase(); }

function escapeHtml(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function toDateTimeLocalValue(raw) {
  if (!raw) return "";
  const s = String(raw).trim();
  if (!s) return "";
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (isoMatch) return `${isoMatch[1]}T${isoMatch[2]}`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return "";
}

function formatDeadlineDisplay(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return isoStr;
  return d.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function computeCountdownText(isoStr) {
  if (!isoStr) return { text: "No Deadline Set", expired: false };
  const target = new Date(isoStr).getTime();
  if (isNaN(target)) return { text: isoStr, expired: false };
  const diff = target - Date.now();
  if (diff <= 0) return { text: "⏰ TIME OVER / OVERDUE", expired: true };
  const days = Math.floor(diff / 86400000);
  const hrs = Math.floor((diff / 3600000) % 24);
  const mins = Math.floor((diff / 60000) % 60);
  const secs = Math.floor((diff / 1000) % 60);
  return { text: `${days > 0 ? days + "d " : ""}${String(hrs).padStart(2, "0")}h : ${String(mins).padStart(2, "0")}m : ${String(secs).padStart(2, "0")}s`, expired: false };
}

function updateAllCountdowns() {
  document.querySelectorAll("[data-countdown]").forEach(el => {
    const iso = el.getAttribute("data-countdown");
    if (!iso) return;
    const res = computeCountdownText(iso);
    el.innerText = res.text;
    el.classList.toggle("bg-red-600", res.expired);
    el.classList.toggle("text-white", res.expired);
    el.classList.toggle("bg-slate-900", !res.expired);
    el.classList.toggle("text-emerald-300", !res.expired);
  });
}

function formatNcRichText(rawText) {
  const clean = String(rawText || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  const lines = clean.split("\n");
  const hasHindi = s => /[\u0900-\u097F]/.test(s);
  let html = `<div class="space-y-2 text-xs sm:text-sm leading-relaxed">`;
  let prevEng = false, divDone = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { html += `<div class="h-1"></div>`; continue; }
    const isHi = hasHindi(line);
    if (!divDone && prevEng && isHi) {
      html += `<div class="border-t border-slate-200 my-2.5 pt-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">हिंदी विवरण / Hindi Translation</div>`;
      divDone = true;
    }
    if (!isHi) prevEng = true;
    if (/^[-•*]/.test(line)) {
      html += `<div class="flex items-start gap-2 pl-2 text-slate-700"><span class="text-red-600 font-bold mt-0.5">•</span><span>${escapeHtml(line.replace(/^[-•*]\s*/, ""))}</span></div>`;
    } else {
      html += `<div class="font-bold text-slate-900 bg-slate-50/90 border-l-2 border-red-500 px-2.5 py-1 rounded-r">${escapeHtml(line)}</div>`;
    }
  }
  return html + `</div>`;
}

function showAccessDeniedScreen(msg) {
  document.getElementById("loginSection").classList.add("hidden");
  document.getElementById("hospitalSection").classList.add("hidden");
  document.getElementById("adminSection").classList.add("hidden");
  document.getElementById("opsHospitalViewSection").classList.add("hidden");
  if (msg) document.getElementById("accessDeniedMsg").innerText = msg;
  document.getElementById("accessDeniedSection").classList.remove("hidden");
}

function isAssociateAllowedForHospital(hosp, assocObj) {
  if (!hosp || !assocObj) return false;
  const hAssoc = normKey(hosp.associate);
  if (!hAssoc) return false;
  const keys = [normKey(assocObj.sheetColumn), normKey(assocObj.fullName), normKey(assocObj.userId), normKey(assocObj.loginId)].filter(Boolean);
  return keys.some(k => k === hAssoc || k.split(/\s+/)[0] === hAssoc.split(/\s+/)[0] || (k.length >= 4 && hAssoc.length >= 4 && k.slice(0, 4) === hAssoc.slice(0, 4)));
}

function copyWorkOnlyGroupLink(hospId, hospName) {
  if (!hospId) return alert("Hospital ID not generated yet.");
  const baseUrl = window.location.href.split("?")[0];
  const groupUrl = `${baseUrl}?hosp=${encodeURIComponent(hospId)}`;
  const msg = `🏥 *${hospName || hospId}* — Work Progress & Document Checklist:\n${groupUrl}\n_(Work & Upload link: No fee or agreement details visible)_`;
  navigator.clipboard.writeText(msg).then(() => alert("✓ Work-Only Group Link copied for WhatsApp!")).catch(() => prompt("Copy Group Link:", groupUrl));
}

/* ================= STARTUP & MASTER PORTAL HANDSHAKE ================= */

window.addEventListener("DOMContentLoaded", async () => {
  try {
    const savedOps = localStorage.getItem(OPS_AUTH_KEY);
    if (savedOps) opsUnlockedUser = JSON.parse(savedOps);
  } catch (e) {}

  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed && (parsed.userId || parsed.mpUid || parsed.mpMob)) {
        session.userId = parsed.userId || "";
        session.password = parsed.password || "";
        session.mpUid = parsed.mpUid || "";
        session.mpMob = parsed.mpMob || "";
        session.role = parsed.role || null;
        session.subRole = parsed.subRole || "";
        session.sheetColumn = parsed.sheetColumn || "";
        session.fullName = parsed.fullName || "";
      }
    } catch (e) {}
  }

  const params = new URLSearchParams(window.location.search);
  const directHospId = params.get("hosp");
  const mpUid = (params.get("mp_uid") || params.get("uid") || "").trim();
  const mpMob = (params.get("mp_mob") || params.get("mobile") || "").trim();

  if (mpUid || mpMob) {
    session.mpUid = mpUid;
    session.mpMob = mpMob;
    if (directHospId) {
      pendingDirectHospId = directHospId.trim().toUpperCase();
      await loadDirectHospitalOpsView(pendingDirectHospId);
      return;
    }
    await performMasterHandshake(mpUid, mpMob);
    return;
  }

  if (directHospId) {
    pendingDirectHospId = directHospId.trim().toUpperCase();
    await loadDirectHospitalOpsView(pendingDirectHospId);
    return;
  }

  if (session.mpUid || session.mpMob) {
    await performMasterHandshake(session.mpUid, session.mpMob);
  } else if (session.userId && session.password) {
    document.getElementById("loginUserId").value = session.userId;
    document.getElementById("loginPassword").value = session.password;
    await performLogin(session.userId, session.password, true);
  }
  restoreAndResumeBgUploads();
});

async function performMasterHandshake(mpUid, mpMob) {
  const res = await callApi({ action: "masterHandshake", mpUid, mpMob }, "Connecting via Master Portal...");
  if (!res || res.status !== "ok") {
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  applyAuthenticatedResponse(res, res.user.loginId || mpUid || mpMob, res.user.password || "", false, true);
}

function callApi(payload, msg = "Syncing with UDCP...") {
  if (!SCRIPT_URL || SCRIPT_URL.includes("YOUR_GOOGLE_APPS_SCRIPT")) {
    alert("Please configure SCRIPT_URL first.");
    return Promise.resolve(null);
  }
  document.getElementById("loaderText").innerText = msg;
  document.getElementById("globalLoader").classList.remove("hidden");

  if (payload.action === "uploadProof") {
    return fetch(SCRIPT_URL, { method: "POST", mode: "no-cors", body: JSON.stringify(payload) })
      .then(async () => {
        for (let i = 1; i <= 3; i++) {
          await new Promise(r => setTimeout(r, 1500));
          if (payload.isOpsContext) {
            const v = await callApi({
              action: "getPublicHospitalView",
              hospId: payload.targetHospId,
              userId: payload.userId,
              password: payload.password,
              mpUid: session.mpUid,
              mpMob: session.mpMob
            }, `Confirming PDF Upload (${i}/3)...`);
            if (v && v.status === "ok" && Array.isArray(v.ncs) && v.ncs.some(x => x.ncId === payload.ncId && x.status === "Submitted")) return v;
            if (i === 3) return v;
          } else {
            const useHospLogin = Boolean(session.userId && session.password) && (session.isAdminImpersonating || session.role === "hospital");
            const v = useHospLogin
              ? await callApi({ action: "login", userId: session.userId, password: session.password }, `Confirming PDF Upload (${i}/3)...`)
              : ((session.mpUid || session.mpMob)
                  ? await callApi({ action: "masterHandshake", mpUid: session.mpUid, mpMob: session.mpMob }, `Confirming PDF Upload (${i}/3)...`)
                  : await callApi({ action: "login", userId: session.userId, password: session.password }, `Confirming PDF Upload (${i}/3)...`));
            if (v && v.status === "ok" && Array.isArray(v.ncs) && v.ncs.some(x => x.ncId === payload.ncId && x.status === "Submitted")) return v;
            if (i === 3) return v;
          }
        }
      })
      .catch(err => {
        document.getElementById("globalLoader").classList.add("hidden");
        alert("Upload Error: " + err.message);
        return null;
      });
  }

  const jsonStr = JSON.stringify(payload);
  const b64 = btoa(unescape(encodeURIComponent(jsonStr))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  return fetch(`${SCRIPT_URL}?payload=${b64}`, { method: "GET", redirect: "follow" })
    .then(r => r.json())
    .then(d => {
      document.getElementById("globalLoader").classList.add("hidden");
      return d;
    })
    .catch(() => new Promise(resolve => {
      const cb = "udcpCb_" + Date.now() + "_" + Math.floor(Math.random() * 1000);
      const s = document.createElement("script");
      window[cb] = data => {
        delete window[cb];
        s.remove();
        document.getElementById("globalLoader").classList.add("hidden");
        resolve(data);
      };
      s.onerror = () => {
        delete window[cb];
        s.remove();
        document.getElementById("globalLoader").classList.add("hidden");
        alert("Network Error: Check internet connection.");
        resolve(null);
      };
      s.src = `${SCRIPT_URL}?payload=${b64}&callback=${cb}`;
      document.body.appendChild(s);
    }));
}

/* ================= DIRECT ?hosp= GROUP / STAFF VIEW ================= */

async function loadDirectHospitalOpsView(hospId) {
  const payload = { action: "getPublicHospitalView", hospId };
  if (session.mpUid || session.mpMob) { payload.mpUid = session.mpUid; payload.mpMob = session.mpMob; }
  const activeAuth = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password, role: normKey(session.subRole || session.role), sheetColumn: session.sheetColumn, fullName: session.fullName } : null);
  if (activeAuth && activeAuth.loginId) { payload.userId = activeAuth.loginId; payload.password = activeAuth.password || ""; }

  const res = await callApi(payload, `Loading ${hospId} UDCP Tracker...`);
  if (!res || res.status !== "ok") {
    showAccessDeniedScreen((res && res.message) || "Access Denied or Hospital not found.");
    return;
  }

  const roleChk = normKey(res.viewerRole || (activeAuth && activeAuth.role));
  if (roleChk === "ASSOCIATE" && activeAuth && !isAssociateAllowedForHospital(res.hospital, activeAuth)) {
    showAccessDeniedScreen(`Access Denied: ${res.hospital.hospitalName} (${hospId}) is not assigned to Associate ${activeAuth.fullName || activeAuth.sheetColumn}.`);
    return;
  }

  opsPublicViewData = {
    hospital: res.hospital,
    ncs: res.ncs || [],
    viewerRole: res.viewerRole || "",
    canSeeFee: Boolean(res.canSeeFee),
    canUpload: Boolean(res.canUpload),
    canSeeAgreement: Boolean(res.canSeeAgreement),
    paymentRequests: res.paymentRequests || [],
    otherPayments: res.otherPayments || [],
    agreements: res.agreements || []
  };
  document.getElementById("loginSection").classList.add("hidden");
  document.getElementById("accessDeniedSection").classList.add("hidden");
  document.getElementById("opsHospitalViewSection").classList.remove("hidden");
  renderDirectHospitalOpsView();
  restoreAndResumeBgUploads();
}

function renderDirectHospitalOpsView() {
  const { hospital, ncs, viewerRole, canSeeFee, canUpload, canSeeAgreement, paymentRequests, agreements } = opsPublicViewData;
  if (!hospital) return;

  document.getElementById("opsViewHospId").innerText = hospital.userId;
  document.getElementById("opsViewHospName").innerText = hospital.hospitalName + (hospital.city ? ` (${hospital.city})` : "");

  const agBadge = document.getElementById("opsViewAssociateBadge");
  if (hospital.associate) { agBadge.innerText = "Associate: " + hospital.associate; agBadge.classList.remove("hidden"); }
  else agBadge.classList.add("hidden");

  document.getElementById("opsViewStageBadge").innerText = hospital.currentStage || "1. Kickoff Docs";

  const effectiveStaff = opsUnlockedUser || ((session.userId || session.mpUid || session.mpMob) && ["ADMIN", "ASSOCIATE", "OPS_TEAM", "OPERATOR", "FIELD"].includes(normKey(session.subRole || session.role))
    ? { loginId: session.userId, password: session.password, fullName: session.fullName || session.userId, role: normKey(session.subRole || session.role), sheetColumn: session.sheetColumn }
    : null);

  const effRole = normKey(viewerRole || (effectiveStaff && effectiveStaff.role));
  const isAssocAllowed = effRole === "ASSOCIATE" && effectiveStaff && isAssociateAllowedForHospital(hospital, effectiveStaff);
  // STRICT PRIVACY: Only ADMIN or Assigned ASSOCIATE sees fees/agreements on ?hosp= link! Public sees WORK ONLY.
  const canViewFees = Boolean(canSeeFee) && (effRole === "ADMIN" || isAssocAllowed);
  const canManageAgreement = Boolean(canSeeAgreement) && (effRole === "ADMIN" || isAssocAllowed);

  const payBadge = document.getElementById("opsViewPayBadge");
  if (payBadge) {
    if (!canViewFees) payBadge.classList.add("hidden");
    else {
      payBadge.innerText = hospital.isPaymentClear ? "✓ Payment Milestone Clear" : "⏳ Payment Due";
      payBadge.className = "text-xs font-bold px-2.5 py-0.5 rounded-full " + (hospital.isPaymentClear ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-800");
      payBadge.classList.remove("hidden");
    }
  }

  document.getElementById("opsViewDualMeterBox").innerHTML = renderCompactDualMeterHtml(hospital, { showPay: canViewFees, hideCurrency: false, compactCard: false });

  const agBox = document.getElementById("opsViewAgreementBox");
  if (agBox) {
    if (canManageAgreement) {
      const agListHtml = (agreements && agreements.length)
        ? agreements.map((a, idx) => `
            <div class="flex flex-wrap items-center justify-between gap-2 bg-white px-3 py-2 rounded-lg border border-indigo-200 text-xs">
              <div><span class="font-extrabold text-indigo-950">Agreement #${agreements.length - idx}: ${escapeHtml(a.note || a.fileName)}</span><span class="text-[11px] text-slate-500 block">Uploaded by ${escapeHtml(a.uploadedBy)} • ${escapeHtml(a.uploadedAt)}</span></div>
              <a href="${a.fileUrl}" target="_blank" class="font-bold bg-indigo-600 text-white px-3 py-1 rounded-lg">📄 View Agreement ↗</a>
            </div>`).join("")
        : `<p class="text-[11px] text-slate-500">No Hospital Agreement uploaded yet.</p>`;

      agBox.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-black text-indigo-950">📑 Hospital Agreement (Admin & Associate Only)</span>
          <span class="text-[10px] font-bold text-indigo-700">Previous versions preserved automatically</span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <input id="opsAgNoteInput" type="text" placeholder="Agreement Title / Note (e.g. Signed MOU 2026)" class="flex-1 min-w-[160px] px-3 py-1.5 rounded-lg border border-indigo-300 bg-white text-xs" />
          <label class="cursor-pointer bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-extrabold px-3.5 py-1.5 rounded-lg shadow">
            📤 Upload Agreement (PDF/Image)
            <input type="file" accept="application/pdf,image/*" onchange="uploadAgreementFromOpsView(event)" class="hidden" />
          </label>
        </div>
        <div class="space-y-1.5">${agListHtml}</div>`;
      agBox.classList.remove("hidden");
    } else agBox.classList.add("hidden");
  }

  const assocPayBox = document.getElementById("opsViewAssocPaymentBox");
  if (assocPayBox) {
    if (isAssocAllowed || effRole === "ADMIN") {
      const pendingList = (paymentRequests || []).filter(p => p.status === "Pending");
      const pendingHtml = pendingList.length
        ? `<div class="text-[11px] font-bold text-amber-900 bg-white/80 px-2.5 py-1.5 rounded-lg border border-amber-300">⏳ Pending Approval: ${pendingList.map(p => `[${p.paymentType}] ₹${Number(p.amount).toLocaleString("en-IN")}${p.note ? " (" + escapeHtml(p.note) + ")" : ""}`).join(", ")}</div>`
        : "";
      assocPayBox.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-extrabold text-amber-950">💰 Add Cumulative Payment (${effRole === "ADMIN" ? "Auto-Approves Immediately" : "Admin Approval Required"})</span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <select id="opsAssocPayType" class="px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-xs font-extrabold text-slate-900 outline-none">
            <option value="CONSULTANCY">Consultancy Fee</option>
            <option value="OTHERS">Others (Info Only)</option>
          </select>
          <input id="opsAssocAddPayAmt" type="number" min="1" placeholder="Amount ₹" class="w-36 px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-xs font-bold outline-none" />
          <input id="opsAssocAddPayNote" type="text" placeholder="Date / Mode / Note (UPI, Cash, etc.)" class="flex-1 min-w-[160px] px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-xs outline-none" />
          <button type="button" onclick="submitAssociatePaymentFromOpsView()" class="bg-slate-900 hover:bg-slate-800 text-amber-300 text-xs font-extrabold px-4 py-1.5 rounded-lg shadow">+ Add Payment</button>
        </div>
        ${pendingHtml}`;
      assocPayBox.classList.remove("hidden");
    } else assocPayBox.classList.add("hidden");
  }

  const timerBox = document.getElementById("opsViewTimerBox");
  if (hospital.deadline) {
    document.getElementById("opsViewDeadlineText").innerText = "⏳ Target Deadline: " + formatDeadlineDisplay(hospital.deadline);
    timerBox.setAttribute("data-countdown", hospital.deadline);
    timerBox.classList.remove("hidden");
    updateAllCountdowns();
  } else {
    document.getElementById("opsViewDeadlineText").innerText = "No Deadline Set";
    timerBox.classList.add("hidden");
  }

  const driveBtn = document.getElementById("opsViewDriveBtn");
  if (hospital.driveUrl) { driveBtn.href = hospital.driveUrl; driveBtn.classList.remove("hidden"); }
  else driveBtn.classList.add("hidden");

  const metrics = hospital.stageMetrics || { latestPercent: 0, latestApproved: 0, latestTotal: ncs.length };
  document.getElementById("opsViewPercent").innerText = metrics.latestPercent + "%";
  document.getElementById("opsViewSummary").innerText = `${metrics.latestApproved} of ${metrics.latestTotal} Approved (${metrics.latestStage || ""})`;

  const canUploadOrUnable = Boolean(canUpload) || (Boolean(effectiveStaff) && ["FIELD", "OPERATOR", "ADMIN", "ASSOCIATE"].includes(effRole));
  const canVerify = Boolean(effectiveStaff) && (effRole === "OPERATOR" || effRole === "ADMIN");

  document.getElementById("opsAuthStatusBox").innerHTML = effectiveStaff
    ? `<div class="flex items-center gap-2 bg-emerald-50 border border-emerald-300 px-3 py-1.5 rounded-xl text-xs"><span class="font-bold text-emerald-800">✓ ${escapeHtml(effectiveStaff.fullName)} (${effRole})</span><button type="button" onclick="lockOpsControls()" class="text-red-600 font-bold underline ml-1">Lock</button></div>`
    : `<button type="button" onclick="openOpsAuthModal()" class="bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold px-4 py-2.5 rounded-xl shadow-sm transition">🔐 Team Login (Umbrella Staff)</button>`;

  const listContainer = document.getElementById("opsViewNcList");
  if (!ncs.length) {
    listContainer.innerHTML = `<div class="bg-white p-8 rounded-2xl border text-center text-sm text-slate-500">No items assigned to this hospital yet.</div>`;
    return;
  }

  listContainer.innerHTML = ncs.map(nc => {
    const safeJson = JSON.stringify(nc).replace(/'/g, "&#39;");
    const allowUploadHere = canUploadOrUnable && nc.status !== "Approved";
    const bgJob = getQueuedJobForNc(nc.ncId);
    const bgBadge = bgJob
      ? (bgJob.status === "failed"
          ? `<span class="text-[11px] font-extrabold bg-red-600 text-white px-2.5 py-0.5 rounded-full">⚠️ Upload Failed (Retry below)</span>`
          : `<span class="text-[11px] font-extrabold bg-amber-500 text-slate-950 px-2.5 py-0.5 rounded-full animate-pulse">⏳ Uploading in background...</span>`)
      : "";
    const histLinks = (nc.proofHistory && nc.proofHistory.length)
      ? nc.proofHistory.map((item, i) => `<a href="${item.url}" target="_blank" class="text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 px-2.5 py-1.5 rounded-xl">📑 PDF ${i + 1}</a>`).join("")
      : (nc.proofUrl ? `<a href="${nc.proofUrl}" target="_blank" class="text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 px-3 py-2 rounded-xl">📑 View PDF</a>` : `<span class="text-xs text-slate-400">Pending Upload</span>`);

    return `
      <div class="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-sm flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-mono text-xs font-extrabold bg-slate-900 text-white px-2.5 py-0.5 rounded">Sr. ${nc.srNo || nc.ncId}</span>
            <span class="text-xs font-bold text-slate-500">${nc.ncId}</span>
            <span class="text-[11px] font-bold bg-amber-100 text-amber-900 px-2.5 py-0.5 rounded-full">${escapeHtml(nc.stage)}</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            ${bgBadge}
            <span class="text-[11px] font-bold px-2.5 py-0.5 rounded-full ${
              nc.status === "Approved" ? "bg-emerald-100 text-emerald-800" :
              nc.status === "Submitted" ? "bg-blue-100 text-blue-800" :
              nc.status === "Unable to Provide" ? "bg-purple-100 text-purple-800" :
              nc.status === "Rejected" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"
            }">${nc.status}</span>
          </div>
        </div>
        <div class="space-y-2 w-full">
          <div>${formatNcRichText(nc.correctiveAction)}</div>
          ${nc.adminNote ? `<p class="text-xs text-blue-700 bg-blue-50 px-2.5 py-1.5 rounded-lg"><strong>Guidance Note:</strong> ${escapeHtml(nc.adminNote)}</p>` : ""}
          ${nc.hospitalResponse ? `<p class="text-xs text-emerald-900 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg"><strong>📝 Response / Log:</strong> ${escapeHtml(nc.hospitalResponse)}</p>` : ""}
          ${nc.remark ? `<p class="text-xs text-red-700 bg-red-50 px-2.5 py-1.5 rounded-lg"><strong>Verification Remark:</strong> ${escapeHtml(nc.remark)}</p>` : ""}
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
          <div class="flex flex-wrap items-center gap-1.5">${histLinks}</div>
          <div class="flex flex-wrap items-center gap-2">
            ${allowUploadHere ? `
              <button type="button" onclick='openUnableModal(${safeJson}, "OPS_VIEW")' class="text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 px-3 py-2 rounded-xl">Unable to Provide</button>
              <button type="button" onclick='openEvidenceModal(${safeJson}, "OPS_VIEW")' class="text-xs font-bold bg-red-600 hover:bg-red-700 text-white px-3.5 py-2 rounded-xl shadow">📸 Upload / Remark</button>
            ` : ""}
            ${canVerify && (nc.status === "Submitted" || nc.status === "Unable to Provide") ? `
              <button type="button" onclick="verifyNCFromOpsView('${nc.userId}', '${nc.ncId}', 'Approved')" class="text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-2 rounded-xl">✓ Approve</button>
              <button type="button" onclick="verifyNCFromOpsView('${nc.userId}', '${nc.ncId}', 'Rejected')" class="text-xs font-bold bg-red-600 hover:bg-red-700 text-white px-3 py-2 rounded-xl">✕ Reject</button>
            ` : ""}
          </div>
        </div>
      </div>`;
  }).join("");
}

async function uploadAgreementFromOpsView(e) {
  const file = e.target.files && e.target.files[0];
  if (!file || !opsPublicViewData.hospital) return;
  const staff = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password } : null);
  const note = (document.getElementById("opsAgNoteInput")?.value || "").trim() || file.name;
  const ext = (file.name.split(".").pop() || "pdf").toLowerCase();
  const b64 = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
  e.target.value = "";
  const res = await callApi({
    action: "uploadHospitalAgreement",
    hospId: opsPublicViewData.hospital.userId,
    hospitalName: opsPublicViewData.hospital.hospitalName,
    userId: staff ? staff.loginId : session.userId,
    password: staff ? staff.password : session.password,
    mpUid: session.mpUid,
    mpMob: session.mpMob,
    note, fileExt: ext, fileBase64: b64
  }, "Uploading Hospital Agreement...");
  if (res && res.status === "ok") { alert("✓ Hospital Agreement uploaded safely!"); await loadDirectHospitalOpsView(opsPublicViewData.hospital.userId); }
  else if (res && res.message) alert(res.message);
}

async function submitAssociatePaymentFromOpsView() {
  const staff = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password } : null);
  if (!staff && !session.mpUid && !session.mpMob) return openOpsAuthModal();
  const paymentType = document.getElementById("opsAssocPayType")?.value || "CONSULTANCY";
  const amt = Number(document.getElementById("opsAssocAddPayAmt").value) || 0;
  const note = (document.getElementById("opsAssocAddPayNote").value || "").trim();
  if (amt <= 0) return alert("Please enter a valid payment amount greater than ₹0.");
  const res = await callApi({
    action: "submitPaymentRequest",
    userId: staff ? staff.loginId : session.userId,
    password: staff ? staff.password : session.password,
    mpUid: session.mpUid,
    mpMob: session.mpMob,
    hospId: opsPublicViewData.hospital.userId,
    hospitalName: opsPublicViewData.hospital.hospitalName,
    paymentType, amount: amt, note
  }, "Saving Payment Entry...");
  if (res && res.status === "ok") { alert("✓ " + (res.message || "Payment recorded!")); await loadDirectHospitalOpsView(opsPublicViewData.hospital.userId); }
  else if (res && res.message) alert(res.message);
}

function openOpsAuthModal() {
  document.getElementById("opsModalMobile").value = "";
  document.getElementById("opsModalPass").value = "";
  document.getElementById("opsAuthModal").classList.remove("hidden");
}

async function submitOpsModalLogin() {
  const loginId = document.getElementById("opsModalMobile").value.trim();
  const pass = document.getElementById("opsModalPass").value.trim();
  if (!loginId || !pass) return alert("Please enter Mobile Number and Password.");
  const res = await callApi({ action: "opsAuth", loginId, password: pass }, "Verifying Credentials...");
  if (!res || res.status !== "ok") return alert((res && res.message) || "Invalid Credentials.");

  const candidate = { loginId, password: pass, fullName: res.user.fullName, role: normKey(res.user.role), sheetColumn: res.user.sheetColumn || "" };
  if (candidate.role === "ASSOCIATE" && opsPublicViewData.hospital && !isAssociateAllowedForHospital(opsPublicViewData.hospital, candidate)) {
    document.getElementById("opsAuthModal").classList.add("hidden");
    showAccessDeniedScreen(`Access Denied: ${opsPublicViewData.hospital.hospitalName} (${opsPublicViewData.hospital.userId}) is not assigned to Associate ${candidate.fullName}.`);
    return;
  }
  opsUnlockedUser = candidate;
  localStorage.setItem(OPS_AUTH_KEY, JSON.stringify(opsUnlockedUser));
  document.getElementById("opsAuthModal").classList.add("hidden");
  if (opsPublicViewData.hospital && opsPublicViewData.hospital.userId) await loadDirectHospitalOpsView(opsPublicViewData.hospital.userId);
  else renderDirectHospitalOpsView();
}

function lockOpsControls() {
  opsUnlockedUser = null;
  localStorage.removeItem(OPS_AUTH_KEY);
  if (opsPublicViewData.hospital && opsPublicViewData.hospital.userId) loadDirectHospitalOpsView(opsPublicViewData.hospital.userId);
  else renderDirectHospitalOpsView();
}

async function verifyNCFromOpsView(userId, ncId, decision) {
  const staff = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password } : null);
  if (!staff && !session.mpUid && !session.mpMob) return openOpsAuthModal();
  let remark = "";
  if (decision === "Rejected") { remark = prompt("Enter reason for rejection:"); if (remark === null) return; }
  const res = await callApi({
    action: "verifyNC",
    adminUser: staff ? staff.loginId : session.userId,
    adminPass: staff ? staff.password : session.password,
    mpUid: session.mpUid,
    mpMob: session.mpMob,
    userId, ncId, decision, remark, returnSingleHosp: true
  }, `Updating to ${decision}...`);
  if (res && res.status === "ok") { opsPublicViewData.hospital = res.hospital; opsPublicViewData.ncs = res.ncs || []; renderDirectHospitalOpsView(); }
  else if (res && res.message) alert(res.message);
}

function downloadOpsHospitalCsv() {
  const { hospital, ncs } = opsPublicViewData;
  if (!hospital || !ncs.length) return alert("No items available.");
  const headers = ["Doc_ID", "Stage", "Sr_No", "Hospital_Name", "Status", "Requirement", "Guidance_Note", "Upload_Remark", "Hospital_Response", "Submitted_At", "PDF_Link", "Remark"];
  const esc = v => `"${String(v || "").replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;
  const rows = [headers.join(",")].concat(ncs.map(n => [esc(n.ncId), esc(n.stage), esc(n.srNo), esc(n.hospitalName), esc(n.status), esc(n.correctiveAction), esc(n.adminNote), esc(n.uploadRemark), esc(n.hospitalResponse), esc(n.submittedAt), esc(n.proofUrl), esc(n.remark)].join(",")));
  const blob = new Blob(["\uFEFF" + rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${hospital.hospitalName.replace(/[^A-Za-z0-9]/g, "_")}_UDCP_Report.csv`;
  a.click();
}

/* ================= LOGIN & ROLE ROUTING ================= */

async function handleLoginSubmit(e) {
  if (e && e.preventDefault) e.preventDefault();
  const uid = document.getElementById("loginUserId").value.trim().toUpperCase();
  const pass = document.getElementById("loginPassword").value.trim();
  if (!uid || !pass) return alert("Please enter both User ID / Mobile and Password.");
  await performLogin(uid, pass, false);
}

function scopeDataForAssociate(rawData, assocProfile) {
  const allHosp = (rawData && rawData.hospitals) || [];
  const allNcs = (rawData && rawData.ncs) || [];
  const myHospitals = allHosp.filter(h => isAssociateAllowedForHospital(h, assocProfile));
  const myHospIds = new Set(myHospitals.map(h => normKey(h.userId)).filter(Boolean));
  const myHospNames = new Set(myHospitals.map(h => normKey(h.hospitalName)).filter(Boolean));
  return { ...rawData, hospitals: myHospitals, ncs: allNcs.filter(n => myHospIds.has(normKey(n.userId)) || myHospNames.has(normKey(n.hospitalName))) };
}

async function performLogin(uid, pass, silent, isImpersonate = false) {
  const errBox = document.getElementById("loginError");
  errBox.classList.add("hidden");
  const res = await callApi({ action: "login", userId: uid, password: pass }, isImpersonate ? "Opening Hospital Portal..." : "Signing in to UDCP...");
  if (!res) return;
  if (res.status !== "ok") {
    if (!isImpersonate) localStorage.removeItem(STORAGE_KEY);
    if (!silent) { errBox.innerText = res.message || "Invalid Login"; errBox.classList.remove("hidden"); }
    return;
  }
  applyAuthenticatedResponse(res, uid, pass, isImpersonate, false);
}

function applyAuthenticatedResponse(res, uid, pass, isImpersonate, viaMasterPortal) {
  const subRoleUpper = normStr(res.user ? res.user.role : "");
  const resolvedRole = (res.role === "associate" || subRoleUpper === "ASSOCIATE") ? "associate" : res.role;

  session.role = resolvedRole;
  session.subRole = subRoleUpper;
  session.sheetColumn = res.user ? (res.user.sheetColumn || "") : "";
  session.fullName = res.user ? res.user.fullName : "";
  session.userId = uid;
  session.password = pass;
  session.isAdminImpersonating = isImpersonate;

  if (!isImpersonate) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      userId: uid, password: pass, mpUid: session.mpUid, mpMob: session.mpMob,
      role: session.role, subRole: session.subRole, sheetColumn: session.sheetColumn, fullName: session.fullName
    }));
  }

  document.getElementById("loginSection").classList.add("hidden");
  document.getElementById("accessDeniedSection").classList.add("hidden");
  document.getElementById("navUserBox").classList.remove("hidden");

  const analyticsTabBtn = document.getElementById("mainTabAnalytics");

  if (resolvedRole === "admin" || resolvedRole === "ops_team" || resolvedRole === "associate") {
    if (resolvedRole === "admin") {
      session.adminCredentials = { userId: uid, password: pass };
      document.getElementById("navRoleBadge").innerText = viaMasterPortal ? "SUPER ADMIN (SSO)" : "SUPER ADMIN";
      document.getElementById("adminHeaderTitle").innerText = "UDCP — Super Admin Control Center";
      document.getElementById("adminHeaderSub").innerHTML = "Stage-wise Compliance, Cumulative Payments, Per-Hospital Partnership & <strong>Business Analytics</strong>";
      document.getElementById("superAdminAssignBox").classList.remove("hidden");
      if (analyticsTabBtn) { analyticsTabBtn.innerText = "4. 📊 Business Analytics, ROI & Partnership"; analyticsTabBtn.classList.remove("hidden"); }
      session.adminData = res.data;
    } else if (resolvedRole === "associate") {
      session.adminCredentials = { userId: uid, password: pass };
      document.getElementById("navRoleBadge").innerText = `${session.fullName} (ASSOCIATE)`;
      document.getElementById("adminHeaderTitle").innerText = `UDCP — Associate Desk (${session.fullName})`;
      document.getElementById("adminHeaderSub").innerText = "Your assigned hospitals, Agreements, Cumulative Payments & My Business Analytics";
      document.getElementById("superAdminAssignBox").classList.add("hidden");
      if (analyticsTabBtn) { analyticsTabBtn.innerText = "4. 📊 My Analytics & Partnership"; analyticsTabBtn.classList.remove("hidden"); }
      session.adminData = scopeDataForAssociate(res.data, { sheetColumn: session.sheetColumn, fullName: session.fullName, userId: uid });
    } else {
      document.getElementById("navRoleBadge").innerText = `${session.fullName} (${session.subRole})`;
      document.getElementById("adminHeaderTitle").innerText = `UDCP — Umbrella Ops Desk (${session.subRole})`;
      document.getElementById("adminHeaderSub").innerText = "Document upload/verification & Personal Expense Ledger (Fees hidden)";
      document.getElementById("superAdminAssignBox").classList.add("hidden");
      if (analyticsTabBtn) analyticsTabBtn.classList.add("hidden");
      session.adminData = res.data;
    }
    document.getElementById("backToAdminBtn").classList.add("hidden");
    document.getElementById("hospitalSection").classList.add("hidden");
    document.getElementById("adminSection").classList.remove("hidden");
    renderAdminDashboard();
  } else {
    document.getElementById("navRoleBadge").innerText = uid;
    document.getElementById("backToAdminBtn").classList.toggle("hidden", !isImpersonate);
    session.hospital = res.hospital;
    session.ncs = res.ncs || [];
    hospStageFilter = "ALL";
    document.getElementById("adminSection").classList.add("hidden");
    document.getElementById("hospitalSection").classList.remove("hidden");
    renderHospitalDashboard();
  }
}

async function openHospitalPortalAsAdmin(hospUserId) {
  const hosp = session.adminData.hospitals.find(h => h.userId === hospUserId);
  if (!hosp) return alert("Hospital not found.");
  if (session.role === "associate" || session.role === "ops_team") {
    if (session.role === "associate" && !isAssociateAllowedForHospital(hosp, { sheetColumn: session.sheetColumn, fullName: session.fullName, userId: session.userId })) {
      return alert("Access Denied: You can only open your own assigned hospitals.");
    }
    const mpSuffix = (session.mpUid || session.mpMob) ? `&mp_uid=${encodeURIComponent(session.mpUid)}&mp_mob=${encodeURIComponent(session.mpMob)}` : "";
    window.location.href = `${window.location.href.split("?")[0]}?hosp=${encodeURIComponent(hosp.userId)}${mpSuffix}`;
    return;
  }
  if (!hosp.password) return alert("Hospital login credentials not generated yet.");
  if (!session.adminCredentials) session.adminCredentials = { userId: session.userId, password: session.password };
  await performLogin(hosp.userId, hosp.password, false, true);
}

async function returnToAdminDesk() {
  if (session.mpUid || session.mpMob) { await performMasterHandshake(session.mpUid, session.mpMob); return; }
  if (!session.adminCredentials) return;
  await performLogin(session.adminCredentials.userId, session.adminCredentials.password, true, false);
}

function logout() {
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(OPS_AUTH_KEY);
  window.location.href = window.location.href.split("?")[0];
}

function getRequiredMilestoneForStageOrder(ord) {
  if (ord === 1 || ord === 2) return { index: 0, pct: 25, label: "1st Installment (25% — Kickoff)" };
  if (ord === 3) return { index: 1, pct: 50, label: "2nd Installment (50% — DA NC Close)" };
  if (ord === 4) return { index: 2, pct: 75, label: "3rd Installment (75% — OA NC)" };
  if (ord === 5) return { index: 3, pct: 100, label: "4th Installment (100% — Final Clearance)" };
  return null;
}

/* ================= HOSPITAL DASHBOARD (PERCENTAGE ONLY + ADMIN QUICK APPROVE) ================= */

function renderHospitalDashboard() {
  const h = session.hospital;
  document.getElementById("hospIdLabel").innerText = h.userId;
  document.getElementById("hospNameTitle").innerText = h.hospitalName;
  document.getElementById("hospCityLabel").innerText = h.city || "";
  document.getElementById("hospStageBadge").innerText = h.currentStage || "1. Kickoff Docs";

  const banner = document.getElementById("hospDeadlineBanner");
  const timerBox = document.getElementById("hospLiveTimerBox");
  if (h.deadline && !isHospitalClosedStatus(h)) {
    const check = computeCountdownText(h.deadline);
    banner.classList.remove("hidden");
    banner.className = check.expired
      ? "rounded-2xl border-2 border-red-400 bg-red-50 text-red-900 p-4 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3"
      : "rounded-2xl border-2 border-amber-400 bg-amber-50 text-amber-950 p-4 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3";
    document.getElementById("hospDeadlineDateText").innerText = "Target Date & Time: " + formatDeadlineDisplay(h.deadline);
    timerBox.setAttribute("data-countdown", h.deadline);
    updateAllCountdowns();
  } else {
    banner.classList.add("hidden");
    timerBox.removeAttribute("data-countdown");
  }

  // STRICT HOSPITAL PRIVACY: hideCurrency = true (No ₹ amounts, only Work + Payment % progress bar!)
  document.getElementById("hospDualMeterBox").innerHTML = renderCompactDualMeterHtml(h, { showPay: true, hideCurrency: true, compactCard: false });

  const payBar = document.getElementById("hospPaymentBar");
  const warnBanner = document.getElementById("hospPaymentWarningBanner");
  const payStats = computeHospitalPaymentStats(h);
  const workInfo = getWorkStepInfo(h);

  const stageDropdown = document.getElementById("hospStageDropdown");
  if (stageDropdown) stageDropdown.value = hospStageFilter;

  const stages = ["1. Kickoff Docs", "2. Desktop NC", "3. Audit Prep", "4. Onsite NC", "5. Final Clearance", "Certified", "Dropped project"];
  const allTotal = session.ncs.length;
  const allSubmitted = session.ncs.filter(n => n.status === "Submitted").length;
  const allApproved = session.ncs.filter(n => n.status === "Approved").length;
  const allPending = session.ncs.filter(n => n.status === "Pending" || n.status === "Rejected").length;
  const allPct = allTotal ? Math.round((allApproved / allTotal) * 100) : 0;

  let cardsHtml = `
    <div onclick="hospStageFilter='ALL'; renderHospitalDashboard();" class="cursor-pointer rounded-xl border-2 p-3 transition ${hospStageFilter === "ALL" ? "border-red-600 bg-red-50/40 shadow-sm" : "border-slate-200 bg-slate-50/60"}">
      <div class="flex items-center justify-between"><span class="text-xs font-black text-slate-900">All Stages Combined</span><span class="text-xs font-black text-emerald-700">${allPct}% Approved</span></div>
      <div class="w-full bg-slate-200 h-1.5 rounded-full overflow-hidden my-1.5"><div class="bg-emerald-500 h-full" style="width:${allPct}%"></div></div>
      <div class="flex flex-wrap gap-2 text-[10px] font-bold text-slate-600"><span>Total: ${allTotal}</span><span class="text-emerald-700">✓ Appr: ${allApproved}</span><span class="text-blue-700">📤 Subm: ${allSubmitted}</span><span class="text-amber-700">⏳ Pend: ${allPending}</span></div>
    </div>`;

  stages.forEach(st => {
    const list = session.ncs.filter(n => n.stage === st);
    if (!list.length) return;
    const tot = list.length;
    const appr = list.filter(n => n.status === "Approved").length;
    const subm = list.filter(n => n.status === "Submitted").length;
    const pend = list.filter(n => n.status === "Pending" || n.status === "Rejected").length;
    const stPct = tot ? Math.round((appr / tot) * 100) : 0;
    cardsHtml += `
      <div onclick="hospStageFilter='${st}'; renderHospitalDashboard();" class="cursor-pointer rounded-xl border-2 p-3 transition ${hospStageFilter === st ? "border-red-600 bg-red-50/40 shadow-sm" : "border-slate-200 bg-white"}">
        <div class="flex items-center justify-between"><span class="text-xs font-extrabold text-slate-900">${st}</span><span class="text-xs font-black text-emerald-700">${stPct}%</span></div>
        <div class="w-full bg-slate-200 h-1.5 rounded-full overflow-hidden my-1.5"><div class="bg-emerald-500 h-full" style="width:${stPct}%"></div></div>
        <div class="flex flex-wrap gap-2 text-[10px] font-bold text-slate-600"><span>Total: ${tot}</span><span class="text-emerald-700">✓ Appr: ${appr}</span><span class="text-blue-700">📤 Subm: ${subm}</span><span class="text-amber-700">⏳ Pend: ${pend}</span></div>
      </div>`;
  });
  document.getElementById("hospStageSummaryCards").innerHTML = cardsHtml;

  const visibleList = hospStageFilter === "ALL" ? session.ncs : session.ncs.filter(n => n.stage === hospStageFilter);
  const total = visibleList.length;
  const approvedCnt = visibleList.filter(n => n.status === "Approved").length;
  const submittedCnt = visibleList.filter(n => n.status === "Submitted").length;
  const pct = total ? Math.round((approvedCnt / total) * 100) : 0;

  document.getElementById("hospPercentText").innerText = pct + "%";
  document.getElementById("hospCountSummary").innerText = `${approvedCnt} Approved • ${submittedCnt} Under Review • ${total} Total`;
  document.getElementById("hospProgressBar").style.width = pct + "%";

  // Warning banner with PERCENTAGE ONLY (No ₹ currency amounts!)
  let anyUnpaidWarning = "";
  if (payStats.hasSetup && !workInfo.isDropped && workInfo.workPct > payStats.payPct) {
    anyUnpaidWarning = `⚠️ Payment Milestone Due: Work has reached ${workInfo.label} (${workInfo.workPct}%), while payment progress is ${payStats.payPct}%. Please clear the pending milestone with Umbrella Healthcare Consultancy.`;
  }
  if (payBar && warnBanner) {
    payBar.classList.toggle("hidden", !anyUnpaidWarning);
    warnBanner.innerText = anyUnpaidWarning;
    warnBanner.classList.toggle("hidden", !anyUnpaidWarning);
  }

  const container = document.getElementById("hospNcList");
  if (!total) {
    container.innerHTML = `<div class="bg-white p-8 rounded-2xl border text-center text-sm text-slate-500">No requirements assigned in this stage yet.</div>`;
    return;
  }

  const badgeMap = { "Pending": "bg-amber-100 text-amber-800", "Submitted": "bg-blue-100 text-blue-800", "Approved": "bg-emerald-100 text-emerald-800", "Rejected": "bg-red-100 text-red-800", "Unable to Provide": "bg-purple-100 text-purple-800" };

  container.innerHTML = visibleList.map(nc => {
    const reqM = getRequiredMilestoneForStageOrder(nc.stageOrder);
    const isStagePaymentDue = payStats.hasSetup && reqM && payStats.payPct < reqM.pct;
    const isStrictLocked = isStagePaymentDue && (h.paymentLockMode === "STRICT");
    const canRespond = nc.status !== "Approved" && !isStrictLocked;
    const safeJson = JSON.stringify(nc).replace(/'/g, "&#39;");
    const histLinks = (nc.proofHistory && nc.proofHistory.length)
      ? nc.proofHistory.map((item, i) => `<a href="${item.url}" target="_blank" class="text-xs font-bold text-blue-600 underline mr-2">📑 PDF ${i + 1}</a>`).join("")
      : (nc.proofUrl ? `<a href="${nc.proofUrl}" target="_blank" class="text-xs font-bold text-blue-600 underline">📑 View Submitted PDF</a>` : `<span class="text-xs text-slate-400">Awaiting response</span>`);

    const adminQuickVerifyBtns = (session.isAdminImpersonating && (nc.status === "Submitted" || nc.status === "Unable to Provide")) ? `
      <button type="button" onclick="verifyNCFromHospitalImpersonation('${nc.userId}', '${nc.ncId}', 'Approved')" class="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3.5 py-2 rounded-xl shadow">✓ Approve</button>
      <button type="button" onclick="verifyNCFromHospitalImpersonation('${nc.userId}', '${nc.ncId}', 'Rejected')" class="bg-red-600 hover:bg-red-700 text-white text-xs font-bold px-3.5 py-2 rounded-xl shadow">✕ Reject</button>
    ` : "";

    return `
      <div class="bg-white rounded-2xl border ${nc.status === "Rejected" ? "border-red-300" : "border-slate-200"} p-5 shadow-sm space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-mono text-xs font-extrabold bg-slate-900 text-white px-2.5 py-1 rounded-lg">Sr. ${nc.srNo || nc.ncId}</span>
            <span class="text-xs font-bold text-slate-500">${nc.ncId}</span>
            <span class="text-[11px] font-bold bg-amber-100 text-amber-900 px-2.5 py-0.5 rounded-full">${escapeHtml(nc.stage)}</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            ${(() => {
              const bgJ = getQueuedJobForNc(nc.ncId);
              if (!bgJ) return "";
              return bgJ.status === "failed"
                ? `<span class="text-[11px] font-extrabold bg-red-600 text-white px-2.5 py-0.5 rounded-full">⚠️ Upload Failed</span>`
                : `<span class="text-[11px] font-extrabold bg-amber-500 text-slate-950 px-2.5 py-0.5 rounded-full animate-pulse">⏳ Uploading...</span>`;
            })()}
            <span class="text-xs font-bold px-3 py-1 rounded-full ${badgeMap[nc.status] || "bg-slate-100"}">${nc.status}</span>
          </div>
        </div>
        <div>
          ${formatNcRichText(nc.correctiveAction)}
          ${nc.adminNote ? `<div class="mt-3 bg-blue-50 border-l-4 border-blue-500 p-2.5 rounded-r-lg text-xs text-blue-900"><strong>Guidance Note:</strong> ${escapeHtml(nc.adminNote)}</div>` : ""}
        </div>
        ${nc.remark ? `<div class="bg-red-50 border border-red-200 text-red-700 text-xs font-semibold p-2.5 rounded-lg">⚠ Admin Remark: ${escapeHtml(nc.remark)}</div>` : ""}
        ${nc.hospitalResponse ? `<div class="bg-slate-50 border border-slate-200 text-slate-800 text-xs font-semibold p-2.5 rounded-lg">📝 Response / Submission History: ${escapeHtml(nc.hospitalResponse)}</div>` : ""}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
          <div>${histLinks}</div>
          <div class="flex flex-wrap items-center gap-2">
            ${adminQuickVerifyBtns}
            ${isStrictLocked
              ? `<span class="text-xs font-bold bg-red-100 text-red-800 px-3 py-2 rounded-xl border border-red-200">🔒 Locked — Clear ${reqM.label}</span>`
              : (canRespond ? `
                <button type="button" onclick='openUnableModal(${safeJson}, "HOSPITAL")' class="bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold px-3 py-2 rounded-xl border border-slate-300">Unable to Provide</button>
                <button type="button" onclick='openEvidenceModal(${safeJson}, "HOSPITAL")' class="bg-red-600 hover:bg-red-700 text-white text-xs font-bold px-4 py-2 rounded-xl shadow">📸 Upload / Write Remark</button>
              ` : "")}
          </div>
        </div>
      </div>`;
  }).join("");
}

async function verifyNCFromHospitalImpersonation(userId, ncId, decision) {
  if (!session.isAdminImpersonating) return;
  let remark = "";
  if (decision === "Rejected") { remark = prompt("Enter reason for rejection:"); if (remark === null) return; }
  const creds = session.adminCredentials || { userId: session.userId, password: session.password };
  const res = await callApi({
    action: "verifyNC",
    adminUser: creds.userId,
    adminPass: creds.password,
    mpUid: session.mpUid,
    mpMob: session.mpMob,
    userId, ncId, decision, remark, returnSingleHosp: true
  }, `Updating to ${decision}...`);
  if (res && res.status === "ok") {
    session.ncs = res.ncs || session.ncs;
    renderHospitalDashboard();
  } else if (res && res.message) alert(res.message);
}

/* ================= EVIDENCE UPLOAD MODAL ================= */

function openEvidenceModal(nc, ctx = "HOSPITAL") {
  activeNc = nc;
  activeUploadContext = ctx;
  evidenceQueue = [];
  const remarkEl = document.getElementById("uploadShortRemarkInput");
  if (remarkEl) remarkEl.value = "";
  renderQueueUI();
  document.getElementById("modalNcTag").innerText = `${nc.stage} • Sr. ${nc.srNo || nc.ncId}`;
  document.getElementById("evidenceModal").classList.remove("hidden");
  detectGPS();
  setCaptureMode("camera");
}

function closeEvidenceModal() {
  stopCamera();
  document.getElementById("evidenceModal").classList.add("hidden");
}

function detectGPS() {
  const badge = document.getElementById("gpsLiveBadge");
  badge.innerText = "📍 Detecting GPS...";
  if (!navigator.geolocation) { currentCoords = "GPS Unavailable"; badge.innerText = "📍 GPS Unavailable"; return; }
  navigator.geolocation.getCurrentPosition(
    pos => { currentCoords = `${pos.coords.latitude.toFixed(5)}° N, ${pos.coords.longitude.toFixed(5)}° E`; badge.innerText = "📍 " + currentCoords; },
    () => { currentCoords = "Location Verified"; badge.innerText = "📍 Location Verified"; },
    { enableHighAccuracy: true, timeout: 6000 }
  );
}

async function setCaptureMode(mode) {
  const isCam = mode === "camera";
  document.getElementById("modeCamBtn").className = isCam ? "py-2 rounded-lg bg-white text-slate-900 shadow-sm" : "py-2 rounded-lg text-slate-600";
  document.getElementById("modeFileBtn").className = !isCam ? "py-2 rounded-lg bg-white text-slate-900 shadow-sm" : "py-2 rounded-lg text-slate-600";
  document.getElementById("cameraViewBox").classList.toggle("hidden", !isCam);
  document.getElementById("fileUploadBox").classList.toggle("hidden", isCam);
  if (isCam) await startCamera(); else stopCamera();
}

async function startCamera() {
  stopCamera();
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
    const v = document.getElementById("cameraVideo");
    v.srcObject = cameraStream;
    v.style.transform = facingMode === "user" ? "scaleX(-1)" : "none";
  } catch (e) { setCaptureMode("file"); }
}

function stopCamera() {
  if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
}

async function flipCamera() { facingMode = facingMode === "environment" ? "user" : "environment"; await startCamera(); }

function getActiveHospitalNameForStamp() {
  if (activeUploadContext === "OPS_VIEW" && opsPublicViewData.hospital) return opsPublicViewData.hospital.hospitalName;
  if (session.hospital) return session.hospital.hospitalName;
  return activeNc.hospitalName || "UDCP Hospital";
}

function processImageToStampedJpeg(imgObj, isScan, addStamp) {
  const canvas = document.getElementById("workCanvas");
  const scale = Math.min(1, 900 / imgObj.width);
  const w = Math.round(imgObj.width * scale);
  const h = Math.round(imgObj.height * scale);
  const barH = addStamp ? Math.max(52, Math.round(h * 0.08)) : 0;
  canvas.width = w; canvas.height = h + barH;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(imgObj, 0, 0, w, h);
  if (isScan) {
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      let val = (gray - 128) * 1.65 + 145;
      d[i] = d[i + 1] = d[i + 2] = val > 215 ? 255 : (val < 55 ? 15 : val);
    }
    ctx.putImageData(imgData, 0, 0);
  }
  if (addStamp) {
    ctx.fillStyle = "#7f1d1d"; ctx.fillRect(0, h, w, barH);
    const nowStr = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
    const fontSize = Math.max(13, Math.round(barH * 0.28));
    ctx.fillStyle = "#ffffff"; ctx.font = `bold ${fontSize}px Inter, sans-serif`;
    ctx.fillText(`${getActiveHospitalNameForStamp()} | Sr. ${activeNc.srNo || activeNc.ncId}`, 14, h + fontSize + 6);
    ctx.fillStyle = "#fde68a"; ctx.font = `${Math.round(fontSize * 0.9)}px monospace`;
    ctx.fillText(`${nowStr} • GPS: ${currentCoords}`, 14, h + barH - 10);
  }
  return canvas.toDataURL("image/jpeg", 0.62);
}

function captureAndQueuePhoto() {
  if (evidenceQueue.length >= 15) return alert("Maximum 15 items per PDF batch.");
  const v = document.getElementById("cameraVideo");
  if (!v.videoWidth) return;
  const tc = document.createElement("canvas");
  tc.width = v.videoWidth; tc.height = v.videoHeight;
  const tCtx = tc.getContext("2d");
  if (facingMode === "user") { tCtx.translate(tc.width, 0); tCtx.scale(-1, 1); }
  tCtx.drawImage(v, 0, 0);
  const isScan = document.getElementById("camDocScanToggle").checked;
  const addStamp = document.getElementById("camGpsStampToggle").checked;
  const img = new Image();
  img.onload = () => { evidenceQueue.push({ type: "image", label: `Photo #${evidenceQueue.length + 1}`, dataUrl: processImageToStampedJpeg(img, isScan, addStamp) }); renderQueueUI(); };
  img.src = tc.toDataURL("image/jpeg", 0.9);
}

async function handleQueueFilesSelect(e) {
  const files = Array.from(e.target.files || []);
  const isScan = document.getElementById("fileDocScanToggle").checked;
  const addStamp = document.getElementById("fileGpsStampToggle").checked;
  for (const file of files) {
    if (evidenceQueue.length >= 15) break;
    if (file.type === "application/pdf") evidenceQueue.push({ type: "pdf", label: `PDF: ${file.name}`, arrayBuffer: await file.arrayBuffer() });
    else if (file.type.startsWith("image/")) {
      const dataUrl = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
      const im = await new Promise(res => { const i = new Image(); i.onload = () => res(i); i.src = dataUrl; });
      evidenceQueue.push({ type: "image", label: `Image: ${file.name}`, dataUrl: processImageToStampedJpeg(im, isScan, addStamp) });
    }
  }
  e.target.value = "";
  renderQueueUI();
}

function removeQueueItem(idx) { evidenceQueue.splice(idx, 1); renderQueueUI(); }

function renderQueueUI() {
  document.getElementById("queueCount").innerText = evidenceQueue.length;
  document.getElementById("submitMergedBtn").disabled = evidenceQueue.length === 0;
  const remarkVal = (document.getElementById("uploadShortRemarkInput")?.value || "").trim();
  const textOnlyBtn = document.getElementById("submitTextOnlyBtn");
  if (textOnlyBtn) textOnlyBtn.disabled = remarkVal.length === 0;
  document.getElementById("evidenceQueueList").innerHTML = evidenceQueue.length
    ? evidenceQueue.map((item, idx) => `<div class="flex items-center justify-between bg-white px-3 py-2 rounded-lg border border-slate-200"><span class="truncate font-semibold text-slate-700">${item.type === "pdf" ? "📑" : "🖼️"} ${escapeHtml(item.label)}</span><button type="button" onclick="removeQueueItem(${idx})" class="text-red-600 font-bold px-2">✕</button></div>`).join("")
    : `<p class="text-slate-400 text-center py-2">No photos or PDFs attached yet (you can also submit a written remark below).</p>`;
}

async function submitRemarkOnlyWithoutFile() {
  const remarkText = (document.getElementById("uploadShortRemarkInput")?.value || "").trim();
  if (!remarkText) return alert("Please enter a written response or remark.");
  const isOpsCtx = activeUploadContext === "OPS_VIEW";
  const staff = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password } : null);
  const targetHospId = isOpsCtx && opsPublicViewData.hospital ? opsPublicViewData.hospital.userId : session.userId;
  const res = await callApi({
    action: "submitTextOnly", allowPublicUpload: isOpsCtx, hospId: targetHospId,
    userId: isOpsCtx && staff ? staff.loginId : session.userId,
    password: isOpsCtx && staff ? staff.password : session.password,
    mpUid: session.mpUid, mpMob: session.mpMob, ncId: activeNc.ncId, remarkText
  }, "Submitting Written Response...");
  if (res && res.status === "ok") {
    closeEvidenceModal();
    if (isOpsCtx) await loadDirectHospitalOpsView(targetHospId);
    else { session.ncs = Array.isArray(res.ncs) ? res.ncs : (session.ncs || []); renderHospitalDashboard(); }
  } else if (res && res.message) alert(res.message);
}

async function mergeAndUploadFinalPDF() {
  if (!evidenceQueue.length) return;
  document.getElementById("loaderText").innerText = "Preparing PDF (Fast Queue)...";
  document.getElementById("globalLoader").classList.remove("hidden");
  try {
    const { PDFDocument } = PDFLib;
    const mergedPdf = await PDFDocument.create();
    for (const item of evidenceQueue) {
      if (item.type === "image") {
        const jpgBytes = await fetch(item.dataUrl).then(r => r.arrayBuffer());
        const jpgImage = await mergedPdf.embedJpg(jpgBytes);
        const page = mergedPdf.addPage([jpgImage.width, jpgImage.height]);
        page.drawImage(jpgImage, { x: 0, y: 0, width: jpgImage.width, height: jpgImage.height });
      } else if (item.type === "pdf") {
        const srcPdf = await PDFDocument.load(item.arrayBuffer, { ignoreEncryption: true });
        const pages = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
        pages.forEach(p => mergedPdf.addPage(p));
      }
    }
    const mergedBase64 = await mergedPdf.saveAsBase64({ dataUri: true });
    const uploadRemark = (document.getElementById("uploadShortRemarkInput")?.value || "").trim();
    const isOpsCtx = activeUploadContext === "OPS_VIEW";
    const staff = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password } : null);
    const targetHospId = isOpsCtx && opsPublicViewData.hospital ? opsPublicViewData.hospital.userId : session.userId;

    const job = {
      id: "UP_" + Date.now() + "_" + Math.floor(Math.random() * 10000),
      ncId: activeNc.ncId,
      srNo: activeNc.srNo || activeNc.ncId,
      isOpsContext: isOpsCtx,
      status: "queued",
      error: "",
      createdAt: Date.now(),
      payload: {
        action: "uploadProof", isOpsContext: isOpsCtx, allowPublicUpload: isOpsCtx, targetHospId, hospId: targetHospId,
        userId: isOpsCtx && staff ? staff.loginId : session.userId,
        password: isOpsCtx && staff ? staff.password : session.password,
        mpUid: session.mpUid, mpMob: session.mpMob, ncId: activeNc.ncId, srNo: activeNc.srNo,
        gps: currentCoords, uploadRemark, pageCount: mergedPdf.getPageCount(), fileBase64: mergedBase64
      }
    };

    // Hide loader & close modal IMMEDIATELY so user can move to next document right away!
    document.getElementById("globalLoader").classList.add("hidden");
    closeEvidenceModal();
    await enqueueBackgroundUpload(job);
  } catch (err) {
    document.getElementById("globalLoader").classList.add("hidden");
    alert("Error preparing PDF: " + err.message);
  }
}

function openUnableModal(nc, ctx = "HOSPITAL") {
  activeNc = nc; activeUploadContext = ctx;
  document.getElementById("unableReasonInput").value = "";
  document.getElementById("unableModal").classList.remove("hidden");
}

async function submitUnableResponse() {
  const reason = document.getElementById("unableReasonInput").value.trim();
  if (!reason) return alert("Please enter a reason.");
  document.getElementById("unableModal").classList.add("hidden");
  const isOpsCtx = activeUploadContext === "OPS_VIEW";
  const staff = opsUnlockedUser || (session.userId ? { loginId: session.userId, password: session.password } : null);
  const targetHospId = isOpsCtx && opsPublicViewData.hospital ? opsPublicViewData.hospital.userId : session.userId;
  const res = await callApi({
    action: "markUnable", allowPublicUpload: isOpsCtx, hospId: targetHospId,
    userId: isOpsCtx && staff ? staff.loginId : session.userId,
    password: isOpsCtx && staff ? staff.password : session.password,
    mpUid: session.mpUid, mpMob: session.mpMob, ncId: activeNc.ncId, reason
  }, "Submitting Response...");
  if (res && res.status === "ok") {
    if (isOpsCtx) await loadDirectHospitalOpsView(targetHospId);
    else { session.ncs = Array.isArray(res.ncs) ? res.ncs : (session.ncs || []); renderHospitalDashboard(); }
  } else if (res && res.message) alert(res.message);
}

/* ================= ADMIN / ASSOCIATE DESK ================= */

async function refreshAdminData() {
  const payload = (session.mpUid || session.mpMob)
    ? { action: "getAdminData", mpUid: session.mpUid, mpMob: session.mpMob, forceRefresh: true }
    : { action: "getAdminData", adminUser: session.userId, adminPass: session.password, forceRefresh: true };
  const res = await callApi(payload, "Refreshing UDCP Data...");
  if (res && res.status === "ok") {
    session.adminData = session.role === "associate"
      ? scopeDataForAssociate(res.data, { sheetColumn: session.sheetColumn, fullName: session.fullName, userId: session.userId })
      : res.data;
    renderAdminDashboard();
  }
}

function switchAdminMainTab(tab) {
  ["assign", "logins", "expenses", "analytics"].forEach(t => {
    const btn = document.getElementById("mainTab" + t.charAt(0).toUpperCase() + t.slice(1));
    if (!btn) return;
    btn.className = t === tab
      ? (t === "analytics" ? "px-4 py-2 rounded-xl text-xs font-extrabold bg-slate-900 text-amber-300 shadow-sm ring-2 ring-amber-400" : "px-4 py-2 rounded-xl text-xs font-bold bg-red-600 text-white shadow-sm")
      : (t === "analytics" ? "px-4 py-2 rounded-xl text-xs font-bold bg-slate-900 text-amber-300/80 hover:text-amber-300" : "px-4 py-2 rounded-xl text-xs font-bold bg-white border border-slate-200 text-slate-700 hover:bg-slate-50");
  });
  document.getElementById("adminAssignView").classList.toggle("hidden", tab !== "assign");
  document.getElementById("adminLoginsView").classList.toggle("hidden", tab !== "logins");
  document.getElementById("adminExpensesView").classList.toggle("hidden", tab !== "expenses");
  document.getElementById("adminAnalyticsView").classList.toggle("hidden", tab !== "analytics");
  if (tab === "logins") renderActiveLoginsDirectory();
  if (tab === "expenses") renderExpensesTab();
  if (tab === "analytics" && (session.role === "admin" || session.role === "associate")) renderAdminAnalytics();
}

function switchEntryMode(mode) {
  document.getElementById("tabTemplateBtn").className = mode === "template" ? "px-3 py-1.5 rounded-lg bg-red-600 text-white shadow-sm" : "px-3 py-1.5 rounded-lg text-slate-700";
  document.getElementById("tabBulkBtn").className = mode === "bulk" ? "px-3 py-1.5 rounded-lg bg-white text-slate-900 shadow-sm" : "px-3 py-1.5 rounded-lg text-slate-700";
  document.getElementById("tabSingleBtn").className = mode === "single" ? "px-3 py-1.5 rounded-lg bg-white text-slate-900 shadow-sm" : "px-3 py-1.5 rounded-lg text-slate-700";
  document.getElementById("templateChecklistBox").classList.toggle("hidden", mode !== "template");
  document.getElementById("bulkNcBox").classList.toggle("hidden", mode !== "bulk");
  document.getElementById("singleNcForm").classList.toggle("hidden", mode !== "single");
  if (mode === "template") loadReadyMadeTemplate(activeTemplateStageKey);
}

async function loadReadyMadeTemplate(stageKey) {
  activeTemplateStageKey = stageKey;
  const isS1 = stageKey === "STAGE_1";
  document.getElementById("tmplStage1Tab").className = isS1 ? "px-3.5 py-2 rounded-xl text-xs font-extrabold bg-slate-900 text-amber-300 shadow-sm" : "px-3.5 py-2 rounded-xl text-xs font-extrabold bg-white border border-slate-300 text-slate-700";
  document.getElementById("tmplStage3Tab").className = !isS1 ? "px-3.5 py-2 rounded-xl text-xs font-extrabold bg-slate-900 text-amber-300 shadow-sm" : "px-3.5 py-2 rounded-xl text-xs font-extrabold bg-white border border-slate-300 text-slate-700";
  document.getElementById("assignStageSelect").value = isS1 ? "1. Kickoff Docs" : "3. Audit Prep";
  const target = getSelectedHospitalTarget();
  const res = await callApi({ action: "getTemplateChecklist", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob, stageKey, hospitalName: target ? target.hospitalName : "" }, "Loading Checklist...");
  if (!res || res.status !== "ok") { document.getElementById("tmplChecklistContainer").innerHTML = `<div class="p-5 text-center text-xs font-bold text-red-600">${escapeHtml((res && res.message) || "Unable to load checklist.")}</div>`; return; }
  loadedTemplateItems = res.items || [];
  tickedTemplateCodes = {};
  loadedTemplateItems.forEach(it => { if (!it.alreadyExists) tickedTemplateCodes[it.code] = true; });
  renderTemplateChecklistItems();
}

function toggleAllTemplateItems(checked) {
  loadedTemplateItems.forEach(it => { if (!it.alreadyExists) { if (checked) tickedTemplateCodes[it.code] = true; else delete tickedTemplateCodes[it.code]; } });
  renderTemplateChecklistItems();
}

function toggleSingleTemplateItem(code, checked) {
  if (checked) tickedTemplateCodes[code] = true; else delete tickedTemplateCodes[code];
  document.getElementById("tmplTickedCount").innerText = Object.keys(tickedTemplateCodes).length;
}

function renderTemplateChecklistItems() {
  const q = (document.getElementById("tmplSearchInput")?.value || "").trim().toLowerCase();
  const existingCnt = loadedTemplateItems.filter(it => it.alreadyExists).length;
  document.getElementById("tmplDuplicateSummary").innerText = existingCnt ? `${existingCnt} item(s) already assigned (auto-skipped).` : `${loadedTemplateItems.length} ready-made item(s) loaded.`;
  document.getElementById("tmplTickedCount").innerText = Object.keys(tickedTemplateCodes).length;
  const filtered = loadedTemplateItems.filter(it => !q || `${it.code} ${it.srNo} ${it.description}`.toLowerCase().includes(q));
  document.getElementById("tmplChecklistContainer").innerHTML = filtered.length
    ? filtered.map(it => `<label class="flex items-start gap-3 p-3 hover:bg-slate-50 cursor-pointer ${it.alreadyExists ? "opacity-60" : ""}"><input type="checkbox" ${it.alreadyExists ? "checked disabled" : (tickedTemplateCodes[it.code] ? "checked" : "")} onchange="toggleSingleTemplateItem('${it.code}', this.checked)" class="mt-1 w-4 h-4 rounded text-emerald-600 shrink-0" /><div class="flex-1 text-xs"><span class="font-mono font-extrabold bg-slate-900 text-white px-2 py-0.5 rounded text-[10px]">${it.code}</span> <span class="font-bold text-slate-700">Sr. ${escapeHtml(it.srNo)}</span>${it.alreadyExists ? ` <span class="text-[10px] font-bold bg-slate-200 text-slate-700 px-2 py-0.5 rounded-full ml-1">Already Assigned</span>` : ``}<p class="text-slate-800 font-semibold mt-1">${escapeHtml(it.description)}</p></div></label>`).join("")
    : `<div class="p-6 text-center text-xs text-slate-400">No matching checklist items found.</div>`;
}

async function pushReadyMadeTemplateToHospital() {
  const target = getSelectedHospitalTarget();
  if (!target) return alert("Please select a Hospital first.");
  const selectedCodes = Object.keys(tickedTemplateCodes);
  if (!selectedCodes.length) return alert("Please select at least 1 checklist item.");
  const res = await callApi({
    action: "pushTemplateChecklist", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob,
    stageKey: activeTemplateStageKey, hospitalName: target.hospitalName, city: target.city,
    deadline: document.getElementById("assignDeadlineInput").value, associate: document.getElementById("assignAssociateSelect").value || "UMBRELLA", selectedCodes
  }, "Assigning Checklist...");
  if (!res || res.status !== "ok") return alert((res && res.message) || "Failed to push checklist.");
  session.adminData = res.data;
  renderAdminDashboard();
  if (res.credentialCard) showCredentialShareCard(res.credentialCard);
  alert(`✓ Assigned ${res.addedCount} items (${res.skippedCount} skipped).`);
}

function isHospitalCertified(h) { const st = String((h && (h.currentStage || getHospitalResolvedStage(h))) || "").trim().toUpperCase(); return st === "CERTIFIED" || st.indexOf("CERTIFIED") !== -1; }
function isHospitalDropped(h) { const st = String((h && (h.currentStage || getHospitalResolvedStage(h))) || "").trim().toUpperCase(); return st === "DROPPED PROJECT" || st.indexOf("DROPPED") !== -1; }
function isHospitalClosedStatus(h) { return isHospitalCertified(h) || isHospitalDropped(h); }
function getHospitalResolvedStage(h) { return h.currentStage || (h.stageMetrics && h.stageMetrics.latestStage && h.stageMetrics.latestStage !== "Not Started" ? h.stageMetrics.latestStage : ""); }

function filterHospitalDropdown() {
  const query = (document.getElementById("hospSearchBox").value || "").trim().toLowerCase();
  const stageFilt = document.getElementById("hospDropdownStageFilter")?.value || "ALL";
  const select = document.getElementById("adminHospSelect");
  const prevVal = select.value;
  const filtered = (session.adminData.hospitals || []).filter(h => (stageFilt === "ALL" || getHospitalResolvedStage(h) === stageFilt) && (!query || (`${h.hospitalName} ${h.city || ""} ${h.userId || ""}`).toLowerCase().includes(query)));
  select.innerHTML = `<option value="">-- Select Hospital (${filtered.length} matching) --</option><option value="__NEW__" class="font-bold text-red-600">+ ADD NEW HOSPITAL</option>` + filtered.map(h => `<option value="${escapeHtml(h.hospitalName)}">${escapeHtml(h.hospitalName)}${h.city ? " (" + escapeHtml(h.city) + ")" : ""}${h.userId ? " [" + h.userId + "]" : ""}</option>`).join("");
  if (prevVal && Array.from(select.options).some(o => o.value === prevVal)) select.value = prevVal;
}

function renderAdminPendingPaymentQueue() {
  const box = document.getElementById("adminPendingPaymentsBox");
  if (!box) return;
  const pendingList = ((session.adminData && session.adminData.paymentRequests) || []).filter(r => r.status === "Pending");
  if (session.role !== "admin" || !pendingList.length) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="flex items-center justify-between">
      <h3 class="text-sm font-black text-amber-950">💰 Pending Associate Payment Approvals (${pendingList.length})</h3>
      <span class="text-[11px] font-bold text-amber-900">Consultancy updates Paid • Others logs separately (Info Only)</span>
    </div>
    <div class="space-y-2">
      ${pendingList.map(req => `
        <div class="bg-white border border-amber-300 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div class="space-y-0.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-black text-slate-900">${escapeHtml(req.hospitalName)}</span>
              <span class="font-mono text-[11px] text-slate-500">(${escapeHtml(req.userId)})</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${req.paymentType === "CONSULTANCY" ? "bg-emerald-100 text-emerald-800" : "bg-purple-100 text-purple-800"}">${req.paymentType === "CONSULTANCY" ? "CONSULTANCY" : "OTHERS"}</span>
            </div>
            <div class="text-slate-700">Amount: <strong class="text-emerald-700 text-sm">₹${Number(req.amount).toLocaleString("en-IN")}</strong> • By <strong>${escapeHtml(req.associateName)}</strong> (${escapeHtml(req.requestedAt)})</div>
            ${req.note ? `<div class="text-slate-600">Note: <em>${escapeHtml(req.note)}</em></div>` : ""}
          </div>
          <div class="flex items-center gap-2">
            <button type="button" onclick="reviewPaymentRequest('${req.reqId}', 'Approved')" class="bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold px-3.5 py-2 rounded-lg shadow">✓ Approve & Add</button>
            <button type="button" onclick="reviewPaymentRequest('${req.reqId}', 'Rejected')" class="bg-red-600 hover:bg-red-700 text-white font-bold px-3 py-2 rounded-lg">✕ Reject</button>
          </div>
        </div>`).join("")}
    </div>`;
}

async function reviewPaymentRequest(reqId, decision) {
  let remark = "";
  if (decision === "Rejected") remark = prompt("Reason for rejecting payment entry (optional):") || "";
  const res = await callApi({ action: "reviewPaymentRequest", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob, reqId, decision, remark }, decision === "Approved" ? "Approving Payment..." : "Rejecting Payment...");
  if (res && res.status === "ok") { session.adminData = res.data; renderAdminDashboard(); }
  else if (res && res.message) alert(res.message);
}

function renderAdminDashboard() {
  const { hospitals, ncs, inputSheetUrl, associates } = session.adminData;
  const isAssociate = session.role === "associate";
  if (inputSheetUrl) document.getElementById("openInputSheetLink").href = inputSheetUrl;
  renderAdminPendingPaymentQueue();

  const assocSel = document.getElementById("assignAssociateSelect");
  const prevAssoc = assocSel.value;
  assocSel.innerHTML = `<option value="">-- Unassigned --</option>` + (associates || []).map(ag => `<option value="${escapeHtml(ag)}">${escapeHtml(ag)}</option>`).join("");
  if (prevAssoc) assocSel.value = prevAssoc;

  const dirAssocSel = document.getElementById("directoryAssocFilter");
  if (isAssociate) dirAssocSel.classList.add("hidden");
  else {
    dirAssocSel.classList.remove("hidden");
    const prevDirAssoc = dirAssocSel.value;
    dirAssocSel.innerHTML = `<option value="ALL">All Associates</option><option value="NONE">Unassigned Only</option>` + (associates || []).map(ag => `<option value="${escapeHtml(ag)}">${escapeHtml(ag)}</option>`).join("");
    if (prevDirAssoc) dirAssocSel.value = prevDirAssoc;
  }

  filterHospitalDropdown();

  const filterSelect = document.getElementById("adminFilterHosp");
  const currentFilter = filterSelect.value;
  filterSelect.innerHTML = `<option value="ALL">All Hospitals (${hospitals.filter(h => h.userId).length})</option>` + hospitals.filter(h => h.userId).map(h => `<option value="${h.userId}">${escapeHtml(h.hospitalName)} (${h.userId})</option>`).join("");
  if (currentFilter && Array.from(filterSelect.options).some(o => o.value === currentFilter)) filterSelect.value = currentFilter;
  onFilterHospChange();

  const total = ncs.length, done = ncs.filter(n => n.status === "Approved").length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  document.getElementById("adminPercentText").innerText = pct + "%";
  document.getElementById("adminStatsText").innerText = `${done} of ${total} Total Items Approved`;
  document.getElementById("adminProgressBar").style.width = pct + "%";

  renderAdminTable();
  if (!document.getElementById("adminLoginsView").classList.contains("hidden")) renderActiveLoginsDirectory();
  if (!document.getElementById("adminExpensesView").classList.contains("hidden")) renderExpensesTab();
  if (!document.getElementById("adminAnalyticsView").classList.contains("hidden") && (session.role === "admin" || session.role === "associate")) renderAdminAnalytics();
}

function onFilterHospChange() {
  const val = document.getElementById("adminFilterHosp").value;
  const show = val && val !== "ALL";
  document.getElementById("filterOpenPortalBtn").classList.toggle("hidden", !(show && ["admin", "associate", "ops_team"].includes(session.role)));
  const hosp = show ? session.adminData.hospitals.find(h => h.userId === val) : null;
  const driveBtn = document.getElementById("filterDriveLinkBtn");
  if (hosp && hosp.driveUrl) { driveBtn.href = hosp.driveUrl; driveBtn.classList.remove("hidden"); } else driveBtn.classList.add("hidden");
  renderAdminTable();
}

function openSelectedFilterHospitalPortal() { const val = document.getElementById("adminFilterHosp").value; if (val && val !== "ALL") openHospitalPortalAsAdmin(val); }

function toggleNewHospitalInput() {
  const val = document.getElementById("adminHospSelect").value;
  const box = document.getElementById("newHospFields");
  const hint = document.getElementById("detectedAssocHint");
  const assocSel = document.getElementById("assignAssociateSelect");
  const stageSel = document.getElementById("assignStageSelect");
  if (val === "__NEW__") { box.classList.remove("hidden"); hint.innerText = "Assign Associate & Stage"; assocSel.value = ""; stageSel.value = "1. Kickoff Docs"; }
  else {
    box.classList.add("hidden");
    const existing = session.adminData.hospitals.find(h => h.hospitalName === val);
    if (existing) {
      if (existing.deadline) document.getElementById("assignDeadlineInput").value = toDateTimeLocalValue(existing.deadline);
      if (existing.currentStage) stageSel.value = existing.currentStage;
      assocSel.value = existing.associate || "";
      hint.innerText = existing.associate ? "✓ Associate: " + existing.associate : "⚠ Unassigned Associate";
    }
  }
}

function getSelectedHospitalTarget() {
  const sel = document.getElementById("adminHospSelect").value;
  if (!sel) return null;
  if (sel === "__NEW__") { const name = document.getElementById("newHospNameInput").value.trim(); return name ? { hospitalName: name, city: document.getElementById("newHospCityInput").value.trim() } : null; }
  return { hospitalName: sel, city: "" };
}

async function fetchFromInputSheet() {
  const target = getSelectedHospitalTarget();
  if (!target) return alert("Please select a Hospital first.");
  const res = await callApi({
    action: "fetchFromInputSheet", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob,
    hospitalName: target.hospitalName, city: target.city, deadline: document.getElementById("assignDeadlineInput").value,
    associate: document.getElementById("assignAssociateSelect").value, stage: document.getElementById("assignStageSelect").value
  }, "Fetching Items...");
  if (!res || res.status !== "ok") return alert((res && res.message) || "Could not fetch items.");
  session.adminData = res.data; renderAdminDashboard();
  if (res.credentialCard) showCredentialShareCard(res.credentialCard);
  alert(`✓ Imported ${res.fetchedCount} items.`);
}

async function submitSingleNC(e) {
  if (e && e.preventDefault) e.preventDefault();
  const target = getSelectedHospitalTarget();
  if (!target) return alert("Please select or enter a Hospital Name first.");
  const actionText = document.getElementById("ncActionInput").value.trim();
  if (!actionText) return alert("Please enter Requirement details.");
  const res = await callApi({
    action: "addNC", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob,
    hospitalName: target.hospitalName, city: target.city, deadline: document.getElementById("assignDeadlineInput").value,
    associate: document.getElementById("assignAssociateSelect").value, stage: document.getElementById("assignStageSelect").value,
    srNo: document.getElementById("ncSrInput").value.trim(), correctiveAction: actionText, adminNote: document.getElementById("ncSimpleNoteInput").value.trim()
  }, "Saving Item...");
  if (res && res.status === "ok") {
    session.adminData = res.data;
    document.getElementById("ncSrInput").value = ""; document.getElementById("ncActionInput").value = ""; document.getElementById("ncSimpleNoteInput").value = "";
    renderAdminDashboard();
    if (res.credentialCard) showCredentialShareCard(res.credentialCard);
  }
}

function showCredentialShareCard(hosp) {
  const portalUrl = window.location.href.split("?")[0];
  document.getElementById("shareHospName").innerText = hosp.hospitalName + (hosp.associate ? ` (${hosp.associate})` : "");
  document.getElementById("sharePortalLink").innerText = portalUrl;
  document.getElementById("shareUserId").innerText = hosp.userId;
  document.getElementById("sharePass").innerText = hosp.password;
  document.getElementById("shareOpenPortalBtn").onclick = () => openHospitalPortalAsAdmin(hosp.userId);
  const dLine = document.getElementById("shareDeadlineLine");
  if (hosp.deadline) { dLine.innerText = "⏳ Target Deadline: " + formatDeadlineDisplay(hosp.deadline); dLine.classList.remove("hidden"); } else dLine.classList.add("hidden");
  document.getElementById("credShareBox").classList.remove("hidden");
  lastShareText = `Hospital: *${hosp.hospitalName}*\nPortal: ${portalUrl}\nUser ID: *${hosp.userId}*\nPassword: *${hosp.password}*`;
}

function copyShareMessage() { navigator.clipboard.writeText(lastShareText); alert("Copied for WhatsApp!"); }

function renderAdminTable() {
  const fHosp = document.getElementById("adminFilterHosp").value;
  const fStage = document.getElementById("adminFilterStage").value;
  const fStat = document.getElementById("adminFilterStatus").value;
  const q = document.getElementById("adminSearchInput").value.trim().toLowerCase();
  const isSuperAdmin = session.role === "admin", isAssociate = session.role === "associate", isOpsTeam = session.role === "ops_team";
  const canApprove = session.role === "admin" || session.subRole === "OPERATOR";

  const list = session.adminData.ncs.filter(n => (fHosp === "ALL" || n.userId === fHosp) && (fStage === "ALL" || n.stage === fStage) && (fStat === "ALL" || n.status === fStat) && (!q || (`${n.hospitalName} ${n.correctiveAction} ${n.userId} ${n.stage} ${n.hospitalResponse || ""}`).toLowerCase().includes(q)));
  const container = document.getElementById("adminNcTableContainer");
  if (!list.length) { container.innerHTML = `<p class="text-xs text-slate-400 text-center py-6">No items found.</p>`; return; }

  container.innerHTML = list.map(nc => {
    const histLinks = (nc.proofHistory && nc.proofHistory.length)
      ? nc.proofHistory.map((item, i) => `<a href="${item.url}" target="_blank" class="text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 px-2.5 py-1.5 rounded-lg">PDF ${i + 1}</a>`).join("")
      : (nc.proofUrl ? `<a href="${nc.proofUrl}" target="_blank" class="text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 px-3 py-1.5 rounded-lg">View PDF</a>` : "");
    return `
      <div class="border border-slate-200 rounded-xl p-4 flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-bold text-sm text-slate-900">${escapeHtml(nc.hospitalName)}</span>
            <span class="font-mono text-[11px] bg-slate-100 px-2 py-0.5 rounded">${nc.userId}</span>
            <span class="font-mono text-[11px] bg-slate-900 text-white px-2 py-0.5 rounded">Sr. ${nc.srNo || nc.ncId}</span>
            <span class="text-[11px] font-bold bg-amber-100 text-amber-900 px-2.5 py-0.5 rounded-full">${escapeHtml(nc.stage)}</span>
          </div>
          <span class="text-[11px] font-bold px-2.5 py-0.5 rounded-full ${nc.status === "Approved" ? "bg-emerald-100 text-emerald-800" : nc.status === "Submitted" ? "bg-blue-100 text-blue-800" : nc.status === "Unable to Provide" ? "bg-purple-100 text-purple-800" : nc.status === "Rejected" ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-800"}">${nc.status}</span>
        </div>
        <div class="space-y-2 w-full">
          <div>${formatNcRichText(nc.correctiveAction)}</div>
          ${nc.hospitalResponse ? `<p class="text-xs text-emerald-900 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg"><strong>📝 Submission / Log:</strong> ${escapeHtml(nc.hospitalResponse)}</p>` : ""}
          ${nc.remark ? `<p class="text-xs text-red-700 bg-red-50 px-2.5 py-1.5 rounded-lg"><strong>Remark:</strong> ${escapeHtml(nc.remark)}</p>` : ""}
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100">
          <div class="flex flex-wrap items-center gap-1.5">${histLinks}</div>
          <div class="flex flex-wrap items-center gap-2">
            ${(isAssociate || isOpsTeam) && nc.userId ? `<a href="?hosp=${encodeURIComponent(nc.userId)}" class="text-xs font-bold bg-red-600 text-white px-3 py-1.5 rounded-lg">📸 Upload / Open</a>` : ""}
            ${canApprove && (nc.status === "Submitted" || nc.status === "Unable to Provide") ? `
              <button type="button" onclick="verifyNC('${nc.userId}', '${nc.ncId}', 'Approved')" class="text-xs font-bold bg-emerald-600 text-white px-3 py-1.5 rounded-lg">✓ Approve</button>
              <button type="button" onclick="verifyNC('${nc.userId}', '${nc.ncId}', 'Rejected')" class="text-xs font-bold bg-red-600 text-white px-3 py-1.5 rounded-lg">✕ Reject</button>
            ` : ""}
            ${isSuperAdmin ? `<button type="button" onclick="deleteNC('${nc.userId}', '${nc.ncId}')" class="text-xs text-slate-400 hover:text-red-600 px-2 py-1.5">🗑</button>` : ""}
          </div>
        </div>
      </div>`;
  }).join("");
}

async function deleteNC(userId, ncId) {
  if (!confirm("Delete this item permanently?")) return;
  const res = await callApi({ action: "deleteNC", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob, userId, ncId }, "Deleting Item...");
  if (res && res.status === "ok") { session.adminData = res.data; renderAdminDashboard(); }
}

async function verifyNC(userId, ncId, decision) {
  let remark = "";
  if (decision === "Rejected") { remark = prompt("Enter reason for rejection:"); if (remark === null) return; }
  const res = await callApi({ action: "verifyNC", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob, userId, ncId, decision, remark }, `Updating to ${decision}...`);
  if (res && res.status === "ok") { session.adminData = res.data; renderAdminDashboard(); }
  else if (res && res.message) alert(res.message);
}

/* ================= HOSPITAL MASTER DIRECTORY & EXCEL BULK GRID ================= */

function switchDirectoryViewMode(mode) {
  dirViewMode = mode;
  const isGrid = mode === "grid";
  document.getElementById("dirViewGridBtn").className = isGrid ? "px-3 py-1.5 rounded-lg bg-red-600 text-white shadow-sm" : "px-3 py-1.5 rounded-lg text-slate-700";
  document.getElementById("dirViewCardBtn").className = !isGrid ? "px-3 py-1.5 rounded-lg bg-red-600 text-white shadow-sm" : "px-3 py-1.5 rounded-lg text-slate-700";
  document.getElementById("excelBulkGridWrapper").classList.toggle("hidden", !isGrid);
  document.getElementById("activeHospListContainer").classList.toggle("hidden", isGrid);
  renderActiveLoginsDirectory();
}

function getEffectiveHospitalState(h) {
  const key = h.hospitalName.toUpperCase();
  const staged = dirtyHospitals[key];
  if (!staged) return { ...h, isDirty: false, commissionDirty: false };
  return {
    ...h,
    associate: staged.associate !== undefined ? staged.associate : h.associate,
    currentStage: staged.currentStage !== undefined ? staged.currentStage : h.currentStage,
    deadline: staged.deadline !== undefined ? staged.deadline : h.deadline,
    totalFee: staged.totalFee !== undefined ? staged.totalFee : h.totalFee,
    paidAmount: staged.paidAmount !== undefined ? staged.paidAmount : (Number(h.paidAmount) || 0),
    commissionPct: staged.commissionPct !== undefined ? staged.commissionPct : (h.isCommissionFixed ? (Number(h.commissionPct) || 0) : ""),
    milestonesPaid: staged.milestonesPaid !== undefined ? staged.milestonesPaid : (h.milestonesPaid || [0, 0, 0, 0]),
    paymentLockMode: staged.paymentLockMode !== undefined ? staged.paymentLockMode : (h.paymentLockMode || "SOFT"),
    isDirty: true,
    commissionDirty: Boolean(staged.commissionDirty)
  };
}

function stageHospitalChange(hospName, field, value, liveBadgeId = "") {
  const key = hospName.toUpperCase();
  const base = session.adminData.hospitals.find(x => x.hospitalName.toUpperCase() === key);
  if (!base) return;
  if (!dirtyHospitals[key]) {
    dirtyHospitals[key] = {
      hospitalName: base.hospitalName, city: base.city || "", associate: base.associate || "",
      currentStage: base.currentStage || "1. Kickoff Docs", deadline: base.deadline || "",
      totalFee: Number(base.totalFee) || 0, paidAmount: Number(base.paidAmount) || 0,
      commissionPct: base.isCommissionFixed ? (Number(base.commissionPct) || 0) : "",
      commissionDirty: false,
      milestonesPaid: [...(base.milestonesPaid || [0, 0, 0, 0])], paymentLockMode: base.paymentLockMode || "SOFT"
    };
  }
  if (field === "totalFee") dirtyHospitals[key].totalFee = Number(value) || 0;
  else if (field === "paidAmount") dirtyHospitals[key].paidAmount = Math.max(0, Number(value) || 0);
  else if (field === "commissionPct") {
    const rawStr = String(value === undefined || value === null ? "" : value).trim();
    dirtyHospitals[key].commissionDirty = true;
    dirtyHospitals[key].commissionPct = rawStr === "" ? "" : Math.min(50, Math.max(0, Number(rawStr) || 0));
    if (liveBadgeId) {
      const badgeEl = document.getElementById(liveBadgeId);
      if (badgeEl) {
        if (rawStr === "") {
          badgeEl.className = "text-[11px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 px-2 py-1 rounded-lg";
          badgeEl.innerText = "● Unsaved: Not Set";
        } else {
          const pctNum = dirtyHospitals[key].commissionPct;
          const paidVal = dirtyHospitals[key].paidAmount || 0;
          const earnedVal = Math.round((paidVal * pctNum) / 100);
          badgeEl.className = "text-[11px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 px-2 py-1 rounded-lg";
          badgeEl.innerText = `● Unsaved: ${pctNum}% (= ₹${earnedVal.toLocaleString("en-IN")})`;
        }
      }
    }
  }
  else dirtyHospitals[key][field] = value;
  updateStickySaveBar();
}

function updateStickySaveBar() {
  const count = Object.keys(dirtyHospitals).length;
  const bar = document.getElementById("stickyBulkSaveBar");
  if (count > 0 && session.role === "admin") {
    document.getElementById("dirtyCountText").innerText = count;
    document.getElementById("dirtyBtnCount").innerText = count;
    bar.classList.remove("hidden");
  } else bar.classList.add("hidden");
}

function discardBulkChanges() { dirtyHospitals = {}; updateStickySaveBar(); renderActiveLoginsDirectory(); }

function toggleHospitalRowSelect(hospName, checked) {
  const key = hospName.toUpperCase();
  if (checked) selectedHospKeys[key] = true; else delete selectedHospKeys[key];
  document.getElementById("selectedHospCountBadge").innerText = Object.keys(selectedHospKeys).length;
}

function toggleSelectAllOnPage(checked) {
  document.querySelectorAll(".hosp-batch-chk").forEach(chk => {
    chk.checked = checked;
    const hName = chk.getAttribute("data-hosp");
    if (checked) selectedHospKeys[hName.toUpperCase()] = true; else delete selectedHospKeys[hName.toUpperCase()];
  });
  document.getElementById("selectedHospCountBadge").innerText = Object.keys(selectedHospKeys).length;
}

function applyBatchToSelected() {
  const keys = Object.keys(selectedHospKeys);
  if (!keys.length) return alert("Please tick at least 1 hospital checkbox first.");
  const bAssoc = document.getElementById("batchAssocInput").value;
  const bStage = document.getElementById("batchStageInput").value;
  const bFeeRaw = document.getElementById("batchFeeInput").value;
  const bCommRaw = document.getElementById("batchCommInput").value;
  const bLock = document.getElementById("batchLockInput").value;

  keys.forEach(k => {
    const hObj = session.adminData.hospitals.find(x => x.hospitalName.toUpperCase() === k);
    if (!hObj) return;
    if (bAssoc !== "__KEEP__") stageHospitalChange(hObj.hospitalName, "associate", bAssoc);
    if (bStage !== "__KEEP__") stageHospitalChange(hObj.hospitalName, "currentStage", bStage);
    if (bFeeRaw !== "") stageHospitalChange(hObj.hospitalName, "totalFee", Number(bFeeRaw) || 0);
    if (bCommRaw !== "") stageHospitalChange(hObj.hospitalName, "commissionPct", Math.min(50, Math.max(0, Number(bCommRaw) || 0)));
    if (bLock !== "__KEEP__") stageHospitalChange(hObj.hospitalName, "paymentLockMode", bLock);
  });
  renderActiveLoginsDirectory();
  updateStickySaveBar();
}

async function saveAndSyncAllBulk() {
  const keys = Object.keys(dirtyHospitals);
  if (!keys.length) return;
  const payloadItems = keys.map(k => {
    const d = dirtyHospitals[k];
    return {
      hospitalName: d.hospitalName, city: d.city, associate: d.associate, currentStage: d.currentStage,
      deadline: d.deadline, totalFee: d.totalFee, paidAmount: d.paidAmount, commissionPct: d.commissionPct,
      milestonesPaid: (d.milestonesPaid || [0, 0, 0, 0]).join(","), paymentLockMode: d.paymentLockMode
    };
  });
  const res = await callApi({
    action: "bulkUpdateHospitals", adminUser: session.userId, adminPass: session.password, mpUid: session.mpUid, mpMob: session.mpMob, items: payloadItems
  }, `Saving & Syncing ${payloadItems.length} Hospital(s)...`);
  if (res && res.status === "ok") {
    dirtyHospitals = {}; selectedHospKeys = {}; session.adminData = res.data;
    updateStickySaveBar(); renderAdminDashboard();
    alert(`✓ Saved & synced ${res.updatedCount} hospital(s).`);
  } else if (res && res.message) alert(res.message);
}

async function submitAddPaymentCard(hospId, hospitalName, typeId, inputId, noteId) {
  const paymentType = document.getElementById(typeId)?.value || "CONSULTANCY";
  const amount = Number(document.getElementById(inputId)?.value || 0) || 0;
  const note = (document.getElementById(noteId)?.value || "").trim();
  if (amount <= 0) return alert("Please enter a valid received amount (₹).");

  const res = await callApi({
    action: "submitPaymentRequest", userId: session.userId, password: session.password, mpUid: session.mpUid, mpMob: session.mpMob,
    hospId, hospitalName, paymentType, amount, note
  }, session.role === "admin" ? "Adding & Approving Payment..." : "Sending Payment for Admin Approval...");

  if (res && res.status === "ok") {
    document.getElementById(inputId).value = "";
    document.getElementById(noteId).value = "";
    alert("✓ " + (res.message || "Payment recorded!"));
    if (res.data) { session.adminData = res.data; renderAdminDashboard(); }
    else await refreshAdminData();
  } else if (res && res.message) alert(res.message);
}

function renderActiveLoginsDirectory() {
  const q = (document.getElementById("directorySearchInput")?.value || "").trim().toLowerCase();
  const assocFilter = document.getElementById("directoryAssocFilter")?.value || "ALL";
  const { hospitals, associates, agreements } = session.adminData;
  const isSuperAdmin = session.role === "admin", isAssociate = session.role === "associate", isOpsTeam = session.role === "ops_team";
  const canSeeFee = isSuperAdmin || isAssociate;

  document.getElementById("dirSubHeaderText").innerHTML = isSuperAdmin
    ? "Edit hospitals inline (including Per-Hospital Partnership %) and click <strong>Save & Sync All</strong>"
    : (isAssociate ? "Your assigned hospitals, Agreements, Cumulative Payments & Work-Only Group Links" : "All hospitals (Fee & Agreements hidden for Ops team)");

  const batchAssocSel = document.getElementById("batchAssocInput");
  if (batchAssocSel) {
    const prevB = batchAssocSel.value;
    batchAssocSel.innerHTML = `<option value="__KEEP__">Associate (No Change)</option><option value="">-- Unassign --</option>` + (associates || []).map(ag => `<option value="${escapeHtml(ag)}">${escapeHtml(ag)}</option>`).join("");
    if (prevB) batchAssocSel.value = prevB;
  }
  document.getElementById("bulkBatchToolbar").classList.toggle("hidden", !isSuperAdmin);

  const chips = [];
  if (!isAssociate) chips.push({ id: "UNASSIGNED", label: `🚨 Unassigned (${hospitals.filter(h => !h.associate).length})` });
  if (canSeeFee) chips.push({ id: "NO_PAYMENT", label: `💳 No Payment Setup (${hospitals.filter(h => !h.hasPaymentSetup).length})` });
  chips.push({ id: "ACTIVE_UDCP", label: `Active in UDCP (${hospitals.filter(h => h.userId).length})` });
  if (canSeeFee) chips.push({ id: "PAYMENT_DUE", label: `⏳ Payment Due (${hospitals.filter(h => isHospitalPaymentDue(h)).length})` });
  if (isSuperAdmin) chips.push({ id: "PARTNERSHIP_NOT_SET", label: `⚠️ Partnership Not Set (${hospitals.filter(h => !h.isCommissionFixed).length})` });
  if (isSuperAdmin) chips.push({ id: "TARGET_PENDING", label: `⏳ Target Pending (${hospitals.filter(h => !isHospitalClosedStatus(h) && !toDateTimeLocalValue(h.deadline)).length})` });
  chips.push({ id: "DROPPED", label: `✕ Dropped Project (${hospitals.filter(h => isHospitalDropped(h)).length})` });
  chips.push({ id: "NOT_STARTED", label: `📋 Not Started (${hospitals.filter(h => !h.userId).length})` });
  chips.push({ id: "ALL", label: `All (${hospitals.length})` });
  if (!chips.some(c => c.id === activeSmartChip)) activeSmartChip = "ALL";

  document.getElementById("smartFilterChipsBar").innerHTML = chips.map(c =>
    `<button type="button" onclick="activeSmartChip='${c.id}'; dirPage=1; renderActiveLoginsDirectory();" class="text-xs font-bold px-3 py-1.5 rounded-full transition ${activeSmartChip === c.id ? "bg-slate-900 text-amber-300 shadow-sm" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}">${c.label}</button>`
  ).join("");

  const stageList = ["1. Kickoff Docs", "2. Desktop NC", "3. Audit Prep", "4. Onsite NC", "5. Final Clearance", "Certified", "Dropped project"];
  document.getElementById("stageFilterChipsBar").innerHTML = ["ALL", ...stageList].map(st => {
    const count = st === "ALL" ? hospitals.length : hospitals.filter(h => getHospitalResolvedStage(h) === st).length;
    return `<button type="button" onclick="activeStageChip='${st}'; dirPage=1; renderActiveLoginsDirectory();" class="text-[11px] font-bold px-2.5 py-1 rounded-lg border transition ${activeStageChip === st ? "bg-red-600 text-white border-red-600 shadow-sm" : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"}">${st === "ALL" ? "All Stages" : st} (${count})</button>`;
  }).join("");

  let filtered = hospitals.filter(h => {
    if (activeSmartChip === "ACTIVE_UDCP" && !h.userId) return false;
    if (activeSmartChip === "UNASSIGNED" && h.associate) return false;
    if (activeSmartChip === "NO_PAYMENT" && h.hasPaymentSetup) return false;
    if (activeSmartChip === "PAYMENT_DUE" && !isHospitalPaymentDue(h)) return false;
    if (activeSmartChip === "PARTNERSHIP_NOT_SET" && h.isCommissionFixed) return false;
    if (activeSmartChip === "TARGET_PENDING" && (isHospitalClosedStatus(h) || Boolean(toDateTimeLocalValue(h.deadline)))) return false;
    if (activeSmartChip === "DROPPED" && !isHospitalDropped(h)) return false;
    if (activeSmartChip === "NOT_STARTED" && h.userId) return false;
    if (activeStageChip !== "ALL" && getHospitalResolvedStage(h) !== activeStageChip) return false;
    if (!isAssociate) {
      if (assocFilter === "NONE" && h.associate) return false;
      if (assocFilter !== "ALL" && assocFilter !== "NONE" && !String(h.associate || "").trim().includes(assocFilter.trim())) return false;
    }
    if (q && !(`${h.hospitalName} ${h.userId || ""} ${h.associate || ""} ${h.city || ""}`).toLowerCase().includes(q)) return false;
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / DIR_PAGE_SIZE));
  if (dirPage > totalPages) dirPage = totalPages;
  const startIdx = (dirPage - 1) * DIR_PAGE_SIZE;
  const pageItems = filtered.slice(startIdx, startIdx + DIR_PAGE_SIZE);

  document.getElementById("dirPaginationBar").innerHTML = `
    <div>Showing <strong>${filtered.length ? startIdx + 1 : 0}–${Math.min(startIdx + DIR_PAGE_SIZE, filtered.length)}</strong> of <strong>${filtered.length}</strong></div>
    <div class="flex items-center gap-2">
      <button type="button" ${dirPage <= 1 ? "disabled" : ""} onclick="dirPage--; renderActiveLoginsDirectory();" class="px-3 py-1.5 rounded-lg border bg-white font-bold disabled:opacity-40">← Prev</button>
      <span class="font-bold">Page ${dirPage} of ${totalPages}</span>
      <button type="button" ${dirPage >= totalPages ? "disabled" : ""} onclick="dirPage++; renderActiveLoginsDirectory();" class="px-3 py-1.5 rounded-lg border bg-white font-bold disabled:opacity-40">Next →</button>
    </div>`;

  // EXCEL BULK GRID (Now includes Per-Hospital Commission % column!)
  document.getElementById("excelBulkGridBody").innerHTML = pageItems.length ? pageItems.map(rawH => {
    const h = getEffectiveHospitalState(rawH);
    const escName = JSON.stringify(h.hospitalName).replace(/'/g, "&#39;");
    const assocOpts = [`<option value="">-- Unassigned --</option>`].concat((associates || []).map(ag => `<option value="${escapeHtml(ag)}" ${h.associate === ag ? "selected" : ""}>${escapeHtml(ag)}</option>`)).join("");
    const stageOpts = stageList.map(st => `<option value="${st}" ${(h.currentStage || "1. Kickoff Docs") === st ? "selected" : ""}>${st}</option>`).join("");
    const payStats = computeHospitalPaymentStats(h);
    return `
      <tr class="${h.isDirty ? "bg-amber-50" : "hover:bg-slate-50"}">
        <td class="p-2.5 text-center">${isSuperAdmin ? `<input type="checkbox" data-hosp=${escName} ${selectedHospKeys[h.hospitalName.toUpperCase()] ? "checked" : ""} onchange='toggleHospitalRowSelect(${escName}, this.checked)' class="hosp-batch-chk w-4 h-4 rounded text-red-600" />` : "•"}</td>
        <td class="p-2.5"><div class="font-extrabold text-slate-900">${escapeHtml(h.hospitalName)}</div><div class="text-[10px] text-slate-500 font-mono">${h.userId || "Not Active Yet"}</div></td>
        <td class="p-2">${isSuperAdmin ? `<select onchange='stageHospitalChange(${escName}, "associate", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1.5">${assocOpts}</select>` : `<span class="font-bold">${escapeHtml(h.associate || "Unassigned")}</span>`}</td>
        <td class="p-2">${isSuperAdmin ? `<select onchange='stageHospitalChange(${escName}, "currentStage", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1.5">${stageOpts}</select>` : `<span class="font-bold">${escapeHtml(h.currentStage || "1. Kickoff Docs")}</span>`}</td>
        <td class="p-2">${isSuperAdmin ? `<input type="datetime-local" value="${toDateTimeLocalValue(h.deadline)}" onchange='stageHospitalChange(${escName}, "deadline", this.value)' class="w-full text-[11px] border rounded-lg px-2 py-1.5" />` : `<span class="text-[11px]">${formatDeadlineDisplay(h.deadline) || "-"}</span>`}</td>
        <td class="p-2">${canSeeFee ? `<input type="number" value="${h.totalFee || ""}" placeholder="₹ Total" ${isSuperAdmin ? "" : "disabled"} oninput='stageHospitalChange(${escName}, "totalFee", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1.5" />` : `<span class="text-[11px] text-slate-400">Hidden</span>`}</td>
        <td class="p-2">${canSeeFee ? `<div class="space-y-0.5"><input type="number" value="${payStats.paidAmount || ""}" placeholder="₹ Paid" ${isSuperAdmin ? "" : "disabled"} oninput='stageHospitalChange(${escName}, "paidAmount", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1" /><div class="text-[10px] font-bold text-slate-500">${payStats.payPct}% Paid</div></div>` : `<span class="text-[11px] text-slate-400">Hidden</span>`}</td>
        <td class="p-2">${canSeeFee ? `<div class="space-y-0.5"><input type="number" min="0" max="50" placeholder="Not Set" value="${(h.isCommissionFixed || h.commissionDirty) && h.commissionPct !== "" ? h.commissionPct : ""}" ${isSuperAdmin ? "" : "disabled"} oninput='stageHospitalChange(${escName}, "commissionPct", this.value)' class="w-20 text-center text-xs font-extrabold border rounded-lg px-1.5 py-1 ${(h.isCommissionFixed && !h.commissionDirty) ? "bg-emerald-50 border-emerald-300 text-emerald-900" : "bg-amber-50 border-amber-300"}" /><div class="text-[9px] font-extrabold text-center ${h.commissionDirty ? "text-amber-700" : (h.isCommissionFixed ? "text-emerald-700" : "text-orange-600")}">${h.commissionDirty ? "● Unsaved" : (h.isCommissionFixed ? "✓ Fixed" : "⚠️ Not Set")}</div></div>` : `-`}</td>
        <td class="p-2">${canSeeFee ? `<select onchange='stageHospitalChange(${escName}, "paymentLockMode", this.value)' ${isSuperAdmin ? "" : "disabled"} class="w-full text-[11px] font-bold border rounded-lg px-1.5 py-1.5"><option value="SOFT" ${h.paymentLockMode === "SOFT" ? "selected" : ""}>SOFT</option><option value="STRICT" ${h.paymentLockMode === "STRICT" ? "selected" : ""}>STRICT</option></select>` : `-`}</td>
        <td class="p-2 text-right whitespace-nowrap">${h.userId ? `<button type="button" onclick='copyWorkOnlyGroupLink(${JSON.stringify(h.userId)}, ${escName})' class="text-[11px] font-bold text-amber-700 hover:underline mr-2">📋 Group</button>` : ""}${(isSuperAdmin || isAssociate || isOpsTeam) && h.userId ? `<button type="button" onclick="openHospitalPortalAsAdmin('${h.userId}')" class="text-[11px] font-bold text-slate-800 underline">👁 Portal</button>` : ""}</td>
      </tr>`;
  }).join("") : `<tr><td colspan="10" class="p-8 text-center text-slate-400">No hospitals match this filter.</td></tr>`;

  // CARD VIEW (Per-Hospital Commission % + Super Admin & Associate Cumulative Payment Box + Copy Group Link)
  document.getElementById("activeHospListContainer").innerHTML = pageItems.length ? pageItems.map((rawH, idxOnPage) => {
    const h = getEffectiveHospitalState(rawH);
    const escName = JSON.stringify(h.hospitalName).replace(/'/g, "&#39;");
    const assocOpts = [`<option value="">-- Unassigned --</option>`].concat((associates || []).map(ag => `<option value="${escapeHtml(ag)}" ${h.associate === ag ? "selected" : ""}>${escapeHtml(ag)}</option>`)).join("");
    const stageOpts = stageList.map(st => `<option value="${st}" ${(h.currentStage || "1. Kickoff Docs") === st ? "selected" : ""}>${st}</option>`).join("");
    const metrics = h.stageMetrics || { latestPercent: 0, latestApproved: 0, latestTotal: 0 };
    const payStats = computeHospitalPaymentStats(h);
    const hospAgreements = (agreements || []).filter(a => (h.userId && normKey(a.userId) === normKey(h.userId)) || normKey(a.hospitalName) === normKey(h.hospitalName));
    const addTypeId = `payType_${idxOnPage}`, addAmtId = `payAmt_${idxOnPage}`, addNoteId = `payNote_${idxOnPage}`;

    return `
      <div class="border ${h.isDirty ? "border-amber-400 bg-amber-50/60" : "border-slate-200 bg-white"} rounded-2xl p-4 shadow-sm space-y-3">
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-start gap-2.5">
            ${isSuperAdmin ? `<input type="checkbox" data-hosp=${escName} ${selectedHospKeys[h.hospitalName.toUpperCase()] ? "checked" : ""} onchange='toggleHospitalRowSelect(${escName}, this.checked)' class="hosp-batch-chk mt-1 w-4 h-4 rounded text-red-600" />` : ""}
            <div>
              <h4 class="font-black text-sm text-slate-900">${escapeHtml(h.hospitalName)}</h4>
              <p class="text-[11px] text-slate-500 font-mono">${h.userId || "Not Active Yet"}${h.password && (isSuperAdmin || isAssociate) ? " • Pass: " + escapeHtml(h.password) : ""}${h.city ? " • " + escapeHtml(h.city) : ""}</p>
            </div>
          </div>
          <span class="text-[11px] font-extrabold bg-emerald-50 text-emerald-800 border border-emerald-200 px-2.5 py-0.5 rounded-full">${metrics.latestPercent}% (${metrics.latestApproved}/${metrics.latestTotal})</span>
        </div>

        ${renderCompactDualMeterHtml(h, { showPay: canSeeFee, hideCurrency: false, compactCard: true })}

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          <div>
            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Associate</label>
            ${isSuperAdmin ? `<select onchange='stageHospitalChange(${escName}, "associate", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1.5 bg-white">${assocOpts}</select>` : `<div class="font-bold text-slate-800">${escapeHtml(h.associate || "Unassigned")}</div>`}
          </div>
          <div>
            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Active Stage / Status</label>
            ${isSuperAdmin ? `<select onchange='stageHospitalChange(${escName}, "currentStage", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1.5 bg-white">${stageOpts}</select>` : `<div class="font-bold text-slate-800">${escapeHtml(h.currentStage || "1. Kickoff Docs")}</div>`}
          </div>
          <div>
            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Target Deadline</label>
            ${isSuperAdmin ? `<input type="datetime-local" value="${toDateTimeLocalValue(h.deadline)}" onchange='stageHospitalChange(${escName}, "deadline", this.value)' class="w-full text-[11px] border rounded-lg px-2 py-1.5 bg-white" />` : `<div class="text-[11px] font-semibold">${formatDeadlineDisplay(h.deadline) || "-"}</div>`}
          </div>
          ${isSuperAdmin ? `
          <div>
            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Total Fee (₹) & Payment Lock</label>
            <div class="flex gap-1.5">
              <input type="number" value="${h.totalFee || ""}" placeholder="₹ Total" oninput='stageHospitalChange(${escName}, "totalFee", this.value)' class="w-full text-xs font-bold border rounded-lg px-2 py-1.5 bg-white" />
              <select onchange='stageHospitalChange(${escName}, "paymentLockMode", this.value)' class="text-[11px] font-bold border rounded-lg px-1.5 py-1.5 bg-white"><option value="SOFT" ${h.paymentLockMode === "SOFT" ? "selected" : ""}>SOFT</option><option value="STRICT" ${h.paymentLockMode === "STRICT" ? "selected" : ""}>STRICT</option></select>
            </div>
          </div>
          <div>
            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Partnership % (0–50% on Consultancy)</label>
            <div class="flex flex-wrap items-center gap-2">
              <input type="number" min="0" max="50" placeholder="Not Set" value="${(h.isCommissionFixed || h.commissionDirty) && h.commissionPct !== "" ? h.commissionPct : ""}" oninput='stageHospitalChange(${escName}, "commissionPct", this.value, "commBadge_${idxOnPage}")' class="w-20 text-center text-xs font-extrabold border rounded-lg px-2 py-1.5 ${(h.isCommissionFixed && !h.commissionDirty) ? "bg-emerald-50 border-emerald-300 text-emerald-900" : "bg-amber-50 border-amber-300"}" />
              <span id="commBadge_${idxOnPage}" class="text-[11px] font-extrabold px-2 py-1 rounded-lg border ${
                h.commissionDirty
                  ? "bg-amber-100 text-amber-900 border-amber-300"
                  : (h.isCommissionFixed ? "bg-emerald-100 text-emerald-800 border-emerald-300" : "bg-orange-100 text-orange-800 border-orange-300")
              }">${
                h.commissionDirty
                  ? (h.commissionPct === "" ? "● Unsaved: Not Set" : `● Unsaved: ${payStats.commissionPct}% (= ₹${payStats.earnedCommission.toLocaleString("en-IN")})`)
                  : (h.isCommissionFixed ? `✓ Fixed: ${payStats.commissionPct}% (= ₹${payStats.earnedCommission.toLocaleString("en-IN")})` : "⚠️ Not Set")
              }</span>
            </div>
          </div>
          <div>
            <label class="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Adjust Paid Amount (₹) (Optional)</label>
            <input type="number" value="${payStats.paidAmount || ""}" placeholder="₹ Paid" oninput='stageHospitalChange(${escName}, "paidAmount", this.value)' class="w-full text-xs font-bold border rounded-lg px-2.5 py-1.5 bg-white" />
          </div>` : ""}
        </div>

        ${(isSuperAdmin || isAssociate) && h.userId ? `
        <div class="bg-amber-50/80 border border-amber-300 rounded-xl p-2.5 space-y-1.5 text-xs">
          <div class="font-extrabold text-amber-950 text-[11px]">💰 Add Cumulative Payment (${isSuperAdmin ? "Auto-Approves Immediately" : "Admin Approval Required"})</div>
          <div class="flex flex-wrap gap-1.5">
            <select id="${addTypeId}" class="px-2 py-1 rounded-lg border border-amber-300 bg-white text-xs font-extrabold">
              <option value="CONSULTANCY">Consultancy</option>
              <option value="OTHERS">Others</option>
            </select>
            <input id="${addAmtId}" type="number" min="1" placeholder="Amount ₹" class="w-24 px-2.5 py-1 rounded-lg border border-amber-300 bg-white text-xs font-bold" />
            <input id="${addNoteId}" type="text" placeholder="Note (UPI/Cash/Date)" class="flex-1 min-w-[90px] px-2.5 py-1 rounded-lg border border-amber-300 bg-white text-xs" />
            <button type="button" onclick='submitAddPaymentCard(${JSON.stringify(h.userId || "")}, ${escName}, "${addTypeId}", "${addAmtId}", "${addNoteId}")' class="bg-slate-900 text-amber-300 font-extrabold px-3 py-1 rounded-lg text-[11px]">+ Add</button>
          </div>
        </div>
        <div class="bg-indigo-50/70 border border-indigo-200 rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="font-extrabold text-indigo-950 text-[11px]">📑 Agreements (${hospAgreements.length}):</span>
            ${hospAgreements.map((a, i) => `<a href="${a.fileUrl}" target="_blank" class="text-[11px] font-bold text-indigo-700 underline">Doc ${hospAgreements.length - i}</a>`).join(" ") || `<span class="text-[11px] text-slate-400">None</span>`}
          </div>
          <label class="cursor-pointer bg-indigo-700 hover:bg-indigo-800 text-white font-bold px-2.5 py-1 rounded-lg text-[11px]">
            + Upload Agreement
            <input type="file" accept="application/pdf,image/*" onchange='uploadAgreementFromCard(event, ${JSON.stringify(h.userId)}, ${escName})' class="hidden" />
          </label>
        </div>` : ""}

        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
          <span class="text-[11px] font-semibold text-slate-500">${canSeeFee ? (isHospitalPaymentDue(h) ? "⏳ Milestone Payment Pending" : "✓ Payment Clear / Active") : "✓ Umbrella Ops Access"}</span>
          <div class="flex flex-wrap items-center gap-1.5">
            ${h.userId ? `<button type="button" onclick='copyWorkOnlyGroupLink(${JSON.stringify(h.userId)}, ${escName})' class="font-bold bg-amber-100 text-amber-950 border border-amber-300 px-2.5 py-1 rounded-lg">📋 Group Link</button>` : ""}
            ${h.driveUrl ? `<a href="${h.driveUrl}" target="_blank" class="font-bold bg-blue-50 text-blue-700 border border-blue-200 px-2.5 py-1 rounded-lg">📁 Drive</a>` : ""}
            ${(isSuperAdmin || isAssociate || isOpsTeam) && h.userId ? `<button type="button" onclick="openHospitalPortalAsAdmin('${h.userId}')" class="font-bold bg-slate-900 text-white px-2.5 py-1 rounded-lg">👁 Portal</button>` : ""}
            ${(isSuperAdmin || isAssociate) && h.userId ? `<button type="button" onclick='showCredentialShareCard(${JSON.stringify(h).replace(/'/g, "&#39;")})' class="font-bold bg-emerald-600 text-white px-2.5 py-1 rounded-lg">🔑 Share Login</button>` : ""}
          </div>
        </div>
      </div>`;
  }).join("") : `<div class="col-span-2 p-8 text-center text-xs text-slate-400">No hospitals match this filter.</div>`;

  updateStickySaveBar();
  updateAllCountdowns();
}

async function uploadAgreementFromCard(e, hospId, hospitalName) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const note = prompt("Enter Agreement title / note (optional):", file.name) || file.name;
  const ext = (file.name.split(".").pop() || "pdf").toLowerCase();
  const b64 = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
  e.target.value = "";
  const res = await callApi({
    action: "uploadHospitalAgreement", hospId, hospitalName, userId: session.userId, password: session.password,
    mpUid: session.mpUid, mpMob: session.mpMob, note, fileExt: ext, fileBase64: b64
  }, "Uploading Hospital Agreement...");
  if (res && res.status === "ok") { alert("✓ Hospital Agreement uploaded & saved!"); await refreshAdminData(); }
  else if (res && res.message) alert(res.message);
}
