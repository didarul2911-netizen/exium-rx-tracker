/**
 * =========================================================================
 * EXIUM RX TRACKER — GOOGLE APPS SCRIPT PERSISTENT CLOUD BACKEND
 * Stores daily MIO Rx entries, RH approvals/edits, and ZH/DH reporting data
 * permanently in Google Sheets (sharded automatically by month: Rx_YYYY_MM).
 *
 * SETUP (2 MINUTES):
 * 1. Create a new Google Sheet (e.g., "Exium Rx Tracker Database").
 * 2. Open Extensions -> Apps Script, replace everything with this file, Save.
 * 3. Click Deploy -> New deployment -> Web app:
 *      - Execute as: Me
 *      - Who has access: Anyone
 * 4. Copy the Web App URL (https://script.google.com/macros/s/.../exec)
 *    and paste it into National Overview -> Cloud Sync Setup on the portal.
 * =========================================================================
 */

var HEADERS = [
  "Key",               // A (1): YYYY-MM-DD|territory_sap
  "Rx Date",           // B (2)
  "Division SAP",      // C (3)
  "Zone SAP",          // D (4)
  "Region SAP",        // E (5)
  "Territory SAP",     // F (6)
  "Territory Name",    // G (7)
  "MIO Name",          // H (8)
  "Status",            // I (9): submitted | approved
  "Total Exium Rx",    // J (10)
  "Doctor Count",      // K (11)
  "Edited By RH",      // L (12): 0 | 1
  "Approval Meta",     // M (13): JSON {approved_by_sap, approved_by_name, approved_at, rh_note, submitted_at}
  "Entries JSON"       // N (14): JSON array of entered doctors
];

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu("Exium Rx Tools")
      .addItem("Build Doctor-Wise Summary Sheet", "buildDoctorSummarySheet")
      .addToUi();
  } catch (err) {}
}

function monthSheetName(rxDate) {
  var ym = String(rxDate || "").slice(0, 7).replace("-", "_");
  if (!/^\d{4}_\d{2}$/.test(ym)) {
    var now = new Date();
    ym = now.getFullYear() + "_" + ("0" + (now.getMonth() + 1)).slice(-2);
  }
  return "Rx_" + ym;
}

function getOrCreateMonthSheet(ss, rxDate) {
  var name = monthSheetName(rxDate);
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
      .setBackground("#0F172A")
      .setFontColor("#FFFFFF")
      .setFontWeight("bold")
      .setHorizontalAlignment("center");
    sheet.setFrozenRows(1);
    sheet.getRange("A:F").setNumberFormat("@");
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(7, 160);
    sheet.setColumnWidth(8, 170);
    sheet.setColumnWidth(13, 240);
    sheet.setColumnWidth(14, 320);
  }
  return sheet;
}

function getAllRxSheets(ss) {
  return ss.getSheets().filter(function(s) {
    return /^Rx_\d{4}_\d{2}$/.test(s.getName());
  });
}

function jsonOut(obj, callback) {
  var str = JSON.stringify(obj);
  if (callback && callback.trim()) {
    return ContentService
      .createTextOutput(callback.trim() + "(" + str + ");")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(str).setMimeType(ContentService.MimeType.JSON);
}

function parseMeta(raw) {
  try { return raw ? JSON.parse(raw) : {}; } catch (_) { return {}; }
}

function parseEntries(raw) {
  try { return raw ? JSON.parse(raw) : []; } catch (_) { return []; }
}

function formatCellDate(val, tz) {
  if (val === null || val === undefined || val === "") return "";
  var zone = tz || Session.getScriptTimeZone() || "Asia/Dhaka";
  if (Object.prototype.toString.call(val) === "[object Date]" && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, zone, "yyyy-MM-dd");
  }
  var s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  var parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, zone, "yyyy-MM-dd");
  }
  return s;
}

function rowToSubmission(r, tz) {
  var meta = parseMeta(r[12]);
  var rxDate = formatCellDate(r[1], tz);
  var sapCode = String(r[5] || "").trim();
  return {
    key: String(r[0] || "").trim() || (rxDate + "|" + sapCode),
    rx_date: rxDate,
    division_sap: String(r[2] || "").trim(),
    zone_sap: String(r[3] || "").trim(),
    region_sap: String(r[4] || "").trim(),
    sap_area_code: sapCode,
    territory_name: String(r[6] || ""),
    mio_name: String(r[7] || ""),
    status: String(r[8] || "submitted"),
    total_rx: Number(r[9] || 0),
    doctor_count: Number(r[10] || 0),
    edited_by_rh: Number(r[11] || 0),
    submitted_at: meta.submitted_at || "",
    approved_by_sap: meta.approved_by_sap || "",
    approved_by_name: meta.approved_by_name || "",
    approved_at: meta.approved_at || "",
    rh_note: meta.rh_note || "",
    entries: parseEntries(r[13])
  };
}

