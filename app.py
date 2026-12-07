"""Exium Rx Generation Webapp & Mobile PWA Server."""
import base64
import hashlib
import hmac
import io
import json
import os
import re
import time
from datetime import date, datetime, timedelta
from functools import wraps

import openpyxl
from openpyxl.styles import Alignment, Font, PatternFill
from flask import Flask, Response, jsonify, make_response, render_template, request, send_file

import db

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SECRET_KEY = os.environ.get("RX_SECRET_KEY", "exium-rx-gen-2026-secret-key-change-in-prod")
TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30  # 30 days
PIC_DIR = os.environ.get("EXIUM_PIC_DIR", r"G:\Exium\Exium FF Everything\PIC")

app = Flask(
    __name__,
    template_folder=os.path.join(BASE_DIR, "templates"),
    static_folder=os.path.join(BASE_DIR, "static"),
)


# ---------------------------------------------------------------------------
# Employee Photo Index (optional local PIC folder, graceful 404 fallback)
# ---------------------------------------------------------------------------
def _build_pic_index() -> dict[str, str]:
    index: dict[str, str] = {}
    if not os.path.isdir(PIC_DIR):
        return index
    try:
        files = [
            f for f in os.listdir(PIC_DIR)
            if os.path.splitext(f)[1].lower() in (".jpg", ".jpeg", ".png", ".webp")
        ]
        files.sort(
            key=lambda p: (
                1 if "new" in p.lower() else 0,
                os.path.getmtime(os.path.join(PIC_DIR, p)),
            ),
            reverse=True,
        )
        for fname in files:
            m = re.match(r"^(\d+)", fname)
            code = m.group(1) if m else fname.split(".")[0].split("_")[0].strip()
            if code and code not in index:
                index[code] = os.path.join(PIC_DIR, fname)
    except OSError:
        pass
    return index


PIC_INDEX = _build_pic_index()


# ---------------------------------------------------------------------------
# Stateless Signed Session Tokens
# ---------------------------------------------------------------------------
def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(s: str) -> bytes:
    pad = "=" * (-len(s) % 4)
    return base64.urlsafe_b64decode((s + pad).encode("ascii"))


def create_token(user_payload: dict) -> str:
    body = dict(user_payload)
    body["exp"] = int(time.time()) + TOKEN_TTL_SECONDS
    raw = json.dumps(body, separators=(",", ":"), sort_keys=True).encode("utf-8")
    b64 = _b64url_encode(raw)
    sig = hmac.new(SECRET_KEY.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).digest()
    return f"{b64}.{_b64url_encode(sig)}"


def verify_token(token: str) -> dict | None:
    if not token or "." not in token:
        return None
    try:
        b64, sig_b64 = token.split(".", 1)
        expected_sig = hmac.new(SECRET_KEY.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).digest()
        if not hmac.compare_digest(_b64url_encode(expected_sig), sig_b64):
            return None
        payload = json.loads(_b64url_decode(b64).decode("utf-8"))
        if payload.get("exp", 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def get_current_user() -> dict | None:
    auth_header = request.headers.get("Authorization", "")
    token = ""
    if auth_header.startswith("Bearer "):
        token = auth_header[7:].strip()
    elif request.cookies.get("rx_token"):
        token = request.cookies.get("rx_token", "")
    elif request.args.get("token"):
        token = request.args.get("token", "")
    return verify_token(token)


def require_roles(*allowed_roles):
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            user = get_current_user()
            if not user:
                return jsonify({"error": "Authentication required"}), 401
            if allowed_roles and user.get("role") not in allowed_roles:
                return jsonify({"error": "Access denied for your role"}), 403
            return fn(user, *args, **kwargs)
        return wrapper
    return decorator


def validate_date_str(val: str | None, default_today: bool = True) -> str | None:
    if not val:
        return db.today_str() if default_today else None
    try:
        datetime.strptime(val.strip(), "%Y-%m-%d")
        return val.strip()
    except ValueError:
        return None


def parse_date_range(args) -> tuple[str, str]:
    today = date.today()
    default_start = today.replace(day=1).strftime("%Y-%m-%d")
    default_end = today.strftime("%Y-%m-%d")
    s = validate_date_str(args.get("start_date"), default_today=False) or default_start
    e = validate_date_str(args.get("end_date"), default_today=False) or default_end
    if s > e:
        s, e = e, s
    return s, e


# ---------------------------------------------------------------------------
# Pages & PWA Root Files
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    return render_template("index.html")


@app.route("/manifest.webmanifest")
def manifest():
    return send_file(
        os.path.join(BASE_DIR, "static", "manifest.webmanifest"),
        mimetype="application/manifest+json",
    )


@app.route("/sw.js")
def service_worker():
    resp = make_response(
        send_file(os.path.join(BASE_DIR, "static", "js", "sw.js"), mimetype="application/javascript")
    )
    resp.headers["Service-Worker-Allowed"] = "/"
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/api/health")
def api_health():
    conn = db.get_db()
    try:
        terrs = conn.execute("SELECT COUNT(*) FROM territories").fetchone()[0]
        docs = conn.execute("SELECT COUNT(*) FROM doctors").fetchone()[0]
        subs = conn.execute("SELECT COUNT(*) FROM daily_submissions").fetchone()[0]
        return jsonify({
            "status": "ok",
            "today": db.today_str(),
            "territories": terrs,
            "doctors": docs,
            "submissions": subs,
        })
    finally:
        conn.close()


@app.route("/api/pic/<sap_code>")
def api_pic(sap_code: str):
    code = re.sub(r"\D", "", sap_code or "")
    path = PIC_INDEX.get(code)
    if path and os.path.exists(path):
        resp = send_file(path)
        resp.headers["Cache-Control"] = "public, max-age=86400"
        return resp

    # Return a clean SVG initials avatar instead of 404 so missing photos never trigger console errors
    raw_name = request.args.get("name", "").strip()
    cleaned = re.sub(r"^(Mr\.|Ms\.|Mrs\.|Dr\.|Md\.)\s+", "", raw_name, flags=re.IGNORECASE).strip()
    words = [w for w in cleaned.split() if w]
    if not words:
        initials = "EX"
    elif len(words) == 1:
        initials = words[0][:2].upper()
    else:
        initials = (words[0][0] + words[-1][0]).upper()
    initials = re.sub(r"[^A-Z0-9]", "", initials) or "EX"
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80">'
        '<rect width="80" height="80" fill="#0f172a"/>'
        f'<text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" '
        f'fill="#ffffff" font-family="system-ui, sans-serif" font-weight="800" font-size="28">{initials}</text>'
        "</svg>"
    )
    resp = Response(svg, mimetype="image/svg+xml")
    resp.headers["Cache-Control"] = "public, max-age=86400"
    return resp


# ---------------------------------------------------------------------------
# Authentication & Directory APIs
# ---------------------------------------------------------------------------
@app.route("/api/auth/hierarchy")
def api_hierarchy():
    conn = db.get_db()
    try:
        data = db.get_hierarchy_directory(conn)
        resp = jsonify(data)
        resp.headers["Cache-Control"] = "public, max-age=300"
        return resp
    finally:
        conn.close()


