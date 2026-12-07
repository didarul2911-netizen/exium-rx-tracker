/* Exium Rx Tracker — Mobile-First PWA & Web Workspace */

const STORAGE_TOKEN_KEY = "exium_rx_token";
const STORAGE_USER_KEY = "exium_rx_user";

const state = {
  token: null,
  user: null,
  hierarchy: null,
  selectedRole: null,
  selectedCandidate: null,
  loginMode: "sap",
  deferredInstallPrompt: null,

  // MIO state
  mioDate: null,
  mioSheet: null,
  mioCounts: {},
  mioFilter: "mapped",
  mioTab: "entry",

  // RH state
  rhDate: null,
  rhQueueData: null,
  rhFilter: "all",
  rhTab: "approvals",
  rhEditBuffers: {},       // { territory_sap: { doctor_id: count } }
  rhExpanded: {},        // { territory_sap: bool }
  rhTerritoryDocs: {},   // { territory_sap: [doctors] }

  // Reports state
  repSubTab: "summary",
  repData: null,
  repChart: null,
};

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function escapeHtml(val) {
  if (val === null || val === undefined) return "";
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function offsetDateStr(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localDateStr(d);
}

function formatDisplayDate(iso) {
  if (!iso) return "-";
  const parts = iso.split("-");
  if (parts.length !== 3) return iso;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mIdx = parseInt(parts[1], 10) - 1;
  return `${parts[2]}-${months[mIdx] || parts[1]}-${parts[0]}`;
}

function getInitials(name) {
  const cleaned = String(name || "").replace(/^(Mr\.|Ms\.|Mrs\.|Dr\.|Md\.)\s+/i, "").trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "EX";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

function renderAvatarHtml(el, empSap, name) {
  const initials = escapeHtml(getInitials(name));
  if (window.EXIUM_STATIC_MODE || !empSap || empSap === "0" || empSap === "ADMIN") {
    el.innerHTML = `<span>${initials}</span>`;
    return;
  }
  el.innerHTML = `<img src="./api/pic/${encodeURIComponent(empSap)}?name=${encodeURIComponent(name || "")}" alt="${escapeHtml(name)}" class="w-full h-full object-cover" onerror="this.parentElement.innerHTML='<span>${initials}</span>'">`;
}

function showToast(message, type = "success") {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  const styles =
    type === "error"
      ? "bg-rose-700 border-rose-500 text-white"
      : type === "warn"
      ? "bg-amber-600 border-amber-400 text-white"
      : "bg-slate-900 border-slate-700 text-white";
  el.className = `pointer-events-auto border rounded-2xl px-4 py-3 shadow-xl text-xs sm:text-sm font-bold fade-in ${styles}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 250);
  }, 3200);
}

function renderExiumBadges(doc) {
  const badges = [];
  if (doc.emp_cat) {
    badges.push(
      `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-extrabold bg-orange-100 text-orange-800 border border-orange-200">EMP: ${escapeHtml(doc.emp_cat)}</span>`
    );
  }
  if (doc.exm_cat) {
    badges.push(
      `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-extrabold bg-indigo-100 text-indigo-800 border border-indigo-200">EXM: ${escapeHtml(doc.exm_cat)}</span>`
    );
  }
  const tierColors = {
    Core: "bg-emerald-100 text-emerald-800 border-emerald-200",
    Support: "bg-sky-100 text-sky-800 border-sky-200",
    Prospect: "bg-purple-100 text-purple-800 border-purple-200",
    "Non-Exium": "bg-slate-100 text-slate-600 border-slate-200",
  };
  const tc = tierColors[doc.exium_tier] || tierColors["Non-Exium"];
  badges.push(`<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold border ${tc}">${escapeHtml(doc.exium_tier)}</span>`);
  return badges.join(" ");
}

async function apiFetch(url, options = {}) {
  if (window.EXIUM_STATIC_MODE && window.STATIC_ADAPTER) {
    try {
      return await window.STATIC_ADAPTER.handle(url, options, state.user);
    } catch (err) {
      if (err.status === 401 && state.user) {
        logout(true);
      }
      throw err;
    }
  }
  const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  const res = await fetch(url, Object.assign({}, options, { headers }));
  if (res.status === 401 && state.user) {
    logout(true);
    throw new Error("Session expired. Please sign in again.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// PWA Service Worker & Network Indicators
// ---------------------------------------------------------------------------
function initPwaAndNetwork() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    document.getElementById("btn-install-login")?.classList.remove("hidden");
    document.getElementById("btn-install-app")?.classList.remove("hidden");
  });
  const updateNet = () => {
    const pill = document.getElementById("net-status-pill");
    if (!pill) return;
    if (navigator.onLine) {
      pill.textContent = "Online";
      pill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200";
    } else {
      pill.textContent = "Offline";
      pill.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300";
    }
  };
  window.addEventListener("online", updateNet);
  window.addEventListener("offline", updateNet);
  updateNet();
}

async function triggerInstallApp() {
  if (state.deferredInstallPrompt) {
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    document.getElementById("btn-install-login")?.classList.add("hidden");
    document.getElementById("btn-install-app")?.classList.add("hidden");
  } else {
    document.getElementById("install-guide-modal").classList.remove("hidden");
  }
}

// ---------------------------------------------------------------------------
// Boot & Authentication
// ---------------------------------------------------------------------------
async function bootstrap() {
  initPwaAndNetwork();
  const savedToken = localStorage.getItem(STORAGE_TOKEN_KEY) || sessionStorage.getItem(STORAGE_TOKEN_KEY);
  const savedUser = localStorage.getItem(STORAGE_USER_KEY) || sessionStorage.getItem(STORAGE_USER_KEY);

  if (savedToken && savedUser) {
    state.token = savedToken;
    if (window.EXIUM_STATIC_MODE) {
      try { state.user = JSON.parse(savedUser); } catch (_) {}
    }
    try {
      const me = await apiFetch("./api/auth/me");
      state.user = me.user;
      await enterAppShell();
      return;
    } catch (_) {
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      localStorage.removeItem(STORAGE_USER_KEY);
      sessionStorage.removeItem(STORAGE_TOKEN_KEY);
      sessionStorage.removeItem(STORAGE_USER_KEY);
      state.token = null;
      state.user = null;
    }
  }
  await ensureHierarchyLoaded();
}

async function ensureHierarchyLoaded() {
  if (state.hierarchy) return state.hierarchy;
  const data = await apiFetch("./api/auth/hierarchy");
  state.hierarchy = data;
  return data;
}

function selectLoginRole(role) {
  state.selectedRole = role;
  state.selectedCandidate = null;
  document.getElementById("login-pin-section").classList.add("hidden");
  document.getElementById("login-error-msg").classList.add("hidden");

  document.querySelectorAll(".role-card").forEach((btn) => {
    btn.classList.remove("ring-2", "ring-orange-500", "border-orange-500");
  });
  document.getElementById(`role-btn-${role}`)?.classList.add("ring-2", "ring-orange-500", "border-orange-500");

  const labels = { MIO: "Sr. / MIO", RH: "Regional Head", ZH: "Zonal Head", DH: "Divisional Head" };
  document.getElementById("login-role-status").textContent = `Selected: ${labels[role]}`;
  document.getElementById("login-locator-section").classList.remove("hidden");

  configureLocationDropdownsForRole(role);
  if (state.loginMode === "sap") {
    const val = document.getElementById("sap-lookup-input").value.trim();
    if (val) lookupSapNow();
  }
}

function switchLoginMode(mode) {
  state.loginMode = mode;
  const sapBtn = document.getElementById("mode-btn-sap");
  const locBtn = document.getElementById("mode-btn-location");
  if (mode === "sap") {
    sapBtn.className = "px-3 py-1.5 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-xs transition cursor-pointer";
    locBtn.className = "px-3 py-1.5 rounded-lg text-xs font-bold text-slate-600 hover:text-slate-900 transition cursor-pointer";
    document.getElementById("login-mode-sap").classList.remove("hidden");
    document.getElementById("login-mode-location").classList.add("hidden");
  } else {
    locBtn.className = "px-3 py-1.5 rounded-lg text-xs font-bold bg-white text-slate-900 shadow-xs transition cursor-pointer";
    sapBtn.className = "px-3 py-1.5 rounded-lg text-xs font-bold text-slate-600 hover:text-slate-900 transition cursor-pointer";
    document.getElementById("login-mode-location").classList.remove("hidden");
    document.getElementById("login-mode-sap").classList.add("hidden");
  }
}

let sapTimer = null;
function onSapInputDebounced() {
  clearTimeout(sapTimer);
  sapTimer = setTimeout(lookupSapNow, 220);
}

async function lookupSapNow() {
  const q = document.getElementById("sap-lookup-input").value.trim();
  const listEl = document.getElementById("sap-matches-list");
  if (!q) {
    listEl.innerHTML = "";
    return;
  }
  const roleParam = state.selectedRole || "";
  const data = await apiFetch(`./api/auth/lookup-sap?sap=${encodeURIComponent(q)}&role=${encodeURIComponent(roleParam)}`);
  const matches = data.matches || [];
  if (!matches.length) {
    listEl.innerHTML = `<div class="text-xs text-slate-500 p-2 bg-slate-50 rounded-xl">No employee found for SAP "${escapeHtml(q)}". Try switching to <strong>Select Location</strong>.</div>`;
    return;
  }
  if (matches.length === 1) {
    selectCandidateForPin(matches[0]);
  }
  listEl.innerHTML = matches
    .map(
      (m, idx) => `
      <button type="button" onclick='selectCandidateByIdx(${idx})' class="w-full text-left p-3 rounded-xl border border-slate-200 hover:border-orange-500 bg-white hover:bg-orange-50/40 transition flex items-center justify-between gap-3 cursor-pointer overflow-hidden">
        <div class="flex-1 min-w-0">
          <div class="text-xs sm:text-sm font-extrabold text-slate-900 break-words">${escapeHtml(m.emp_name)} <span class="text-[10px] font-bold text-orange-600 ml-1 whitespace-nowrap">${escapeHtml(m.role_label)}</span></div>
          <div class="text-[11px] text-slate-500 break-words leading-snug mt-0.5">${escapeHtml(m.emp_desig)} &bull; ${escapeHtml(m.hierarchy)}</div>
        </div>
        <span class="px-2.5 py-1 rounded-lg bg-slate-900 text-white text-[11px] font-bold flex-shrink-0">Select</span>
      </button>`
    )
    .join("");
  window._lastSapMatches = matches;
}

function selectCandidateByIdx(idx) {
  const m = (window._lastSapMatches || [])[idx];
  if (m) selectCandidateForPin(m);
}

