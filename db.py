"""Database connection and repository helpers (SQLite + PostgreSQL DATABASE_URL)."""
import gzip
import json
import os
import sqlite3
from datetime import date, datetime

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("RX_DB_PATH", os.path.join(BASE_DIR, "data", "rx_app.db"))
SEED_PATH = os.path.join(BASE_DIR, "data", "seed_master.json.gz")


def _database_url() -> str:
    url = os.environ.get("DATABASE_URL", "").strip()
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]
    return url


class PgCursorWrapper:
    def __init__(self, cur):
        self._cur = cur
        self.lastrowid = None
        self.rowcount = 0

    def execute(self, sql: str, params=()):
        pg_sql = sql.replace("?", "%s")
        is_sub_insert = (
            pg_sql.lstrip().upper().startswith("INSERT INTO DAILY_SUBMISSIONS")
            and "RETURNING" not in pg_sql.upper()
        )
        if is_sub_insert:
            pg_sql = pg_sql.rstrip().rstrip(";") + " RETURNING id"
        self._cur.execute(pg_sql, params or ())
        self.rowcount = self._cur.rowcount
        if is_sub_insert:
            row = self._cur.fetchone()
            self.lastrowid = row["id"] if row else None
        return self

    def executemany(self, sql: str, seq_of_params):
        pg_sql = sql.replace("?", "%s")
        self._cur.executemany(pg_sql, seq_of_params)
        self.rowcount = self._cur.rowcount
        return self

    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()


class PgConnectionWrapper:
    def __init__(self, conn):
        self._conn = conn

    def cursor(self):
        return PgCursorWrapper(self._conn.cursor())

    def execute(self, sql: str, params=()):
        cur = self.cursor()
        return cur.execute(sql, params)

    def executemany(self, sql: str, seq_of_params):
        cur = self.cursor()
        return cur.executemany(sql, seq_of_params)

    def commit(self):
        self._conn.commit()

    def close(self):
        self._conn.close()


_SEED_CHECKED = False


def get_db():
    global _SEED_CHECKED
    db_url = _database_url()
    if db_url.startswith("postgresql://"):
        import psycopg
        from psycopg.rows import dict_row

        raw_conn = psycopg.connect(db_url, row_factory=dict_row)
        conn = PgConnectionWrapper(raw_conn)
        if not _SEED_CHECKED:
            _ensure_pg_schema_and_seed(conn)
            _SEED_CHECKED = True
        return conn

    conn = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    if not _SEED_CHECKED:
        _ensure_sqlite_seed_if_missing(conn)
        _SEED_CHECKED = True
    return conn