@app.route("/api/auth/lookup-sap")
def api_lookup_sap():
    sap = request.args.get("sap", "").strip()
    role = request.args.get("role", "").strip().upper()
    conn = db.get_db()
    try:
        matches = db.lookup_user_by_sap(conn, sap, role)
        return jsonify({"matches": matches})
    finally:
        conn.close()


@app.route("/api/auth/login", methods=["POST"])
def api_login():
    payload = request.get_json(silent=True) or {}
    role = str(payload.get("role", "")).strip().upper()
    target_sap = str(payload.get("target_sap", "")).strip()
    pin = str(payload.get("pin", "")).strip()

    if not role or not pin or (role != "ADMIN" and not target_sap):
        return jsonify({"error": "Please complete role, location, and PIN."}), 400

    conn = db.get_db()
    try:
        user = db.authenticate_user(conn, role, target_sap, pin)
        if not user:
            return jsonify({"error": "Invalid PIN / Password. Please try again."}), 401
        token = create_token(user)
        resp = jsonify({"token": token, "user": user})
        resp.set_cookie(
            "rx_token",
            token,
            max_age=TOKEN_TTL_SECONDS,
            httponly=True,
            samesite="Lax",
        )
        return resp
    finally:
        conn.close()


@app.route("/api/auth/logout", methods=["POST"])
def api_logout():
    resp = jsonify({"status": "ok"})
    resp.delete_cookie("rx_token")
    return resp


@app.route("/api/auth/me")
@require_roles()
def api_me(user: dict):
    return jsonify({"user": user, "today": db.today_str()})


# ---------------------------------------------------------------------------
# MIO Daily Rx Entry & History APIs
# ---------------------------------------------------------------------------
@app.route("/api/mio/entry-sheet")
@require_roles("MIO")
def api_mio_entry_sheet(user: dict):
    rx_date = validate_date_str(request.args.get("date"))
    if not rx_date:
        return jsonify({"error": "Invalid date format (expected YYYY-MM-DD)"}), 400

    area_code = user["territory_sap"]
    seven_days_ago = (datetime.strptime(rx_date, "%Y-%m-%d").date() - timedelta(days=7)).strftime("%Y-%m-%d")
    thirty_days_ago = (datetime.strptime(rx_date, "%Y-%m-%d").date() - timedelta(days=30)).strftime("%Y-%m-%d")

    conn = db.get_db()
    try:
        sub_row = conn.execute(
            "SELECT * FROM daily_submissions WHERE sap_area_code = ? AND rx_date = ?",
            (area_code, rx_date),
        ).fetchone()

        submission = (
            dict(sub_row)
            if sub_row
            else {
                "id": None,
                "sap_area_code": area_code,
                "rx_date": rx_date,
                "status": "not_started",
                "total_rx": 0,
                "doctor_count": 0,
                "submitted_at": None,
                "approved_at": None,
                "approved_by_name": None,
                "edited_by_rh": 0,
                "rh_note": "",
            }
        )

        # Doctors in territory + today's count + recent 7d Rx + last entered count
        rows = conn.execute("""
            SELECT
                d.id, d.dr_sl, d.dr_master_id, d.dr_child_id, d.p4_id,
                d.doctor_name, d.degrees, d.specialty, d.chamber, d.cell_phone,
                d.dr_class, d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped,
                COALESCE(cur.rx_count, 0) AS today_rx,
                COALESCE(cur.mio_rx_count, 0) AS mio_rx_count,
                COALESCE(cur.edited_by_rh, 0) AS edited_by_rh,
                COALESCE(rec.sum_7d, 0) AS recent_7d_rx,
                COALESCE((
                    SELECT prev.rx_count
                    FROM rx_entries prev
                    WHERE prev.doctor_id = d.id
                      AND prev.rx_date < ?
                      AND prev.rx_date >= ?
                      AND prev.rx_count > 0
                    ORDER BY prev.rx_date DESC
                    LIMIT 1
                ), 0) AS prev_rx
            FROM doctors d
            LEFT JOIN rx_entries cur
              ON cur.doctor_id = d.id AND cur.sap_area_code = d.sap_area_code AND cur.rx_date = ?
            LEFT JOIN (
                SELECT doctor_id, SUM(rx_count) AS sum_7d
                FROM rx_entries
                WHERE sap_area_code = ? AND rx_date >= ? AND rx_date < ?
                GROUP BY doctor_id
            ) rec ON rec.doctor_id = d.id
            WHERE d.sap_area_code = ?
            ORDER BY
                CASE WHEN COALESCE(cur.rx_count, 0) > 0 THEN 0 ELSE 1 END,
                CASE WHEN COALESCE(rec.sum_7d, 0) > 0 THEN 0 ELSE 1 END,
                d.is_exium_mapped DESC,
                CASE d.exium_tier
                    WHEN 'Core' THEN 1
                    WHEN 'Support' THEN 2
                    WHEN 'Prospect' THEN 3
                    ELSE 4
                END,
                d.dr_sl ASC,
                d.doctor_name ASC
        """, (rx_date, thirty_days_ago, rx_date, area_code, seven_days_ago, rx_date, area_code)).fetchall()

        doctors = db.rows_to_dicts(rows)
        mapped_count = sum(1 for d in doctors if d["is_exium_mapped"] == 1)

        return jsonify({
            "date": rx_date,
            "today": db.today_str(),
            "submission": submission,
            "doctors": doctors,
            "counts": {
                "total_doctors": len(doctors),
                "exium_mapped_doctors": mapped_count,
                "non_exium_doctors": len(doctors) - mapped_count,
            },
        })
    finally:
        conn.close()