function doGet(e) {
  var p = (e && e.parameter) ? e.parameter : {};
  var action = p.action || "ping";
  var cb = p.callback || "";

  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (action === "ping" || action === "test") {
      return jsonOut({
        status: "success",
        message: "Connected to Exium Rx Google Sheet!",
        sheets: getAllRxSheets(ss).map(function(s) { return s.getName(); })
      }, cb);
    }

    if (action === "list_submissions") {
      var startDate = String(p.start_date || "");
      var endDate = String(p.end_date || "");
      var divSap = String(p.division_sap || "");
      var zoneSap = String(p.zone_sap || "");
      var regSap = String(p.region_sap || "");
      var terrSap = String(p.territory_sap || "");

      var out = [];
      var sheets = getAllRxSheets(ss);
      for (var si = 0; si < sheets.length; si++) {
        var sh = sheets[si];
        var sName = sh.getName(); // Rx_YYYY_MM
        var ym = sName.slice(3).replace("_", "-");
        if (startDate && ym < startDate.slice(0, 7)) continue;
        if (endDate && ym > endDate.slice(0, 7)) continue;

        var lr = sh.getLastRow();
        if (lr < 2) continue;
        var tz = ss.getSpreadsheetTimeZone();
        var sMin = (!startDate || !endDate || startDate <= endDate) ? startDate : endDate;
        var sMax = (!startDate || !endDate || startDate <= endDate) ? endDate : startDate;
        var vals = sh.getRange(2, 1, lr - 1, HEADERS.length).getValues();
        for (var i = 0; i < vals.length; i++) {
          var row = vals[i];
          var dStr = formatCellDate(row[1], tz);
          if (!dStr) continue;
          if (sMin && dStr < sMin) continue;
          if (sMax && dStr > sMax) continue;
          if (divSap && String(row[2]).trim() !== divSap) continue;
          if (zoneSap && String(row[3]).trim() !== zoneSap) continue;
          if (regSap && String(row[4]).trim() !== regSap) continue;
          if (terrSap && String(row[5]).trim() !== terrSap) continue;
          out.push(rowToSubmission(row, tz));
        }
      }
      return jsonOut({ status: "success", submissions: out }, cb);
    }

    if (action === "rh_queue") {
      var targetDate = String(p.rx_date || "");
      var rSap = String(p.region_sap || "");
      var subs = [];
      var pendingByDate = {};
      var sheets = getAllRxSheets(ss);

      for (var si = 0; si < sheets.length; si++) {
        var sh = sheets[si];
        var lr = sh.getLastRow();
        if (lr < 2) continue;
        var tz = ss.getSpreadsheetTimeZone();
        var vals = sh.getRange(2, 1, lr - 1, HEADERS.length).getValues();
        for (var i = 0; i < vals.length; i++) {
          var row = vals[i];
          if (String(row[4]).trim() !== rSap) continue;
          var dStr = formatCellDate(row[1], tz);
          var st = String(row[8] || "").trim();
          if (dStr === targetDate) {
            subs.push(rowToSubmission(row, tz));
          } else if (st === "submitted") {
            if (!pendingByDate[dStr]) pendingByDate[dStr] = { rx_date: dStr, pending_count: 0, pending_rx: 0 };
            pendingByDate[dStr].pending_count += 1;
            pendingByDate[dStr].pending_rx += Number(row[9] || 0);
          }
        }
      }

      var otherPending = Object.keys(pendingByDate).sort().reverse().map(function(k) {
        return pendingByDate[k];
      });
      return jsonOut({ status: "success", submissions: subs, other_pending_dates: otherPending }, cb);
    }

    return jsonOut({ status: "error", message: "Unknown action" }, cb);
  } catch (err) {
    return jsonOut({ status: "error", message: err.toString() }, cb);
  }
}

function nowFormatted() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Dhaka", "yyyy-MM-dd HH:mm:ss");
}

