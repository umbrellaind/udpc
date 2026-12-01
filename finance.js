/* ==========================================================================
   UDCP — finance.js (Dual Meter, Cumulative Payments, Logs, Expenses,
   Per-Hospital Commission 0-50%, & Role-Scoped Business Analytics)
   ========================================================================== */

let analyticsCharts = {};

function getWorkStepInfo(h) {
  const st = String((h && h.currentStage) || "").trim();
  const u = st.toUpperCase();
  if (u === "DROPPED PROJECT" || u.indexOf("DROPPED") !== -1) {
    return { stepNum: 0, label: "Dropped project", workPct: 0, isDropped: true, isCertified: false };
  }
  if (u === "CERTIFIED" || u.indexOf("CERTIFIED") !== -1) {
    return { stepNum: 4, label: "Certified (100% Work)", workPct: 100, isDropped: false, isCertified: true };
  }
  if (st.indexOf("5.") === 0 || u.indexOf("FINAL") !== -1) {
    return { stepNum: 4, label: "Step 4: Final Clearance", workPct: 100, isDropped: false, isCertified: false };
  }
  if (st.indexOf("4.") === 0 || u.indexOf("ONSITE") !== -1) {
    return { stepNum: 3, label: "Step 3: OA NC", workPct: 75, isDropped: false, isCertified: false };
  }
  if (st.indexOf("2.") === 0 || st.indexOf("3.") === 0 || u.indexOf("DESKTOP") !== -1 || u.indexOf("AUDIT") !== -1) {
    return { stepNum: 2, label: "Step 2: DA NC Close", workPct: 50, isDropped: false, isCertified: false };
  }
  return { stepNum: 1, label: "Step 1: Kickoff", workPct: 25, isDropped: false, isCertified: false };
}

function computeHospitalPaymentStats(h) {
  const totalFee = Number(h && h.totalFee) || 0;
  const milestones = (h && h.milestonesPaid) || [0, 0, 0, 0];
  const paidSteps = milestones.filter(x => x === 1).length;
  let paidAmount = Number(h && h.paidAmount) || 0;
  if (paidAmount <= 0 && totalFee > 0 && paidSteps > 0) {
    paidAmount = Math.round(totalFee * (paidSteps * 0.25));
  }
  let payPct = Number(h && h.paidPercent) || 0;
  if (totalFee > 0) {
    payPct = Math.min(100, Math.max(0, Math.round((paidAmount / totalFee) * 100)));
  } else if (payPct <= 0 && paidSteps > 0) {
    payPct = paidSteps * 25;
  }
  const balanceDue = totalFee > 0 ? Math.max(0, totalFee - paidAmount) : 0;
  const otherWorkTotal = Number(h && h.otherWorkTotal) || 0;
  const othersTotal = Number(h && h.othersTotal) || 0;
  const commissionPct = Math.min(50, Math.max(0, Number(h && h.commissionPct) || 0));
  const earnedCommission = Math.round((paidAmount * commissionPct) / 100);
  const hasSetup = Boolean(h && h.hasPaymentSetup) || totalFee > 0 || paidAmount > 0 || paidSteps > 0 || otherWorkTotal > 0 || othersTotal > 0;
  return { totalFee, paidAmount, payPct, balanceDue, otherWorkTotal, othersTotal, commissionPct, earnedCommission, hasSetup };
}

function isHospitalPaymentDue(h) {
  if (isHospitalDropped(h)) return false;
  const pay = computeHospitalPaymentStats(h);
  if (!pay.hasSetup) return false;
  const work = getWorkStepInfo(h);
  return work.workPct > pay.payPct;
}

/**
 * Compact Dual Meter:
 * - showPay = false (Public ?hosp= Group Link / Ops Team): Shows WORK STAGE ONLY.
 * - showPay = true, hideCurrency = true (Hospital Login View): Shows Work + Payment % progress bar ONLY (NO ₹ amounts, NO Others).
 * - showPay = true, hideCurrency = false (Super Admin & Assigned Associate): Shows full ₹ amounts, Other Work, Others, & Payment History Log button.
 */