@app.route("/api/mio/submit", methods=["POST"])
@require_roles("MIO")
def api_mio_submit(user: dict):
    payload = request.get_json(silent=True) or {}
    rx_date = validate_date_str(payload.get("rx_date"))
    if not rx_date:
        return jsonify({"error": "Invalid date"}), 400
    if rx_date > db.today_str():
        return jsonify({"error": "Future dates are not allowed."}), 400

    entries = payload.get("entries")
    if not isinstance(entries, list):
        return jsonify({"error": "entries list is required"}), 400

    area_code = user["territory_sap"]
    now = db.now_iso()

    conn = db.get_db()
    try:
        existing = conn.execute(
            "SELECT * FROM daily_submissions WHERE sap_area_code = ? AND rx_date = ?",
            (area_code, rx_date),
        ).fetchone()
        if existing and existing["status"] == "approved":
            return jsonify({
                "error": "This date has already been approved by your Regional Head and cannot be modified."
            }), 409

        # Validate doctor IDs strictly belong to this MIO's territory
        valid_docs = {
            r["id"]: (r["dr_child_id"], r["dr_master_id"])
            for r in conn.execute(
                "SELECT id, dr_child_id, dr_master_id FROM doctors WHERE sap_area_code = ?",
                (area_code,),
            ).fetchall()
        }

        clean_entries = []
        total_rx = 0
        for item in entries:
            try:
                doc_id = int(item.get("doctor_id"))
                cnt = int(item.get("rx_count", 0))
            except (TypeError, ValueError):
                continue
            if doc_id not in valid_docs or cnt <= 0:
                continue
            if cnt > 999:
                return jsonify({"error": "Rx count per doctor cannot exceed 999."}), 400
            total_rx += cnt
            clean_entries.append((doc_id, valid_docs[doc_id][0], valid_docs[doc_id][1], cnt))

        doc_count = len(clean_entries)

        if existing:
            sub_id = existing["id"]
            conn.execute("""
                UPDATE daily_submissions
                SET status = 'submitted', total_rx = ?, doctor_count = ?,
                    submitted_by_sap = ?, submitted_at = ?, updated_at = ?
                WHERE id = ?
            """, (total_rx, doc_count, user["emp_sap"], now, now, sub_id))
            conn.execute("DELETE FROM rx_entries WHERE submission_id = ?", (sub_id,))
        else:
            cur = conn.execute("""
                INSERT INTO daily_submissions (
                    sap_area_code, rx_date, status, total_rx, doctor_count,
                    submitted_by_sap, submitted_at, updated_at
                ) VALUES (?, ?, 'submitted', ?, ?, ?, ?, ?)
            """, (area_code, rx_date, total_rx, doc_count, user["emp_sap"], now, now))
            sub_id = cur.lastrowid

        if clean_entries:
            conn.executemany("""
                INSERT INTO rx_entries (
                    submission_id, sap_area_code, rx_date, doctor_id,
                    dr_child_id, dr_master_id, rx_count, mio_rx_count, edited_by_rh, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            """, [
                (sub_id, area_code, rx_date, doc_id, child_id, master_id, cnt, cnt, now)
                for doc_id, child_id, master_id, cnt in clean_entries
            ])

        db.log_audit(
            conn, user, "MIO_SUBMIT", area_code, rx_date,
            f"Submitted {total_rx} Exium Rx across {doc_count} doctors"
        )
        conn.commit()

        sub = dict(conn.execute("SELECT * FROM daily_submissions WHERE id = ?", (sub_id,)).fetchone())
        return jsonify({"status": "ok", "submission": sub})
    finally:
        conn.close()


@app.route("/api/mio/history")
@require_roles("MIO")
def api_mio_history(user: dict):
    start_date, end_date = parse_date_range(request.args)
    area_code = user["territory_sap"]
    conn = db.get_db()
    try:
        subs = db.rows_to_dicts(conn.execute("""
            SELECT * FROM daily_submissions
            WHERE sap_area_code = ? AND rx_date BETWEEN ? AND ?
            ORDER BY rx_date DESC
        """, (area_code, start_date, end_date)).fetchall())

        doctor_totals = db.rows_to_dicts(conn.execute("""
            SELECT
                d.id AS doctor_id, d.doctor_name, d.degrees, d.specialty, d.chamber,
                d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped,
                SUM(e.rx_count) AS total_rx,
                SUM(CASE WHEN s.status = 'approved' THEN e.rx_count ELSE 0 END) AS approved_rx,
                SUM(CASE WHEN s.status = 'submitted' THEN e.rx_count ELSE 0 END) AS pending_rx,
                COUNT(DISTINCT e.rx_date) AS active_days
            FROM rx_entries e
            JOIN daily_submissions s ON s.id = e.submission_id
            JOIN doctors d ON d.id = e.doctor_id
            WHERE e.sap_area_code = ? AND e.rx_date BETWEEN ? AND ? AND e.rx_count > 0
            GROUP BY d.id, d.doctor_name, d.degrees, d.specialty, d.chamber,
                     d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped
            ORDER BY total_rx DESC, d.doctor_name ASC
        """, (area_code, start_date, end_date)).fetchall())

        total_rx = sum(s["total_rx"] for s in subs)
        approved_rx = sum(s["total_rx"] for s in subs if s["status"] == "approved")
        pending_rx = sum(s["total_rx"] for s in subs if s["status"] == "submitted")

        return jsonify({
            "start_date": start_date,
            "end_date": end_date,
            "kpis": {
                "total_rx": total_rx,
                "approved_rx": approved_rx,
                "pending_rx": pending_rx,
                "submitted_days": len(subs),
                "approved_days": sum(1 for s in subs if s["status"] == "approved"),
                "active_doctors": len(doctor_totals),
            },
            "submissions": subs,
            "doctor_totals": doctor_totals,
        })
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Regional Head Approval & Editing APIs
# ---------------------------------------------------------------------------
@app.route("/api/rh/queue")
@require_roles("RH")
def api_rh_queue(user: dict):
    rx_date = validate_date_str(request.args.get("date"))
    if not rx_date:
        return jsonify({"error": "Invalid date"}), 400
    region_sap = user["region_sap"]

    conn = db.get_db()
    try:
        terrs = db.rows_to_dicts(conn.execute("""
            SELECT
                t.sap_code AS territory_sap, t.code AS territory_code, t.name AS territory_name,
                t.mio_sap, t.mio_name, t.mio_desig, t.mio_phone,
                s.id AS submission_id, s.status, s.total_rx, s.doctor_count,
                s.submitted_at, s.approved_at, s.approved_by_name, s.edited_by_rh, s.rh_note
            FROM territories t
            LEFT JOIN daily_submissions s
              ON s.sap_area_code = t.sap_code AND s.rx_date = ?
            WHERE t.region_sap = ?
            ORDER BY
                CASE COALESCE(s.status, 'not_submitted')
                    WHEN 'submitted' THEN 0
                    WHEN 'approved' THEN 1
                    ELSE 2
                END,
                t.name ASC
        """, (rx_date, region_sap)).fetchall())

        # Fetch all entries for this region & date in one fast query
        entry_rows = conn.execute("""
            SELECT
                e.sap_area_code, e.doctor_id, e.rx_count, e.mio_rx_count, e.edited_by_rh,
                d.dr_master_id, d.dr_child_id, d.doctor_name, d.degrees, d.specialty,
                d.chamber, d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped
            FROM rx_entries e
            JOIN territories t ON t.sap_code = e.sap_area_code
            JOIN doctors d ON d.id = e.doctor_id
            WHERE t.region_sap = ? AND e.rx_date = ? AND e.rx_count > 0
            ORDER BY e.rx_count DESC, d.doctor_name ASC
        """, (region_sap, rx_date)).fetchall()

        entries_by_terr: dict[str, list[dict]] = {}
        for er in entry_rows:
            d_er = dict(er)
            entries_by_terr.setdefault(d_er["sap_area_code"], []).append(d_er)

        for item in terrs:
            item["status"] = item["status"] or "not_submitted"
            item["total_rx"] = item["total_rx"] or 0
            item["doctor_count"] = item["doctor_count"] or 0
            item["edited_by_rh"] = item["edited_by_rh"] or 0
            item["entries"] = entries_by_terr.get(item["territory_sap"], [])

        # Other dates that still have pending approvals in this region
        other_pending = db.rows_to_dicts(conn.execute("""
            SELECT s.rx_date, COUNT(*) AS pending_count, SUM(s.total_rx) AS pending_rx
            FROM daily_submissions s
            JOIN territories t ON t.sap_code = s.sap_area_code
            WHERE t.region_sap = ? AND s.status = 'submitted' AND s.rx_date != ?
            GROUP BY s.rx_date
            ORDER BY s.rx_date DESC
        """, (region_sap, rx_date)).fetchall())

        pending_cnt = sum(1 for x in terrs if x["status"] == "submitted")
        approved_cnt = sum(1 for x in terrs if x["status"] == "approved")
        not_sub_cnt = sum(1 for x in terrs if x["status"] == "not_submitted")

        return jsonify({
            "date": rx_date,
            "today": db.today_str(),
            "kpis": {
                "total_mios": len(terrs),
                "submitted_mios": pending_cnt + approved_cnt,
                "pending_mios": pending_cnt,
                "approved_mios": approved_cnt,
                "not_submitted_mios": not_sub_cnt,
                "total_rx": sum(x["total_rx"] for x in terrs),
                "approved_rx": sum(x["total_rx"] for x in terrs if x["status"] == "approved"),
                "pending_rx": sum(x["total_rx"] for x in terrs if x["status"] == "submitted"),
            },
            "queue": terrs,
            "other_pending_dates": other_pending,
        })
    finally:
        conn.close()


