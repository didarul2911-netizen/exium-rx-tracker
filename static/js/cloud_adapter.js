/* Static GitHub Pages + Persistent Cloud Storage Adapter (Google Apps Script / Local Fallback) */

(function () {
  const CLOUD_URL_KEY = "exium_rx_cloud_url";
  const LOCAL_SUBS_KEY = "exium_rx_local_subs_v1";

  let cachedHierarchy = null;
  const cachedRegions = {};

  function getCloudUrl() {
    const saved = (localStorage.getItem(CLOUD_URL_KEY) || "").trim();
    if (saved) return saved;
    return (window.EXIUM_DEFAULT_CLOUD_URL || "").trim();
  }

  function setCloudUrl(url) {
    const clean = (url || "").trim();
    if (clean) localStorage.setItem(CLOUD_URL_KEY, clean);
    else localStorage.removeItem(CLOUD_URL_KEY);
  }

  function getLocalSubs() {
    try {
      return JSON.parse(localStorage.getItem(LOCAL_SUBS_KEY) || "{}") || {};
    } catch (_) {
      return {};
    }
  }

  function saveLocalSubs(map) {
    localStorage.setItem(LOCAL_SUBS_KEY, JSON.stringify(map));
  }

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function nowLocal() {
    const d = new Date();
    const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    return `${todayLocal()} ${t}`;
  }

  function normalizeDateStr(val) {
    if (val === null || val === undefined || val === "") return "";
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2})?)?$/.test(s)) return s.slice(0, 10);
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      try {
        return new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Dhaka",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(d);
      } catch (_) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      }
    }
    return s;
  }

  function normalizeSubmission(s) {
    if (!s || typeof s !== "object") return s;
    const rxDate = normalizeDateStr(s.rx_date);
    const sapArea = String(s.sap_area_code || "").trim();
    return Object.assign({}, s, {
      rx_date: rxDate,
      division_sap: String(s.division_sap || "").trim(),
      zone_sap: String(s.zone_sap || "").trim(),
      region_sap: String(s.region_sap || "").trim(),
      sap_area_code: sapArea,
      key: String(s.key || "").trim() || `${rxDate}|${sapArea}`,
    });
  }

  // Compact pure-JS SHA-256 fallback (works even over plain HTTP)
  function sha256HexSync(ascii) {
    function rightRotate(value, amount) { return (value >>> amount) | (value << (32 - amount)); }
    const mathPow = Math.pow, maxWord = mathPow(2, 32), lengthProperty = "length";
    let i, j, result = "";
    const words = [], asciiBitLength = ascii[lengthProperty] * 8;
    let hash = [], k = [], primeCounter = 0;
    const isComposite = {};
    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    ascii += "\x80";
    while (ascii[lengthProperty] % 64 - 56) ascii += "\x00";
    for (i = 0; i < ascii[lengthProperty]; i++) {
      j = ascii.charCodeAt(i);
      words[i >> 2] |= j << ((3 - i) % 4) * 8;
    }
    words[words[lengthProperty]] = (asciiBitLength / maxWord) | 0;
    words[words[lengthProperty]] = asciiBitLength;
    for (j = 0; j < words[lengthProperty];) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash.slice(0);
      for (i = 0; i < 64; i++) {
        const w15 = w[i - 15], w2 = w[i - 2];
        const a = hash[0], e = hash[4];
        const temp1 = hash[7] + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & hash[5]) ^ (~e & hash[6])) + k[i] +
          (w[i] = i < 16 ? w[i] : (w[i - 16] + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
            w[i - 7] + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) | 0);
        const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(temp1 + temp2) | 0].concat(hash);
        hash[4] = (hash[4] + temp1) | 0;
        hash.pop();
      }
      for (i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    for (i = 0; i < 8; i++) {
      for (j = 3; j + 1; j--) {
        const b = (hash[i] >> (j * 8)) & 255;
        result += (b < 16 ? 0 : "") + b.toString(16);
      }
    }
    return result;
  }

  async function sha256(str) {
    const utf8 = unescape(encodeURIComponent(str));
    if (window.crypto && window.crypto.subtle) {
      const buf = new Uint8Array(utf8.length);
      for (let i = 0; i < utf8.length; i++) buf[i] = utf8.charCodeAt(i);
      const digest = await window.crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    return sha256HexSync(utf8);
  }

  async function loadHierarchy() {
    if (cachedHierarchy) return cachedHierarchy;
    const res = await fetch("./data/hierarchy.json");
    if (!res.ok) throw new Error("Failed to load hierarchy data");
    cachedHierarchy = await res.json();
    return cachedHierarchy;
  }

  async function loadRegionDoctors(regionSap) {
    if (cachedRegions[regionSap]) return cachedRegions[regionSap];
    const res = await fetch(`./data/reg/${encodeURIComponent(regionSap)}.json`);
    if (!res.ok) throw new Error(`Failed to load doctors for region ${regionSap}`);
    cachedRegions[regionSap] = await res.json();
    return cachedRegions[regionSap];
  }

  async function gasGet(params) {
    const url = getCloudUrl();
    if (!url) return null;
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(url + (url.includes("?") ? "&" : "?") + qs);
    const json = await res.json();
    if (json.status === "error") throw new Error(json.message || "Cloud read error");
    return json;
  }

  async function gasPost(payload) {
    const url = getCloudUrl();
    if (!url) return null;
    const res = await fetch(url, {
      method: "POST",
      redirect: "follow",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (json && json.status === "error") throw new Error(json.message || "Cloud save error");
    if (!res.ok && !json) throw new Error(`Cloud HTTP ${res.status}`);
    return json || { status: "success" };
  }

  async function fetchSubmissionsScoped(filters) {
    let sMin = filters.start_date || "";
    let sMax = filters.end_date || "";
    if (sMin && sMax && sMin > sMax) {
      [sMin, sMax] = [sMax, sMin];
    }
    const cloudUrl = getCloudUrl();
    if (cloudUrl) {
      const reqFilters = Object.assign({ action: "list_submissions" }, filters);
      if (sMin) reqFilters.start_date = sMin;
      if (sMax) reqFilters.end_date = sMax;
      const data = await gasGet(reqFilters);
      const subs = (data.submissions || []).map(normalizeSubmission).filter((s) => {
        if (sMin && s.rx_date < sMin) return false;
        if (sMax && s.rx_date > sMax) return false;
        return true;
      });
      // Mirror into local cache for fast offline inspect
      const localMap = getLocalSubs();
      subs.forEach((s) => {
        localMap[`${s.rx_date}|${s.sap_area_code}`] = s;
      });
      saveLocalSubs(localMap);
      return subs;
    }

    // Local browser storage fallback when Cloud URL is not yet linked
    const localMap = getLocalSubs();
    return Object.values(localMap).map(normalizeSubmission).filter((s) => {
      if (sMin && s.rx_date < sMin) return false;
      if (sMax && s.rx_date > sMax) return false;
      if (filters.division_sap && s.division_sap !== filters.division_sap) return false;
      if (filters.zone_sap && s.zone_sap !== filters.zone_sap) return false;
      if (filters.region_sap && s.region_sap !== filters.region_sap) return false;
      if (filters.territory_sap && s.sap_area_code !== filters.territory_sap) return false;
      return true;
    });
  }

  function makeStaticError(msg, status = 400) {
    const err = new Error(msg);
    err.status = status;
    return err;
  }

  function buildScopeFilter(user, params) {
    const role = user.role;
    const applied = { division_sap: "", zone_sap: "", region_sap: "", territory_sap: "" };
    if (role === "DH") {
      applied.division_sap = user.division_sap;
      if (params.get("zone_sap")) applied.zone_sap = params.get("zone_sap");
      if (params.get("region_sap")) applied.region_sap = params.get("region_sap");
      if (params.get("territory_sap")) applied.territory_sap = params.get("territory_sap");
    } else if (role === "ZH") {
      applied.division_sap = user.division_sap;
      applied.zone_sap = user.zone_sap;
      if (params.get("region_sap")) applied.region_sap = params.get("region_sap");
      if (params.get("territory_sap")) applied.territory_sap = params.get("territory_sap");
    } else if (role === "RH") {
      applied.division_sap = user.division_sap;
      applied.zone_sap = user.zone_sap;
      applied.region_sap = user.region_sap;
      if (params.get("territory_sap")) applied.territory_sap = params.get("territory_sap");
    } else if (role === "ADMIN") {
      if (params.get("division_sap")) applied.division_sap = params.get("division_sap");
      if (params.get("zone_sap")) applied.zone_sap = params.get("zone_sap");
      if (params.get("region_sap")) applied.region_sap = params.get("region_sap");
      if (params.get("territory_sap")) applied.territory_sap = params.get("territory_sap");
    }
    return applied;
  }

  async function handleStaticRequest(urlStr, options = {}, currentUser = null) {
    const urlObj = new URL(urlStr, window.location.href);
    const path = urlObj.pathname.replace(/^.*\/api\//, "/api/");
    const params = urlObj.searchParams;
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : {};
    const h = await loadHierarchy();

    if (path === "/api/auth/hierarchy") {
      return h;
    }

    if (path === "/api/auth/lookup-sap") {
      const q = (params.get("sap") || "").trim();
      const roleFilter = (params.get("role") || "").trim().toUpperCase();
      if (!q || q === "0") return { matches: [] };
      const divMap = Object.fromEntries(h.divisions.map((x) => [x.sap_code, x]));
      const zoneMap = Object.fromEntries(h.zones.map((x) => [x.sap_code, x]));
      const regMap = Object.fromEntries(h.regions.map((x) => [x.sap_code, x]));
      const matches = [];

      if (!roleFilter || roleFilter === "MIO") {
        h.territories.forEach((t) => {
          if (t.mio_sap === q || t.mio_code === q || t.sap_code === q) {
            matches.push({
              role: "MIO", role_label: "Sr. / MIO", target_sap: t.sap_code, loc_name: t.name,
              emp_sap: t.mio_sap || t.mio_code, emp_name: t.mio_name, emp_desig: t.mio_desig,
              hierarchy: `${divMap[t.division_sap]?.name || ""} > ${zoneMap[t.zone_sap]?.name || ""} > ${regMap[t.region_sap]?.name || ""} > ${t.name}`,
              phone_hint: t.phone_hint,
            });
          }
        });
      }
      if (!roleFilter || roleFilter === "RH") {
        h.regions.forEach((r) => {
          if (r.head_sap === q || r.sap_code === q) {
            matches.push({
              role: "RH", role_label: "Regional Head", target_sap: r.sap_code, loc_name: r.name,
              emp_sap: r.head_sap, emp_name: r.head_name, emp_desig: r.head_desig,
              hierarchy: `${divMap[r.division_sap]?.name || ""} > ${zoneMap[r.zone_sap]?.name || ""} > ${r.name}`,
              phone_hint: r.phone_hint,
            });
          }
        });
      }
      if (!roleFilter || roleFilter === "ZH") {
        h.zones.forEach((z) => {
          if (z.head_sap === q || z.sap_code === q) {
            matches.push({
              role: "ZH", role_label: "Zonal Head", target_sap: z.sap_code, loc_name: z.name,
              emp_sap: z.head_sap, emp_name: z.head_name, emp_desig: z.head_desig,
              hierarchy: `${divMap[z.division_sap]?.name || ""} > ${z.name}`,
              phone_hint: z.phone_hint,
            });
          }
        });
      }
      if (!roleFilter || roleFilter === "DH") {
        h.divisions.forEach((d) => {
          if (d.head_sap === q || d.sap_code === q) {
            matches.push({
              role: "DH", role_label: "Divisional Head", target_sap: d.sap_code, loc_name: d.name,
              emp_sap: d.head_sap, emp_name: d.head_name, emp_desig: d.head_desig,
              hierarchy: `${d.name} Division`, phone_hint: d.phone_hint,
            });
          }
        });
      }
      return { matches };
    }

    if (path === "/api/auth/login" && method === "POST") {
      const role = String(body.role || "").toUpperCase();
      const targetSap = String(body.target_sap || "");
      const pin = String(body.pin || "").trim();
      const pinHash = await sha256(`EXIUM_RX:${role}:${targetSap}:${pin}`);

      if (role === "ADMIN") {
        if (pinHash !== h.admin_hash) throw makeStaticError("Invalid National Password.", 401);
        const user = {
          role: "ADMIN", role_label: "National Overview", target_sap: "NATIONAL",
          name: "National Admin", desig: "Brand Management", emp_sap: "ADMIN",
          division_sap: "", division_name: "All Divisions", zone_sap: "", zone_name: "All Zones",
          region_sap: "", region_name: "All Regions", territory_sap: "", territory_name: "All Territories",
        };
        return { token: `STATIC_${btoa(JSON.stringify(user))}`, user };
      }

      const divMap = Object.fromEntries(h.divisions.map((x) => [x.sap_code, x]));
      const zoneMap = Object.fromEntries(h.zones.map((x) => [x.sap_code, x]));
      const regMap = Object.fromEntries(h.regions.map((x) => [x.sap_code, x]));
      let user = null;

      if (role === "MIO") {
        const t = h.territories.find((x) => x.sap_code === targetSap);
        if (!t || t.pin_hash !== pinHash) throw makeStaticError("Invalid PIN. Please check last 4 digits.", 401);
        user = {
          role: "MIO", role_label: "Sr. / MIO", target_sap: t.sap_code, name: t.mio_name,
          desig: t.mio_desig, emp_sap: t.mio_sap || t.mio_code,
          division_sap: t.division_sap, division_name: divMap[t.division_sap]?.name || "",
          zone_sap: t.zone_sap, zone_name: zoneMap[t.zone_sap]?.name || "",
          region_sap: t.region_sap, region_name: regMap[t.region_sap]?.name || "",
          territory_sap: t.sap_code, territory_name: t.name,
        };
      } else if (role === "RH") {
        const r = h.regions.find((x) => x.sap_code === targetSap);
        if (!r || r.pin_hash !== pinHash) throw makeStaticError("Invalid PIN.", 401);
        user = {
          role: "RH", role_label: "Regional Head", target_sap: r.sap_code, name: r.head_name,
          desig: r.head_desig, emp_sap: r.head_sap,
          division_sap: r.division_sap, division_name: divMap[r.division_sap]?.name || "",
          zone_sap: r.zone_sap, zone_name: zoneMap[r.zone_sap]?.name || "",
          region_sap: r.sap_code, region_name: r.name, territory_sap: "", territory_name: "",
        };
      } else if (role === "ZH") {
        const z = h.zones.find((x) => x.sap_code === targetSap);
        if (!z || z.pin_hash !== pinHash) throw makeStaticError("Invalid PIN.", 401);
        user = {
          role: "ZH", role_label: "Zonal Head", target_sap: z.sap_code, name: z.head_name,
          desig: z.head_desig, emp_sap: z.head_sap,
          division_sap: z.division_sap, division_name: divMap[z.division_sap]?.name || "",
          zone_sap: z.sap_code, zone_name: z.name, region_sap: "", region_name: "",
          territory_sap: "", territory_name: "",
        };
      } else if (role === "DH") {
        const d = h.divisions.find((x) => x.sap_code === targetSap);
        if (!d || d.pin_hash !== pinHash) throw makeStaticError("Invalid PIN.", 401);
        user = {
          role: "DH", role_label: "Divisional Head", target_sap: d.sap_code, name: d.head_name,
          desig: d.head_desig, emp_sap: d.head_sap,
          division_sap: d.sap_code, division_name: d.name, zone_sap: "", zone_name: "",
          region_sap: "", region_name: "", territory_sap: "", territory_name: "",
        };
      }
      if (!user) throw makeStaticError("Invalid credentials", 401);
      return { token: `STATIC_${btoa(unescape(encodeURIComponent(JSON.stringify(user))))}`, user };
    }

    if (path === "/api/auth/logout") return { status: "ok" };
    if (path === "/api/auth/me") {
      let u = currentUser;
      if (!u) {
        try {
          const raw = localStorage.getItem("exium_rx_user") || sessionStorage.getItem("exium_rx_user");
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.role) u = parsed;
          }
        } catch (_) {}
      }
      if (!u) throw makeStaticError("Authentication required", 401);
      return { user: u, today: todayLocal() };
    }

    if (!currentUser) throw makeStaticError("Authentication required", 401);

    // MIO Entry Sheet
    if (path === "/api/mio/entry-sheet") {
      if (currentUser.role !== "MIO") throw makeStaticError("Access denied", 403);
      const rxDate = params.get("date") || todayLocal();
      const regDocs = await loadRegionDoctors(currentUser.region_sap);
      const terrDocs = regDocs[currentUser.territory_sap] || [];
      const dObj = new Date(rxDate + "T00:00:00");
      dObj.setDate(dObj.getDate() - 30);
      const start30 = `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}-${String(dObj.getDate()).padStart(2, "0")}`;
      const subs = await fetchSubmissionsScoped({
        territory_sap: currentUser.territory_sap,
        start_date: start30,
        end_date: rxDate,
      });

      const curSub = subs.find((s) => s.rx_date === rxDate) || {
        sap_area_code: currentUser.territory_sap, rx_date: rxDate, status: "not_started",
        total_rx: 0, doctor_count: 0, entries: [],
      };
      const curMap = Object.fromEntries((curSub.entries || []).map((e) => [String(e.doctor_id), e]));

      const d7Obj = new Date(rxDate + "T00:00:00");
      d7Obj.setDate(d7Obj.getDate() - 7);
      const start7 = `${d7Obj.getFullYear()}-${String(d7Obj.getMonth() + 1).padStart(2, "0")}-${String(d7Obj.getDate()).padStart(2, "0")}`;

      const sum7Map = {};
      const prevMap = {};
      subs.slice().sort((a, b) => (a.rx_date < b.rx_date ? 1 : -1)).forEach((s) => {
        if (s.rx_date >= rxDate) return;
        (s.entries || []).forEach((e) => {
          const id = String(e.doctor_id);
          if (s.rx_date >= start7) sum7Map[id] = (sum7Map[id] || 0) + (e.rx_count || 0);
          if (prevMap[id] === undefined && e.rx_count > 0) prevMap[id] = e.rx_count;
        });
      });

      const tierOrd = { Core: 1, Support: 2, Prospect: 3, "Non-Exium": 4 };
      const doctors = terrDocs.map((d) => {
        const ce = curMap[String(d.id)];
        return Object.assign({}, d, {
          today_rx: ce ? ce.rx_count : 0,
          mio_rx_count: ce ? ce.mio_rx_count : 0,
          edited_by_rh: ce ? ce.edited_by_rh : 0,
          recent_7d_rx: sum7Map[String(d.id)] || 0,
          prev_rx: prevMap[String(d.id)] || 0,
        });
      }).sort((a, b) => {
        if ((a.today_rx > 0) !== (b.today_rx > 0)) return a.today_rx > 0 ? -1 : 1;
        if ((a.recent_7d_rx > 0) !== (b.recent_7d_rx > 0)) return a.recent_7d_rx > 0 ? -1 : 1;
        if (a.is_exium_mapped !== b.is_exium_mapped) return b.is_exium_mapped - a.is_exium_mapped;
        const ta = tierOrd[a.exium_tier] || 4, tb = tierOrd[b.exium_tier] || 4;
        if (ta !== tb) return ta - tb;
        return (a.dr_sl || 0) - (b.dr_sl || 0) || a.doctor_name.localeCompare(b.doctor_name);
      });

      const mappedCount = doctors.filter((d) => d.is_exium_mapped === 1).length;
      return {
        date: rxDate, today: todayLocal(), submission: curSub, doctors,
        counts: { total_doctors: doctors.length, exium_mapped_doctors: mappedCount, non_exium_doctors: doctors.length - mappedCount },
      };
    }

    // MIO Submit
    if (path === "/api/mio/submit" && method === "POST") {
      if (currentUser.role !== "MIO") throw makeStaticError("Access denied", 403);
      const rxDate = body.rx_date;
      if (!rxDate || rxDate > todayLocal()) throw makeStaticError("Invalid or future date", 400);
      const regDocs = await loadRegionDoctors(currentUser.region_sap);
      const terrDocs = regDocs[currentUser.territory_sap] || [];
      const docById = Object.fromEntries(terrDocs.map((d) => [String(d.id), d]));

      const cleanEntries = [];
      let totalRx = 0;
      (body.entries || []).forEach((item) => {
        const d = docById[String(item.doctor_id)];
        const cnt = parseInt(item.rx_count || 0, 10);
        if (!d || !(cnt > 0)) return;
        totalRx += cnt;
        cleanEntries.push({
          doctor_id: d.id, dr_child_id: d.dr_child_id, dr_master_id: d.dr_master_id,
          doctor_name: d.doctor_name, degrees: d.degrees, specialty: d.specialty, chamber: d.chamber,
          emp_cat: d.emp_cat, exm_cat: d.exm_cat, exium_tier: d.exium_tier,
          is_exium_mapped: d.is_exium_mapped, rx_count: cnt, mio_rx_count: cnt, edited_by_rh: 0,
        });
      });

      const localMap = getLocalSubs();
      const key = `${rxDate}|${currentUser.territory_sap}`;
      if (localMap[key] && localMap[key].status === "approved") {
        throw makeStaticError("Already approved by your Regional Head.", 409);
      }

      const payload = {
        action: "mio_submit",
        rx_date: rxDate,
        division_sap: currentUser.division_sap,
        zone_sap: currentUser.zone_sap,
        region_sap: currentUser.region_sap,
        sap_area_code: currentUser.territory_sap,
        territory_name: currentUser.territory_name,
        mio_name: currentUser.name,
        entries: cleanEntries,
      };

      const cloudRes = await gasPost(payload);
      const sub = (cloudRes && cloudRes.submission) || {
        key, rx_date: rxDate, division_sap: currentUser.division_sap, zone_sap: currentUser.zone_sap,
        region_sap: currentUser.region_sap, sap_area_code: currentUser.territory_sap,
        territory_name: currentUser.territory_name, mio_name: currentUser.name,
        status: "submitted", total_rx: totalRx, doctor_count: cleanEntries.length,
        edited_by_rh: 0, submitted_at: nowLocal(), approved_at: "", approved_by_name: "", rh_note: "",
        entries: cleanEntries,
      };
      localMap[key] = sub;
      saveLocalSubs(localMap);
      return { status: "ok", submission: sub };
    }

    // MIO History
    if (path === "/api/mio/history") {
      if (currentUser.role !== "MIO") throw makeStaticError("Access denied", 403);
      let sDate = params.get("start_date") || todayLocal().slice(0, 8) + "01";
      let eDate = params.get("end_date") || todayLocal();
      if (sDate > eDate) [sDate, eDate] = [eDate, sDate];
      const subs = (await fetchSubmissionsScoped({
        territory_sap: currentUser.territory_sap, start_date: sDate, end_date: eDate,
      })).sort((a, b) => (a.rx_date < b.rx_date ? 1 : -1));

      const docAgg = {};
      subs.forEach((s) => {
        (s.entries || []).forEach((e) => {
          if (!(e.rx_count > 0)) return;
          const k = String(e.doctor_id);
          if (!docAgg[k]) {
            docAgg[k] = {
              doctor_id: e.doctor_id, doctor_name: e.doctor_name, degrees: e.degrees,
              specialty: e.specialty, chamber: e.chamber, emp_cat: e.emp_cat, exm_cat: e.exm_cat,
              exium_tier: e.exium_tier, is_exium_mapped: e.is_exium_mapped,
              total_rx: 0, approved_rx: 0, pending_rx: 0, days: new Set(),
            };
          }
          docAgg[k].total_rx += e.rx_count;
          if (s.status === "approved") docAgg[k].approved_rx += e.rx_count;
          else docAgg[k].pending_rx += e.rx_count;
          docAgg[k].days.add(s.rx_date);
        });
      });
      const doctor_totals = Object.values(docAgg)
        .map((d) => Object.assign({}, d, { active_days: d.days.size, days: undefined }))
        .sort((a, b) => b.total_rx - a.total_rx || a.doctor_name.localeCompare(b.doctor_name));

      const total_rx = subs.reduce((acc, s) => acc + (s.total_rx || 0), 0);
      const approved_rx = subs.filter((s) => s.status === "approved").reduce((acc, s) => acc + (s.total_rx || 0), 0);
      const pending_rx = subs.filter((s) => s.status === "submitted").reduce((acc, s) => acc + (s.total_rx || 0), 0);
      return {
        start_date: sDate, end_date: eDate,
        kpis: {
          total_rx, approved_rx, pending_rx, submitted_days: subs.length,
          approved_days: subs.filter((s) => s.status === "approved").length,
          active_doctors: doctor_totals.length,
        },
        submissions: subs,
        doctor_totals,
      };
    }

    // RH Queue
    if (path === "/api/rh/queue") {
      if (currentUser.role !== "RH") throw makeStaticError("Access denied", 403);
      const rxDate = params.get("date") || todayLocal();
      let subs = [];
      let otherPending = [];
      if (getCloudUrl()) {
        const res = await gasGet({ action: "rh_queue", region_sap: currentUser.region_sap, rx_date: rxDate });
        subs = (res.submissions || []).map(normalizeSubmission);
        otherPending = (res.other_pending_dates || [])
          .map((p) => Object.assign({}, p, { rx_date: normalizeDateStr(p.rx_date) }))
          .filter((p) => p.rx_date && p.rx_date !== rxDate);
        const localMap = getLocalSubs();
        subs.forEach((s) => {
          localMap[`${s.rx_date}|${s.sap_area_code}`] = s;
        });
        saveLocalSubs(localMap);
      } else {
        const allLocal = await fetchSubmissionsScoped({ region_sap: currentUser.region_sap });
        subs = allLocal.filter((s) => s.rx_date === rxDate);
        const pMap = {};
        allLocal.filter((s) => s.rx_date !== rxDate && s.status === "submitted").forEach((s) => {
          if (!pMap[s.rx_date]) pMap[s.rx_date] = { rx_date: s.rx_date, pending_count: 0, pending_rx: 0 };
          pMap[s.rx_date].pending_count += 1;
          pMap[s.rx_date].pending_rx += s.total_rx || 0;
        });
        otherPending = Object.values(pMap).sort((a, b) => (a.rx_date < b.rx_date ? 1 : -1));
      }

      const subMap = Object.fromEntries(subs.map((s) => [s.sap_area_code, s]));
      const regTerrs = h.territories.filter((t) => t.region_sap === currentUser.region_sap);
      const ord = { submitted: 0, approved: 1, not_submitted: 2 };
      const queue = regTerrs.map((t) => {
        const s = subMap[t.sap_code];
        return {
          territory_sap: t.sap_code, territory_code: t.code, territory_name: t.name,
          mio_sap: t.mio_sap, mio_name: t.mio_name, mio_desig: t.mio_desig, mio_phone: "",
          status: s ? s.status : "not_submitted",
          total_rx: s ? s.total_rx : 0,
          doctor_count: s ? s.doctor_count : 0,
          submitted_at: s ? s.submitted_at : "",
          approved_at: s ? s.approved_at : "",
          approved_by_name: s ? s.approved_by_name : "",
          edited_by_rh: s ? s.edited_by_rh : 0,
          rh_note: s ? s.rh_note : "",
          entries: s ? s.entries || [] : [],
        };
      }).sort((a, b) => ord[a.status] - ord[b.status] || a.territory_name.localeCompare(b.territory_name));

      const pending_mios = queue.filter((x) => x.status === "submitted").length;
      const approved_mios = queue.filter((x) => x.status === "approved").length;
      return {
        date: rxDate, today: todayLocal(),
        kpis: {
          total_mios: queue.length, submitted_mios: pending_mios + approved_mios,
          pending_mios, approved_mios, not_submitted_mios: queue.length - pending_mios - approved_mios,
          total_rx: queue.reduce((a, x) => a + x.total_rx, 0),
          approved_rx: queue.filter((x) => x.status === "approved").reduce((a, x) => a + x.total_rx, 0),
          pending_rx: queue.filter((x) => x.status === "submitted").reduce((a, x) => a + x.total_rx, 0),
        },
        queue,
        other_pending_dates: otherPending,
      };
    }

    if (path.startsWith("/api/rh/territory-doctors/")) {
      if (currentUser.role !== "RH") throw makeStaticError("Access denied", 403);
      const terrSap = decodeURIComponent(path.split("/").pop());
      const terr = h.territories.find((t) => t.sap_code === terrSap && t.region_sap === currentUser.region_sap);
      if (!terr) throw makeStaticError("Territory not found in your region", 404);
      const rxDate = params.get("date") || todayLocal();
      const regDocs = await loadRegionDoctors(currentUser.region_sap);
      const docs = regDocs[terrSap] || [];
      const subs = await fetchSubmissionsScoped({ territory_sap: terrSap, start_date: rxDate, end_date: rxDate });
      const entryMap = Object.fromEntries(((subs[0] && subs[0].entries) || []).map((e) => [String(e.doctor_id), e]));
      return {
        territory: terr, date: rxDate,
        doctors: docs.map((d) => {
          const e = entryMap[String(d.id)];
          return Object.assign({}, d, {
            doctor_id: d.id, rx_count: e ? e.rx_count : 0,
            mio_rx_count: e ? e.mio_rx_count : 0, edited_by_rh: e ? e.edited_by_rh : 0,
          });
        }),
      };
    }

    if (path === "/api/rh/approve-mio" && method === "POST") {
      if (currentUser.role !== "RH") throw makeStaticError("Access denied", 403);
      const terrSap = String(body.sap_area_code || "");
      const rxDate = String(body.rx_date || "");
      const terr = h.territories.find((t) => t.sap_code === terrSap && t.region_sap === currentUser.region_sap);
      if (!terr) throw makeStaticError("Territory not in your region", 403);

      const localMap = getLocalSubs();
      const key = `${rxDate}|${terrSap}`;
      const existing = localMap[key];
      let finalEntries = existing ? (existing.entries || []) : [];
      let editedByRh = existing ? (existing.edited_by_rh || 0) : 0;

      if (Array.isArray(body.edits)) {
        const regDocs = await loadRegionDoctors(currentUser.region_sap);
        const docById = Object.fromEntries((regDocs[terrSap] || []).map((d) => [String(d.id), d]));
        const prevMap = Object.fromEntries(finalEntries.map((e) => [String(e.doctor_id), e]));
        finalEntries = [];
        body.edits.forEach((item) => {
          const cnt = parseInt(item.rx_count || 0, 10);
          const d = docById[String(item.doctor_id)];
          const prev = prevMap[String(item.doctor_id)];
          const mioCnt = prev ? (prev.mio_rx_count || 0) : 0;
          if (cnt <= 0) {
            if (prev && mioCnt > 0) editedByRh = 1;
            return;
          }
          if (!d) return;
          const itemEdited = cnt !== mioCnt ? 1 : (prev ? prev.edited_by_rh || 0 : 1);
          if (itemEdited) editedByRh = 1;
          finalEntries.push({
            doctor_id: d.id, dr_child_id: d.dr_child_id, dr_master_id: d.dr_master_id,
            doctor_name: d.doctor_name, degrees: d.degrees, specialty: d.specialty, chamber: d.chamber,
            emp_cat: d.emp_cat, exm_cat: d.exm_cat, exium_tier: d.exium_tier,
            is_exium_mapped: d.is_exium_mapped, rx_count: cnt, mio_rx_count: mioCnt, edited_by_rh: itemEdited,
          });
        });
      }

      const totalRx = finalEntries.reduce((a, x) => a + x.rx_count, 0);
      const cloudRes = await gasPost({
        action: "rh_approve_mio",
        rx_date: rxDate,
        division_sap: terr.division_sap,
        zone_sap: terr.zone_sap,
        region_sap: terr.region_sap,
        sap_area_code: terrSap,
        territory_name: terr.name,
        mio_name: terr.mio_name,
        approved_by_sap: currentUser.emp_sap,
        approved_by_name: currentUser.name,
        rh_note: body.rh_note || "",
        entries: Array.isArray(body.edits) ? finalEntries : undefined,
      });

      const sub = (cloudRes && cloudRes.submission) || {
        key, rx_date: rxDate, division_sap: terr.division_sap, zone_sap: terr.zone_sap,
        region_sap: terr.region_sap, sap_area_code: terrSap, territory_name: terr.name,
        mio_name: terr.mio_name, status: "approved", total_rx: totalRx, doctor_count: finalEntries.length,
        edited_by_rh: editedByRh, submitted_at: existing?.submitted_at || nowLocal(),
        approved_by_sap: currentUser.emp_sap, approved_by_name: currentUser.name,
        approved_at: nowLocal(), rh_note: body.rh_note || "", entries: finalEntries,
      };
      localMap[key] = sub;
      saveLocalSubs(localMap);
      return { status: "ok", submission: sub };
    }

    if (path === "/api/rh/approve-all-pending" && method === "POST") {
      if (currentUser.role !== "RH") throw makeStaticError("Access denied", 403);
      const rxDate = body.rx_date || todayLocal();
      const cloudRes = await gasPost({
        action: "rh_approve_all",
        rx_date: rxDate,
        region_sap: currentUser.region_sap,
        approved_by_sap: currentUser.emp_sap,
        approved_by_name: currentUser.name,
      });

      const localMap = getLocalSubs();
      let cnt = 0;
      Object.keys(localMap).forEach((k) => {
        const s = localMap[k];
        if (s.region_sap === currentUser.region_sap && s.rx_date === rxDate && s.status === "submitted") {
          s.status = "approved";
          s.approved_by_name = currentUser.name;
          s.approved_at = nowLocal();
          cnt++;
        }
      });
      saveLocalSubs(localMap);
      return { status: "ok", approved_count: (cloudRes && cloudRes.approved_count) ?? cnt };
    }

    // Shared Read-Only Reports (RH, ZH, DH, ADMIN)
    if (path.startsWith("/api/reports/")) {
      if (!["RH", "ZH", "DH", "ADMIN"].includes(currentUser.role)) throw makeStaticError("Access denied", 403);
      let sDate = params.get("start_date") || todayLocal().slice(0, 8) + "01";
      let eDate = params.get("end_date") || todayLocal();
      if (sDate > eDate) [sDate, eDate] = [eDate, sDate];
      const statusFilter = (params.get("status_filter") || "all").toLowerCase();
      const applied = buildScopeFilter(currentUser, params);

      const scopedTerrs = h.territories.filter(
        (t) =>
          (!applied.division_sap || t.division_sap === applied.division_sap) &&
          (!applied.zone_sap || t.zone_sap === applied.zone_sap) &&
          (!applied.region_sap || t.region_sap === applied.region_sap) &&
          (!applied.territory_sap || t.sap_code === applied.territory_sap)
      );

      let subs = await fetchSubmissionsScoped(Object.assign({ start_date: sDate, end_date: eDate }, applied));
      if (statusFilter === "approved") subs = subs.filter((s) => s.status === "approved");

      if (path === "/api/reports/overview") {
        const tierMap = {};
        const activeDocs = new Set();
        const repTerrs = new Set();
        const trendMap = {};
        const terrAgg = {};
        let totalRx = 0, approvedRx = 0, pendingRx = 0;

        subs.forEach((s) => {
          repTerrs.add(s.sap_area_code);
          totalRx += s.total_rx || 0;
          if (s.status === "approved") approvedRx += s.total_rx || 0;
          else pendingRx += s.total_rx || 0;

          if (!trendMap[s.rx_date]) trendMap[s.rx_date] = { rx_date: s.rx_date, total_rx: 0, approved_rx: 0, pending_rx: 0 };
          trendMap[s.rx_date].total_rx += s.total_rx || 0;
          if (s.status === "approved") trendMap[s.rx_date].approved_rx += s.total_rx || 0;
          else trendMap[s.rx_date].pending_rx += s.total_rx || 0;

          if (!terrAgg[s.sap_area_code]) terrAgg[s.sap_area_code] = { subs: 0, total: 0, app: 0, pend: 0 };
          terrAgg[s.sap_area_code].subs += 1;
          terrAgg[s.sap_area_code].total += s.total_rx || 0;
          if (s.status === "approved") terrAgg[s.sap_area_code].app += s.total_rx || 0;
          else terrAgg[s.sap_area_code].pend += s.total_rx || 0;

          (s.entries || []).forEach((e) => {
            if (!(e.rx_count > 0)) return;
            const dKey = `${s.sap_area_code}|${e.doctor_id}`;
            activeDocs.add(dKey);
            const tName = e.exium_tier || "Support";
            if (!tierMap[tName]) tierMap[tName] = { tier: tName, docs: new Set(), total_rx: 0, approved_rx: 0, pending_rx: 0 };
            tierMap[tName].docs.add(dKey);
            tierMap[tName].total_rx += e.rx_count;
            if (s.status === "approved") tierMap[tName].approved_rx += e.rx_count;
            else tierMap[tName].pending_rx += e.rx_count;
          });
        });

        const divMap = Object.fromEntries(h.divisions.map((x) => [x.sap_code, x]));
        const zoneMap = Object.fromEntries(h.zones.map((x) => [x.sap_code, x]));
        const regMap = Object.fromEntries(h.regions.map((x) => [x.sap_code, x]));

        function buildGrouped(level) {
          const g = {};
          scopedTerrs.forEach((t) => {
            let key, name, headName, parentName = "", zoneName = "";
            if (level === "division") {
              const d = divMap[t.division_sap] || {};
              key = t.division_sap; name = d.name; headName = d.head_name;
            } else if (level === "zone") {
              const z = zoneMap[t.zone_sap] || {};
              key = t.zone_sap; name = z.name; headName = z.head_name; parentName = divMap[t.division_sap]?.name || "";
            } else if (level === "region") {
              const r = regMap[t.region_sap] || {};
              key = t.region_sap; name = r.name; headName = r.head_name; parentName = zoneMap[t.zone_sap]?.name || "";
            } else {
              key = t.sap_code; name = t.name; headName = t.mio_name;
              parentName = regMap[t.region_sap]?.name || ""; zoneName = zoneMap[t.zone_sap]?.name || "";
            }
            if (!g[key]) {
              g[key] = {
                sap_code: key, name, head_name: headName, parent_name: parentName, zone_name: zoneName,
                total_mios: 0, reporting_mios: 0, submitted_days: 0, total_rx: 0, approved_rx: 0, pending_rx: 0,
              };
            }
            g[key].total_mios += 1;
            const ta = terrAgg[t.sap_code];
            if (ta && ta.subs > 0) {
              g[key].reporting_mios += 1;
              g[key].submitted_days += ta.subs;
              g[key].total_rx += ta.total;
              g[key].approved_rx += ta.app;
              g[key].pending_rx += ta.pend;
            }
          });
          return Object.values(g).sort((a, b) => b.total_rx - a.total_rx || a.name.localeCompare(b.name));
        }

        let sub_level = "division";
        if (applied.region_sap || currentUser.role === "RH") sub_level = "territory";
        else if (applied.zone_sap || currentUser.role === "ZH") sub_level = "region";
        else if (applied.division_sap || currentUser.role === "DH") sub_level = "zone";

        const coreRx = tierMap["Core"]?.total_rx || 0;
        return {
          start_date: sDate, end_date: eDate, status_filter: statusFilter, applied_scope: applied, sub_level,
          kpis: {
            total_territories: scopedTerrs.length,
            reporting_territories: repTerrs.size,
            reporting_rate_pct: scopedTerrs.length ? Number(((repTerrs.size / scopedTerrs.length) * 100).toFixed(1)) : 0,
            total_rx: totalRx, approved_rx: approvedRx, pending_rx: pendingRx,
            total_submissions: subs.length,
            approved_submissions: subs.filter((s) => s.status === "approved").length,
            pending_submissions: subs.filter((s) => s.status === "submitted").length,
            active_doctors: activeDocs.size,
            core_rx: coreRx,
            core_rx_pct: totalRx ? Number(((coreRx / totalRx) * 100).toFixed(1)) : 0,
          },
          tier_breakdown: Object.values(tierMap).map((x) => ({
            tier: x.tier, active_doctors: x.docs.size, total_rx: x.total_rx,
            approved_rx: x.approved_rx, pending_rx: x.pending_rx,
          })),
          subordinate_rows: buildGrouped(sub_level),
          region_rows: ["ZH", "DH", "ADMIN"].includes(currentUser.role) ? buildGrouped("region") : [],
          mio_rows: buildGrouped("territory"),
          daily_trend: Object.values(trendMap).sort((a, b) => a.rx_date.localeCompare(b.rx_date)),
        };
      }

      if (path === "/api/reports/doctors") {
        const tierFilter = (params.get("tier") || "").trim();
        const q = (params.get("search") || "").trim().toLowerCase();
        const limitParam = parseInt(params.get("limit") || "200", 10);
        const maxRows = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 50000) : 200;
        const divMap = Object.fromEntries(h.divisions.map((x) => [x.sap_code, x]));
        const zoneMap = Object.fromEntries(h.zones.map((x) => [x.sap_code, x]));
        const regMap = Object.fromEntries(h.regions.map((x) => [x.sap_code, x]));
        const terrMap = Object.fromEntries(h.territories.map((x) => [x.sap_code, x]));
        const docAgg = {};

        subs.forEach((s) => {
          const t = terrMap[s.sap_area_code] || {};
          const r = regMap[s.region_sap || t.region_sap] || {};
          const z = zoneMap[s.zone_sap || t.zone_sap] || {};
          const dv = divMap[s.division_sap || t.division_sap] || {};
          (s.entries || []).forEach((e) => {
            if (!(e.rx_count > 0)) return;
            if (tierFilter && e.exium_tier !== tierFilter) return;
            const hay = `${e.doctor_name} ${e.specialty} ${e.chamber} ${e.dr_master_id} ${t.name || s.territory_name} ${t.mio_name || s.mio_name}`.toLowerCase();
            if (q && !hay.includes(q)) return;

            const k = `${s.sap_area_code}|${e.doctor_id}`;
            if (!docAgg[k]) {
              docAgg[k] = {
                doctor_id: e.doctor_id, dr_master_id: e.dr_master_id, doctor_name: e.doctor_name,
                degrees: e.degrees, specialty: e.specialty, chamber: e.chamber,
                emp_cat: e.emp_cat, exm_cat: e.exm_cat, exium_tier: e.exium_tier,
                territory_name: t.name || s.territory_name, mio_name: t.mio_name || s.mio_name,
                region_name: r.name || "", rh_name: r.head_name || "",
                zone_name: z.name || "", division_name: dv.name || "",
                total_rx: 0, approved_rx: 0, pending_rx: 0, days: new Set(),
              };
            }
            docAgg[k].total_rx += e.rx_count;
            if (s.status === "approved") docAgg[k].approved_rx += e.rx_count;
            else docAgg[k].pending_rx += e.rx_count;
            docAgg[k].days.add(s.rx_date);
          });
        });

        const doctors = Object.values(docAgg)
          .map((d) => Object.assign({}, d, { prescribing_days: d.days.size, days: undefined }))
          .sort((a, b) => b.total_rx - a.total_rx || a.doctor_name.localeCompare(b.doctor_name))
          .slice(0, maxRows);
        return { doctors, start_date: sDate, end_date: eDate };
      }

      if (path === "/api/reports/territory-detail") {
        const terrSap = params.get("sap_area_code") || "";
        const t = scopedTerrs.find((x) => x.sap_code === terrSap);
        if (!t) throw makeStaticError("Territory not accessible", 403);
        const reg = h.regions.find((r) => r.sap_code === t.region_sap) || {};
        const zone = h.zones.find((z) => z.sap_code === t.zone_sap) || {};
        const div = h.divisions.find((d) => d.sap_code === t.division_sap) || {};

        const tSubs = subs.filter((s) => s.sap_area_code === terrSap);
        const docAgg = {};
        tSubs.forEach((s) => {
          (s.entries || []).forEach((e) => {
            if (!(e.rx_count > 0)) return;
            const k = String(e.doctor_id);
            if (!docAgg[k]) {
              docAgg[k] = {
                doctor_id: e.doctor_id, doctor_name: e.doctor_name, degrees: e.degrees,
                specialty: e.specialty, emp_cat: e.emp_cat, exm_cat: e.exm_cat, exium_tier: e.exium_tier,
                total_rx: 0, approved_rx: 0, pending_rx: 0, days: new Set(),
              };
            }
            docAgg[k].total_rx += e.rx_count;
            if (s.status === "approved") docAgg[k].approved_rx += e.rx_count;
            else docAgg[k].pending_rx += e.rx_count;
            docAgg[k].days.add(s.rx_date);
          });
        });
        return {
          territory: Object.assign({}, t, { region_name: reg.name, rh_name: reg.head_name, zone_name: zone.name, division_name: div.name }),
          submissions: tSubs,
          doctors: Object.values(docAgg).map((d) => Object.assign({}, d, { active_days: d.days.size, days: undefined }))
            .sort((a, b) => b.total_rx - a.total_rx),
        };
      }
    }

    throw makeStaticError(`Unsupported static endpoint: ${path}`, 404);
  }

  async function syncAllLocalToCloud() {
    const url = getCloudUrl();
    if (!url) throw new Error("Please enter and save your Cloud API URL first.");
    const subs = Object.values(getLocalSubs());
    let pushed = 0;
    for (const s of subs) {
      await gasPost({
        action: s.status === "approved" ? "rh_approve_mio" : "mio_submit",
        rx_date: s.rx_date,
        division_sap: s.division_sap,
        zone_sap: s.zone_sap,
        region_sap: s.region_sap,
        sap_area_code: s.sap_area_code,
        territory_name: s.territory_name,
        mio_name: s.mio_name,
        approved_by_sap: s.approved_by_sap || "",
        approved_by_name: s.approved_by_name || "",
        rh_note: s.rh_note || "",
        entries: s.entries || [],
      });
      pushed++;
    }
    return pushed;
  }

  async function testCloudUrl(testUrl) {
    const u = (testUrl || getCloudUrl()).trim();
    if (!u) throw new Error("Paste a Google Apps Script Web App URL first.");
    const res = await fetch(u + (u.includes("?") ? "&" : "?") + "action=ping");
    const json = await res.json();
    if (json.status !== "success") throw new Error(json.message || "Unexpected response");
    return json;
  }

  async function exportStaticExcel(currentUser, params) {
    if (typeof XLSX === "undefined") throw new Error("Excel library still loading.");
    const docParams = new URLSearchParams(params.toString());
    docParams.set("limit", "50000");
    const repData = await handleStaticRequest(`./api/reports/overview?${params.toString()}`, {}, currentUser);
    const docData = await handleStaticRequest(`./api/reports/doctors?${docParams.toString()}`, {}, currentUser);
    const wb = XLSX.utils.book_new();

    const ws1Rows = (repData.mio_rows || []).map((r) => ({
      Region: r.parent_name || "",
      Zone: r.zone_name || "",
      "Territory SAP": r.sap_code,
      Territory: r.name,
      "MIO Name": r.head_name,
      "Reported Days": r.submitted_days,
      "Approved Exium Rx": r.approved_rx,
      "Pending Exium Rx": r.pending_rx,
      "Total Exium Rx": r.total_rx,
    }));
    const ws2Rows = (docData.doctors || []).map((d) => ({
      Division: d.division_name || "",
      Zone: d.zone_name || "",
      Region: d.region_name || "",
      "RH Name": d.rh_name || "",
      Territory: d.territory_name,
      "MIO Name": d.mio_name,
      "Dr Master ID": d.dr_master_id,
      "Doctor Name": d.doctor_name,
      Degrees: d.degrees,
      Specialty: d.specialty,
      "EMP Category": d.emp_cat,
      "EXM Category": d.exm_cat,
      "Exium Tier": d.exium_tier,
      "Approved Rx": d.approved_rx,
      "Pending Rx": d.pending_rx,
      "Total Exium Rx": d.total_rx,
      "Prescribing Days": d.prescribing_days,
    }));

    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ws1Rows.length ? ws1Rows : [{ Info: "No data" }]), "MIO Wise Summary");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ws2Rows.length ? ws2Rows : [{ Info: "No data" }]), "Doctor Wise Exium Rx");
    XLSX.writeFile(wb, `Exium_Rx_Report_${repData.start_date}_to_${repData.end_date}.xlsx`);
  }

  window.STATIC_ADAPTER = {
    handle: handleStaticRequest,
    getCloudUrl,
    setCloudUrl,
    testCloudUrl,
    syncAllLocalToCloud,
    exportStaticExcel,
  };
})();