async function configureLocationDropdownsForRole(role) {
  const h = await ensureHierarchyLoaded();
  const selDiv = document.getElementById("sel-div");
  const selZone = document.getElementById("sel-zone");
  const selReg = document.getElementById("sel-reg");
  const selTerr = document.getElementById("sel-terr");

  selDiv.innerHTML = `<option value="">-- Choose Division --</option>` + h.divisions.map((d) => `<option value="${escapeHtml(d.sap_code)}">${escapeHtml(d.name)}</option>`).join("");
  selZone.innerHTML = `<option value="">-- Choose Zone --</option>`;
  selReg.innerHTML = `<option value="">-- Choose Region --</option>`;
  selTerr.innerHTML = `<option value="">-- Choose Territory --</option>`;

  document.getElementById("grp-div").classList.remove("hidden");
  document.getElementById("grp-zone").classList.toggle("hidden", role === "DH");
  document.getElementById("grp-reg").classList.toggle("hidden", role === "DH" || role === "ZH");
  document.getElementById("grp-terr").classList.toggle("hidden", role !== "MIO");
}

function onLoginDivChange(divSap) {
  const h = state.hierarchy;
  document.getElementById("login-pin-section").classList.add("hidden");
  const selZone = document.getElementById("sel-zone");
  selZone.innerHTML = `<option value="">-- Choose Zone --</option>`;
  document.getElementById("sel-reg").innerHTML = `<option value="">-- Choose Region --</option>`;
  document.getElementById("sel-terr").innerHTML = `<option value="">-- Choose Territory --</option>`;
  if (!divSap) return;

  if (state.selectedRole === "DH") {
    const d = h.divisions.find((x) => x.sap_code === divSap);
    if (d) {
      selectCandidateForPin({
        role: "DH",
        role_label: "Divisional Head",
        target_sap: d.sap_code,
        emp_sap: d.head_sap,
        emp_name: d.head_name,
        emp_desig: d.head_desig,
        hierarchy: `${d.name} Division`,
        phone_hint: d.phone_hint,
      });
    }
    return;
  }

  const zones = h.zones.filter((z) => z.division_sap === divSap);
  selZone.innerHTML = `<option value="">-- Choose Zone --</option>` + zones.map((z) => `<option value="${escapeHtml(z.sap_code)}">${escapeHtml(z.name)}</option>`).join("");
}

function onLoginZoneChange(zoneSap) {
  const h = state.hierarchy;
  document.getElementById("login-pin-section").classList.add("hidden");
  const selReg = document.getElementById("sel-reg");
  selReg.innerHTML = `<option value="">-- Choose Region --</option>`;
  document.getElementById("sel-terr").innerHTML = `<option value="">-- Choose Territory --</option>`;
  if (!zoneSap) return;

  if (state.selectedRole === "ZH") {
    const z = h.zones.find((x) => x.sap_code === zoneSap);
    const d = h.divisions.find((x) => x.sap_code === z?.division_sap);
    if (z) {
      selectCandidateForPin({
        role: "ZH",
        role_label: "Zonal Head",
        target_sap: z.sap_code,
        emp_sap: z.head_sap,
        emp_name: z.head_name,
        emp_desig: z.head_desig,
        hierarchy: `${d?.name || ""} > ${z.name}`,
        phone_hint: z.phone_hint,
      });
    }
    return;
  }

  const regs = h.regions.filter((r) => r.zone_sap === zoneSap);
  selReg.innerHTML = `<option value="">-- Choose Region --</option>` + regs.map((r) => `<option value="${escapeHtml(r.sap_code)}">${escapeHtml(r.name)}</option>`).join("");
}

function onLoginRegChange(regSap) {
  const h = state.hierarchy;
  document.getElementById("login-pin-section").classList.add("hidden");
  const selTerr = document.getElementById("sel-terr");
  selTerr.innerHTML = `<option value="">-- Choose Territory --</option>`;
  if (!regSap) return;

  if (state.selectedRole === "RH") {
    const r = h.regions.find((x) => x.sap_code === regSap);
    const z = h.zones.find((x) => x.sap_code === r?.zone_sap);
    const d = h.divisions.find((x) => x.sap_code === r?.division_sap);
    if (r) {
      selectCandidateForPin({
        role: "RH",
        role_label: "Regional Head",
        target_sap: r.sap_code,
        emp_sap: r.head_sap,
        emp_name: r.head_name,
        emp_desig: r.head_desig,
        hierarchy: `${d?.name || ""} > ${z?.name || ""} > ${r.name}`,
        phone_hint: r.phone_hint,
      });
    }
    return;
  }

  const terrs = h.territories.filter((t) => t.region_sap === regSap);
  selTerr.innerHTML = `<option value="">-- Choose Territory --</option>` + terrs.map((t) => `<option value="${escapeHtml(t.sap_code)}">${escapeHtml(t.name)} (${escapeHtml(t.mio_name)})</option>`).join("");
}

function onLoginTerrChange(terrSap) {
  const h = state.hierarchy;
  document.getElementById("login-pin-section").classList.add("hidden");
  if (!terrSap) return;
  const t = h.territories.find((x) => x.sap_code === terrSap);
  const r = h.regions.find((x) => x.sap_code === t?.region_sap);
  const z = h.zones.find((x) => x.sap_code === t?.zone_sap);
  if (t) {
    selectCandidateForPin({
      role: "MIO",
      role_label: "Sr. / MIO",
      target_sap: t.sap_code,
      emp_sap: t.mio_sap || t.mio_code,
      emp_name: t.mio_name,
      emp_desig: t.mio_desig,
      hierarchy: `${z?.name || ""} > ${r?.name || ""} > ${t.name}`,
      phone_hint: t.phone_hint,
    });
  }
}

function selectCandidateForPin(c) {
  state.selectedCandidate = c;
  document.getElementById("login-emp-name").textContent = c.emp_name;
  document.getElementById("login-emp-role").textContent = c.role_label;
  document.getElementById("login-emp-desig").textContent = `${c.emp_desig}${c.emp_sap && c.emp_sap !== "0" ? " • SAP: " + c.emp_sap : ""}`;
  document.getElementById("login-emp-hierarchy").textContent = c.hierarchy;
  document.getElementById("login-phone-hint").textContent = c.phone_hint;
  renderAvatarHtml(document.getElementById("login-avatar"), c.emp_sap, c.emp_name);
  document.getElementById("login-pin-input").value = "";
  document.getElementById("login-error-msg").classList.add("hidden");
  document.getElementById("login-pin-section").classList.remove("hidden");
  document.getElementById("login-pin-input").focus();
}

async function submitLogin() {
  const c = state.selectedCandidate;
  if (!c) return;
  const pin = document.getElementById("login-pin-input").value.trim();
  const errEl = document.getElementById("login-error-msg");
  errEl.classList.add("hidden");
  if (!pin) {
    errEl.textContent = "Please enter your 4-digit PIN.";
    errEl.classList.remove("hidden");
    return;
  }

  try {
    const data = await apiFetch("./api/auth/login", {
      method: "POST",
      body: JSON.stringify({ role: c.role, target_sap: c.target_sap, pin }),
    });
    completeLogin(data);
  } catch (err) {
    errEl.textContent = err.message || "Invalid PIN";
    errEl.classList.remove("hidden");
  }
}

function openAdminLoginModal() {
  document.getElementById("admin-password-input").value = "";
  document.getElementById("admin-error-msg").classList.add("hidden");
  document.getElementById("admin-modal").classList.remove("hidden");
  setTimeout(() => document.getElementById("admin-password-input").focus(), 50);
}

function closeAdminLoginModal() {
  document.getElementById("admin-modal").classList.add("hidden");
}

async function submitAdminLogin() {
  const pw = document.getElementById("admin-password-input").value;
  const errEl = document.getElementById("admin-error-msg");
  try {
    const data = await apiFetch("./api/auth/login", {
      method: "POST",
      body: JSON.stringify({ role: "ADMIN", target_sap: "NATIONAL", pin: pw }),
    });
    closeAdminLoginModal();
    completeLogin(data);
  } catch (err) {
    errEl.textContent = err.message || "Invalid password";
    errEl.classList.remove("hidden");
  }
}

async function completeLogin(data) {
  state.token = data.token;
  state.user = data.user;
  const remember = document.getElementById("login-remember")?.checked ?? true;
  if (remember) {
    localStorage.setItem(STORAGE_TOKEN_KEY, data.token);
    localStorage.setItem(STORAGE_USER_KEY, JSON.stringify(data.user));
  } else {
    sessionStorage.setItem(STORAGE_TOKEN_KEY, data.token);
    sessionStorage.setItem(STORAGE_USER_KEY, JSON.stringify(data.user));
  }
  await enterAppShell();
}

async function logout(silent = false) {
  try {
    await apiFetch("./api/auth/logout", { method: "POST" });
  } catch (_) {}
  localStorage.removeItem(STORAGE_TOKEN_KEY);
  localStorage.removeItem(STORAGE_USER_KEY);
  sessionStorage.removeItem(STORAGE_TOKEN_KEY);
  sessionStorage.removeItem(STORAGE_USER_KEY);
  state.token = null;
  state.user = null;
  state.selectedRole = null;
  state.selectedCandidate = null;
  state.rhQueueData = null;
  state.mioSheet = null;
  state.repData = null;

  document.querySelectorAll(".role-card").forEach((btn) => {
    btn.classList.remove("ring-2", "ring-orange-500", "border-orange-500");
  });
  document.getElementById("login-role-status").textContent = "Choose one";
  document.getElementById("sap-lookup-input").value = "";
  document.getElementById("sap-matches-list").innerHTML = "";
  document.getElementById("login-pin-input").value = "";
  document.getElementById("login-pin-section").classList.add("hidden");
  document.getElementById("login-locator-section").classList.add("hidden");
  document.getElementById("rh-queue-list").innerHTML = "";
  document.getElementById("mio-doctors-list").innerHTML = "";

  document.getElementById("app-shell").classList.add("hidden");
  document.getElementById("login-view").classList.remove("hidden");
  if (!silent) showToast("Signed out.");
}