@app.route("/api/rh/territory-doctors/<sap_area_code>")
@require_roles("RH")
def api_rh_territory_doctors(user: dict, sap_area_code: str):
    rx_date = validate_date_str(request.args.get("date"))
    if not rx_date:
        return jsonify({"error": "Invalid date"}), 400

    conn = db.get_db()
    try:
        terr = conn.execute(
            "SELECT * FROM territories WHERE sap_code = ? AND region_sap = ?",
            (sap_area_code, user["region_sap"]),
        ).fetchone()
        if not terr:
            return jsonify({"error": "Territory not found in your region"}), 404

        docs = db.rows_to_dicts(conn.execute("""
            SELECT
                d.id AS doctor_id, d.dr_master_id, d.dr_child_id, d.doctor_name,
                d.degrees, d.specialty, d.chamber, d.emp_cat, d.exm_cat,
                d.exium_tier, d.is_exium_mapped,
                COALESCE(e.rx_count, 0) AS rx_count,
                COALESCE(e.mio_rx_count, 0) AS mio_rx_count,
                COALESCE(e.edited_by_rh, 0) AS edited_by_rh
            FROM doctors d
            LEFT JOIN rx_entries e
              ON e.doctor_id = d.id AND e.sap_area_code = d.sap_area_code AND e.rx_date = ?
            WHERE d.sap_area_code = ?
            ORDER BY
                CASE WHEN COALESCE(e.rx_count, 0) > 0 THEN 0 ELSE 1 END,
                d.is_exium_mapped DESC,
                CASE d.exium_tier
                    WHEN 'Core' THEN 1
                    WHEN 'Support' THEN 2
                    WHEN 'Prospect' THEN 3
                    ELSE 4
                END,
                d.doctor_name ASC
        """, (rx_date, sap_area_code)).fetchall())

        return jsonify({"territory": dict(terr), "date": rx_date, "doctors": docs})
    finally:
        conn.close()


@app.route("/api/rh/approve-mio", methods=["POST"])
@require_roles("RH")
def api_rh_approve_mio(user: dict):
    """Approve an entire MIO submission for a date, optionally applying RH edits."""
    payload = request.get_json(silent=True) or {}
    area_code = str(payload.get("sap_area_code", "")).strip()
    rx_date = validate_date_str(payload.get("rx_date"))
    rh_note = str(payload.get("rh_note", "")).strip()
    edits = payload.get("edits")  # optional list of {doctor_id, rx_count}

    if not area_code or not rx_date:
        return jsonify({"error": "sap_area_code and rx_date are required"}), 400
    if rx_date > db.today_str():
        return jsonify({"error": "Future dates are not allowed."}), 400

    conn = db.get_db()
    try:
        terr = conn.execute(
            "SELECT * FROM territories WHERE sap_code = ? AND region_sap = ?",
            (area_code, user["region_sap"]),
        ).fetchone()
        if not terr:
            return jsonify({"error": "Territory does not belong to your region"}), 403

        sub = conn.execute(
            "SELECT * FROM daily_submissions WHERE sap_area_code = ? AND rx_date = ?",
            (area_code, rx_date),
        ).fetchone()

        if not sub and edits is None:
            return jsonify({"error": "No submission found for this MIO on selected date."}), 404

        now = db.now_iso()
        edited_flag = sub["edited_by_rh"] if sub else 0

        if sub is None:
            cur = conn.execute("""
                INSERT INTO daily_submissions (
                    sap_area_code, rx_date, status, total_rx, doctor_count,
                    submitted_by_sap, submitted_at, approved_by_sap, approved_by_name,
                    approved_at, edited_by_rh, rh_note, updated_at
                ) VALUES (?, ?, 'approved', 0, 0, ?, ?, ?, ?, ?, 1, ?, ?)
            """, (
                area_code, rx_date, terr["mio_sap"], now,
                user["emp_sap"], user["name"], now, rh_note, now
            ))
            sub_id = cur.lastrowid
            edited_flag = 1
        else:
            sub_id = sub["id"]

        if isinstance(edits, list):
            valid_docs = {
                r["id"]: (r["dr_child_id"], r["dr_master_id"])
                for r in conn.execute(
                    "SELECT id, dr_child_id, dr_master_id FROM doctors WHERE sap_area_code = ?",
                    (area_code,),
                ).fetchall()
            }
            existing_map = {
                r["doctor_id"]: dict(r)
                for r in conn.execute(
                    "SELECT * FROM rx_entries WHERE submission_id = ?", (sub_id,)
                ).fetchall()
            }

            for item in edits:
                try:
                    doc_id = int(item.get("doctor_id"))
                    new_cnt = int(item.get("rx_count", 0))
                except (TypeError, ValueError):
                    continue
                if doc_id not in valid_docs or new_cnt < 0 or new_cnt > 999:
                    continue

                prev_row = existing_map.get(doc_id)
                if new_cnt == 0:
                    if prev_row:
                        conn.execute("DELETE FROM rx_entries WHERE id = ?", (prev_row["id"],))
                        if prev_row["mio_rx_count"] > 0:
                            edited_flag = 1
                else:
                    if prev_row:
                        doc_edited = 1 if (new_cnt != prev_row["mio_rx_count"]) else prev_row["edited_by_rh"]
                        if doc_edited:
                            edited_flag = 1
                        conn.execute("""
                            UPDATE rx_entries
                            SET rx_count = ?, edited_by_rh = ?, updated_at = ?
                            WHERE id = ?
                        """, (new_cnt, doc_edited, now, prev_row["id"]))
                    else:
                        edited_flag = 1
                        c_id, m_id = valid_docs[doc_id]
                        conn.execute("""
                            INSERT INTO rx_entries (
                                submission_id, sap_area_code, rx_date, doctor_id,
                                dr_child_id, dr_master_id, rx_count, mio_rx_count,
                                edited_by_rh, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
                        """, (sub_id, area_code, rx_date, doc_id, c_id, m_id, new_cnt, now))

        totals = conn.execute("""
            SELECT COALESCE(SUM(rx_count), 0) AS tot_rx, COUNT(*) AS doc_cnt
            FROM rx_entries
            WHERE submission_id = ? AND rx_count > 0
        """, (sub_id,)).fetchone()

        conn.execute("""
            UPDATE daily_submissions
            SET status = 'approved',
                total_rx = ?,
                doctor_count = ?,
                approved_by_sap = ?,
                approved_by_name = ?,
                approved_at = ?,
                edited_by_rh = ?,
                rh_note = ?,
                updated_at = ?
            WHERE id = ?
        """, (
            totals["tot_rx"], totals["doc_cnt"],
            user["emp_sap"], user["name"], now,
            edited_flag, rh_note, now, sub_id
        ))

        db.log_audit(
            conn, user, "RH_APPROVE_MIO", area_code, rx_date,
            f"Approved {totals['tot_rx']} Rx ({totals['doc_cnt']} doctors), edited={edited_flag}"
        )
        conn.commit()
        return jsonify({
            "status": "ok",
            "submission": dict(conn.execute("SELECT * FROM daily_submissions WHERE id = ?", (sub_id,)).fetchone()),
        })
    finally:
        conn.close()


