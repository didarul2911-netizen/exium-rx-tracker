"""Build static GitHub Pages PWA bundle (docs/) and PostgreSQL/SQLite seed archive."""
import gzip
import hashlib
import json
import os
import shutil
import sqlite3

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE_DIR, "data", "rx_app.db")
SEED_PATH = os.path.join(BASE_DIR, "data", "seed_master.json.gz")
DOCS_DIR = os.path.join(BASE_DIR, "docs")


def sha256_pin(role: str, target_sap: str, pin: str) -> str:
    raw = f"EXIUM_RX:{role}:{target_sap}:{pin}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def mask_hint(phone: str) -> str:
    if not phone or len(phone) < 4:
        return "Default PIN: 1234"
    return f"Mobile: ****{phone[-4:]}"


def export_seed_gz(conn: sqlite3.Connection):
    seed = {
        "divisions": [list(r) for r in conn.execute("SELECT * FROM divisions")],
        "zones": [list(r) for r in conn.execute("SELECT * FROM zones")],
        "regions": [list(r) for r in conn.execute("SELECT * FROM regions")],
        "territories": [list(r) for r in conn.execute("SELECT * FROM territories")],
        "doctors": [
            list(r)
            for r in conn.execute("""
                SELECT sap_area_code, dr_sl, dr_master_id, dr_child_id, p4_id,
                       doctor_name, gender, degrees, specialty, chamber,
                       cell_phone, dr_class, rx_qty, emp_cat, exm_cat,
                       exium_tier, is_exium_mapped
                FROM doctors
                ORDER BY id
            """)
        ],
    }
    with gzip.open(SEED_PATH, "wt", encoding="utf-8") as f:
        json.dump(seed, f, separators=(",", ":"))
    mb = os.path.getsize(SEED_PATH) / (1024 * 1024)
    print(f"Exported {SEED_PATH} ({mb:.2f} MB)")


def build_docs(conn: sqlite3.Connection):
    if os.path.exists(DOCS_DIR):
        shutil.rmtree(DOCS_DIR)
    os.makedirs(os.path.join(DOCS_DIR, "data", "reg"), exist_ok=True)
    os.makedirs(os.path.join(DOCS_DIR, "static"), exist_ok=True)

    # .nojekyll
    with open(os.path.join(DOCS_DIR, ".nojekyll"), "w", encoding="utf-8") as f:
        f.write("")

    # Static assets
    shutil.copytree(
        os.path.join(BASE_DIR, "static"),
        os.path.join(DOCS_DIR, "static"),
        dirs_exist_ok=True,
    )
    shutil.copy2(
        os.path.join(BASE_DIR, "static", "manifest.webmanifest"),
        os.path.join(DOCS_DIR, "manifest.webmanifest"),
    )
    shutil.copy2(
        os.path.join(BASE_DIR, "static", "js", "sw.js"),
        os.path.join(DOCS_DIR, "sw.js"),
    )

    # docs/index.html with STATIC_MODE enabled
    default_cloud_url = os.environ.get(
        "EXIUM_DEFAULT_CLOUD_URL",
        "https://script.google.com/macros/s/AKfycbzp0W_mjC3vUnzSzaa-ii-LPdibgmrvuzGVp2Mai8OdcQANIy59sGddbV4ZRpkOmZWH/exec",
    ).strip()
    with open(os.path.join(BASE_DIR, "templates", "index.html"), "r", encoding="utf-8") as f:
        html_src = f.read()
    html_out = html_src.replace(
        'window.EXIUM_STATIC_MODE = false; window.EXIUM_DEFAULT_CLOUD_URL = "";',
        f'window.EXIUM_STATIC_MODE = true; window.EXIUM_DEFAULT_CLOUD_URL = {json.dumps(default_cloud_url)};',
    )
    with open(os.path.join(DOCS_DIR, "index.html"), "w", encoding="utf-8") as f:
        f.write(html_out)

    # Hierarchy JSON (salted SHA-256 PIN hashes, NO raw PINs or phones)
    conn.row_factory = sqlite3.Row
    admin_pw = os.environ.get("RX_ADMIN_PASSWORD", "Exium MUPS")
    hierarchy = {
        "admin_hash": sha256_pin("ADMIN", "NATIONAL", admin_pw),
        "divisions": [
            {
                "sap_code": r["sap_code"],
                "code": r["code"],
                "name": r["name"],
                "head_name": r["head_name"],
                "head_desig": r["head_desig"],
                "head_sap": r["head_sap"],
                "phone_hint": mask_hint(r["phone"]),
                "pin_hash": sha256_pin("DH", r["sap_code"], r["pin_last4"]),
            }
            for r in conn.execute("SELECT * FROM divisions ORDER BY name")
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
                "phone_hint": mask_hint(r["phone"]),
                "pin_hash": sha256_pin("ZH", r["sap_code"], r["pin_last4"]),
            }
            for r in conn.execute("SELECT * FROM zones ORDER BY name")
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
                "phone_hint": mask_hint(r["phone"]),
                "pin_hash": sha256_pin("RH", r["sap_code"], r["pin_last4"]),
            }
            for r in conn.execute("SELECT * FROM regions ORDER BY name")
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
                "phone_hint": mask_hint(r["mio_phone"]),
                "pin_hash": sha256_pin("MIO", r["sap_code"], r["pin_last4"]),
            }
            for r in conn.execute("SELECT * FROM territories ORDER BY name")
        ],
    }
    with open(os.path.join(DOCS_DIR, "data", "hierarchy.json"), "w", encoding="utf-8") as f:
        json.dump(hierarchy, f, separators=(",", ":"))

    # Shard doctors by region (252 lightweight JSON files)
    reg_docs: dict[str, dict[str, list]] = {}
    rows = conn.execute("""
        SELECT
            t.region_sap, d.sap_area_code, d.id, d.dr_sl, d.dr_master_id, d.dr_child_id, d.p4_id,
            d.doctor_name, d.degrees, d.specialty, d.chamber,
            d.emp_cat, d.exm_cat, d.exium_tier, d.is_exium_mapped
        FROM doctors d
        JOIN territories t ON t.sap_code = d.sap_area_code
        ORDER BY d.sap_area_code, d.is_exium_mapped DESC, d.dr_sl, d.doctor_name
    """)
    for r in rows:
        reg_map = reg_docs.setdefault(r["region_sap"], {})
        terr_list = reg_map.setdefault(r["sap_area_code"], [])
        terr_list.append({
            "id": r["id"],
            "dr_sl": r["dr_sl"],
            "dr_master_id": r["dr_master_id"],
            "dr_child_id": r["dr_child_id"],
            "p4_id": r["p4_id"],
            "doctor_name": r["doctor_name"],
            "degrees": r["degrees"],
            "specialty": r["specialty"],
            "chamber": r["chamber"],
            "emp_cat": r["emp_cat"],
            "exm_cat": r["exm_cat"],
            "exium_tier": r["exium_tier"],
            "is_exium_mapped": r["is_exium_mapped"],
        })

    for reg_sap, data in reg_docs.items():
        with open(os.path.join(DOCS_DIR, "data", "reg", f"{reg_sap}.json"), "w", encoding="utf-8") as f:
            json.dump(data, f, separators=(",", ":"))

    print(f"Built docs/ GitHub Pages bundle with {len(reg_docs)} region doctor shards.")


def main():
    conn = sqlite3.connect(DB_PATH)
    try:
        export_seed_gz(conn)
        build_docs(conn)
    finally:
        conn.close()


if __name__ == "__main__":
    main()