function findRowByKey(sheet, key) {
  var lr = sheet.getLastRow();
  if (lr < 2) return -1;
  var keys = sheet.getRange(2, 1, lr - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i][0]) === key) return i + 2;
  }
  return -1;
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "";
    var data = raw ? JSON.parse(raw) : {};
    var action = data.action || "";
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var now = nowFormatted();

    if (action === "mio_submit") {
      var rxDate = String(data.rx_date || "");
      var terrSap = String(data.sap_area_code || "");
      if (!rxDate || !terrSap) return jsonOut({ status: "error", message: "rx_date and sap_area_code required" });

      var sheet = getOrCreateMonthSheet(ss, rxDate);
      var key = rxDate + "|" + terrSap;
      var rowIdx = findRowByKey(sheet, key);
      if (rowIdx !== -1) {
        var curStatus = String(sheet.getRange(rowIdx, 9).getValue());
        if (curStatus === "approved") {
          return jsonOut({ status: "error", message: "Already approved by Regional Head and locked." });
        }
      }

      var entries = (data.entries || []).filter(function(x) { return Number(x.rx_count || x.rx || 0) > 0; });
      var totalRx = 0;
      var cleanEntries = entries.map(function(x) {
        var cnt = Number(x.rx_count || x.rx || 0);
        totalRx += cnt;
        return {
          doctor_id: x.doctor_id,
          dr_child_id: x.dr_child_id || "",
          dr_master_id: x.dr_master_id || "",
          doctor_name: x.doctor_name || "",
          degrees: x.degrees || "",
          specialty: x.specialty || "",
          chamber: x.chamber || "",
          emp_cat: x.emp_cat || "",
          exm_cat: x.exm_cat || "",
          exium_tier: x.exium_tier || "Support",
          is_exium_mapped: x.is_exium_mapped ? 1 : 0,
          rx_count: cnt,
          mio_rx_count: cnt,
          edited_by_rh: 0
        };
      });

      var meta = {
        submitted_at: now,
        approved_by_sap: "",
        approved_by_name: "",
        approved_at: "",
        rh_note: ""
      };

      var rowVals = [
        key,
        rxDate,
        String(data.division_sap || ""),
        String(data.zone_sap || ""),
        String(data.region_sap || ""),
        terrSap,
        String(data.territory_name || ""),
        String(data.mio_name || ""),
        "submitted",
        totalRx,
        cleanEntries.length,
        0,
        JSON.stringify(meta),
        JSON.stringify(cleanEntries)
      ];

      var targetRow = rowIdx !== -1 ? rowIdx : Math.max(sheet.getLastRow() + 1, 2);
      sheet.getRange(targetRow, 1, 1, 6).setNumberFormat("@");
      sheet.getRange(targetRow, 1, 1, HEADERS.length).setValues([rowVals]);
      SpreadsheetApp.flush();
      return jsonOut({ status: "success", submission: rowToSubmission(rowVals) });
    }

    if (action === "rh_approve_mio") {
      var rxDate = String(data.rx_date || "");
      var terrSap = String(data.sap_area_code || "");
      var sheet = getOrCreateMonthSheet(ss, rxDate);
      var key = rxDate + "|" + terrSap;
      var rowIdx = findRowByKey(sheet, key);

      var existingRow = rowIdx !== -1 ? sheet.getRange(rowIdx, 1, 1, HEADERS.length).getValues()[0] : null;
      var meta = existingRow ? parseMeta(existingRow[12]) : { submitted_at: now };
      var editedByRh = existingRow ? Number(existingRow[11] || 0) : 1;
      var finalEntries = existingRow ? parseEntries(existingRow[13]) : [];

      if (Array.isArray(data.entries)) {
        var prevMap = {};
        finalEntries.forEach(function(e) { prevMap[String(e.doctor_id)] = e; });
        finalEntries = [];
        data.entries.forEach(function(e) {
          var cnt = Number(e.rx_count || 0);
          var prev = prevMap[String(e.doctor_id)];
          var mioCnt = prev ? Number(prev.mio_rx_count || 0) : 0;
          if (cnt <= 0) {
            if (prev && mioCnt > 0) editedByRh = 1;
            return;
          }
          var itemEdited = (cnt !== mioCnt) ? 1 : (prev ? Number(prev.edited_by_rh || 0) : 1);
          if (itemEdited) editedByRh = 1;
          finalEntries.push({
            doctor_id: e.doctor_id,
            dr_child_id: e.dr_child_id || (prev ? prev.dr_child_id : ""),
            dr_master_id: e.dr_master_id || (prev ? prev.dr_master_id : ""),
            doctor_name: e.doctor_name || (prev ? prev.doctor_name : ""),
            degrees: e.degrees || (prev ? prev.degrees : ""),
            specialty: e.specialty || (prev ? prev.specialty : ""),
            chamber: e.chamber || (prev ? prev.chamber : ""),
            emp_cat: e.emp_cat || (prev ? prev.emp_cat : ""),
            exm_cat: e.exm_cat || (prev ? prev.exm_cat : ""),
            exium_tier: e.exium_tier || (prev ? prev.exium_tier : "Support"),
            is_exium_mapped: e.is_exium_mapped !== undefined ? e.is_exium_mapped : (prev ? prev.is_exium_mapped : 1),
            rx_count: cnt,
            mio_rx_count: mioCnt,
            edited_by_rh: itemEdited
          });
        });
      }

      var totalRx = 0;
      finalEntries.forEach(function(x) { totalRx += Number(x.rx_count || 0); });

      meta.approved_by_sap = String(data.approved_by_sap || "");
      meta.approved_by_name = String(data.approved_by_name || "");
      meta.approved_at = now;
      meta.rh_note = String(data.rh_note || "");

      var rowVals = [
        key,
        rxDate,
        String(data.division_sap || (existingRow ? existingRow[2] : "")),
        String(data.zone_sap || (existingRow ? existingRow[3] : "")),
        String(data.region_sap || (existingRow ? existingRow[4] : "")),
        terrSap,
        String(data.territory_name || (existingRow ? existingRow[6] : "")),
        String(data.mio_name || (existingRow ? existingRow[7] : "")),
        "approved",
        totalRx,
        finalEntries.length,
        editedByRh,
        JSON.stringify(meta),
        JSON.stringify(finalEntries)
      ];

      var targetRow = rowIdx !== -1 ? rowIdx : Math.max(sheet.getLastRow() + 1, 2);
      sheet.getRange(targetRow, 1, 1, 6).setNumberFormat("@");
      sheet.getRange(targetRow, 1, 1, HEADERS.length).setValues([rowVals]);
      SpreadsheetApp.flush();
      return jsonOut({ status: "success", submission: rowToSubmission(rowVals) });
    }

    if (action === "rh_approve_all") {
      var rxDate = String(data.rx_date || "");
      var regSap = String(data.region_sap || "");
      var sheet = getOrCreateMonthSheet(ss, rxDate);
      var lr = sheet.getLastRow();
      var approvedCount = 0;
      if (lr >= 2) {
        var tz = ss.getSpreadsheetTimeZone();
        var approveAllDates = Boolean(data.all_dates);
        var vals = sheet.getRange(2, 1, lr - 1, HEADERS.length).getValues();
        for (var i = 0; i < vals.length; i++) {
          var rowDate = formatCellDate(vals[i][1], tz);
          if (String(vals[i][4]).trim() === regSap && (approveAllDates || rowDate === rxDate) && String(vals[i][8]).trim() === "submitted") {
            vals[i][8] = "approved";
            var meta = parseMeta(vals[i][12]);
            meta.approved_by_sap = String(data.approved_by_sap || "");
            meta.approved_by_name = String(data.approved_by_name || "");
            meta.approved_at = now;
            vals[i][12] = JSON.stringify(meta);
            approvedCount++;
          }
        }
        if (approvedCount > 0) {
          sheet.getRange(2, 1, lr - 1, HEADERS.length).setValues(vals);
          SpreadsheetApp.flush();
        }
      }
      return jsonOut({ status: "success", approved_count: approvedCount });
    }

    return jsonOut({ status: "error", message: "Unknown action: " + action });
  } catch (err) {
    return jsonOut({ status: "error", message: err.toString() });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function buildDoctorSummarySheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var outSheet = ss.getSheetByName("Doctor_Wise_Log") || ss.insertSheet("Doctor_Wise_Log");
  outSheet.clear();
  var cols = ["Rx Date", "Territory", "MIO Name", "Status", "Doctor Name", "Specialty", "EMP", "EXM", "Tier", "MIO Input", "Approved/Final Rx"];
  var rows = [cols];
  var sheets = getAllRxSheets(ss);
  for (var si = 0; si < sheets.length; si++) {
    var sh = sheets[si];
    var lr = sh.getLastRow();
    if (lr < 2) continue;
    var vals = sh.getRange(2, 1, lr - 1, HEADERS.length).getValues();
    for (var i = 0; i < vals.length; i++) {
      var sub = rowToSubmission(vals[i]);
      sub.entries.forEach(function(e) {
        rows.push([
          sub.rx_date, sub.territory_name, sub.mio_name, sub.status,
          e.doctor_name, e.specialty, e.emp_cat, e.exm_cat, e.exium_tier,
          e.mio_rx_count, e.rx_count
        ]);
      });
    }
  }
  outSheet.getRange(1, 1, rows.length, cols.length).setValues(rows);
  outSheet.getRange(1, 1, 1, cols.length).setBackground("#0F172A").setFontColor("#FFFFFF").setFontWeight("bold");
  outSheet.setFrozenRows(1);
}