@app.route("/api/rh/approve-all-pending", methods=["POST"])
@require_roles("RH")
def api_rh_approve_all_pending(user: dict):
    payload = request.get_json(silent=True) or {}
    rx_date = validate_date_str(payload.get("rx_date"), default_today=False)
    all_dates = bool(payload.get("all_dates", False))
    now = db.now_iso()

    conn = db.get_db()
    try:
        if all_dates:
            cur = conn.execute("""
                UPDATE daily_submissions
                SET status = 'approved',
                    approved_by_sap = ?,
                    approved_by_name = ?,
                    approved_at = ?,
                    updated_at = ?
                WHERE status = 'submitted'
                  AND sap_area_code IN (SELECT sap_code FROM territories WHERE region_sap = ?)
            """, (user["emp_sap"], user["name"], now, now, user["region_sap"]))
        else:
            target_date = rx_date or db.today_str()
            cur = conn.execute("""
                UPDATE daily_submissions
                SET status = 'approved',
                    approved_by_sap = ?,
                    approved_by_name = ?,
                    approved_at = ?,
                    updated_at = ?
                WHERE status = 'submitted'
                  AND rx_date = ?
                  AND sap_area_code IN (SELECT sap_code FROM territories WHERE region_sap = ?)
            """, (user["emp_sap"], user["name"], now, now, target_date, user["region_sap"]))

        count = cur.rowcount
        db.log_audit(
            conn, user, "RH_APPROVE_ALL", "", rx_date or "ALL",
            f"Batch approved {count} pending MIO submissions"
        )
        conn.commit()
        return jsonify({"status": "ok", "approved_count": count})
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Unified Hierarchy Reporting Engine (RH, ZH, DH, ADMIN) - Read-Only
# ---------------------------------------------------------------------------
def _build_scope_where(user: dict, args) -> tuple[str, list, dict]:
    role = user["role"]
    clauses = []
    params = []

    applied = {
        "division_sap": "",
        "zone_sap": "",
        "region_sap": "",
        "territory_sap": "",
    }

    if role == "DH":
        clauses.append("t.division_sap = ?")
        params.append(user["division_sap"])
        applied["division_sap"] = user["division_sap"]
        if args.get("zone_sap"):
            clauses.append("t.zone_sap = ?")
            params.append(args.get("zone_sap"))
            applied["zone_sap"] = args.get("zone_sap")
        if args.get("region_sap"):
            clauses.append("t.region_sap = ?")
            params.append(args.get("region_sap"))
            applied["region_sap"] = args.get("region_sap")
        if args.get("territory_sap"):
            clauses.append("t.sap_code = ?")
            params.append(args.get("territory_sap"))
            applied["territory_sap"] = args.get("territory_sap")

    elif role == "ZH":
        clauses.append("t.zone_sap = ?")
        params.append(user["zone_sap"])
        applied["division_sap"] = user["division_sap"]
        applied["zone_sap"] = user["zone_sap"]
        if args.get("region_sap"):
            clauses.append("t.region_sap = ?")
            params.append(args.get("region_sap"))
            applied["region_sap"] = args.get("region_sap")
        if args.get("territory_sap"):
            clauses.append("t.sap_code = ?")
            params.append(args.get("territory_sap"))
            applied["territory_sap"] = args.get("territory_sap")

    elif role == "RH":
        clauses.append("t.region_sap = ?")
        params.append(user["region_sap"])
        applied["division_sap"] = user["division_sap"]
        applied["zone_sap"] = user["zone_sap"]
        applied["region_sap"] = user["region_sap"]
        if args.get("territory_sap"):
            clauses.append("t.sap_code = ?")
            params.append(args.get("territory_sap"))
            applied["territory_sap"] = args.get("territory_sap")

    elif role == "ADMIN":
        if args.get("division_sap"):
            clauses.append("t.division_sap = ?")
            params.append(args.get("division_sap"))
            applied["division_sap"] = args.get("division_sap")
        if args.get("zone_sap"):
            clauses.append("t.zone_sap = ?")
            params.append(args.get("zone_sap"))
            applied["zone_sap"] = args.get("zone_sap")
        if args.get("region_sap"):
            clauses.append("t.region_sap = ?")
            params.append(args.get("region_sap"))
            applied["region_sap"] = args.get("region_sap")
        if args.get("territory_sap"):
            clauses.append("t.sap_code = ?")
            params.append(args.get("territory_sap"))
            applied["territory_sap"] = args.get("territory_sap")

    where_sql = " AND ".join(clauses) if clauses else "1=1"
    return where_sql, params, applied


def _status_sql_expr(status_filter: str) -> str:
    if status_filter == "approved":
        return "s.status = 'approved'"
    return "s.status IN ('approved', 'submitted')"