def _ensure_pg_schema_and_seed(conn: PgConnectionWrapper):
    ddl_statements = [
        """CREATE TABLE IF NOT EXISTS divisions (
            sap_code TEXT PRIMARY KEY, code TEXT, name TEXT NOT NULL, raw_name TEXT NOT NULL,
            head_code TEXT, head_sap TEXT, head_name TEXT, head_desig TEXT,
            phone TEXT, pin_last4 TEXT NOT NULL, email TEXT
        )""",
        """CREATE TABLE IF NOT EXISTS zones (
            sap_code TEXT PRIMARY KEY, code TEXT, name TEXT NOT NULL, division_sap TEXT NOT NULL,
            head_code TEXT, head_sap TEXT, head_name TEXT, head_desig TEXT,
            phone TEXT, pin_last4 TEXT NOT NULL, email TEXT
        )""",
        """CREATE TABLE IF NOT EXISTS regions (
            sap_code TEXT PRIMARY KEY, code TEXT, name TEXT NOT NULL,
            zone_sap TEXT NOT NULL, division_sap TEXT NOT NULL,
            head_code TEXT, head_sap TEXT, head_name TEXT, head_desig TEXT,
            phone TEXT, pin_last4 TEXT NOT NULL, email TEXT
        )""",
        """CREATE TABLE IF NOT EXISTS territories (
            sap_code TEXT PRIMARY KEY, code TEXT, name TEXT NOT NULL, area_group TEXT DEFAULT 'A',
            region_sap TEXT NOT NULL, zone_sap TEXT NOT NULL, division_sap TEXT NOT NULL,
            mio_code TEXT, mio_sap TEXT, mio_name TEXT, mio_desig TEXT,
            mio_phone TEXT, pin_last4 TEXT NOT NULL, mio_email TEXT
        )""",
        """CREATE TABLE IF NOT EXISTS doctors (
            id SERIAL PRIMARY KEY, sap_area_code TEXT NOT NULL, dr_sl INTEGER DEFAULT 0,
            dr_master_id TEXT, dr_child_id TEXT NOT NULL, p4_id TEXT,
            doctor_name TEXT NOT NULL, gender TEXT, degrees TEXT, specialty TEXT,
            chamber TEXT, cell_phone TEXT, dr_class TEXT, rx_qty INTEGER DEFAULT 0,
            emp_cat TEXT DEFAULT '', exm_cat TEXT DEFAULT '',
            exium_tier TEXT NOT NULL, is_exium_mapped INTEGER NOT NULL DEFAULT 0,
            UNIQUE(sap_area_code, dr_child_id)
        )""",
        """CREATE TABLE IF NOT EXISTS daily_submissions (
            id SERIAL PRIMARY KEY, sap_area_code TEXT NOT NULL, rx_date TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'submitted', total_rx INTEGER NOT NULL DEFAULT 0,
            doctor_count INTEGER NOT NULL DEFAULT 0, submitted_by_sap TEXT, submitted_at TEXT,
            approved_by_sap TEXT, approved_by_name TEXT, approved_at TEXT,
            edited_by_rh INTEGER NOT NULL DEFAULT 0, rh_note TEXT DEFAULT '',
            updated_at TEXT NOT NULL, UNIQUE(sap_area_code, rx_date)
        )""",
        """CREATE TABLE IF NOT EXISTS rx_entries (
            id SERIAL PRIMARY KEY,
            submission_id INTEGER NOT NULL REFERENCES daily_submissions(id) ON DELETE CASCADE,
            sap_area_code TEXT NOT NULL, rx_date TEXT NOT NULL,
            doctor_id INTEGER NOT NULL, dr_child_id TEXT NOT NULL, dr_master_id TEXT,
            rx_count INTEGER NOT NULL DEFAULT 0, mio_rx_count INTEGER NOT NULL DEFAULT 0,
            edited_by_rh INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
            UNIQUE(sap_area_code, rx_date, doctor_id)
        )""",
        """CREATE TABLE IF NOT EXISTS audit_logs (
            id SERIAL PRIMARY KEY, actor_role TEXT, actor_id TEXT, actor_name TEXT,
            action TEXT NOT NULL, sap_area_code TEXT, rx_date TEXT, details TEXT, created_at TEXT NOT NULL
        )""",
        "CREATE INDEX IF NOT EXISTS idx_terr_reg ON territories(region_sap)",
        "CREATE INDEX IF NOT EXISTS idx_terr_zone ON territories(zone_sap)",
        "CREATE INDEX IF NOT EXISTS idx_terr_div ON territories(division_sap)",
        "CREATE INDEX IF NOT EXISTS idx_doc_area_mapped ON doctors(sap_area_code, is_exium_mapped, exium_tier)",
        "CREATE INDEX IF NOT EXISTS idx_sub_date_status ON daily_submissions(rx_date, status)",
        "CREATE INDEX IF NOT EXISTS idx_rx_date_area ON rx_entries(rx_date, sap_area_code)",
        "CREATE INDEX IF NOT EXISTS idx_rx_sub ON rx_entries(submission_id)",
    ]
    for stmt in ddl_statements:
        conn.execute(stmt)
    conn.commit()

    cnt = conn.execute("SELECT COUNT(*) AS c FROM territories").fetchone()["c"]
    if cnt == 0 and os.path.exists(SEED_PATH):
        _seed_from_gz(conn, is_pg=True)


def _ensure_sqlite_seed_if_missing(conn: sqlite3.Connection):
    row = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='territories'"
    ).fetchone()
    if row:
        cnt = conn.execute("SELECT COUNT(*) FROM territories").fetchone()[0]
        if cnt > 0:
            return
    if os.path.exists(SEED_PATH):
        from scripts.build_db import create_schema
        create_schema(conn)
        _seed_from_gz(conn, is_pg=False)