// ---------------------------------------------------------------------------
// App Shell Routing by Role
// ---------------------------------------------------------------------------
async function enterAppShell() {
  const u = state.user;
  document.getElementById("login-view").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");

  document.getElementById("header-user-name").textContent = u.name;
  document.getElementById("header-user-role").textContent = u.role_label;
  renderAvatarHtml(document.getElementById("header-avatar"), u.emp_sap, u.name);

  if (u.role === "MIO") {
    document.getElementById("header-scope-sub").textContent = `${u.territory_name} (Territory)`;
  } else if (u.role === "RH") {
    document.getElementById("header-scope-sub").textContent = `${u.region_name} • ${u.zone_name}`;
  } else if (u.role === "ZH") {
    document.getElementById("header-scope-sub").textContent = `${u.zone_name} • ${u.division_name}`;
  } else if (u.role === "DH") {
    document.getElementById("header-scope-sub").textContent = `${u.division_name} Division`;
  } else {
    document.getElementById("header-scope-sub").textContent = "National Overview (7 Divisions)";
  }

  document.getElementById("mio-workspace").classList.add("hidden");
  document.getElementById("rh-workspace").classList.add("hidden");
  document.getElementById("reports-workspace").classList.add("hidden");

  buildRoleNavigation(u.role);

  if (u.role === "MIO") {
    document.getElementById("mio-workspace").classList.remove("hidden");
    const today = localDateStr();
    state.mioDate = today;
    document.getElementById("mio-date-picker").value = today;
    document.getElementById("mio-date-picker").max = today;
    document.getElementById("mio-hist-start").value = localDateStr(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
    document.getElementById("mio-hist-end").value = today;
    switchMioTab("entry");
    await loadMioEntrySheet(today);
  } else if (u.role === "RH") {
    document.getElementById("rh-workspace").classList.remove("hidden");
    const today = localDateStr();
    state.rhDate = today;
    document.getElementById("rh-date-picker").value = today;
    document.getElementById("rh-date-picker").max = today;
    await ensureHierarchyLoaded();
    setupReportScopeFilters();
    setReportPeriod("mtd", false);
    switchRhTab("approvals");
    await loadRhQueue(today);
  } else {
    // ZH, DH, ADMIN (Read-Only Reports)
    document.getElementById("reports-workspace").classList.remove("hidden");
    document.getElementById("rep-readonly-note").classList.remove("hidden");
    initCloudSetupCard(u);
    await ensureHierarchyLoaded();
    setupReportScopeFilters();
    setReportPeriod("mtd", false);
    await loadReports();
  }
}

function initCloudSetupCard(u) {
  const card = document.getElementById("cloud-setup-card");
  if (!card) return;
  const show = Boolean(window.EXIUM_STATIC_MODE && u && u.role === "ADMIN" && window.STATIC_ADAPTER);
  card.classList.toggle("hidden", !show);
  if (!show) return;
  const curUrl = window.STATIC_ADAPTER.getCloudUrl();
  document.getElementById("cloud-url-input").value = curUrl;
  const badge = document.getElementById("cloud-setup-status-badge");
  if (curUrl) {
    badge.textContent = "Google Sheet Linked";
    badge.className = "px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 self-start";
  } else {
    badge.textContent = "Local Browser Only";
    badge.className = "px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-500/20 text-amber-300 border border-amber-400/30 self-start";
  }
}

async function saveAndTestCloudUrl() {
  if (!window.STATIC_ADAPTER) return;
  const url = document.getElementById("cloud-url-input").value.trim();
  const msg = document.getElementById("cloud-setup-msg");
  window.STATIC_ADAPTER.setCloudUrl(url);
  initCloudSetupCard(state.user);
  msg.classList.remove("hidden");
  if (!url) {
    msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-amber-950 text-amber-200";
    msg.textContent = "Cleared Cloud URL. Switched back to Local Browser storage.";
    return;
  }
  msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-slate-800 text-slate-200";
  msg.textContent = "Testing connection to Google Sheets Web App...";
  try {
    const res = await window.STATIC_ADAPTER.testCloudUrl(url);
    msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-emerald-950 text-emerald-200";
    msg.textContent = `${res.message || "Connected successfully!"} Cloud storage is active.`;
    await loadReports();
  } catch (err) {
    msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-rose-950 text-rose-200";
    msg.textContent = `Connection failed: ${err.message}. Ensure Apps Script is deployed as "Anyone".`;
  }
}

async function syncLocalDataToCloud() {
  if (!window.STATIC_ADAPTER) return;
  const msg = document.getElementById("cloud-setup-msg");
  msg.classList.remove("hidden");
  msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-slate-800 text-slate-200";
  msg.textContent = "Pushing local submissions to Google Sheets...";
  try {
    const cnt = await window.STATIC_ADAPTER.syncAllLocalToCloud();
    msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-emerald-950 text-emerald-200";
    msg.textContent = `Synced ${cnt} submissions to Google Sheets successfully.`;
    await loadReports();
  } catch (err) {
    msg.className = "text-xs font-bold rounded-xl px-3 py-2 bg-rose-950 text-rose-200";
    msg.textContent = err.message;
  }
}

function buildRoleNavigation(role) {
  const desk = document.getElementById("desktop-nav-tabs");
  const mob = document.getElementById("mobile-bottom-nav");

  let items = [];
  if (role === "MIO") {
    items = [
      { id: "entry", label: "Daily Entry", fn: "switchMioTab('entry')" },
      { id: "history", label: "My History", fn: "switchMioTab('history')" },
    ];
  } else if (role === "RH") {
    items = [
      { id: "approvals", label: "Approvals", fn: "switchRhTab('approvals')" },
      { id: "reports", label: "Reports", fn: "switchRhTab('reports')" },
    ];
  } else {
    items = [
      { id: "summary", label: "Summary", fn: "setReportSubTab('summary')" },
      { id: "hierarchy", label: "RH & MIOs", fn: "setReportSubTab('hierarchy')" },
      { id: "doctors", label: "Doctors", fn: "setReportSubTab('doctors')" },
    ];
  }

  desk.innerHTML = items
    .map(
      (it, i) =>
        `<button type="button" data-nav-id="${it.id}" onclick="${it.fn}" class="top-nav-btn px-3.5 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
          i === 0 ? "bg-slate-900 text-white shadow-xs" : "text-slate-600 hover:text-slate-900"
        }">${escapeHtml(it.label)}</button>`
    )
    .join("");

  mob.innerHTML = items
    .map(
      (it, i) =>
        `<button type="button" data-nav-id="${it.id}" onclick="${it.fn}" class="mob-nav-btn flex-1 py-2.5 text-xs font-extrabold text-center transition cursor-pointer ${
          i === 0 ? "text-orange-600 border-t-2 border-orange-600" : "text-slate-500"
        }">${escapeHtml(it.label)}</button>`
    )
    .join("");
}

function highlightNavTab(activeId) {
  document.querySelectorAll(".top-nav-btn").forEach((b) => {
    const active = b.dataset.navId === activeId;
    b.className = `top-nav-btn px-3.5 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
      active ? "bg-slate-900 text-white shadow-xs" : "text-slate-600 hover:text-slate-900"
    }`;
  });
  document.querySelectorAll(".mob-nav-btn").forEach((b) => {
    const active = b.dataset.navId === activeId;
    b.className = `mob-nav-btn flex-1 py-2.5 text-xs font-extrabold text-center transition cursor-pointer ${
      active ? "text-orange-600 border-t-2 border-orange-600 bg-orange-50/40" : "text-slate-500"
    }`;
  });
}

// ---------------------------------------------------------------------------
// MIO WORKFLOW (Ultra-Fast Daily Entry + Offline Draft + History)
// ---------------------------------------------------------------------------
function switchMioTab(tab) {
  state.mioTab = tab;
  highlightNavTab(tab);
  document.getElementById("mio-tab-entry").classList.toggle("hidden", tab !== "entry");
  document.getElementById("mio-tab-history").classList.toggle("hidden", tab !== "history");
  if (tab === "history") loadMioHistory();
}

function setMioDateOffset(days) {
  const target = offsetDateStr(days);
  document.getElementById("mio-date-picker").value = target;
  loadMioEntrySheet(target);
}

function mioDraftKey(rxDate) {
  return `rx_draft_${state.user?.territory_sap}_${rxDate}`;
}

function saveMioDraftLocal(rxDate) {
  const nonZero = {};
  for (const [docId, cnt] of Object.entries(state.mioCounts)) {
    if (cnt > 0) nonZero[docId] = cnt;
  }
  localStorage.setItem(
    mioDraftKey(rxDate),
    JSON.stringify({ updatedAt: Date.now(), counts: nonZero })
  );
  updateMioLiveSummary();
}

async function loadMioEntrySheet(rxDate) {
  state.mioDate = rxDate;
  const today = localDateStr();
  const yest = offsetDateStr(-1);
  document.getElementById("mio-date-btn-today").className =
    rxDate === today
      ? "px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-900 text-white cursor-pointer"
      : "px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 cursor-pointer";
  document.getElementById("mio-date-btn-yesterday").className =
    rxDate === yest
      ? "px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-900 text-white cursor-pointer"
      : "px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 cursor-pointer";

  let data;
  try {
    data = await apiFetch(`./api/mio/entry-sheet?date=${encodeURIComponent(rxDate)}`);
  } catch (err) {
    showToast(err.message || "Failed to load doctor sheet", "error");
    return;
  }
  state.mioSheet = data;
  state.mioCounts = {};

  data.doctors.forEach((doc) => {
    if (doc.today_rx > 0) {
      state.mioCounts[doc.id] = doc.today_rx;
    }
  });

  const sub = data.submission;
  const isApproved = sub.status === "approved";
  const draftBadge = document.getElementById("mio-draft-badge");
  draftBadge.classList.add("hidden");

  if (!isApproved) {
    const rawDraft = localStorage.getItem(mioDraftKey(rxDate));
    if (rawDraft) {
      try {
        const draft = JSON.parse(rawDraft);
        if (draft && draft.counts && typeof draft.counts === "object") {
          state.mioCounts = Object.assign({}, draft.counts);
          draftBadge.classList.remove("hidden");
        }
      } catch (_) {}
    }
  } else {
    localStorage.removeItem(mioDraftKey(rxDate));
  }

  // Update status pill & banners
  const statusBadge = document.getElementById("mio-sub-status-badge");
  const appBanner = document.getElementById("mio-approved-banner");
  const submitBtn = document.getElementById("mio-submit-btn");
  const clearBtn = document.getElementById("mio-clear-btn");
  const copyBtn = document.getElementById("mio-copy-prev-btn");

  if (isApproved) {
    statusBadge.textContent = "Approved by Regional Head";
    statusBadge.className = "px-3 py-1 rounded-full text-xs font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200";
    appBanner.classList.remove("hidden");
    document.getElementById("mio-approved-meta").textContent =
      `Approved by ${sub.approved_by_name || "Regional Head"} at ${sub.approved_at || ""}` +
      (sub.edited_by_rh ? " (Edited by Regional Head)" : "") +
      (sub.rh_note ? ` • Note: ${sub.rh_note}` : "");
    submitBtn.disabled = true;
    submitBtn.textContent = "Approved (Locked)";
    submitBtn.className = "px-5 py-2.5 bg-emerald-600 text-white rounded-xl text-xs sm:text-sm font-extrabold opacity-80 cursor-not-allowed";
    clearBtn.classList.add("hidden");
    copyBtn.classList.add("hidden");
  } else if (sub.status === "submitted") {
    statusBadge.textContent = "Submitted • Pending Approval";
    statusBadge.className = "px-3 py-1 rounded-full text-xs font-extrabold bg-amber-100 text-amber-900 border border-amber-200";
    appBanner.classList.add("hidden");
    submitBtn.disabled = false;
    submitBtn.textContent = "Update Submission";
    submitBtn.className = "px-5 py-2.5 bg-orange-600 hover:bg-orange-500 active:scale-98 text-white rounded-xl text-xs sm:text-sm font-extrabold shadow-lg shadow-orange-600/30 transition cursor-pointer";
    clearBtn.classList.remove("hidden");
    copyBtn.classList.remove("hidden");
  } else {
    statusBadge.textContent = "Not Submitted";
    statusBadge.className = "px-3 py-1 rounded-full text-xs font-extrabold bg-slate-100 text-slate-700 border border-slate-200";
    appBanner.classList.add("hidden");
    submitBtn.disabled = false;
    submitBtn.textContent = "Submit Today's Rx";
    submitBtn.className = "px-5 py-2.5 bg-orange-600 hover:bg-orange-500 active:scale-98 text-white rounded-xl text-xs sm:text-sm font-extrabold shadow-lg shadow-orange-600/30 transition cursor-pointer";
    clearBtn.classList.remove("hidden");
    copyBtn.classList.remove("hidden");
  }

  renderMioDoctors();
  updateMioLiveSummary();
}

function setMioFilter(flt) {
  state.mioFilter = flt;
  document.querySelectorAll(".mio-flt-pill").forEach((el) => {
    el.className = "mio-flt-pill px-3 py-1 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700 whitespace-nowrap cursor-pointer";
  });
  const activeEl = document.getElementById(`mio-flt-${flt}`);
  if (activeEl) {
    activeEl.className = "mio-flt-pill px-3 py-1 rounded-full text-[11px] font-extrabold bg-orange-600 text-white whitespace-nowrap cursor-pointer";
  }
  renderMioDoctors();
}

function renderMioDoctors() {
  if (!state.mioSheet) return;
  const listEl = document.getElementById("mio-doctors-list");
  const query = (document.getElementById("mio-doc-search").value || "").trim().toLowerCase();
  const isApproved = state.mioSheet.submission.status === "approved";

  let docs = state.mioSheet.doctors.filter((d) => {
    const cnt = state.mioCounts[d.id] || 0;
    if (state.mioFilter === "mapped" && d.is_exium_mapped !== 1 && cnt === 0) return false;
    if (state.mioFilter === "frequent" && d.recent_7d_rx === 0 && cnt === 0) return false;
    if (state.mioFilter === "entered" && cnt === 0) return false;
    if (query) {
      const hay = `${d.doctor_name} ${d.specialty} ${d.chamber} ${d.degrees} ${d.dr_master_id} ${d.emp_cat} ${d.exm_cat}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!docs.length) {
    listEl.innerHTML = `<div class="col-span-full bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-500 font-semibold">No matching doctors found for this filter. Try switching to <strong>All Doctors (+Non-Exium)</strong>.</div>`;
    return;
  }

  listEl.innerHTML = docs
    .map((d) => {
      const cnt = state.mioCounts[d.id] || 0;
      const activeCard = cnt > 0 ? "border-orange-400 bg-orange-50/30 ring-1 ring-orange-200" : "border-slate-200 bg-white";
      const prevBadge =
        d.prev_rx > 0
          ? `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-slate-100 text-slate-600">Prev: ${d.prev_rx}</span>`
          : "";
      const rhEditedBadge =
        d.edited_by_rh && isApproved
          ? `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-purple-100 text-purple-800">RH Edited (MIO: ${d.mio_rx_count})</span>`
          : "";

      return `
      <div id="mio-doc-card-${d.id}" class="border rounded-2xl p-3 sm:p-3.5 shadow-xs transition flex items-center justify-between gap-2 overflow-hidden ${activeCard}">
        <div class="min-w-0 flex-1 space-y-1">
          <h4 class="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug break-words">${escapeHtml(d.doctor_name)}</h4>
          <div class="text-[11px] font-semibold text-slate-600 leading-snug break-words">
            ${escapeHtml(d.degrees || "-")}${d.specialty ? ` &bull; ${escapeHtml(d.specialty)}` : ""}
          </div>
          <div class="text-[10px] text-slate-400 leading-snug break-words">${escapeHtml(d.chamber || "Chamber N/A")}</div>
          <div class="flex flex-wrap items-center gap-1 pt-0.5">
            ${renderExiumBadges(d)}
            ${prevBadge}
            ${rhEditedBadge}
          </div>
        </div>

        <div class="flex items-center gap-1 flex-shrink-0">
          <button type="button" ${isApproved ? "disabled" : ""} onclick="stepMioCount(${d.id}, -1)" class="w-9 h-9 sm:w-10 sm:h-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 active:scale-95 text-slate-800 font-extrabold text-lg flex items-center justify-center disabled:opacity-40 cursor-pointer">-</button>
          <input type="number" min="0" max="999" inputmode="numeric" ${isApproved ? "readonly" : ""} id="mio-inp-${d.id}" value="${cnt}" onfocus="this.select()" oninput="setMioCount(${d.id}, this.value)" class="w-11 sm:w-14 h-9 sm:h-10 text-center rounded-xl border-2 ${cnt > 0 ? "border-orange-500 bg-white text-orange-700" : "border-slate-200 bg-slate-50 text-slate-700"} text-sm sm:text-base font-extrabold focus:outline-none focus:border-orange-500">
          <button type="button" ${isApproved ? "disabled" : ""} onclick="stepMioCount(${d.id}, 1)" class="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-orange-600 hover:bg-orange-500 active:scale-95 text-white font-extrabold text-lg flex items-center justify-center disabled:opacity-40 cursor-pointer">+</button>
        </div>
      </div>`;
    })
    .join("");
}

function stepMioCount(docId, delta) {
  if (state.mioSheet?.submission?.status === "approved") return;
  const cur = parseInt(state.mioCounts[docId] || 0, 10);
  const next = Math.max(0, Math.min(999, cur + delta));
  applyMioCountChange(docId, next, true);
}

function setMioCount(docId, rawVal) {
  if (state.mioSheet?.submission?.status === "approved") return;
  const parsed = parseInt(rawVal, 10);
  const next = Number.isNaN(parsed) ? 0 : Math.max(0, Math.min(999, parsed));
  applyMioCountChange(docId, next, false);
}

function applyMioCountChange(docId, next, updateInputVal) {
  if (next > 0) {
    state.mioCounts[docId] = next;
  } else {
    delete state.mioCounts[docId];
  }
  const inp = document.getElementById(`mio-inp-${docId}`);
  if (inp && updateInputVal) inp.value = next;
  if (inp) {
    inp.className = `w-11 sm:w-14 h-9 sm:h-10 text-center rounded-xl border-2 ${
      next > 0 ? "border-orange-500 bg-white text-orange-700" : "border-slate-200 bg-slate-50 text-slate-700"
    } text-sm sm:text-base font-extrabold focus:outline-none focus:border-orange-500`;
  }
  const card = document.getElementById(`mio-doc-card-${docId}`);
  if (card) {
    card.className = `border rounded-2xl p-3 sm:p-3.5 shadow-xs transition flex items-center justify-between gap-2 overflow-hidden ${
      next > 0 ? "border-orange-400 bg-orange-50/30 ring-1 ring-orange-200" : "border-slate-200 bg-white"
    }`;
  }
  document.getElementById("mio-draft-badge").classList.remove("hidden");
  saveMioDraftLocal(state.mioDate);
}

function updateMioLiveSummary() {
  let totalRx = 0;
  let docCount = 0;
  for (const cnt of Object.values(state.mioCounts)) {
    const n = parseInt(cnt, 10) || 0;
    if (n > 0) {
      totalRx += n;
      docCount += 1;
    }
  }
  document.getElementById("mio-live-total-rx").textContent = totalRx;
  document.getElementById("mio-live-doc-count").textContent = docCount;
}

function copyPreviousDayToDraft() {
  if (!state.mioSheet || state.mioSheet.submission.status === "approved") return;
  let copied = 0;
  state.mioSheet.doctors.forEach((d) => {
    if (d.prev_rx > 0 && !(state.mioCounts[d.id] > 0)) {
      state.mioCounts[d.id] = d.prev_rx;
      copied += 1;
    }
  });
  if (copied === 0) {
    showToast("No prior Rx records found to copy.", "warn");
    return;
  }
  saveMioDraftLocal(state.mioDate);
  document.getElementById("mio-draft-badge").classList.remove("hidden");
  renderMioDoctors();
  showToast(`Copied previous Rx counts for ${copied} doctors into draft.`);
}

function clearMioTodayCounts() {
  if (!state.mioSheet || state.mioSheet.submission.status === "approved") return;
  state.mioCounts = {};
  localStorage.removeItem(mioDraftKey(state.mioDate));
  document.getElementById("mio-draft-badge").classList.add("hidden");
  renderMioDoctors();
  updateMioLiveSummary();
}

async function submitMioEntries() {
  if (!state.mioSheet || state.mioSheet.submission.status === "approved") return;
  const entries = Object.entries(state.mioCounts)
    .map(([docId, cnt]) => ({ doctor_id: parseInt(docId, 10), rx_count: parseInt(cnt, 10) || 0 }))
    .filter((x) => x.rx_count > 0);

  const btn = document.getElementById("mio-submit-btn");
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "Submitting...";

  try {
    const res = await apiFetch("./api/mio/submit", {
      method: "POST",
      body: JSON.stringify({ rx_date: state.mioDate, entries }),
    });
    localStorage.removeItem(mioDraftKey(state.mioDate));
    showToast(`Submitted ${res.submission.total_rx} Exium Rx (${res.submission.doctor_count} doctors)!`);
    await loadMioEntrySheet(state.mioDate);
  } catch (err) {
    saveMioDraftLocal(state.mioDate);
    showToast(
      !navigator.onLine
        ? "Offline — saved locally on your phone. Tap Submit once back online."
        : err.message,
      "warn"
    );
  } finally {
    btn.disabled = false;
    if (state.mioSheet?.submission?.status !== "approved") {
      btn.textContent = state.mioSheet?.submission?.status === "submitted" ? "Update Submission" : oldText;
    }
  }
}

async function loadMioHistory() {
  const s = document.getElementById("mio-hist-start").value;
  const e = document.getElementById("mio-hist-end").value;
  let data;
  try {
    data = await apiFetch(`./api/mio/history?start_date=${encodeURIComponent(s)}&end_date=${encodeURIComponent(e)}`);
  } catch (err) {
    showToast(err.message || "Failed to load history", "error");
    return;
  }
  const k = data.kpis;
  document.getElementById("mio-hist-kpis").innerHTML = [
    { label: "Total Exium Rx", val: k.total_rx, sub: "Selected period", cls: "text-slate-900" },
    { label: "Approved Rx", val: k.approved_rx, sub: `${k.approved_days} days approved`, cls: "text-emerald-700" },
    { label: "Pending Approval", val: k.pending_rx, sub: "Awaiting Regional Head", cls: "text-amber-700" },
    { label: "Active Doctors", val: k.active_doctors, sub: `${k.submitted_days} days reported`, cls: "text-orange-600" },
  ]
    .map(
      (c) => `
    <div class="bg-white border border-slate-200 rounded-2xl p-3.5 shadow-xs">
      <div class="text-[11px] font-bold text-slate-500 uppercase">${c.label}</div>
      <div class="text-2xl font-extrabold mt-1 ${c.cls}">${c.val}</div>
      <div class="text-[11px] font-semibold text-slate-400 mt-0.5">${c.sub}</div>
    </div>`
    )
    .join("");

  document.getElementById("mio-hist-days").innerHTML = data.submissions.length
    ? data.submissions
        .map((sub) => {
          const badge =
            sub.status === "approved"
              ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800">Approved</span>`
              : `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900">Pending</span>`;
          return `
          <div onclick="jumpMioToDate('${sub.rx_date}')" class="p-3 rounded-xl border border-slate-200 hover:border-orange-400 bg-slate-50/70 flex items-center justify-between gap-2 cursor-pointer transition">
            <div>
              <div class="text-xs font-extrabold text-slate-900">${formatDisplayDate(sub.rx_date)} ${badge}</div>
              <div class="text-[11px] text-slate-500 mt-0.5">${sub.doctor_count} Doctors &bull; ${sub.submitted_at || ""}</div>
            </div>
            <div class="text-right">
              <div class="text-base font-extrabold text-orange-600">${sub.total_rx} Rx</div>
              <div class="text-[10px] font-bold text-slate-400">Tap to open</div>
            </div>
          </div>`;
        })
        .join("")
    : `<p class="text-xs text-slate-400 py-4 text-center">No submissions in this period.</p>`;

  document.getElementById("mio-hist-doctors").innerHTML = data.doctor_totals.length
    ? data.doctor_totals
        .map(
          (d) => `
        <div class="p-3 rounded-xl border border-slate-200 bg-white flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(d.doctor_name)}</div>
            <div class="text-[11px] text-slate-500 truncate">${escapeHtml(d.specialty || "-")} &bull; ${d.active_days} days</div>
            <div class="flex flex-wrap gap-1 mt-1">${renderExiumBadges(d)}</div>
          </div>
          <div class="text-right flex-shrink-0">
            <div class="text-base font-extrabold text-slate-900">${d.total_rx} Rx</div>
            <div class="text-[10px] font-bold text-emerald-700">${d.approved_rx} Appr / ${d.pending_rx} Pend</div>
          </div>
        </div>`
        )
        .join("")
    : `<p class="text-xs text-slate-400 py-4 text-center">No doctor Rx records yet.</p>`;
}

function jumpMioToDate(rxDate) {
  document.getElementById("mio-date-picker").value = rxDate;
  switchMioTab("entry");
  loadMioEntrySheet(rxDate);
}

// ---------------------------------------------------------------------------
// REGIONAL HEAD WORKSPACE (1-Tap Batch Approval + Inline Edit + Reports)
// ---------------------------------------------------------------------------
function switchRhTab(tab) {
  state.rhTab = tab;
  highlightNavTab(tab);
  document.getElementById("rh-workspace").classList.toggle("hidden", tab !== "approvals");
  document.getElementById("reports-workspace").classList.toggle("hidden", tab !== "reports");
  document.getElementById("rep-readonly-note").classList.add("hidden");
  if (tab === "reports") loadReports();
}

function setRhDateOffset(days) {
  const target = offsetDateStr(days);
  document.getElementById("rh-date-picker").value = target;
  loadRhQueue(target);
}

async function loadRhQueue(rxDate) {
  if (state.rhDate !== rxDate) {
    state.rhExpanded = {};
    state.rhTerritoryDocs = {};
  }
  state.rhDate = rxDate;
  const today = localDateStr();
  const yest = offsetDateStr(-1);
  document.getElementById("rh-date-btn-today").className =
    rxDate === today
      ? "px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-900 text-white cursor-pointer"
      : "px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 cursor-pointer";
  document.getElementById("rh-date-btn-yesterday").className =
    rxDate === yest
      ? "px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-900 text-white cursor-pointer"
      : "px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 cursor-pointer";

  let data;
  try {
    data = await apiFetch(`./api/rh/queue?date=${encodeURIComponent(rxDate)}`);
  } catch (err) {
    showToast(err.message || "Failed to load region queue", "error");
    return;
  }
  state.rhQueueData = data;
  state.rhEditBuffers = {};

  data.queue.forEach((m) => {
    const buf = {};
    (m.entries || []).forEach((e) => {
      buf[e.doctor_id] = e.rx_count;
    });
    state.rhEditBuffers[m.territory_sap] = buf;
  });

  // KPIs (No icons inside KPI cards)
  const k = data.kpis;
  document.getElementById("rh-kpis").innerHTML = [
    { label: "Submitted MIOs", val: `${k.submitted_mios} / ${k.total_mios}`, sub: `${k.not_submitted_mios} not submitted`, cls: "text-slate-900" },
    { label: "Pending Approval", val: k.pending_mios, sub: `${k.pending_rx} Exium Rx waiting`, cls: "text-amber-700" },
    { label: "Approved MIOs", val: k.approved_mios, sub: `${k.approved_rx} Exium Rx approved`, cls: "text-emerald-700" },
    { label: "Region Exium Rx", val: k.total_rx, sub: formatDisplayDate(rxDate), cls: "text-orange-600" },
  ]
    .map(
      (c) => `
    <div class="bg-white border border-slate-200 rounded-2xl p-3.5 shadow-xs">
      <div class="text-[11px] font-bold text-slate-500 uppercase">${c.label}</div>
      <div class="text-2xl font-extrabold mt-1 ${c.cls}">${c.val}</div>
      <div class="text-[11px] font-semibold text-slate-400 mt-0.5">${c.sub}</div>
    </div>`
    )
    .join("");

  const approveAllBtn = document.getElementById("rh-approve-all-btn");
  approveAllBtn.disabled = k.pending_mios === 0;
  approveAllBtn.textContent = k.pending_mios > 0 ? `Approve All Pending (${k.pending_mios})` : "All Pending Approved";

  const otherBanner = document.getElementById("rh-other-pending-banner");
  if (data.other_pending_dates && data.other_pending_dates.length) {
    otherBanner.classList.remove("hidden");
    document.getElementById("rh-other-pending-chips").innerHTML = data.other_pending_dates
      .map(
        (d) =>
          `<button type="button" onclick="jumpRhToDate('${d.rx_date}')" class="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-extrabold text-[11px] cursor-pointer">${formatDisplayDate(d.rx_date)} (${d.pending_count})</button>`
      )
      .join("");
  } else {
    otherBanner.classList.add("hidden");
  }

  renderRhQueue();
}

function jumpRhToDate(rxDate) {
  document.getElementById("rh-date-picker").value = rxDate;
  loadRhQueue(rxDate);
}

function setRhFilter(flt) {
  state.rhFilter = flt;
  document.querySelectorAll(".rh-flt-pill").forEach((el) => {
    el.className = "rh-flt-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 cursor-pointer";
  });
  document.getElementById(`rh-flt-${flt}`).className =
    "rh-flt-pill px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-900 text-white cursor-pointer";
  renderRhQueue();
}

function renderRhQueue() {
  if (!state.rhQueueData) return;
  const q = (document.getElementById("rh-mio-search").value || "").trim().toLowerCase();
  const items = state.rhQueueData.queue.filter((m) => {
    if (state.rhFilter !== "all" && m.status !== state.rhFilter) return false;
    if (q) {
      const hay = `${m.mio_name} ${m.territory_name} ${m.mio_sap}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const container = document.getElementById("rh-queue-list");
  if (!items.length) {
    container.innerHTML = `<div class="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-500 font-semibold">No MIOs match this filter.</div>`;
    return;
  }

  container.innerHTML = items
    .map((m) => {
      const expanded = !!state.rhExpanded[m.territory_sap];
      const statusPill =
        m.status === "approved"
          ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">Approved</span>`
          : m.status === "submitted"
          ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-900 border border-amber-200">Pending Approval</span>`
          : `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-600 border border-slate-200">Not Submitted</span>`;

      const editedTag = m.edited_by_rh
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-100 text-purple-800">Edited by RH</span>`
        : "";

      let primaryActions = "";
      if (m.status === "submitted") {
        primaryActions = `
          <button type="button" onclick="quickApproveMio('${escapeHtml(m.territory_sap)}')" class="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 active:scale-98 text-white rounded-xl text-xs font-extrabold shadow-xs cursor-pointer">
            Approve All
          </button>
          <button type="button" onclick="toggleRhExpand('${escapeHtml(m.territory_sap)}')" class="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl text-xs font-bold cursor-pointer">
            ${expanded ? "Close" : "Review / Edit"}
          </button>`;
      } else if (m.status === "approved") {
        primaryActions = `
          <button type="button" onclick="toggleRhExpand('${escapeHtml(m.territory_sap)}')" class="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl text-xs font-bold cursor-pointer">
            ${expanded ? "Close" : "View / Edit"}
          </button>`;
      } else {
        const callBtn = m.mio_phone
          ? `<a href="tel:${escapeHtml(m.mio_phone)}" class="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl text-xs font-bold">Call MIO</a>`
          : "";
        primaryActions = `
          ${callBtn}
          <button type="button" onclick="toggleRhExpand('${escapeHtml(m.territory_sap)}')" class="px-3.5 py-2 bg-orange-50 hover:bg-orange-100 text-orange-700 border border-orange-200 rounded-xl text-xs font-extrabold cursor-pointer">
            ${expanded ? "Close" : "Enter & Approve"}
          </button>`;
      }

      const cardBorder =
        m.status === "submitted"
          ? "border-amber-300"
          : m.status === "approved"
          ? "border-emerald-200"
          : "border-slate-200";

      return `
      <div class="bg-white border ${cardBorder} rounded-2xl shadow-xs overflow-hidden">
        <div class="p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center gap-3 flex-1 min-w-0">
            <div class="w-11 h-11 rounded-xl bg-slate-900 text-white font-extrabold text-sm flex items-center justify-center overflow-hidden flex-shrink-0">
              ${
                !window.EXIUM_STATIC_MODE && m.mio_sap && m.mio_sap !== "0"
                  ? `<img src="./api/pic/${encodeURIComponent(m.mio_sap)}?name=${encodeURIComponent(m.mio_name || "")}" alt="" class="w-full h-full object-cover" onerror="this.parentElement.textContent='${escapeHtml(getInitials(m.mio_name))}'">`
                  : escapeHtml(getInitials(m.mio_name))
              }
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex flex-wrap items-center gap-1.5">
                <h3 class="text-sm font-extrabold text-slate-900 break-words">${escapeHtml(m.mio_name)}</h3>
                ${statusPill}
                ${editedTag}
              </div>
              <p class="text-xs font-bold text-slate-600 break-words mt-0.5">${escapeHtml(m.territory_name)} <span class="font-normal text-slate-400">&bull; ${escapeHtml(m.mio_desig)}</span></p>
              <p class="text-[11px] text-slate-400 mt-0.5 break-words">
                ${m.status === "not_submitted" ? "No Rx submitted yet" : `${m.doctor_count} Doctors &bull; Submitted ${m.submitted_at || ""}`}
              </p>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between sm:justify-end gap-2 sm:gap-3 flex-shrink-0">
            <div class="text-left sm:text-right mr-1">
              <div class="text-[10px] font-bold uppercase text-slate-400">Exium Rx</div>
              <div class="text-lg font-extrabold ${m.total_rx > 0 ? "text-orange-600" : "text-slate-400"}">${m.total_rx}</div>
            </div>
            <div class="flex flex-wrap items-center gap-2">${primaryActions}</div>
          </div>
        </div>

        ${expanded ? renderRhExpandedPanel(m) : ""}
      </div>`;
    })
    .join("");
}

function renderRhExpandedPanel(m) {
  const buf = state.rhEditBuffers[m.territory_sap] || {};
  const allTerritoryDocs = state.rhTerritoryDocs[m.territory_sap] || [];
  const docMap = {};
  (m.entries || []).forEach((e) => {
    docMap[e.doctor_id] = e;
  });
  allTerritoryDocs.forEach((d) => {
    if (!docMap[d.doctor_id]) docMap[d.doctor_id] = d;
  });

  const activeDocIds = new Set([
    ...(m.entries || []).map((e) => e.doctor_id),
    ...Object.keys(buf).map((id) => parseInt(id, 10)),
  ]);

  const rowsHtml = Array.from(activeDocIds)
    .map((docId) => {
      const d = docMap[docId];
      if (!d) return "";
      const curVal = buf[docId] !== undefined ? buf[docId] : d.rx_count || 0;
      const mioVal = d.mio_rx_count || 0;
      return `
      <div class="p-3 bg-white border border-slate-200 rounded-xl flex items-center justify-between gap-2 overflow-hidden">
        <div class="min-w-0 flex-1">
          <div class="text-xs font-extrabold text-slate-900 break-words">${escapeHtml(d.doctor_name)}</div>
          <div class="text-[11px] text-slate-500 break-words">${escapeHtml(d.degrees || "-")} &bull; ${escapeHtml(d.specialty || "-")}</div>
          <div class="flex flex-wrap items-center gap-1 mt-1">
            ${renderExiumBadges(d)}
            <span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-slate-100 text-slate-600">MIO Input: ${mioVal}</span>
          </div>
        </div>
        <div class="flex items-center gap-1 flex-shrink-0">
          <button type="button" onclick="stepRhEdit('${escapeHtml(m.territory_sap)}', ${docId}, -1)" class="w-9 h-9 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 font-extrabold text-base cursor-pointer">-</button>
          <input type="number" min="0" max="999" inputmode="numeric" id="rh-edit-inp-${escapeHtml(m.territory_sap)}-${docId}" value="${curVal}" onfocus="this.select()" oninput="setRhEdit('${escapeHtml(m.territory_sap)}', ${docId}, this.value)" class="w-11 sm:w-12 h-9 text-center rounded-lg border-2 border-orange-400 bg-white text-sm font-extrabold text-slate-900">
          <button type="button" onclick="stepRhEdit('${escapeHtml(m.territory_sap)}', ${docId}, 1)" class="w-9 h-9 rounded-lg bg-orange-600 hover:bg-orange-500 text-white font-extrabold text-base cursor-pointer">+</button>
        </div>
      </div>`;
    })
    .join("");

  return `
  <div class="border-t border-slate-200 bg-slate-50 p-3.5 sm:p-4 space-y-3">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
      <span class="text-xs font-extrabold text-slate-700 uppercase tracking-wider">Review &amp; Edit Doctors (${escapeHtml(m.territory_name)})</span>
      <input type="text" id="rh-add-doc-search-${escapeHtml(m.territory_sap)}" oninput="searchRhTerritoryDoctor('${escapeHtml(m.territory_sap)}', this.value)" placeholder="+ Add another doctor from this territory..." class="w-full sm:w-72 min-w-0 bg-white border border-slate-300 rounded-xl px-3 py-1.5 text-xs font-semibold">
    </div>
    <div id="rh-add-doc-results-${escapeHtml(m.territory_sap)}" class="space-y-1.5"></div>
    <div class="space-y-2">${rowsHtml || `<p class="text-xs text-slate-500">No doctors entered yet. Search above to add a doctor.</p>`}</div>
    <div class="flex flex-col sm:flex-row gap-2 pt-2 border-t border-slate-200">
      <input type="text" id="rh-note-${escapeHtml(m.territory_sap)}" value="${escapeHtml(m.rh_note || "")}" placeholder="Optional approval note..." class="flex-1 min-w-0 bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs font-semibold">
      <button type="button" onclick="saveEditsAndApproveMio('${escapeHtml(m.territory_sap)}')" class="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-extrabold shadow-sm cursor-pointer flex-shrink-0">
        Save &amp; Approve All
      </button>
    </div>
  </div>`;
}

async function toggleRhExpand(terrSap) {
  state.rhExpanded[terrSap] = !state.rhExpanded[terrSap];
  if (state.rhExpanded[terrSap] && !state.rhTerritoryDocs[terrSap]) {
    const res = await apiFetch(`./api/rh/territory-doctors/${encodeURIComponent(terrSap)}?date=${encodeURIComponent(state.rhDate)}`);
    state.rhTerritoryDocs[terrSap] = res.doctors || [];
  }
  renderRhQueue();
}

function stepRhEdit(terrSap, docId, delta) {
  const buf = (state.rhEditBuffers[terrSap] = state.rhEditBuffers[terrSap] || {});
  const next = Math.max(0, Math.min(999, (parseInt(buf[docId] || 0, 10) || 0) + delta));
  buf[docId] = next;
  const inp = document.getElementById(`rh-edit-inp-${terrSap}-${docId}`);
  if (inp) inp.value = next;
}

function setRhEdit(terrSap, docId, rawVal) {
  const buf = (state.rhEditBuffers[terrSap] = state.rhEditBuffers[terrSap] || {});
  const parsed = parseInt(rawVal, 10);
  buf[docId] = Number.isNaN(parsed) ? 0 : Math.max(0, Math.min(999, parsed));
}

async function searchRhTerritoryDoctor(terrSap, query) {
  const out = document.getElementById(`rh-add-doc-results-${terrSap}`);
  const q = (query || "").trim().toLowerCase();
  if (!q) {
    out.innerHTML = "";
    return;
  }
  if (!state.rhTerritoryDocs[terrSap]) {
    const res = await apiFetch(`./api/rh/territory-doctors/${encodeURIComponent(terrSap)}?date=${encodeURIComponent(state.rhDate)}`);
    state.rhTerritoryDocs[terrSap] = res.doctors || [];
  }
  const matches = state.rhTerritoryDocs[terrSap]
    .filter((d) => `${d.doctor_name} ${d.specialty} ${d.chamber} ${d.emp_cat} ${d.exm_cat}`.toLowerCase().includes(q))
    .slice(0, 6);

  out.innerHTML = matches
    .map(
      (d) => `
    <div class="p-2 bg-orange-50 border border-orange-200 rounded-xl flex items-center justify-between gap-2">
      <div class="min-w-0">
        <div class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(d.doctor_name)}</div>
        <div class="text-[10px] text-slate-600 truncate">${escapeHtml(d.specialty || "-")} &bull; ${renderExiumBadges(d)}</div>
      </div>
      <button type="button" onclick="addDoctorToRhEdit('${escapeHtml(terrSap)}', ${d.doctor_id})" class="px-3 py-1 bg-orange-600 text-white rounded-lg text-[11px] font-extrabold cursor-pointer">+ Add</button>
    </div>`
    )
    .join("");
}

function addDoctorToRhEdit(terrSap, docId) {
  const buf = (state.rhEditBuffers[terrSap] = state.rhEditBuffers[terrSap] || {});
  if (buf[docId] === undefined) buf[docId] = 1;
  renderRhQueue();
}

async function quickApproveMio(terrSap) {
  try {
    await apiFetch("./api/rh/approve-mio", {
      method: "POST",
      body: JSON.stringify({ sap_area_code: terrSap, rx_date: state.rhDate }),
    });
    showToast("Approved all doctors for this MIO.");
    await loadRhQueue(state.rhDate);
  } catch (err) {
    showToast(err.message || "Approval failed", "error");
  }
}

async function saveEditsAndApproveMio(terrSap) {
  const buf = state.rhEditBuffers[terrSap] || {};
  const edits = Object.entries(buf).map(([docId, cnt]) => ({
    doctor_id: parseInt(docId, 10),
    rx_count: parseInt(cnt, 10) || 0,
  }));
  const note = document.getElementById(`rh-note-${terrSap}`)?.value || "";
  try {
    await apiFetch("./api/rh/approve-mio", {
      method: "POST",
      body: JSON.stringify({ sap_area_code: terrSap, rx_date: state.rhDate, edits, rh_note: note }),
    });
    state.rhExpanded[terrSap] = false;
    showToast("Saved edits and approved MIO submission.");
    await loadRhQueue(state.rhDate);
  } catch (err) {
    showToast(err.message || "Failed to save edits", "error");
  }
}

async function approveAllPendingInRegion() {
  const pending = state.rhQueueData?.kpis?.pending_mios || 0;
  if (!pending) return;
  try {
    const res = await apiFetch("./api/rh/approve-all-pending", {
      method: "POST",
      body: JSON.stringify({ rx_date: state.rhDate }),
    });
    showToast(`Approved ${res.approved_count} MIO submissions!`);
    await loadRhQueue(state.rhDate);
  } catch (err) {
    showToast(err.message || "Batch approval failed", "error");
  }
}

// ---------------------------------------------------------------------------
// SHARED REPORTS ENGINE (RH Reports + ZH + DH + ADMIN — Read-Only)
// ---------------------------------------------------------------------------
function setupReportScopeFilters() {
  const u = state.user;
  const h = state.hierarchy;
  if (!u || !h) return;

  const divWrap = document.getElementById("rep-flt-div-wrap");
  const zoneWrap = document.getElementById("rep-flt-zone-wrap");
  const regWrap = document.getElementById("rep-flt-reg-wrap");
  const terrWrap = document.getElementById("rep-flt-terr-wrap");

  divWrap.classList.toggle("hidden", u.role !== "ADMIN");
  zoneWrap.classList.toggle("hidden", u.role !== "ADMIN" && u.role !== "DH");
  regWrap.classList.toggle("hidden", u.role === "RH");
  terrWrap.classList.remove("hidden");

  if (u.role === "ADMIN") {
    document.getElementById("rep-sel-div").innerHTML =
      `<option value="">All Divisions</option>` +
      h.divisions.map((d) => `<option value="${escapeHtml(d.sap_code)}">${escapeHtml(d.name)}</option>`).join("");
  }
  refreshCascadeReportOptions();
}

function refreshCascadeReportOptions() {
  const u = state.user;
  const h = state.hierarchy;
  const divVal = u.role === "ADMIN" ? document.getElementById("rep-sel-div").value : u.division_sap;
  const selZone = document.getElementById("rep-sel-zone");
  const selReg = document.getElementById("rep-sel-reg");
  const selTerr = document.getElementById("rep-sel-terr");

  if (u.role === "ADMIN" || u.role === "DH") {
    const prevZ = selZone.value;
    const zones = h.zones.filter((z) => !divVal || z.division_sap === divVal);
    selZone.innerHTML =
      `<option value="">All Zones</option>` +
      zones.map((z) => `<option value="${escapeHtml(z.sap_code)}">${escapeHtml(z.name)}</option>`).join("");
    if (zones.some((z) => z.sap_code === prevZ)) selZone.value = prevZ;
  }

  const zoneVal = u.role === "ZH" ? u.zone_sap : u.role === "ADMIN" || u.role === "DH" ? selZone.value : "";
  if (u.role !== "RH") {
    const prevR = selReg.value;
    const regs = h.regions.filter(
      (r) => (!divVal || r.division_sap === divVal) && (!zoneVal || r.zone_sap === zoneVal)
    );
    selReg.innerHTML =
      `<option value="">All Regions</option>` +
      regs.map((r) => `<option value="${escapeHtml(r.sap_code)}">${escapeHtml(r.name)}</option>`).join("");
    if (regs.some((r) => r.sap_code === prevR)) selReg.value = prevR;
  }

  const regVal = u.role === "RH" ? u.region_sap : selReg.value;
  const prevT = selTerr.value;
  const terrs = h.territories.filter(
    (t) =>
      (!divVal || t.division_sap === divVal) &&
      (!zoneVal || t.zone_sap === zoneVal) &&
      (!regVal || t.region_sap === regVal)
  );
  selTerr.innerHTML =
    `<option value="">All Territories</option>` +
    terrs.map((t) => `<option value="${escapeHtml(t.sap_code)}">${escapeHtml(t.name)} (${escapeHtml(t.mio_name)})</option>`).join("");
  if (terrs.some((t) => t.sap_code === prevT)) selTerr.value = prevT;
}

function onRepFilterChange(changedLevel) {
  if (changedLevel === "div") {
    document.getElementById("rep-sel-zone").value = "";
    document.getElementById("rep-sel-reg").value = "";
    document.getElementById("rep-sel-terr").value = "";
  } else if (changedLevel === "zone") {
    document.getElementById("rep-sel-reg").value = "";
    document.getElementById("rep-sel-terr").value = "";
  } else if (changedLevel === "reg") {
    document.getElementById("rep-sel-terr").value = "";
  }
  refreshCascadeReportOptions();
  loadReports();
}

function setReportPeriod(mode, autoLoad = true) {
  document.querySelectorAll(".rep-prd-pill").forEach((b) => {
    b.className = "rep-prd-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 cursor-pointer";
  });
  document.getElementById(`rep-prd-${mode}`).className =
    "rep-prd-pill px-3 py-1.5 rounded-xl text-xs font-extrabold bg-slate-900 text-white cursor-pointer";

  const now = new Date();
  let s = localDateStr(now);
  let e = localDateStr(now);
  if (mode === "7d") {
    s = offsetDateStr(-6);
  } else if (mode === "mtd") {
    s = localDateStr(new Date(now.getFullYear(), now.getMonth(), 1));
  } else if (mode === "prev_month") {
    const firstPrev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastPrev = new Date(now.getFullYear(), now.getMonth(), 0);
    s = localDateStr(firstPrev);
    e = localDateStr(lastPrev);
  }
  document.getElementById("rep-start-date").value = s;
  document.getElementById("rep-end-date").value = e;
  if (autoLoad) loadReports();
}

function onCustomReportDateApply() {
  document.querySelectorAll(".rep-prd-pill").forEach((b) => {
    b.className = "rep-prd-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 cursor-pointer";
  });
  loadReports();
}

function buildReportQueryParams() {
  const p = new URLSearchParams({
    start_date: document.getElementById("rep-start-date").value,
    end_date: document.getElementById("rep-end-date").value,
    status_filter: document.getElementById("rep-status-filter").value,
  });
  const div = document.getElementById("rep-sel-div").value;
  const zone = document.getElementById("rep-sel-zone").value;
  const reg = document.getElementById("rep-sel-reg").value;
  const terr = document.getElementById("rep-sel-terr").value;
  if (div) p.set("division_sap", div);
  if (zone) p.set("zone_sap", zone);
  if (reg) p.set("region_sap", reg);
  if (terr) p.set("territory_sap", terr);
  return p;
}

function setReportSubTab(tab) {
  state.repSubTab = tab;
  if (state.user?.role !== "RH") {
    highlightNavTab(tab);
  }
  document.querySelectorAll(".rep-subtab-btn").forEach((b) => {
    b.className = "rep-subtab-btn px-4 py-2 rounded-xl text-xs font-bold bg-white border border-slate-200 text-slate-700 whitespace-nowrap cursor-pointer";
  });
  document.getElementById(`rep-subtab-${tab}`).className =
    "rep-subtab-btn px-4 py-2 rounded-xl text-xs font-extrabold bg-slate-900 text-white whitespace-nowrap cursor-pointer";

  document.getElementById("rep-panel-summary").classList.toggle("hidden", tab !== "summary");
  document.getElementById("rep-panel-hierarchy").classList.toggle("hidden", tab !== "hierarchy");
  document.getElementById("rep-panel-doctors").classList.toggle("hidden", tab !== "doctors");

  if (tab === "doctors") loadReportDoctors();
}

async function loadReports() {
  const qs = buildReportQueryParams().toString();
  let data;
  try {
    data = await apiFetch(`./api/reports/overview?${qs}`);
  } catch (err) {
    showToast(err.message || "Failed to load report", "error");
    return;
  }
  state.repData = data;
  if (data.start_date && data.end_date) {
    document.getElementById("rep-start-date").value = data.start_date;
    document.getElementById("rep-end-date").value = data.end_date;
  }

  const k = data.kpis;
  document.getElementById("rep-kpis").innerHTML = [
    { label: "Total Exium Rx", val: k.total_rx, sub: `${k.approved_rx} Approved • ${k.pending_rx} Pending`, cls: "text-orange-600" },
    { label: "Reporting MIOs", val: `${k.reporting_territories} / ${k.total_territories}`, sub: `${k.reporting_rate_pct}% MIO participation`, cls: "text-slate-900" },
    { label: "Active Prescribers", val: k.active_doctors, sub: `${k.total_submissions} daily submissions`, cls: "text-emerald-700" },
    { label: "Core Doctor Rx %", val: `${k.core_rx_pct}%`, sub: `${k.core_rx} Rx from Core doctors`, cls: "text-indigo-700" },
  ]
    .map(
      (c) => `
    <div class="bg-white border border-slate-200 rounded-2xl p-3.5 shadow-xs">
      <div class="text-[11px] font-bold text-slate-500 uppercase">${c.label}</div>
      <div class="text-2xl font-extrabold mt-1 ${c.cls}">${c.val}</div>
      <div class="text-[11px] font-semibold text-slate-400 mt-0.5">${c.sub}</div>
    </div>`
    )
    .join("");

  renderReportTierBreakdown(data.tier_breakdown, k.total_rx);
  renderReportTrendChart(data.daily_trend);
  renderReportTables();

  if (state.repSubTab === "doctors") {
    await loadReportDoctors();
  }
}

function renderReportTierBreakdown(rows, totalRx) {
  const map = {};
  (rows || []).forEach((r) => (map[r.tier] = r));
  const tiers = [
    { name: "Core", bar: "bg-emerald-500", box: "border-emerald-200 bg-emerald-50/50 text-emerald-900" },
    { name: "Support", bar: "bg-sky-500", box: "border-sky-200 bg-sky-50/50 text-sky-900" },
    { name: "Prospect", bar: "bg-purple-500", box: "border-purple-200 bg-purple-50/50 text-purple-900" },
    { name: "Non-Exium", bar: "bg-slate-400", box: "border-slate-200 bg-slate-50 text-slate-800" },
  ];

  document.getElementById("rep-tier-strip").innerHTML =
    totalRx > 0
      ? tiers
          .map((t) => {
            const rx = map[t.name]?.total_rx || 0;
            const pct = (rx / totalRx) * 100;
            return pct > 0 ? `<div class="${t.bar}" style="width:${pct.toFixed(1)}%" title="${t.name}: ${rx} Rx"></div>` : "";
          })
          .join("")
      : `<div class="w-full bg-slate-200"></div>`;

  document.getElementById("rep-tier-cards").innerHTML = tiers
    .map((t) => {
      const r = map[t.name] || { total_rx: 0, active_doctors: 0 };
      const pct = totalRx > 0 ? ((r.total_rx / totalRx) * 100).toFixed(1) : "0.0";
      return `
      <div class="border rounded-xl p-2.5 ${t.box}">
        <div class="flex items-center justify-between text-[11px] font-extrabold">
          <span>${t.name}</span>
          <span>${pct}%</span>
        </div>
        <div class="text-lg font-extrabold mt-0.5">${r.total_rx} Rx</div>
        <div class="text-[10px] font-semibold opacity-75">${r.active_doctors} doctors</div>
      </div>`;
    })
    .join("");
}

function renderReportTrendChart(trend) {
  const ctx = document.getElementById("rep-trend-chart").getContext("2d");
  if (state.repChart) state.repChart.destroy();
  const labels = (trend || []).map((d) => formatDisplayDate(d.rx_date));
  const approved = (trend || []).map((d) => d.approved_rx);
  const pending = (trend || []).map((d) => d.pending_rx);

  state.repChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels,
      datasets: [
        { label: "Approved Rx", data: approved, backgroundColor: "#10b981", borderRadius: 4 },
        { label: "Pending Rx", data: pending, backgroundColor: "#f59e0b", borderRadius: 4 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { font: { size: 10, weight: "bold" } } },
        y: { stacked: true, beginAtZero: true, ticks: { precision: 0, font: { size: 10 } } },
      },
      plugins: { legend: { position: "bottom", labels: { boxWidth: 12, font: { size: 11, weight: "bold" } } } },
    },
  });
}