@app.route("/api/reports/overview")
@require_roles("RH", "ZH", "DH", "ADMIN")
def api_reports_overview(user: dict):
    start_date, end_date = parse_date_range(request.args)
    status_filter = request.args.get("status_filter", "all").strip().lower()
    if status_filter not in ("all", "approved"):
        status_filter = "all"

    where_sql, scope_params, applied = _build_scope_where(user, request.args)
    status_expr = _status_sql_expr(status_filter)

    conn = db.get_db()
    try:
        # 1. KPI Summary
        kpi_row = conn.execute(f"""
            SELECT
                COUNT(DISTINCT t.sap_code) AS total_territories,
                COUNT(DISTINCT CASE WHEN {status_expr} THEN s.sap_area_code END) AS reporting_territories,
                COALESCE(SUM(CASE WHEN {status_expr} THEN s.total_rx ELSE 0 END), 0) AS total_rx,
                COALESCE(SUM(CASE WHEN s.status = 'approved' THEN s.total_rx ELSE 0 END), 0) AS approved_rx,
                COALESCE(SUM(CASE WHEN s.status = 'submitted' THEN s.total_rx ELSE 0 END), 0) AS pending_rx,
                COUNT(DISTINCT CASE WHEN {status_expr} THEN s.id END) AS total_submissions,
                COUNT(DISTINCT CASE WHEN s.status = 'approved' THEN s.id END) AS approved_submissions,
                COUNT(DISTINCT CASE WHEN s.status = 'submitted' THEN s.id END) AS pending_submissions
            FROM territories t
            LEFT JOIN daily_submissions s
              ON s.sap_area_code = t.sap_code AND s.rx_date BETWEEN ? AND ?
            WHERE {where_sql}
        """, [start_date, end_date] + scope_params).fetchone()

        # 2. Tier & Active Doctor Breakdown
        tier_rows = db.rows_to_dicts(conn.execute(f"""
            SELECT
                d.exium_tier AS tier,
                COUNT(DISTINCT e.doctor_id) AS active_doctors,
                COALESCE(SUM(e.rx_count), 0) AS total_rx,
                COALESCE(SUM(CASE WHEN s.status = 'approved' THEN e.rx_count ELSE 0 END), 0) AS approved_rx,
                COALESCE(SUM(CASE WHEN s.status = 'submitted' THEN e.rx_count ELSE 0 END), 0) AS pending_rx
            FROM rx_entries e
            JOIN daily_submissions s ON s.id = e.submission_id
            JOIN doctors d ON d.id = e.doctor_id
            JOIN territories t ON t.sap_code = e.sap_area_code
            WHERE {where_sql}
              AND e.rx_date BETWEEN ? AND ?
              AND {status_expr}
              AND e.rx_count > 0
            GROUP BY d.exium_tier
        """, scope_params + [start_date, end_date]).fetchall())

        active_doctors_row = conn.execute(f"""
            SELECT COUNT(DISTINCT e.doctor_id) AS cnt
            FROM rx_entries e
            JOIN daily_submissions s ON s.id = e.submission_id
            JOIN territories t ON t.sap_code = e.sap_area_code
            WHERE {where_sql}
              AND e.rx_date BETWEEN ? AND ?
              AND {status_expr}
              AND e.rx_count > 0
        """, scope_params + [start_date, end_date]).fetchone()

        # 3. Direct Subordinate Table (depends on role & selected drill filter)
        if applied["region_sap"] or user["role"] == "RH":
            sub_level = "territory"
        elif applied["zone_sap"] or user["role"] == "ZH":
            sub_level = "region"
        elif applied["division_sap"] or user["role"] == "DH":
            sub_level = "zone"
        else:
            sub_level = "division"

        def _fetch_grouped(level: str) -> list[dict]:
            if level == "division":
                group_cols = "d.sap_code AS sap_code, d.name AS name, d.head_name AS head_name, d.head_desig AS head_desig, d.phone AS phone"
                group_by = "d.sap_code, d.name, d.head_name, d.head_desig, d.phone"
                join_extra = "JOIN divisions d ON d.sap_code = t.division_sap"
            elif level == "zone":
                group_cols = "z.sap_code AS sap_code, z.name AS name, z.head_name AS head_name, z.head_desig AS head_desig, z.phone AS phone, d.name AS parent_name"
                group_by = "z.sap_code, z.name, z.head_name, z.head_desig, z.phone, d.name"
                join_extra = "JOIN zones z ON z.sap_code = t.zone_sap JOIN divisions d ON d.sap_code = t.division_sap"
            elif level == "region":
                group_cols = "r.sap_code AS sap_code, r.name AS name, r.head_name AS head_name, r.head_desig AS head_desig, r.phone AS phone, z.name AS parent_name"
                group_by = "r.sap_code, r.name, r.head_name, r.head_desig, r.phone, z.name"
                join_extra = "JOIN regions r ON r.sap_code = t.region_sap JOIN zones z ON z.sap_code = t.zone_sap"
            else:
                group_cols = "t.sap_code AS sap_code, t.name AS name, t.mio_name AS head_name, t.mio_desig AS head_desig, t.mio_phone AS phone, r.name AS parent_name, z.name AS zone_name"
                group_by = "t.sap_code, t.name, t.mio_name, t.mio_desig, t.mio_phone, r.name, z.name"
                join_extra = "JOIN regions r ON r.sap_code = t.region_sap JOIN zones z ON z.sap_code = t.zone_sap"

            return db.rows_to_dicts(conn.execute(f"""
                SELECT
                    {group_cols},
                    COUNT(DISTINCT t.sap_code) AS total_mios,
                    COUNT(DISTINCT CASE WHEN {status_expr} THEN s.sap_area_code END) AS reporting_mios,
                    COUNT(DISTINCT CASE WHEN {status_expr} THEN s.id END) AS submitted_days,
                    COALESCE(SUM(CASE WHEN {status_expr} THEN s.total_rx ELSE 0 END), 0) AS total_rx,
                    COALESCE(SUM(CASE WHEN s.status = 'approved' THEN s.total_rx ELSE 0 END), 0) AS approved_rx,
                    COALESCE(SUM(CASE WHEN s.status = 'submitted' THEN s.total_rx ELSE 0 END), 0) AS pending_rx,
                    COALESCE(SUM(CASE WHEN {status_expr} THEN s.doctor_count ELSE 0 END), 0) AS doctor_visits
                FROM territories t
                {join_extra}
                LEFT JOIN daily_submissions s
                  ON s.sap_area_code = t.sap_code AND s.rx_date BETWEEN ? AND ?
                WHERE {where_sql}
                GROUP BY {group_by}
                ORDER BY total_rx DESC, name ASC
            """, [start_date, end_date] + scope_params).fetchall())

        subordinate_rows = _fetch_grouped(sub_level)
        region_rows = _fetch_grouped("region") if user["role"] in ("ZH", "DH", "ADMIN") else []
        mio_rows = _fetch_grouped("territory")

        # 4. Daily Trend
        daily_trend = db.rows_to_dicts(conn.execute(f"""
            SELECT
                s.rx_date,
                COUNT(DISTINCT s.sap_area_code) AS reporting_mios,
                COALESCE(SUM(s.total_rx), 0) AS total_rx,
                COALESCE(SUM(CASE WHEN s.status = 'approved' THEN s.total_rx ELSE 0 END), 0) AS approved_rx,
                COALESCE(SUM(CASE WHEN s.status = 'submitted' THEN s.total_rx ELSE 0 END), 0) AS pending_rx
            FROM daily_submissions s
            JOIN territories t ON t.sap_code = s.sap_area_code
            WHERE {where_sql}
              AND s.rx_date BETWEEN ? AND ?
              AND {status_expr}
            GROUP BY s.rx_date
            ORDER BY s.rx_date ASC
        """, scope_params + [start_date, end_date]).fetchall())

        total_t = kpi_row["total_territories"] or 0
        rep_t = kpi_row["reporting_territories"] or 0
        tot_rx = kpi_row["total_rx"] or 0
        core_rx = sum(r["total_rx"] for r in tier_rows if r["tier"] == "Core")

        return jsonify({
            "start_date": start_date,
            "end_date": end_date,
            "status_filter": status_filter,
            "applied_scope": applied,
            "sub_level": sub_level,
            "kpis": {
                "total_territories": total_t,
                "reporting_territories": rep_t,
                "reporting_rate_pct": round((rep_t / total_t * 100), 1) if total_t else 0.0,
                "total_rx": tot_rx,
                "approved_rx": kpi_row["approved_rx"] or 0,
                "pending_rx": kpi_row["pending_rx"] or 0,
                "total_submissions": kpi_row["total_submissions"] or 0,
                "approved_submissions": kpi_row["approved_submissions"] or 0,
                "pending_submissions": kpi_row["pending_submissions"] or 0,
                "active_doctors": active_doctors_row["cnt"] if active_doctors_row else 0,
                "core_rx": core_rx,
                "core_rx_pct": round((core_rx / tot_rx * 100), 1) if tot_rx else 0.0,
            },
            "tier_breakdown": tier_rows,
            "subordinate_rows": subordinate_rows,
            "region_rows": region_rows,
            "mio_rows": mio_rows,
            "daily_trend": daily_trend,
        })
    finally:
        conn.close()