def _seed_from_gz(conn, is_pg: bool):
    with gzip.open(SEED_PATH, "rt", encoding="utf-8") as f:
        seed = json.load(f)
    conflict = "ON CONFLICT DO NOTHING" if is_pg else ""
    ins_prefix = "INSERT INTO" if is_pg else "INSERT OR IGNORE INTO"
    conn.executemany(
        f"{ins_prefix} divisions VALUES (?,?,?,?,?,?,?,?,?,?,?) {conflict}",
        seed["divisions"],
    )
    conn.executemany(
        f"{ins_prefix} zones VALUES (?,?,?,?,?,?,?,?,?,?,?) {conflict}",
        seed["zones"],
    )
    conn.executemany(
        f"{ins_prefix} regions VALUES (?,?,?,?,?,?,?,?,?,?,?,?) {conflict}",
        seed["regions"],
    )
    conn.executemany(
        f"{ins_prefix} territories VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) {conflict}",
        seed["territories"],
    )
    docs = seed["doctors"]
    for i in range(0, len(docs), 5000):
        conn.executemany(
            f"""{ins_prefix} doctors (
                sap_area_code, dr_sl, dr_master_id, dr_child_id, p4_id,
                doctor_name, gender, degrees, specialty, chamber,
                cell_phone, dr_class, rx_qty, emp_cat, exm_cat,
                exium_tier, is_exium_mapped
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) {conflict}""",
            docs[i : i + 5000],
        )
    conn.commit()


def rows_to_dicts(rows) -> list[dict]:
    return [dict(r) for r in rows]


def now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def today_str() -> str:
    return date.today().strftime("%Y-%m-%d")


def mask_phone_hint(phone: str) -> str:
    if not phone or len(phone) < 4:
        return "Default PIN: 1234"
    return f"Mobile: ****{phone[-4:]}"


def get_hierarchy_directory(conn) -> dict:
    divs = conn.execute(
        "SELECT sap_code, code, name, head_name, head_desig, head_sap, phone FROM divisions ORDER BY name"
    ).fetchall()
    zones = conn.execute(
        "SELECT sap_code, code, name, division_sap, head_name, head_desig, head_sap, phone FROM zones ORDER BY name"
    ).fetchall()
    regions = conn.execute(
        "SELECT sap_code, code, name, zone_sap, division_sap, head_name, head_desig, head_sap, phone FROM regions ORDER BY name"
    ).fetchall()
    terrs = conn.execute(
        "SELECT sap_code, code, name, region_sap, zone_sap, division_sap, mio_code, mio_sap, mio_name, mio_desig, mio_phone FROM territories ORDER BY name"
    ).fetchall()

    return {
        "divisions": [
            {
                "sap_code": r["sap_code"],
                "code": r["code"],
                "name": r["name"],
                "head_name": r["head_name"],
                "head_desig": r["head_desig"],
                "head_sap": r["head_sap"],
                "phone_hint": mask_phone_hint(r["phone"]),
            }
            for r in divs
        ],
        "zones": [
            {
                "sap_code": r["sap_code"],
                "code": r["code"],
                "name": r["name"],
                "division_sap": r["division_sap"],
                "head_name": r["head_name"],
                "head_desig": r["head_desig"],
                "head_sap": r["head_sap"],
                "phone_hint": mask_phone_hint(r["phone"]),
            }
            for r in zones
        ],
        "regions": [
            {
                "sap_code": r["sap_code"],
                "code": r["code"],
                "name": r["name"],
                "zone_sap": r["zone_sap"],
                "division_sap": r["division_sap"],
                "head_name": r["head_name"],
                "head_desig": r["head_desig"],
                "head_sap": r["head_sap"],
                "phone_hint": mask_phone_hint(r["phone"]),
            }
            for r in regions
        ],
        "territories": [
            {
                "sap_code": r["sap_code"],
                "code": r["code"],
                "name": r["name"],
                "region_sap": r["region_sap"],
                "zone_sap": r["zone_sap"],
                "division_sap": r["division_sap"],
                "mio_code": r["mio_code"],
                "mio_sap": r["mio_sap"],
                "mio_name": r["mio_name"],
                "mio_desig": r["mio_desig"],
                "phone_hint": mask_phone_hint(r["mio_phone"]),
            }
            for r in terrs
        ],
    }