function renderCompactDualMeterHtml(h, options = {}) {
  const showPay = options.showPay !== false;
  const hideCurrency = Boolean(options.hideCurrency);
  const compactCard = Boolean(options.compactCard);
  const work = getWorkStepInfo(h);
  const pay = computeHospitalPaymentStats(h);
  const isBehind = showPay && pay.hasSetup && !work.isDropped && (work.workPct > pay.payPct);

  const stepNames = [
    { n: 1, short: "Kickoff", pct: 25 },
    { n: 2, short: "DA NC Close", pct: 50 },
    { n: 3, short: "OA NC", pct: 75 },
    { n: 4, short: "Certificate", pct: 100 }
  ];

  const workSegmentsHtml = stepNames.map(s => {
    const done = !work.isDropped && work.stepNum >= s.n;
    const active = !work.isDropped && work.stepNum === s.n;
    const cls = work.isDropped
      ? "bg-slate-200 text-slate-400"
      : (done ? (active ? "bg-amber-500 text-slate-950 font-black" : "bg-emerald-600 text-white font-bold") : "bg-slate-100 text-slate-500");
    return `<div class="flex-1 text-center py-1 px-1 rounded ${cls} text-[10px] truncate" title="${s.short} (${s.pct}%)">${s.short}</div>`;
  }).join("");

  if (!showPay || !pay.hasSetup) {
    return `
      <div class="bg-slate-50/90 border border-slate-200 rounded-xl p-2.5 space-y-1.5">
        <div class="flex items-center justify-between text-[11px]">
          <span class="font-extrabold text-slate-700">🧭 Work Stage: <span class="${work.isDropped ? "text-rose-700" : "text-slate-900"}">${escapeHtml(work.label)}</span></span>
          <span class="font-black ${work.isDropped ? "text-rose-600" : "text-emerald-700"}">${work.isDropped ? "DROPPED" : work.workPct + "%"}</span>
        </div>
        <div class="grid grid-cols-4 gap-1">${workSegmentsHtml}</div>
      </div>
    `;
  }

  const fmt = n => "₹" + Number(n || 0).toLocaleString("en-IN");
  const payBarColor = isBehind ? "bg-red-600" : "bg-emerald-600";
  const escId = JSON.stringify(h.userId || "").replace(/'/g, "&#39;");
  const escName = JSON.stringify(h.hospitalName || "").replace(/'/g, "&#39;");

  const payHeaderRow = hideCurrency
    ? `<div class="flex flex-wrap items-center justify-between gap-1 text-[11px]">
         <span class="font-extrabold text-slate-700">💳 Payment Progress: <span class="font-black ${isBehind ? "text-red-700" : "text-emerald-700"}">${pay.payPct}% Completed</span></span>
         <span class="font-bold text-slate-500">${pay.payPct >= 100 ? "✓ 100% Clear" : "Milestone Progress"}</span>
       </div>`
    : `<div class="flex flex-wrap items-center justify-between gap-1 text-[11px]">
         <span class="font-extrabold text-slate-700">💳 Consultancy Paid: <span class="${isBehind ? "text-red-700" : "text-emerald-700"}">${fmt(pay.paidAmount)}</span>${pay.totalFee ? " / " + fmt(pay.totalFee) : ""} <span class="font-black">(${pay.payPct}%)</span></span>
         ${pay.totalFee > 0 ? `<span class="font-extrabold ${pay.balanceDue > 0 ? "text-red-700" : "text-emerald-700"}">${pay.balanceDue > 0 ? "Balance Due: " + fmt(pay.balanceDue) : "✓ Full Paid"}</span>` : ""}
       </div>`;

  const extraFooterRow = hideCurrency ? "" : `
    <div class="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-200/80 text-[11px]">
      <div class="flex flex-wrap items-center gap-3">
        <span class="font-bold text-blue-900">🧾 Other Work: <strong>${fmt(pay.otherWorkTotal)}</strong></span>
        <span class="font-bold text-purple-900">📌 Others: <strong>${fmt(pay.othersTotal)}</strong></span>
      </div>
      <button type="button" onclick='openPaymentHistoryLogModal(${escId}, ${escName})' class="text-[11px] font-extrabold text-blue-700 underline hover:text-blue-900">📜 View Payment Log ↗</button>
    </div>`;

  return `
    <div class="rounded-xl border ${isBehind ? "border-red-300 bg-red-50/50" : "border-slate-200 bg-slate-50/90"} p-2.5 sm:p-3 space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
        <span class="font-extrabold text-slate-800">🧭 Work: <span class="${work.isDropped ? "text-rose-700" : "text-slate-950"}">${escapeHtml(work.label)} (${work.isDropped ? "Dropped" : work.workPct + "%"})</span></span>
        ${isBehind
          ? `<span class="text-[10px] font-black bg-red-600 text-white px-2 py-0.5 rounded-full">⚠️ Payment Behind Work (${pay.payPct}% vs ${work.workPct}%)</span>`
          : `<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">✓ Payment Aligned (${pay.payPct}%)</span>`}
      </div>

      <div class="grid grid-cols-4 gap-1">${workSegmentsHtml}</div>

      <div class="pt-1 space-y-1">
        ${payHeaderRow}
        <div class="relative w-full h-3 bg-slate-200 rounded-full overflow-hidden">
          <div class="${payBarColor} h-full transition-all duration-500" style="width:${pay.payPct}%"></div>
          <div class="absolute inset-y-0 left-1/4 w-[2px] bg-white/90" title="25% Kickoff"></div>
          <div class="absolute inset-y-0 left-2/4 w-[2px] bg-white/90" title="50% DA NC Close"></div>
          <div class="absolute inset-y-0 left-3/4 w-[2px] bg-white/90" title="75% OA NC"></div>
        </div>
        ${!compactCard ? `
        <div class="grid grid-cols-4 text-[9px] font-bold text-slate-500 pt-0.5">
          <span class="text-right pr-1">25% Kickoff</span>
          <span class="text-right pr-1">50% DA NC</span>
          <span class="text-right pr-1">75% OA NC</span>
          <span class="text-right">100% Cert.</span>
        </div>` : ""}
        ${extraFooterRow}
      </div>
    </div>
  `;
}

/* ================= FULL PAYMENT HISTORY LOG MODAL ================= */

function openPaymentHistoryLogModal(hospId, hospName) {
  let reqs = [];
  if (opsPublicViewData.hospital && normKey(opsPublicViewData.hospital.userId) === normKey(hospId)) {
    reqs = opsPublicViewData.paymentRequests || [];
  } else {
    reqs = (session.adminData.paymentRequests || []).filter(r =>
      (hospId && normKey(r.userId) === normKey(hospId)) ||
      (hospName && normKey(r.hospitalName) === normKey(hospName))
    );
  }

  document.getElementById("paymentLogModalTitle").innerText = `📜 Payment History Log — ${hospName || hospId}`;
  const body = document.getElementById("paymentLogModalBody");

  if (!reqs.length) {
    body.innerHTML = `<p class="text-slate-400 text-center py-6">No payment entries logged for this hospital yet.</p>`;
  } else {
    const approved = reqs.filter(r => r.status === "Approved");
    const cSum = approved.filter(r => r.paymentType === "CONSULTANCY").reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const owSum = approved.filter(r => r.paymentType === "OTHER_WORK").reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const oSum = approved.filter(r => r.paymentType === "OTHERS").reduce((s, x) => s + (Number(x.amount) || 0), 0);

    const badgeForType = t => t === "OTHER_WORK"
      ? `<span class="text-[10px] font-extrabold bg-blue-100 text-blue-800 px-2 py-0.5 rounded-full">OTHER WORK</span>`
      : (t === "OTHERS"
          ? `<span class="text-[10px] font-extrabold bg-purple-100 text-purple-800 px-2 py-0.5 rounded-full">OTHERS</span>`
          : `<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">CONSULTANCY</span>`);

    const badgeForStatus = s => s === "Approved"
      ? `<span class="text-[10px] font-bold text-emerald-700">✓ Approved</span>`
      : (s === "Rejected" ? `<span class="text-[10px] font-bold text-red-600">✕ Rejected</span>` : `<span class="text-[10px] font-bold text-amber-700">⏳ Pending</span>`);

    body.innerHTML = `
      <div class="grid grid-cols-3 gap-2 text-center">
        <div class="bg-emerald-50 border border-emerald-200 rounded-xl p-2"><div class="text-[10px] font-bold text-emerald-800">Consultancy</div><div class="font-black text-emerald-950">₹${cSum.toLocaleString("en-IN")}</div></div>
        <div class="bg-blue-50 border border-blue-200 rounded-xl p-2"><div class="text-[10px] font-bold text-blue-800">Other Work</div><div class="font-black text-blue-950">₹${owSum.toLocaleString("en-IN")}</div></div>
        <div class="bg-purple-50 border border-purple-200 rounded-xl p-2"><div class="text-[10px] font-bold text-purple-800">Others (Info)</div><div class="font-black text-purple-950">₹${oSum.toLocaleString("en-IN")}</div></div>
      </div>
      ${reqs.map(r => `
        <div class="border border-slate-200 rounded-xl p-3 flex items-start justify-between gap-2">
          <div class="space-y-0.5">
            <div class="flex flex-wrap items-center gap-1.5">${badgeForType(r.paymentType)} ${badgeForStatus(r.status)}</div>
            <div class="font-bold text-slate-900">${escapeHtml(r.note || "Payment Received")}</div>
            <div class="text-[11px] text-slate-500">📅 ${escapeHtml(r.requestedAt)} • By ${escapeHtml(r.associateName || "Team")}${r.reviewedBy ? " • Approved by " + escapeHtml(r.reviewedBy) : ""}</div>
          </div>
          <div class="font-black text-slate-900 text-sm shrink-0">₹${Number(r.amount).toLocaleString("en-IN")}</div>
        </div>
      `).join("")}
    `;
  }
  document.getElementById("paymentLogModal").classList.remove("hidden");
}

/* ================= TAB 3: EXPENSES & PERSONAL MONTHLY LEDGER ================= */

function onExpenseCategoryChange() {
  const cat = document.getElementById("expCategorySelect").value;
  document.getElementById("expOtherDetailBox").classList.toggle("hidden", cat !== "Other");
}

function renderExpensesTab() {
  const isSuperAdmin = session.role === "admin";
  const { expenses, hospitals } = session.adminData;
  const expList = expenses || [];

  const dateInp = document.getElementById("expDateInput");
  if (dateInp && !dateInp.value) dateInp.value = new Date().toISOString().slice(0, 10);

  const catSel = document.getElementById("expCategorySelect");
  const prevCat = catSel.value;
  catSel.innerHTML = isSuperAdmin
    ? `<option value="Travelling">Travelling (Ticket / Conveyance)</option>
       <option value="Fooding">Fooding (Meals)</option>
       <option value="Accommodation">Accommodation (Hotel / Stay)</option>
       <option value="Salary">Salary (Staff Payroll)</option>
       <option value="Associate Commission">Associate Commission Payout</option>
       <option value="Other">Other (Specify)</option>`
    : `<option value="Travelling">Travelling (Ticket / Conveyance)</option>
       <option value="Fooding">Fooding (Meals)</option>
       <option value="Accommodation">Accommodation (Hotel / Stay)</option>
       <option value="Other">Other (Specify)</option>`;
  if (prevCat && Array.from(catSel.options).some(o => o.value === prevCat)) catSel.value = prevCat;
  onExpenseCategoryChange();

  document.getElementById("expAdminStaffCol").classList.toggle("hidden", !isSuperAdmin);
  document.getElementById("expFilterPerson").classList.toggle("hidden", !isSuperAdmin);

  const hospSel = document.getElementById("expHospitalSelect");
  const prevHosp = hospSel.value;
  hospSel.innerHTML = `<option value="">-- General / Office --</option>` + (hospitals || []).map(h => `<option value="${escapeHtml(h.hospitalName)}">${escapeHtml(h.hospitalName)}</option>`).join("");
  if (prevHosp) hospSel.value = prevHosp;

  const monthSet = new Set([new Date().toISOString().slice(0, 7)]);
  expList.forEach(e => { if (e.monthKey) monthSet.add(e.monthKey); });
  const monthSel = document.getElementById("expFilterMonth");
  const prevMonth = monthSel.value;
  monthSel.innerHTML = `<option value="ALL">All Months</option>` + Array.from(monthSet).sort().reverse().map(m => `<option value="${m}">${m}</option>`).join("");
  if (prevMonth && Array.from(monthSel.options).some(o => o.value === prevMonth)) monthSel.value = prevMonth;

  const personSel = document.getElementById("expFilterPerson");
  if (isSuperAdmin) {
    const prevPerson = personSel.value;
    const people = Array.from(new Set(expList.map(e => e.actorName).filter(Boolean))).sort();
    personSel.innerHTML = `<option value="ALL">All Team Members</option>` + people.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("");
    if (prevPerson && Array.from(personSel.options).some(o => o.value === prevPerson)) personSel.value = prevPerson;
  }

  const selMonth = monthSel.value;
  const selCat = document.getElementById("expFilterCategory").value;
  const selPerson = isSuperAdmin ? personSel.value : "ALL";

  const filtered = expList.filter(e => {
    if (selMonth !== "ALL" && e.monthKey !== selMonth) return false;
    if (selCat !== "ALL" && e.category !== selCat) return false;
    if (isSuperAdmin && selPerson !== "ALL" && e.actorName !== selPerson) return false;
    return true;
  });

  const sumByCat = cat => filtered.filter(e => e.category === cat).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const totalExp = filtered.reduce((s, x) => s + (Number(x.amount) || 0), 0);

  const cards = [
    { label: "Total Expense", val: totalExp, cls: "bg-slate-900 text-amber-300 border-slate-900" },
    { label: "Travelling", val: sumByCat("Travelling"), cls: "bg-white text-slate-900 border-slate-200" },
    { label: "Fooding", val: sumByCat("Fooding"), cls: "bg-white text-slate-900 border-slate-200" },
    { label: "Accommodation", val: sumByCat("Accommodation"), cls: "bg-white text-slate-900 border-slate-200" },
    { label: "Other", val: sumByCat("Other"), cls: "bg-white text-slate-900 border-slate-200" }
  ];
  if (isSuperAdmin) {
    cards.push({ label: "Salary + Comm.", val: sumByCat("Salary") + sumByCat("Associate Commission"), cls: "bg-red-50 text-red-900 border-red-200" });
  }

  document.getElementById("expenseSummaryCards").innerHTML = cards.map(c => `
    <div class="rounded-xl border p-3 ${c.cls}">
      <div class="text-[10px] font-bold uppercase opacity-75">${c.label}</div>
      <div class="text-base font-black mt-0.5">₹${c.val.toLocaleString("en-IN")}</div>
    </div>
  `).join("");

  const tbody = document.getElementById("expenseLedgerBody");
  tbody.innerHTML = filtered.length ? filtered.map(e => `
    <tr class="hover:bg-slate-50">
      <td class="p-2.5 font-mono text-[11px]">${escapeHtml(e.dateIso)}</td>
      <td class="p-2.5 font-bold">${escapeHtml(e.actorName)} <span class="text-[10px] text-slate-400">(${escapeHtml(e.actorRole)})</span></td>
      <td class="p-2.5 font-extrabold">${escapeHtml(e.category)}${e.otherDetail ? ` <span class="text-[11px] font-semibold text-red-700">(${escapeHtml(e.otherDetail)})</span>` : ""}</td>
      <td class="p-2.5 text-slate-600">${escapeHtml(e.hospitalName || "General")}</td>
      <td class="p-2.5 text-slate-600">${escapeHtml(e.note || "-")}</td>
      <td class="p-2.5 text-right font-black text-slate-900">₹${Number(e.amount).toLocaleString("en-IN")}</td>
      <td class="p-2.5 text-center">${isSuperAdmin ? `<button type="button" onclick="deleteExpenseEntry('${e.expenseId}')" class="text-red-600 hover:underline font-bold">🗑</button>` : "-"}</td>
    </tr>
  `).join("") : `<tr><td colspan="7" class="p-6 text-center text-slate-400">No expenses recorded for this filter.</td></tr>`;
}

async function submitNewExpense() {
  const date = document.getElementById("expDateInput").value;
  const category = document.getElementById("expCategorySelect").value;
  const otherDetail = (document.getElementById("expOtherDetailInput").value || "").trim();
  const amount = Number(document.getElementById("expAmountInput").value) || 0;
  const hospitalName = document.getElementById("expHospitalSelect").value;
  const associateName = (document.getElementById("expAssocNameInput")?.value || "").trim();
  const note = (document.getElementById("expNoteInput").value || "").trim();

  if (amount <= 0) return alert("Please enter a valid expense amount.");
  if (category === "Other" && !otherDetail) return alert("Please specify what the 'Other' expense is for.");

  const res = await callApi({
    action: "addExpense",
    userId: session.userId,
    password: session.password,
    mpUid: session.mpUid,
    mpMob: session.mpMob,
    date, category, otherDetail, amount, hospitalName, associateName, note
  }, "Saving Expense...");

  if (res && res.status === "ok") {
    document.getElementById("expAmountInput").value = "";
    document.getElementById("expOtherDetailInput").value = "";
    document.getElementById("expNoteInput").value = "";
    if (res.data && res.data.hospitals) session.adminData = res.data;
    else if (res.data && res.data.expenses) session.adminData.expenses = res.data.expenses;
    renderExpensesTab();
  } else if (res && res.message) {
    alert(res.message);
  }
}

async function deleteExpenseEntry(expenseId) {
  if (!confirm("Delete this expense record?")) return;
  const res = await callApi({
    action: "deleteExpense",
    adminUser: session.userId,
    adminPass: session.password,
    mpUid: session.mpUid,
    mpMob: session.mpMob,
    expenseId
  }, "Deleting Expense...");
  if (res && res.status === "ok") {
    session.adminData = res.data;
    renderAdminDashboard();
  }
}

/* ================= TAB 4: ROLE-SCOPED BUSINESS ANALYTICS (ADMIN & ASSOCIATE) ================= */

function resetAnalyticsFilters() {
  document.getElementById("anaFromDate").value = "";
  document.getElementById("anaToDate").value = "";
  document.getElementById("anaHospFilter").value = "ALL";
  const aSel = document.getElementById("anaAssocFilter");
  if (aSel) aSel.value = "ALL";
  document.getElementById("anaStageFilter").value = "ALL";
  document.getElementById("anaPayStatusFilter").value = "ALL";
  renderAdminAnalytics();
}

function renderAdminAnalytics() {
  const isAdmin = session.role === "admin";
  const isAssociate = session.role === "associate";
  if (!isAdmin && !isAssociate) return;

  const { hospitals, otherPayments, expenses, associates } = session.adminData;
  const fmt = n => "₹" + Number(n || 0).toLocaleString("en-IN");

  document.getElementById("analyticsHeaderTitle").innerText = isAdmin
    ? "📊 Business Intelligence, Accountancy & ROI Suite (Super Admin)"
    : `📊 My Business Analytics & Commission (${session.fullName})`;
  document.getElementById("analyticsHeaderSub").innerText = isAdmin
    ? "Per-hospital Consultancy Commission (0–50%), ROI, Break-Even & Ageing (Others excluded from analytics)"
    : "Strictly showing ONLY your assigned hospitals' Consultancy Fees, your Earned Commission & personal Expenses";

  document.getElementById("anaAssocFilterWrap").classList.toggle("hidden", !isAdmin);
  document.getElementById("adminOnlyAnalyticsBlock").classList.toggle("hidden", !isAdmin);
  document.getElementById("associateOnlyAnalyticsBlock").classList.toggle("hidden", !isAssociate);

  const hSel = document.getElementById("anaHospFilter");
  const prevH = hSel.value;
  hSel.innerHTML = `<option value="ALL">All Hospitals</option>` + (hospitals || []).map(h => `<option value="${escapeHtml(h.hospitalName)}">${escapeHtml(h.hospitalName)}</option>`).join("");
  if (prevH && Array.from(hSel.options).some(o => o.value === prevH)) hSel.value = prevH;

  const aSel = document.getElementById("anaAssocFilter");
  if (isAdmin && aSel) {
    const prevA = aSel.value;
    aSel.innerHTML = `<option value="ALL">All Associates</option>` + (associates || []).map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join("");
    if (prevA && Array.from(aSel.options).some(o => o.value === prevA)) aSel.value = prevA;
  }

  const fromDate = document.getElementById("anaFromDate").value;
  const toDate = document.getElementById("anaToDate").value;
  const fHosp = hSel.value;
  const fAssoc = isAdmin && aSel ? aSel.value : "ALL";
  const fStage = document.getElementById("anaStageFilter").value;
  const fPay = document.getElementById("anaPayStatusFilter").value;

  const filteredHosp = (hospitals || []).filter(h => {
    if (fHosp !== "ALL" && h.hospitalName !== fHosp) return false;
    if (isAdmin && fAssoc !== "ALL" && !String(h.associate || "").toUpperCase().includes(fAssoc.toUpperCase())) return false;
    if (fStage !== "ALL" && getHospitalResolvedStage(h) !== fStage) return false;
    const p = computeHospitalPaymentStats(h);
    if (fPay === "BEHIND" && !isHospitalPaymentDue(h)) return false;
    if (fPay === "DUE" && p.balanceDue <= 0) return false;
    if (fPay === "FULL" && (p.totalFee <= 0 || p.payPct < 100)) return false;
    return true;
  });

  const allowedHospNames = new Set(filteredHosp.map(h => normKey(h.hospitalName)));
  const filteredExp = (expenses || []).filter(ex => {
    if (fromDate && ex.dateIso && ex.dateIso < fromDate) return false;
    if (toDate && ex.dateIso && ex.dateIso > toDate) return false;
    if (fHosp !== "ALL" && normKey(ex.hospitalName) !== normKey(fHosp)) return false;
    if (isAdmin && fAssoc !== "ALL" && normKey(ex.actorName).indexOf(normKey(fAssoc)) === -1 && normKey(ex.associateName).indexOf(normKey(fAssoc)) === -1) return false;
    return true;
  });

  const totalContractConsultancy = filteredHosp.reduce((s, h) => s + (Number(h.totalFee) || 0), 0);
  const receivedConsultancy = filteredHosp.reduce((s, h) => s + computeHospitalPaymentStats(h).paidAmount, 0);
  const balanceDueConsultancy = filteredHosp.reduce((s, h) => s + computeHospitalPaymentStats(h).balanceDue, 0);
  const totalEarnedComm = filteredHosp.reduce((s, h) => s + computeHospitalPaymentStats(h).earnedCommission, 0);

  // ASSOCIATE VIEW (Strictly Scoped to Own Consultancy, Commission & Personal Expenses)
  if (isAssociate) {
    const myExpTotal = filteredExp.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    document.getElementById("analyticsPrimaryKpis").innerHTML = `
      <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
        <div class="text-[11px] font-bold text-slate-500 uppercase">My Consultancy Collected</div>
        <div class="text-2xl font-black text-emerald-700 mt-1">${fmt(receivedConsultancy)}</div>
        <div class="text-[11px] text-slate-600 mt-1">Contract Book: <strong>${fmt(totalContractConsultancy)}</strong></div>
      </div>
      <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
        <div class="text-[11px] font-bold text-slate-500 uppercase">My Consultancy Balance Due</div>
        <div class="text-2xl font-black text-red-700 mt-1">${fmt(balanceDueConsultancy)}</div>
        <div class="text-[11px] text-slate-600 mt-1">Across <strong>${filteredHosp.length}</strong> Assigned Hospitals</div>
      </div>
      <div class="bg-slate-900 text-white rounded-2xl p-4 shadow-sm">
        <div class="text-[11px] font-bold text-amber-300 uppercase">My Earned Commission (Consultancy)</div>
        <div class="text-2xl font-black text-emerald-400 mt-1">${fmt(totalEarnedComm)}</div>
        <div class="text-[11px] text-slate-300 mt-1">Calculated per hospital rate</div>
      </div>
      <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
        <div class="text-[11px] font-bold text-slate-500 uppercase">My Personal Expenses</div>
        <div class="text-2xl font-black text-amber-700 mt-1">${fmt(myExpTotal)}</div>
        <div class="text-[11px] text-slate-600 mt-1">${filteredExp.length} Expense Entries</div>
      </div>
    `;

    document.getElementById("associateOwnHospTableBody").innerHTML = filteredHosp.length ? filteredHosp.map(h => {
      const p = computeHospitalPaymentStats(h);
      return `
        <tr class="hover:bg-slate-50">
          <td class="p-2.5 font-black text-slate-900">${escapeHtml(h.hospitalName)}</td>
          <td class="p-2.5 text-slate-600 font-semibold">${escapeHtml(h.currentStage || "-")}</td>
          <td class="p-2.5 text-right font-bold">${fmt(p.totalFee)}</td>
          <td class="p-2.5 text-right font-bold text-emerald-700">${fmt(p.paidAmount)}</td>
          <td class="p-2.5 text-right font-bold text-red-700">${fmt(p.balanceDue)}</td>
          <td class="p-2.5 text-center font-extrabold text-amber-800">${p.commissionPct}%</td>
          <td class="p-2.5 text-right font-black text-emerald-800">${fmt(p.earnedCommission)}</td>
        </tr>`;
    }).join("") : `<tr><td colspan="7" class="p-6 text-center text-slate-400">No assigned hospitals match this filter.</td></tr>`;
    return;
  }

  // SUPER ADMIN VIEW (Full Business Intelligence — OTHERS strictly excluded from analytics)
  const filteredOtherWork = (otherPayments || []).filter(op => {
    if (op.paymentType !== "OTHER_WORK") return false;
    if (fHosp !== "ALL" && normKey(op.hospitalName) !== normKey(fHosp)) return false;
    if ((fAssoc !== "ALL" || fStage !== "ALL" || fPay !== "ALL") && !allowedHospNames.has(normKey(op.hospitalName))) return false;
    return true;
  });

  const receivedOtherWork = filteredOtherWork.reduce((s, op) => s + (Number(op.amount) || 0), 0);
  const totalRevenue = receivedConsultancy + receivedOtherWork;

  const assocNames = Array.from(new Set([...(associates || []), ...filteredHosp.map(h => h.associate).filter(Boolean)]));
  const assocRowsHtml = assocNames.map(ag => {
    const agHosp = filteredHosp.filter(h => normKey(h.associate) === normKey(ag));
    const agConsultPaid = agHosp.reduce((s, h) => s + computeHospitalPaymentStats(h).paidAmount, 0);
    const agConsultDue = agHosp.reduce((s, h) => s + computeHospitalPaymentStats(h).balanceDue, 0);
    const agEarnedComm = agHosp.reduce((s, h) => s + computeHospitalPaymentStats(h).earnedCommission, 0);
    const agDirectExp = filteredExp
      .filter(ex => ex.category !== "Associate Commission" && (normKey(ex.actorName).indexOf(normKey(ag)) !== -1 || normKey(ex.associateName).indexOf(normKey(ag)) !== -1))
      .reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const netContrib = agConsultPaid - agEarnedComm - agDirectExp;

    return `
      <tr class="hover:bg-slate-50">
        <td class="p-2.5 font-black text-slate-900">${escapeHtml(ag)}</td>
        <td class="p-2.5 text-center font-bold">${agHosp.length}</td>
        <td class="p-2.5 text-right font-bold text-emerald-700">${fmt(agConsultPaid)}</td>
        <td class="p-2.5 text-right font-bold text-red-700">${fmt(agConsultDue)}</td>
        <td class="p-2.5 text-right font-extrabold text-amber-800">${fmt(agEarnedComm)}</td>
        <td class="p-2.5 text-right text-slate-700">${fmt(agDirectExp)}</td>
        <td class="p-2.5 text-right font-black ${netContrib >= 0 ? "text-emerald-700" : "text-red-700"}">${fmt(netContrib)}</td>
      </tr>`;
  }).join("");
  document.getElementById("associateAnalyticsTableBody").innerHTML = assocRowsHtml || `<tr><td colspan="7" class="p-6 text-center text-slate-400">No associates found.</td></tr>`;

  const loggedNonCommExp = filteredExp.filter(ex => ex.category !== "Associate Commission").reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const loggedCommExp = filteredExp.filter(ex => ex.category === "Associate Commission").reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const effectiveCommCost = Math.max(totalEarnedComm, loggedCommExp);
  const totalExpenses = loggedNonCommExp + effectiveCommCost;

  const netProfit = totalRevenue - totalExpenses;
  const roiPct = totalExpenses > 0 ? Math.round((netProfit / totalExpenses) * 100) : (totalRevenue > 0 ? 100 : 0);
  const netMarginPct = totalRevenue > 0 ? Math.round((netProfit / totalRevenue) * 100) : 0;

  const directProjectExp = filteredExp.filter(ex => ["Travelling", "Fooding", "Accommodation"].includes(ex.category)).reduce((s, x) => s + (Number(x.amount) || 0), 0) + effectiveCommCost;
  const grossProfit = totalRevenue - directProjectExp;
  const grossMarginPct = totalRevenue > 0 ? Math.round((grossProfit / totalRevenue) * 100) : 0;

  const salaryFixedCost = filteredExp.filter(ex => ex.category === "Salary").reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const contribRatio = totalRevenue > 0 ? Math.max(0.1, grossProfit / totalRevenue) : 0.65;
  const breakEvenRevenue = salaryFixedCost > 0 ? Math.round(salaryFixedCost / contribRatio) : totalExpenses;
  const breakEvenReachedPct = breakEvenRevenue > 0 ? Math.min(100, Math.round((totalRevenue / breakEvenRevenue) * 100)) : 100;

  const expectedWorkValue = filteredHosp.reduce((s, h) => s + Math.round(((Number(h.totalFee) || 0) * getWorkStepInfo(h).workPct) / 100), 0);
  const collectionEfficiencyPct = expectedWorkValue > 0 ? Math.min(100, Math.round((receivedConsultancy / expectedWorkValue) * 100)) : 100;

  const behindWorkDue = filteredHosp.filter(h => isHospitalPaymentDue(h)).reduce((s, h) => s + computeHospitalPaymentStats(h).balanceDue, 0);
  const regularDue = Math.max(0, balanceDueConsultancy - behindWorkDue);

  document.getElementById("analyticsPrimaryKpis").innerHTML = `
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-[11px] font-bold text-slate-500 uppercase">Total Cash In (Consultancy + Other Work)</div>
      <div class="text-2xl font-black text-emerald-700 mt-1">${fmt(totalRevenue)}</div>
      <div class="text-[11px] text-slate-600 mt-1">Consultancy: <strong>${fmt(receivedConsultancy)}</strong> • Other Work: <strong>${fmt(receivedOtherWork)}</strong></div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-[11px] font-bold text-slate-500 uppercase">Total Expenses (Incl. Comm. & Salary)</div>
      <div class="text-2xl font-black text-red-700 mt-1">${fmt(totalExpenses)}</div>
      <div class="text-[11px] text-slate-600 mt-1">Ops/Salary: <strong>${fmt(loggedNonCommExp)}</strong> • Comm.: <strong>${fmt(effectiveCommCost)}</strong></div>
    </div>
    <div class="bg-slate-900 text-white rounded-2xl p-4 shadow-sm">
      <div class="text-[11px] font-bold text-amber-300 uppercase">Net Profit & ROI %</div>
      <div class="text-2xl font-black ${netProfit >= 0 ? "text-emerald-400" : "text-red-400"} mt-1">${fmt(netProfit)} <span class="text-sm font-extrabold">(${roiPct}% ROI)</span></div>
      <div class="text-[11px] text-slate-300 mt-1">Gross Margin: <strong>${grossMarginPct}%</strong> • Net Margin: <strong>${netMarginPct}%</strong></div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-[11px] font-bold text-slate-500 uppercase">Consultancy Receivables Due</div>
      <div class="text-2xl font-black text-amber-700 mt-1">${fmt(balanceDueConsultancy)}</div>
      <div class="text-[11px] text-red-700 font-bold mt-1">Overdue (Behind Work): ${fmt(behindWorkDue)}</div>
    </div>
  `;

  document.getElementById("analyticsAdvancedKpis").innerHTML = `
    <div class="bg-blue-50/70 rounded-2xl border border-blue-200 p-4">
      <div class="text-[11px] font-extrabold text-blue-950 uppercase">⚖️ Break-Even Point</div>
      <div class="text-lg font-black text-blue-900 mt-1">${fmt(breakEvenRevenue)} <span class="text-xs font-bold">(${breakEvenReachedPct}% Reached)</span></div>
      <div class="w-full bg-blue-200 h-1.5 rounded-full overflow-hidden mt-2"><div class="bg-blue-700 h-full" style="width:${breakEvenReachedPct}%"></div></div>
    </div>
    <div class="bg-emerald-50/70 rounded-2xl border border-emerald-200 p-4">
      <div class="text-[11px] font-extrabold text-emerald-950 uppercase">🎯 Collection Efficiency</div>
      <div class="text-lg font-black text-emerald-900 mt-1">${collectionEfficiencyPct}% <span class="text-xs font-semibold">of Work Value</span></div>
      <div class="text-[11px] text-emerald-800 mt-1">Collected ${fmt(receivedConsultancy)} vs ${fmt(expectedWorkValue)} Work</div>
    </div>
    <div class="bg-amber-50/70 rounded-2xl border border-amber-200 p-4">
      <div class="text-[11px] font-extrabold text-amber-950 uppercase">⏳ Receivable Ageing Split</div>
      <div class="text-xs font-bold text-slate-800 mt-1.5 space-y-0.5">
        <div class="text-red-700">Critical (Behind Work): <strong>${fmt(behindWorkDue)}</strong></div>
        <div class="text-slate-600">Upcoming Stages Due: <strong>${fmt(regularDue)}</strong></div>
      </div>
    </div>
    <div class="bg-purple-50/70 rounded-2xl border border-purple-200 p-4">
      <div class="text-[11px] font-extrabold text-purple-950 uppercase">🔥 Burn & Contract Pipeline</div>
      <div class="text-xs font-bold text-slate-800 mt-1.5 space-y-0.5">
        <div>Total Contract Book: <strong>${fmt(totalContractConsultancy)}</strong></div>
        <div>Net Cash Flow: <strong class="${netProfit >= 0 ? "text-emerald-700" : "text-red-700"}">${fmt(netProfit)}</strong></div>
      </div>
    </div>
  `;

  renderAnalyticsCharts({ receivedConsultancy, receivedOtherWork, totalRevenue, totalExpenses, netProfit, filteredExp, effectiveCommCost });
}

function renderAnalyticsCharts(metrics) {
  if (typeof Chart === "undefined") return;
  Object.values(analyticsCharts).forEach(ch => { try { ch.destroy(); } catch (e) {} });
  analyticsCharts = {};

  const c1 = document.getElementById("chartRevExpProfit");
  if (c1) {
    analyticsCharts.c1 = new Chart(c1, {
      type: "bar",
      data: {
        labels: ["Total Cash In", "Total Expenses", "Net Profit"],
        datasets: [{ label: "Amount (₹)", data: [metrics.totalRevenue, metrics.totalExpenses, metrics.netProfit], backgroundColor: ["#059669", "#dc2626", metrics.netProfit >= 0 ? "#0f172a" : "#e11d48"], borderRadius: 8 }]
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } }
    });
  }

  const c2 = document.getElementById("chartRevenueMix");
  if (c2) {
    analyticsCharts.c2 = new Chart(c2, {
      type: "doughnut",
      data: { labels: ["Consultancy Fee Paid", "Other Work Payments"], datasets: [{ data: [metrics.receivedConsultancy, metrics.receivedOtherWork], backgroundColor: ["#dc2626", "#2563eb"] }] },
      options: { responsive: true, maintainAspectRatio: false }
    });
  }

  const catNames = ["Travelling", "Fooding", "Accommodation", "Salary", "Associate Commission", "Other"];
  const catVals = catNames.map(cat => cat === "Associate Commission" ? metrics.effectiveCommCost : metrics.filteredExp.filter(e => e.category === cat).reduce((s, x) => s + (Number(x.amount) || 0), 0));
  const c3 = document.getElementById("chartExpenseCat");
  if (c3) {
    analyticsCharts.c3 = new Chart(c3, {
      type: "bar",
      data: { labels: catNames, datasets: [{ label: "Expense (₹)", data: catVals, backgroundColor: ["#f59e0b", "#10b981", "#6366f1", "#0f172a", "#dc2626", "#64748b"], borderRadius: 6 }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } }
    });
  }

  const monthMap = {};
  metrics.filteredExp.forEach(e => { const m = e.monthKey || "2026-12"; monthMap[m] = (monthMap[m] || 0) + (Number(e.amount) || 0); });
  const months = Object.keys(monthMap).sort();
  const mLabels = months.length ? months : [new Date().toISOString().slice(0, 7)];
  const c4 = document.getElementById("chartMomTrend");
  if (c4) {
    analyticsCharts.c4 = new Chart(c4, {
      type: "line",
      data: { labels: mLabels, datasets: [{ label: "Monthly Expenses (₹)", data: mLabels.map(m => monthMap[m] || 0), borderColor: "#dc2626", backgroundColor: "rgba(220, 38, 38, 0.12)", fill: true, tension: 0.3 }] },
      options: { responsive: true, maintainAspectRatio: false }
    });
  }
}
