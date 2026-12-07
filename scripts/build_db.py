"""Build the SQLite database (data/rx_app.db) and PWA icons from FF List & Market Mapping."""
import os
import re
import sqlite3
import sys
import time
import openpyxl
from PIL import Image

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF_LIST_PATH = os.path.join(BASE_DIR, "data", "Updated FF List.xlsx")
MM_PATH = os.path.join(BASE_DIR, "Market Mapping", "Market Mapping.xlsx")
DB_PATH = os.path.join(BASE_DIR, "data", "rx_app.db")
LOGO_PATH = os.path.join(BASE_DIR, "static", "img", "exium-logo.png")


def clean_str(val) -> str:
    if val is None:
        return ""
    s = str(val).strip()
    if s.upper() == "NULL":
        return ""
    if s.endswith(".0") and s[:-2].isdigit():
        s = s[:-2]
    return s


def clean_phone(val) -> tuple[str, str]:
    s = clean_str(val).lstrip("'")
    digits = re.sub(r"\D", "", s)
    if len(digits) >= 4:
        return digits, digits[-4:]
    return digits, "1234"


def compute_exium_tier(emp_cat: str, exm_cat: str) -> tuple[str, int]:
    cats = [c.upper() for c in (emp_cat, exm_cat) if c]
    if not cats:
        return "Non-Exium", 0
    # Priority: 1 = Core (A1, B1, C1), 2 = Support (A2, B2, C2), 3 = Prospect (A3, B3, C3)
    for c in cats:
        if c.endswith("1"):
            return "Core", 1
    for c in cats:
        if c.endswith("2"):
            return "Support", 1
    for c in cats:
        if c.endswith("3"):
            return "Prospect", 1
    return "Support", 1