function renderReportTables() {
  const d = state.repData;
  if (!d) return;

  const levelTitles = {
    division: "Division-Wise Exium Rx",
    zone: "Zone-Wise Exium Rx",
    region: "Region-Wise (Regional Head) Exium Rx",
    territory: "Territory-Wise (MIO) Exium Rx",
  };
  document.getElementById("rep-sub-table-title").textContent = levelTitles[d.sub_level] || "Breakdown";
  document.getElementById("rep-subordinate-table").innerHTML = buildSummaryTableHtml(d.subordinate_rows, d.sub_level);

  const rhSec = document.getElementById("rep-rh-section");
  if (d.region_rows && d.region_rows.length) {
    rhSec.classList.remove("hidden");
    const rhQ = (document.getElementById("rep-rh-search").value || "").trim().toLowerCase();
    const filteredRh = rhQ
      ? d.region_rows.filter((r) => `${r.name} ${r.head_name} ${r.parent_name}`.toLowerCase().includes(rhQ))
      : d.region_rows;
    document.getElementById("rep-rh-table").innerHTML = buildSummaryTableHtml(filteredRh, "region");
  } else {
    rhSec.classList.add("hidden");
  }

  const mioQ = (document.getElementById("rep-mio-search").value || "").trim().toLowerCase();
  const filteredMio = mioQ
    ? (d.mio_rows || []).filter((r) => `${r.name} ${r.head_name} ${r.parent_name} ${r.zone_name}`.toLowerCase().includes(mioQ))
    : d.mio_rows || [];
  document.getElementById("rep-mio-table").innerHTML = buildSummaryTableHtml(filteredMio, "territory");
}