@app.route("/api/reports/doctors")
@require_roles("RH", "ZH", "DH", "ADMIN")
def api_reports_doctors(user: dict):
    start_date, end_date = parse_date_range(request.args)
    status_filter = request.args.get("status_filter", "all").strip().lower()
    tier = request.args.get("tier", "").strip()
    search = request.args.get("search", "").strip()
    try:
        limit = min(max(int(request.args.get("limit", 150)), 1), 1000)
        offset = max(int(request.args.get("offset", 0)), 0)
    except ValueError:
        limit, offset = 150, 0

    where_sql, scope_params, _ = _build_scope_where(user, request.args)
    status_expr = _status_sql_expr(status_filter)

    extra_clauses = []
    extra_params = []
    if tier in ("Core", "Support", "Prospect", "Non-Exium"):
        extra_clauses.append("d.exium_tier = ?")
        extra_params.append(tier)
    if search:
        like_q = f"%{search}%"
        extra_clauses.append(
            "(LOWER(d.doctor_name) LIKE LOWER(?) OR LOWER(d.specialty) LIKE LOWER(?) OR LOWER(d.chamber) LIKE LOWER(?) OR LOWER(d.dr_master_id) LIKE LOWER(?) OR LOWER(t.name) LIKE LOWER(?) OR LOWER(t.mio_name) LIKE LOWER(?))"
        )
        extra_params.extend([like_q, like_q, like_q, like_q, like_q, like_q])

    extra_sql = (" AND " + " AND ".join(extra_clauses)) if extra_clauses else ""

    conn = db.get_db()
    try:
        rows = db.rows_to_dicts(conn.execute(f"""
            SELECT
                d.id AS doctor_id, d.dr_master_id, d.dr_child_id, d.p4_id,
                d.doctor_name, d.degrees, d.specialty, d.chamber,
                d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped,
                t.sap_code AS territory_sap, t.name AS territory_name, t.mio_name,
                r.name AS region_name, z.name AS zone_name, dv.name AS division_name,
                SUM(e.rx_count) AS total_rx,
                SUM(CASE WHEN s.status = 'approved' THEN e.rx_count ELSE 0 END) AS approved_rx,
                SUM(CASE WHEN s.status = 'submitted' THEN e.rx_count ELSE 0 END) AS pending_rx,
                COUNT(DISTINCT e.rx_date) AS prescribing_days
            FROM rx_entries e
            JOIN daily_submissions s ON s.id = e.submission_id
            JOIN doctors d ON d.id = e.doctor_id
            JOIN territories t ON t.sap_code = e.sap_area_code
            JOIN regions r ON r.sap_code = t.region_sap
            JOIN zones z ON z.sap_code = t.zone_sap
            JOIN divisions dv ON dv.sap_code = t.division_sap
            WHERE {where_sql}
              AND e.rx_date BETWEEN ? AND ?
              AND {status_expr}
              AND e.rx_count > 0
              {extra_sql}
            GROUP BY d.id, d.dr_master_id, d.dr_child_id, d.p4_id,
                     d.doctor_name, d.degrees, d.specialty, d.chamber,
                     d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped,
                     t.sap_code, t.name, t.mio_name, r.name, z.name, dv.name
            ORDER BY total_rx DESC, d.doctor_name ASC
            LIMIT ? OFFSET ?
        """, scope_params + [start_date, end_date] + extra_params + [limit, offset]).fetchall())

        return jsonify({"doctors": rows, "start_date": start_date, "end_date": end_date})
    finally:
        conn.close()


@app.route("/api/reports/territory-detail")
@require_roles("RH", "ZH", "DH", "ADMIN")
def api_reports_territory_detail(user: dict):
    sap_area_code = request.args.get("sap_area_code", "").strip()
    start_date, end_date = parse_date_range(request.args)
    if not sap_area_code:
        return jsonify({"error": "sap_area_code is required"}), 400

    where_sql, scope_params, _ = _build_scope_where(user, {})
    conn = db.get_db()
    try:
        terr = conn.execute(f"""
            SELECT t.*, r.name AS region_name, r.head_name AS rh_name,
                   z.name AS zone_name, d.name AS division_name
            FROM territories t
            JOIN regions r ON r.sap_code = t.region_sap
            JOIN zones z ON z.sap_code = t.zone_sap
            JOIN divisions d ON d.sap_code = t.division_sap
            WHERE t.sap_code = ? AND ({where_sql})
        """, [sap_area_code] + scope_params).fetchone()
        if not terr:
            return jsonify({"error": "Territory not accessible in your scope"}), 403

        subs = db.rows_to_dicts(conn.execute("""
            SELECT * FROM daily_submissions
            WHERE sap_area_code = ? AND rx_date BETWEEN ? AND ?
            ORDER BY rx_date DESC
        """, (sap_area_code, start_date, end_date)).fetchall())

        docs = db.rows_to_dicts(conn.execute("""
            SELECT
                d.id AS doctor_id, d.dr_master_id, d.doctor_name, d.degrees, d.specialty,
                d.chamber, d.emp_cat, d.exm_cat, d.exium_tier,
                SUM(e.rx_count) AS total_rx,
                SUM(CASE WHEN s.status = 'approved' THEN e.rx_count ELSE 0 END) AS approved_rx,
                SUM(CASE WHEN s.status = 'submitted' THEN e.rx_count ELSE 0 END) AS pending_rx,
                COUNT(DISTINCT e.rx_date) AS active_days
            FROM rx_entries e
            JOIN daily_submissions s ON s.id = e.submission_id
            JOIN doctors d ON d.id = e.doctor_id
            WHERE e.sap_area_code = ? AND e.rx_date BETWEEN ? AND ? AND e.rx_count > 0
            GROUP BY d.id, d.dr_master_id, d.doctor_name, d.degrees, d.specialty,
                     d.chamber, d.emp_cat, d.exm_cat, d.exium_tier
            ORDER BY total_rx DESC, d.doctor_name ASC
        """, (sap_area_code, start_date, end_date)).fetchall())

        return jsonify({
            "territory": dict(terr),
            "submissions": subs,
            "doctors": docs,
        })
    finally:
        conn.close()