def lookup_user_by_sap(conn, sap_query: str, role_filter: str = "") -> list[dict]:
    q = (sap_query or "").strip()
    if not q or q == "0":
        return []
    matches = []

    if not role_filter or role_filter == "MIO":
        rows = conn.execute("""
            SELECT t.sap_code AS target_sap, t.name AS loc_name, t.mio_sap AS emp_sap,
                   t.mio_name AS emp_name, t.mio_desig AS emp_desig, t.mio_phone AS phone,
                   r.name AS region_name, z.name AS zone_name, d.name AS division_name
            FROM territories t
            JOIN regions r ON r.sap_code = t.region_sap
            JOIN zones z ON z.sap_code = t.zone_sap
            JOIN divisions d ON d.sap_code = t.division_sap
            WHERE t.mio_sap = ? OR t.mio_code = ? OR t.sap_code = ?
        """, (q, q, q)).fetchall()
        for row in rows:
            matches.append({
                "role": "MIO",
                "role_label": "Sr. / MIO",
                "target_sap": row["target_sap"],
                "loc_name": row["loc_name"],
                "emp_sap": row["emp_sap"],
                "emp_name": row["emp_name"],
                "emp_desig": row["emp_desig"],
                "hierarchy": f"{row['division_name']} > {row['zone_name']} > {row['region_name']} > {row['loc_name']}",
                "phone_hint": mask_phone_hint(row["phone"]),
            })

    if not role_filter or role_filter == "RH":
        rows = conn.execute("""
            SELECT r.sap_code AS target_sap, r.name AS loc_name, r.head_sap AS emp_sap,
                   r.head_name AS emp_name, r.head_desig AS emp_desig, r.phone AS phone,
                   z.name AS zone_name, d.name AS division_name
            FROM regions r
            JOIN zones z ON z.sap_code = r.zone_sap
            JOIN divisions d ON d.sap_code = r.division_sap
            WHERE r.head_sap = ? OR r.head_code = ? OR r.sap_code = ?
        """, (q, q, q)).fetchall()
        for row in rows:
            matches.append({
                "role": "RH",
                "role_label": "Regional Head",
                "target_sap": row["target_sap"],
                "loc_name": row["loc_name"],
                "emp_sap": row["emp_sap"],
                "emp_name": row["emp_name"],
                "emp_desig": row["emp_desig"],
                "hierarchy": f"{row['division_name']} > {row['zone_name']} > {row['loc_name']}",
                "phone_hint": mask_phone_hint(row["phone"]),
            })

    if not role_filter or role_filter == "ZH":
        rows = conn.execute("""
            SELECT z.sap_code AS target_sap, z.name AS loc_name, z.head_sap AS emp_sap,
                   z.head_name AS emp_name, z.head_desig AS emp_desig, z.phone AS phone,
                   d.name AS division_name
            FROM zones z
            JOIN divisions d ON d.sap_code = z.division_sap
            WHERE z.head_sap = ? OR z.head_code = ? OR z.sap_code = ?
        """, (q, q, q)).fetchall()
        for row in rows:
            matches.append({
                "role": "ZH",
                "role_label": "Zonal Head",
                "target_sap": row["target_sap"],
                "loc_name": row["loc_name"],
                "emp_sap": row["emp_sap"],
                "emp_name": row["emp_name"],
                "emp_desig": row["emp_desig"],
                "hierarchy": f"{row['division_name']} > {row['loc_name']}",
                "phone_hint": mask_phone_hint(row["phone"]),
            })

    if not role_filter or role_filter == "DH":
        rows = conn.execute("""
            SELECT d.sap_code AS target_sap, d.name AS loc_name, d.head_sap AS emp_sap,
                   d.head_name AS emp_name, d.head_desig AS emp_desig, d.phone AS phone
            FROM divisions d
            WHERE d.head_sap = ? OR d.head_code = ? OR d.sap_code = ?
        """, (q, q, q)).fetchall()
        for row in rows:
            matches.append({
                "role": "DH",
                "role_label": "Divisional Head",
                "target_sap": row["target_sap"],
                "loc_name": row["loc_name"],
                "emp_sap": row["emp_sap"],
                "emp_name": row["emp_name"],
                "emp_desig": row["emp_desig"],
                "hierarchy": f"{row['loc_name']} Division",
                "phone_hint": mask_phone_hint(row["phone"]),
            })

    return matches