function buildSummaryTableHtml(rows, level) {
  if (!rows || !rows.length) {
    return `<p class="text-xs text-slate-400 py-4 text-center">No records found.</p>`;
  }
  const headLabel = level === "territory" ? "MIO" : level === "region" ? "Regional Head" : level === "zone" ? "Zonal Head" : "Divisional Head";
  return `
  <table class="w-full min-w-[620px] text-left border-collapse text-xs">
    <thead>
      <tr class="border-b border-slate-200 bg-slate-50 text-[11px] font-extrabold text-slate-500 uppercase">
        <th class="py-2.5 px-3">${escapeHtml(level)}</th>
        <th class="py-2.5 px-3">${headLabel}</th>
        <th class="py-2.5 px-3 text-right">Reporting</th>
        <th class="py-2.5 px-3 text-right">Approved Rx</th>
        <th class="py-2.5 px-3 text-right">Pending Rx</th>
        <th class="py-2.5 px-3 text-right">Total Exium Rx</th>
      </tr>
    </thead>
    <tbody class="divide-y divide-slate-100">
      ${rows
        .map(
          (r) => `
        <tr onclick="onReportRowClick('${level}', '${escapeHtml(r.sap_code)}')" class="hover:bg-orange-50/50 cursor-pointer transition">
          <td class="py-2.5 px-3 font-extrabold text-slate-900">
            ${escapeHtml(r.name)}
            ${r.parent_name ? `<div class="text-[10px] font-semibold text-slate-400">${escapeHtml(r.parent_name)}</div>` : ""}
          </td>
          <td class="py-2.5 px-3 font-semibold text-slate-700">${escapeHtml(r.head_name)}</td>
          <td class="py-2.5 px-3 text-right font-bold text-slate-600">${r.reporting_mios} / ${r.total_mios}</td>
          <td class="py-2.5 px-3 text-right font-bold text-emerald-700">${r.approved_rx}</td>
          <td class="py-2.5 px-3 text-right font-bold text-amber-700">${r.pending_rx}</td>
          <td class="py-2.5 px-3 text-right font-extrabold text-slate-900">${r.total_rx}</td>
        </tr>`
        )
        .join("")}
    </tbody>
  </table>`;
}