@app.route("/api/reports/export-excel")
@require_roles("RH", "ZH", "DH", "ADMIN")
def api_export_excel(user: dict):
    start_date, end_date = parse_date_range(request.args)
    status_filter = request.args.get("status_filter", "all").strip().lower()
    where_sql, scope_params, _ = _build_scope_where(user, request.args)
    status_expr = _status_sql_expr(status_filter)

    conn = db.get_db()
    try:
        mio_rows = conn.execute(f"""
            SELECT
                dv.name AS division_name, z.name AS zone_name, r.name AS region_name,
                r.head_name AS rh_name, t.sap_code AS territory_sap, t.name AS territory_name,
                t.mio_sap, t.mio_name, t.mio_desig,
                COUNT(DISTINCT CASE WHEN {status_expr} THEN s.id END) AS submitted_days,
                COALESCE(SUM(CASE WHEN s.status = 'approved' THEN s.total_rx ELSE 0 END), 0) AS approved_rx,
                COALESCE(SUM(CASE WHEN s.status = 'submitted' THEN s.total_rx ELSE 0 END), 0) AS pending_rx,
                COALESCE(SUM(CASE WHEN {status_expr} THEN s.total_rx ELSE 0 END), 0) AS total_rx
            FROM territories t
            JOIN regions r ON r.sap_code = t.region_sap
            JOIN zones z ON z.sap_code = t.zone_sap
            JOIN divisions dv ON dv.sap_code = t.division_sap
            LEFT JOIN daily_submissions s
              ON s.sap_area_code = t.sap_code AND s.rx_date BETWEEN ? AND ?
            WHERE {where_sql}
            GROUP BY dv.name, z.name, r.name, r.head_name, t.sap_code, t.name,
                     t.mio_sap, t.mio_name, t.mio_desig
            ORDER BY dv.name, z.name, r.name, total_rx DESC, t.name
        """, [start_date, end_date] + scope_params).fetchall()

        doc_rows = conn.execute(f"""
            SELECT
                dv.name AS division_name, z.name AS zone_name, r.name AS region_name,
                t.name AS territory_name, t.mio_name,
                d.dr_master_id, d.dr_child_id, d.doctor_name, d.degrees, d.specialty, d.chamber,
                d.emp_cat, d.exm_cat, d.exium_tier,
                SUM(CASE WHEN s.status = 'approved' THEN e.rx_count ELSE 0 END) AS approved_rx,
                SUM(CASE WHEN s.status = 'submitted' THEN e.rx_count ELSE 0 END) AS pending_rx,
                SUM(e.rx_count) AS total_rx,
                COUNT(DISTINCT e.rx_date) AS active_days
            FROM rx_entries e
            JOIN daily_submissions s ON s.id = e.submission_id
            JOIN doctors d ON d.id = e.doctor_id
            JOIN territories t ON t.sap_code = e.sap_area_code
            JOIN regions r ON r.sap_code = t.region_sap
            JOIN zones z ON z.sap_code = t.zone_sap
            JOIN divisions dv ON dv.sap_code = t.division_sap
            WHERE {where_sql}
              AND e.rx_date BETWEEN ? AND ?
              AND {status_expr}
              AND e.rx_count > 0
            GROUP BY dv.name, z.name, r.name, t.name, t.mio_name,
                     d.id, d.dr_master_id, d.dr_child_id, d.doctor_name, d.degrees,
                     d.specialty, d.chamber, d.emp_cat, d.exm_cat, d.exium_tier
            ORDER BY total_rx DESC, d.doctor_name ASC
        """, scope_params + [start_date, end_date]).fetchall()

        wb = openpyxl.Workbook()
        hdr_fill = PatternFill("solid", fgColor="0F172A")
        hdr_font = Font(bold=True, color="FFFFFF", size=10)

        ws1 = wb.active
        ws1.title = "MIO Wise Summary"
        headers1 = [
            "Division", "Zone", "Region", "Regional Head",
            "Territory SAP", "Territory", "MIO SAP", "MIO Name", "Designation",
            "Reported Days", "Approved Exium Rx", "Pending Exium Rx", "Total Exium Rx",
        ]
        ws1.append(headers1)
        for c in range(1, len(headers1) + 1):
            cell = ws1.cell(1, c)
            cell.fill = hdr_fill
            cell.font = hdr_font
            cell.alignment = Alignment(horizontal="center", vertical="center")
        for r in mio_rows:
            ws1.append(list(r))

        ws2 = wb.create_sheet("Doctor Wise Exium Rx")
        headers2 = [
            "Division", "Zone", "Region", "Territory", "MIO Name",
            "Dr Master ID", "Dr Child ID", "Doctor Name", "Degrees", "Specialty", "Chamber",
            "EMP Category", "EXM Category", "Exium Tier",
            "Approved Rx", "Pending Rx", "Total Exium Rx", "Active Days",
        ]
        ws2.append(headers2)
        for c in range(1, len(headers2) + 1):
            cell = ws2.cell(1, c)
            cell.fill = hdr_fill
            cell.font = hdr_font
            cell.alignment = Alignment(horizontal="center", vertical="center")
        for r in doc_rows:
            ws2.append(list(r))

        for ws in (ws1, ws2):
            ws.freeze_panes = "A2"
            for col in ws.columns:
                max_len = max((len(str(c.value or "")) for c in col[:200]), default=10)
                ws.column_dimensions[col[0].column_letter].width = min(max(max_len + 3, 12), 40)

        buf = io.BytesIO()
        wb.save(buf)
        buf.seek(0)
        filename = f"Exium_Rx_Report_{start_date}_to_{end_date}.xlsx"
        return send_file(
            buf,
            as_attachment=True,
            download_name=filename,
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
    finally:
        conn.close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8090))
    print(f"Starting Exium Rx Generation Portal on http://0.0.0.0:{port}")
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