def authenticate_user(conn, role: str, target_sap: str, pin: str) -> dict | None:
    role = (role or "").upper().strip()
    pin = (pin or "").strip()

    if role == "ADMIN":
        admin_pw = os.environ.get("RX_ADMIN_PASSWORD", "Exium MUPS")
        if pin == admin_pw:
            return {
                "role": "ADMIN",
                "role_label": "National Overview",
                "target_sap": "NATIONAL",
                "name": "National Admin",
                "desig": "Brand Management",
                "emp_sap": "ADMIN",
                "division_sap": "",
                "division_name": "All Divisions",
                "zone_sap": "",
                "zone_name": "All Zones",
                "region_sap": "",
                "region_name": "All Regions",
                "territory_sap": "",
                "territory_name": "All Territories",
                "phone": "",
            }
        return None

    if role == "MIO":
        r = conn.execute("""
            SELECT t.*, reg.name AS region_name, z.name AS zone_name, d.name AS division_name
            FROM territories t
            JOIN regions reg ON reg.sap_code = t.region_sap
            JOIN zones z ON z.sap_code = t.zone_sap
            JOIN divisions d ON d.sap_code = t.division_sap
            WHERE t.sap_code = ?
        """, (target_sap,)).fetchone()
        if not r or pin != r["pin_last4"]:
            return None
        return {
            "role": "MIO",
            "role_label": "Sr. / MIO",
            "target_sap": r["sap_code"],
            "name": r["mio_name"],
            "desig": r["mio_desig"],
            "emp_sap": r["mio_sap"] or r["mio_code"],
            "division_sap": r["division_sap"],
            "division_name": r["division_name"],
            "zone_sap": r["zone_sap"],
            "zone_name": r["zone_name"],
            "region_sap": r["region_sap"],
            "region_name": r["region_name"],
            "territory_sap": r["sap_code"],
            "territory_name": r["name"],
            "phone": r["mio_phone"],
        }

    if role == "RH":
        r = conn.execute("""
            SELECT reg.*, z.name AS zone_name, d.name AS division_name
            FROM regions reg
            JOIN zones z ON z.sap_code = reg.zone_sap
            JOIN divisions d ON d.sap_code = reg.division_sap
            WHERE reg.sap_code = ?
        """, (target_sap,)).fetchone()
        if not r or pin != r["pin_last4"]:
            return None
        return {
            "role": "RH",
            "role_label": "Regional Head",
            "target_sap": r["sap_code"],
            "name": r["head_name"],
            "desig": r["head_desig"],
            "emp_sap": r["head_sap"],
            "division_sap": r["division_sap"],
            "division_name": r["division_name"],
            "zone_sap": r["zone_sap"],
            "zone_name": r["zone_name"],
            "region_sap": r["sap_code"],
            "region_name": r["name"],
            "territory_sap": "",
            "territory_name": "",
            "phone": r["phone"],
        }

    if role == "ZH":
        r = conn.execute("""
            SELECT z.*, d.name AS division_name
            FROM zones z
            JOIN divisions d ON d.sap_code = z.division_sap
            WHERE z.sap_code = ?
        """, (target_sap,)).fetchone()
        if not r or pin != r["pin_last4"]:
            return None
        return {
            "role": "ZH",
            "role_label": "Zonal Head",
            "target_sap": r["sap_code"],
            "name": r["head_name"],
            "desig": r["head_desig"],
            "emp_sap": r["head_sap"],
            "division_sap": r["division_sap"],
            "division_name": r["division_name"],
            "zone_sap": r["sap_code"],
            "zone_name": r["name"],
            "region_sap": "",
            "region_name": "",
            "territory_sap": "",
            "territory_name": "",
            "phone": r["phone"],
        }

    if role == "DH":
        r = conn.execute("SELECT * FROM divisions WHERE sap_code = ?", (target_sap,)).fetchone()
        if not r or pin != r["pin_last4"]:
            return None
        return {
            "role": "DH",
            "role_label": "Divisional Head",
            "target_sap": r["sap_code"],
            "name": r["head_name"],
            "desig": r["head_desig"],
            "emp_sap": r["head_sap"],
            "division_sap": r["sap_code"],
            "division_name": r["name"],
            "zone_sap": "",
            "zone_name": "",
            "region_sap": "",
            "region_name": "",
            "territory_sap": "",
            "territory_name": "",
            "phone": r["phone"],
        }

    return None


def log_audit(conn, user: dict, action: str, sap_area_code: str = "", rx_date: str = "", details: str = ""):
    conn.execute("""
        INSERT INTO audit_logs (actor_role, actor_id, actor_name, action, sap_area_code, rx_date, details, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        user.get("role", ""),
        user.get("target_sap", ""),
        user.get("name", ""),
        action,
        sap_area_code,
        rx_date,
        details,
        now_iso(),
    ))