function onReportRowClick(level, sapCode) {
  if (level === "territory") {
    openTerrDetailModal(sapCode);
    return;
  }
  if (level === "division" && state.user.role === "ADMIN") {
    document.getElementById("rep-sel-div").value = sapCode;
    onRepFilterChange("div");
  } else if (level === "zone" && (state.user.role === "ADMIN" || state.user.role === "DH")) {
    document.getElementById("rep-sel-zone").value = sapCode;
    onRepFilterChange("zone");
  } else if (level === "region" && state.user.role !== "RH") {
    document.getElementById("rep-sel-reg").value = sapCode;
    onRepFilterChange("reg");
  }
}

let repDocTimer = null;
function onReportDocSearchDebounced() {
  clearTimeout(repDocTimer);
  repDocTimer = setTimeout(loadReportDoctors, 240);
}

async function loadReportDoctors() {
  const p = buildReportQueryParams();
  const tier = document.getElementById("rep-doc-tier").value;
  const search = document.getElementById("rep-doc-search").value.trim();
  if (tier) p.set("tier", tier);
  if (search) p.set("search", search);

  let data;
  try {
    data = await apiFetch(`./api/reports/doctors?${p.toString()}`);
  } catch (err) {
    showToast(err.message || "Failed to load doctors report", "error");
    return;
  }
  const docs = data.doctors || [];
  const el = document.getElementById("rep-doctors-table");
  if (!docs.length) {
    el.innerHTML = `<p class="text-xs text-slate-400 py-8 text-center font-semibold">No Exium prescriptions recorded for this filter &amp; date range.</p>`;
    return;
  }

  el.innerHTML = `
  <table class="w-full min-w-[740px] text-left border-collapse text-xs">
    <thead>
      <tr class="border-b border-slate-200 bg-slate-50 text-[11px] font-extrabold text-slate-500 uppercase">
        <th class="py-2.5 px-3">Doctor</th>
        <th class="py-2.5 px-3">Exium Category (EMP / EXM)</th>
        <th class="py-2.5 px-3">Territory &amp; MIO</th>
        <th class="py-2.5 px-3 text-right">Days</th>
        <th class="py-2.5 px-3 text-right">Approved</th>
        <th class="py-2.5 px-3 text-right">Pending</th>
        <th class="py-2.5 px-3 text-right">Total Exium Rx</th>
      </tr>
    </thead>
    <tbody class="divide-y divide-slate-100">
      ${docs
        .map(
          (d) => `
        <tr class="hover:bg-slate-50">
          <td class="py-2.5 px-3">
            <div class="font-extrabold text-slate-900">${escapeHtml(d.doctor_name)}</div>
            <div class="text-[11px] text-slate-500">${escapeHtml(d.degrees || "-")} &bull; ${escapeHtml(d.specialty || "-")}</div>
          </td>
          <td class="py-2.5 px-3"><div class="flex flex-wrap gap-1">${renderExiumBadges(d)}</div></td>
          <td class="py-2.5 px-3">
            <div class="font-bold text-slate-800">${escapeHtml(d.territory_name)}</div>
            <div class="text-[10px] text-slate-500">${escapeHtml(d.mio_name)} (${escapeHtml(d.region_name)})</div>
          </td>
          <td class="py-2.5 px-3 text-right font-bold text-slate-600">${d.prescribing_days}</td>
          <td class="py-2.5 px-3 text-right font-bold text-emerald-700">${d.approved_rx}</td>
          <td class="py-2.5 px-3 text-right font-bold text-amber-700">${d.pending_rx}</td>
          <td class="py-2.5 px-3 text-right font-extrabold text-orange-600">${d.total_rx}</td>
        </tr>`
        )
        .join("")}
    </tbody>
  </table>`;
}