def generate_pwa_icons():
    if not os.path.exists(LOGO_PATH):
        print("Warning: exium-logo.png not found, skipping icon generation.")
        return
    logo = Image.open(LOGO_PATH).convert("RGBA")
    for size in (192, 512):
        canvas = Image.new("RGBA", (size, size), (255, 255, 255, 255))
        pad = int(size * 0.14)
        max_w = size - 2 * pad
        max_h = size - 2 * pad
        img = logo.copy()
        img.thumbnail((max_w, max_h), Image.Resampling.LANCZOS)
        offset = ((size - img.width) // 2, (size - img.height) // 2)
        canvas.paste(img, offset, img)
        out_path = os.path.join(BASE_DIR, "static", "img", f"icon-{size}.png")
        canvas.convert("RGB").save(out_path, format="PNG", optimize=True)
    print("Generated PWA icons (192x192, 512x512).", flush=True)


def create_schema(conn: sqlite3.Connection):
    cur = conn.cursor()
    cur.executescript("""
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE IF NOT EXISTS divisions (
            sap_code TEXT PRIMARY KEY,
            code TEXT,
            name TEXT NOT NULL,
            raw_name TEXT NOT NULL,
            head_code TEXT,
            head_sap TEXT,
            head_name TEXT,
            head_desig TEXT,
            phone TEXT,
            pin_last4 TEXT NOT NULL,
            email TEXT
        );

        CREATE TABLE IF NOT EXISTS zones (
            sap_code TEXT PRIMARY KEY,
            code TEXT,
            name TEXT NOT NULL,
            division_sap TEXT NOT NULL,
            head_code TEXT,
            head_sap TEXT,
            head_name TEXT,
            head_desig TEXT,
            phone TEXT,
            pin_last4 TEXT NOT NULL,
            email TEXT
        );

        CREATE TABLE IF NOT EXISTS regions (
            sap_code TEXT PRIMARY KEY,
            code TEXT,
            name TEXT NOT NULL,
            zone_sap TEXT NOT NULL,
            division_sap TEXT NOT NULL,
            head_code TEXT,
            head_sap TEXT,
            head_name TEXT,
            head_desig TEXT,
            phone TEXT,
            pin_last4 TEXT NOT NULL,
            email TEXT
        );

        CREATE TABLE IF NOT EXISTS territories (
            sap_code TEXT PRIMARY KEY,
            code TEXT,
            name TEXT NOT NULL,
            area_group TEXT DEFAULT 'A',
            region_sap TEXT NOT NULL,
            zone_sap TEXT NOT NULL,
            division_sap TEXT NOT NULL,
            mio_code TEXT,
            mio_sap TEXT,
            mio_name TEXT,
            mio_desig TEXT,
            mio_phone TEXT,
            pin_last4 TEXT NOT NULL,
            mio_email TEXT
        );

        CREATE TABLE IF NOT EXISTS doctors (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sap_area_code TEXT NOT NULL,
            dr_sl INTEGER DEFAULT 0,
            dr_master_id TEXT,
            dr_child_id TEXT NOT NULL,
            p4_id TEXT,
            doctor_name TEXT NOT NULL,
            gender TEXT,
            degrees TEXT,
            specialty TEXT,
            chamber TEXT,
            cell_phone TEXT,
            dr_class TEXT,
            rx_qty INTEGER DEFAULT 0,
            emp_cat TEXT DEFAULT '',
            exm_cat TEXT DEFAULT '',
            exium_tier TEXT NOT NULL,
            is_exium_mapped INTEGER NOT NULL DEFAULT 0,
            UNIQUE(sap_area_code, dr_child_id)
        );

        CREATE TABLE IF NOT EXISTS daily_submissions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sap_area_code TEXT NOT NULL,
            rx_date TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'submitted',
            total_rx INTEGER NOT NULL DEFAULT 0,
            doctor_count INTEGER NOT NULL DEFAULT 0,
            submitted_by_sap TEXT,
            submitted_at TEXT,
            approved_by_sap TEXT,
            approved_by_name TEXT,
            approved_at TEXT,
            edited_by_rh INTEGER NOT NULL DEFAULT 0,
            rh_note TEXT DEFAULT '',
            updated_at TEXT NOT NULL,
            UNIQUE(sap_area_code, rx_date)
        );

        CREATE TABLE IF NOT EXISTS rx_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            submission_id INTEGER NOT NULL,
            sap_area_code TEXT NOT NULL,
            rx_date TEXT NOT NULL,
            doctor_id INTEGER NOT NULL,
            dr_child_id TEXT NOT NULL,
            dr_master_id TEXT,
            rx_count INTEGER NOT NULL DEFAULT 0,
            mio_rx_count INTEGER NOT NULL DEFAULT 0,
            edited_by_rh INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            UNIQUE(sap_area_code, rx_date, doctor_id),
            FOREIGN KEY(submission_id) REFERENCES daily_submissions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            actor_role TEXT,
            actor_id TEXT,
            actor_name TEXT,
            action TEXT NOT NULL,
            sap_area_code TEXT,
            rx_date TEXT,
            details TEXT,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_zones_div ON zones(division_sap);
        CREATE INDEX IF NOT EXISTS idx_regions_zone ON regions(zone_sap);
        CREATE INDEX IF NOT EXISTS idx_regions_div ON regions(division_sap);
        CREATE INDEX IF NOT EXISTS idx_terr_reg ON territories(region_sap);
        CREATE INDEX IF NOT EXISTS idx_terr_zone ON territories(zone_sap);
        CREATE INDEX IF NOT EXISTS idx_terr_div ON territories(division_sap);
        CREATE INDEX IF NOT EXISTS idx_terr_miosap ON territories(mio_sap);
        CREATE INDEX IF NOT EXISTS idx_doc_area_mapped ON doctors(sap_area_code, is_exium_mapped, exium_tier);
        CREATE INDEX IF NOT EXISTS idx_sub_date_status ON daily_submissions(rx_date, status);
        CREATE INDEX IF NOT EXISTS idx_sub_area_date ON daily_submissions(sap_area_code, rx_date);
        CREATE INDEX IF NOT EXISTS idx_rx_date_area ON rx_entries(rx_date, sap_area_code);
        CREATE INDEX IF NOT EXISTS idx_rx_sub ON rx_entries(submission_id);
        CREATE INDEX IF NOT EXISTS idx_rx_doc ON rx_entries(doctor_id);
    """)
    conn.commit()


def load_ff_list(conn: sqlite3.Connection):
    t0 = time.time()
    print(f"Loading FF List from {FF_LIST_PATH}...", flush=True)
    wb = openpyxl.load_workbook(FF_LIST_PATH, read_only=True, data_only=True)
    ws = wb["FF, 202611"] if "FF, 202611" in wb.sheetnames else wb.active

    divisions = {}
    zones = {}
    regions = {}
    territories = {}

    for r in ws.iter_rows(min_row=2, values_only=True):
        mio_code = clean_str(r[0])
        mio_sap = clean_str(r[1])
        mio_name = clean_str(r[2])
        mio_desig = clean_str(r[3]) or "MIO"
        mio_email = clean_str(r[4])
        mio_phone, mio_pin = clean_phone(r[5])
        area_group = clean_str(r[6]) or "A"
        area_name = clean_str(r[7])
        area_code = clean_str(r[8])
        sap_area_code = clean_str(r[9])

        rm_code = clean_str(r[10])
        rm_sap = clean_str(r[11])
        rm_name = clean_str(r[12])
        rm_desig = clean_str(r[13]) or "Regional Head"
        rm_email = clean_str(r[14])
        rm_phone, rm_pin = clean_phone(r[15])
        reg_name = clean_str(r[16])
        reg_code = clean_str(r[17])
        sap_reg_code = clean_str(r[18])

        zm_code = clean_str(r[19])
        zm_sap = clean_str(r[20])
        zm_name = clean_str(r[21])
        zm_desig = clean_str(r[22]) or "Zonal Head"
        zm_email = clean_str(r[23])
        zm_phone, zm_pin = clean_phone(r[24])
        zone_name = clean_str(r[25])
        zone_code = clean_str(r[26])
        sap_zone_code = clean_str(r[27])

        sm_code = clean_str(r[28])
        sm_sap = clean_str(r[29])
        sm_name = clean_str(r[30])
        sm_desig = clean_str(r[31]) or "Divisional Head"
        sm_email = clean_str(r[32])
        sm_phone, sm_pin = clean_phone(r[33])
        raw_div_name = clean_str(r[34])
        div_name = raw_div_name.replace(" (GEN-A)", "").strip()
        div_code = clean_str(r[35])
        sap_div_code = clean_str(r[36])

        if not sap_area_code:
            continue

        if sap_div_code and sap_div_code not in divisions:
            divisions[sap_div_code] = (
                sap_div_code, div_code, div_name, raw_div_name,
                sm_code, sm_sap, sm_name, sm_desig, sm_phone, sm_pin, sm_email
            )
        if sap_zone_code and sap_zone_code not in zones:
            zones[sap_zone_code] = (
                sap_zone_code, zone_code, zone_name, sap_div_code,
                zm_code, zm_sap, zm_name, zm_desig, zm_phone, zm_pin, zm_email
            )
        if sap_reg_code and sap_reg_code not in regions:
            regions[sap_reg_code] = (
                sap_reg_code, reg_code, reg_name, sap_zone_code, sap_div_code,
                rm_code, rm_sap, rm_name, rm_desig, rm_phone, rm_pin, rm_email
            )
        territories[sap_area_code] = (
            sap_area_code, area_code, area_name, area_group,
            sap_reg_code, sap_zone_code, sap_div_code,
            mio_code, mio_sap, mio_name, mio_desig, mio_phone, mio_pin, mio_email
        )

    wb.close()
    cur = conn.cursor()
    cur.executemany("INSERT OR REPLACE INTO divisions VALUES (?,?,?,?,?,?,?,?,?,?,?)", list(divisions.values()))
    cur.executemany("INSERT OR REPLACE INTO zones VALUES (?,?,?,?,?,?,?,?,?,?,?)", list(zones.values()))
    cur.executemany("INSERT OR REPLACE INTO regions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", list(regions.values()))
    cur.executemany("INSERT OR REPLACE INTO territories VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", list(territories.values()))
    conn.commit()
    print(
        f"FF List loaded in {time.time() - t0:.1f}s: "
        f"{len(divisions)} Divisions, {len(zones)} Zones, {len(regions)} Regions, {len(territories)} Territories.",
        flush=True
    )


_DOCTOR_UPSERT_SQL = """
    INSERT INTO doctors (
        sap_area_code, dr_sl, dr_master_id, dr_child_id, p4_id,
        doctor_name, gender, degrees, specialty, chamber,
        cell_phone, dr_class, rx_qty, emp_cat, exm_cat,
        exium_tier, is_exium_mapped
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(sap_area_code, dr_child_id) DO UPDATE SET
        dr_sl = excluded.dr_sl,
        dr_master_id = excluded.dr_master_id,
        p4_id = excluded.p4_id,
        doctor_name = excluded.doctor_name,
        gender = excluded.gender,
        degrees = excluded.degrees,
        specialty = excluded.specialty,
        chamber = excluded.chamber,
        cell_phone = excluded.cell_phone,
        dr_class = excluded.dr_class,
        rx_qty = excluded.rx_qty,
        emp_cat = excluded.emp_cat,
        exm_cat = excluded.exm_cat,
        exium_tier = excluded.exium_tier,
        is_exium_mapped = excluded.is_exium_mapped
"""


def load_doctors(conn: sqlite3.Connection):
    t0 = time.time()
    print(f"Loading Doctors from {MM_PATH} (Exium EMP & EXM categories only)...", flush=True)
    wb = openpyxl.load_workbook(MM_PATH, read_only=True, data_only=True)
    ws = wb["MM_Team-A"] if "MM_Team-A" in wb.sheetnames else wb.active

    header_map = {}
    batch = []
    inserted = 0
    exium_mapped_count = 0

    for idx, r in enumerate(ws.iter_rows(values_only=True), start=1):
        if idx < 3:
            continue
        if idx == 3:
            header_map = {clean_str(col): col_i for col_i, col in enumerate(r) if col is not None}
            continue

        area_code = clean_str(r[header_map["SAPAreaCode"]])
        dr_child_id = clean_str(r[header_map["DrChildID"]])
        dr_name = clean_str(r[header_map["DoctorName"]])
        if not area_code or not dr_child_id or not dr_name:
            continue

        dr_sl_raw = r[header_map["DrSL"]]
        try:
            dr_sl = int(dr_sl_raw) if dr_sl_raw is not None else 0
        except (ValueError, TypeError):
            dr_sl = 0

        dr_master_id = clean_str(r[header_map["DrMasterID"]])
        p4_id = clean_str(r[header_map["PPPPID"]])
        gender = clean_str(r[header_map["Gender"]])
        degrees = clean_str(r[header_map["Degrees"]])
        specialty = clean_str(r[header_map["Speciality"]])
        chamber = clean_str(r[header_map["Chamber"]])
        cell_phone = clean_str(r[header_map["CellPhone1"]]).lstrip("'")
        dr_class = clean_str(r[header_map["DrClass"]])

        rx_qty_raw = r[header_map["RxQty"]]
        try:
            rx_qty = int(rx_qty_raw) if rx_qty_raw is not None else 0
        except (ValueError, TypeError):
            rx_qty = 0

        emp_cat = clean_str(r[header_map["EMP"]]).upper()
        exm_cat = clean_str(r[header_map["EXM"]]).upper()
        exium_tier, is_exium_mapped = compute_exium_tier(emp_cat, exm_cat)
        if is_exium_mapped:
            exium_mapped_count += 1

        batch.append((
            area_code, dr_sl, dr_master_id, dr_child_id, p4_id,
            dr_name, gender, degrees, specialty, chamber,
            cell_phone, dr_class, rx_qty, emp_cat, exm_cat,
            exium_tier, is_exium_mapped
        ))

        if len(batch) >= 5000:
            conn.executemany(_DOCTOR_UPSERT_SQL, batch)
            inserted += len(batch)
            batch.clear()
            if inserted % 20000 == 0:
                print(f"  ... processed {inserted} doctors ({time.time() - t0:.1f}s)", flush=True)

    if batch:
        conn.executemany(_DOCTOR_UPSERT_SQL, batch)
        inserted += len(batch)

    conn.commit()
    wb.close()
    print(
        f"Doctors loaded in {time.time() - t0:.1f}s: "
        f"{inserted} total doctors ({exium_mapped_count} Exium EMP/EXM mapped).",
        flush=True
    )


def main():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    generate_pwa_icons()
    if "--fresh" in sys.argv and os.path.exists(DB_PATH):
        os.remove(DB_PATH)
    conn = sqlite3.connect(DB_PATH)
    try:
        create_schema(conn)
        load_ff_list(conn)
        load_doctors(conn)
    finally:
        conn.close()
    size_mb = os.path.getsize(DB_PATH) / (1024 * 1024)
    print(f"Database ready at {DB_PATH} ({size_mb:.2f} MB)", flush=True)


if __name__ == "__main__":
    main()