async function openTerrDetailModal(sapAreaCode) {
  let s = document.getElementById("rep-start-date").value;
  let e = document.getElementById("rep-end-date").value;
  if (s && e && s > e) [s, e] = [e, s];
  let data;
  try {
    data = await apiFetch(
      `./api/reports/territory-detail?sap_area_code=${encodeURIComponent(sapAreaCode)}&start_date=${encodeURIComponent(s)}&end_date=${encodeURIComponent(e)}`
    );
  } catch (err) {
    showToast(err.message || "Failed to load territory details", "error");
    return;
  }
  const t = data.territory;
  document.getElementById("td-modal-title").textContent = `${t.name} — ${t.mio_name}`;
  document.getElementById("td-modal-sub").textContent = `${t.region_name} • RH: ${t.rh_name} • ${formatDisplayDate(s)} to ${formatDisplayDate(e)}`;

  const docsHtml = data.doctors.length
    ? data.doctors
        .map(
          (d) => `
        <div class="p-3 rounded-xl border border-slate-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(d.doctor_name)}</div>
            <div class="text-[11px] text-slate-500 truncate">${escapeHtml(d.degrees || "-")} &bull; ${escapeHtml(d.specialty || "-")} &bull; ${d.active_days} days</div>
            <div class="flex flex-wrap gap-1 mt-1">${renderExiumBadges(d)}</div>
          </div>
          <div class="text-right flex-shrink-0">
            <div class="text-base font-extrabold text-orange-600">${d.total_rx} Rx</div>
            <div class="text-[10px] font-bold text-emerald-700">${d.approved_rx} Appr / ${d.pending_rx} Pend</div>
          </div>
        </div>`
        )
        .join("")
    : `<p class="text-xs text-slate-500 py-4 text-center">No Exium Rx recorded in this period.</p>`;

  document.getElementById("td-modal-body").innerHTML = `
    <div class="space-y-2">${docsHtml}</div>
  `;
  document.getElementById("terr-detail-modal").classList.remove("hidden");
}

function closeTerrDetailModal() {
  document.getElementById("terr-detail-modal").classList.add("hidden");
}

function exportReportExcel() {
  const p = buildReportQueryParams();
  if (window.EXIUM_STATIC_MODE && window.STATIC_ADAPTER) {
    window.STATIC_ADAPTER.exportStaticExcel(state.user, p).catch((err) => showToast(err.message, "error"));
    return;
  }
  if (state.token) p.set("token", state.token);
  window.location.href = `./api/reports/export-excel?${p.toString()}`;
}

// Start App
window.addEventListener("DOMContentLoaded", bootstrap);
