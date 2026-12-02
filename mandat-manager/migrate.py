"""Transfer a complete Mandat Manager database and content-addressed originals."""
import argparse
import hashlib
import re
import shutil
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED


def inventory(database):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("Invalid Mandat Manager database")
        digests = {row[0] for row in db.execute("SELECT digest FROM assets")}
        if any(not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key) for key in digests):
            raise ValueError("Invalid asset digest")
        tables = [row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        counts = {table: db.execute('SELECT count(*) FROM "' + table.replace('"', '""') + '"').fetchone()[0] for table in tables}
        return digests, counts


def verify_document(file, digest):
    with file.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("Document checksum mismatch: " + digest)


def create_bundle(source, target):
    with tempfile.TemporaryDirectory() as work:
        snapshot = Path(work) / "mandat.sqlite3"
        with closing(sqlite3.connect((source / snapshot.name).resolve().as_uri() + "?mode=ro", uri=True)) as db:
            with closing(sqlite3.connect(snapshot)) as copy:
                db.backup(copy)
        digests, counts = inventory(snapshot)
        for digest in digests:
            verify_document(source / "documents" / digest, digest)
        with ZipFile(target, "x", ZIP_STORED) as archive:
            archive.write(snapshot, snapshot.name)
            for digest in sorted(digests):
                archive.write(source / "documents" / digest, "documents/" + digest)
        return counts


def restore_bundle(bundle, destination):
    if destination.exists():
        raise FileExistsError(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as work:
        root = Path(work) / "data"
        (root / "documents").mkdir(parents=True)
        with ZipFile(bundle) as archive:
            names = archive.namelist()
            if len(names) > 25000 or any(item.compress_type != ZIP_STORED for item in archive.infolist()):
                raise ValueError("Expected a stored migration archive")
            if sum(item.file_size for item in archive.infolist()) > bundle.stat().st_size:
                raise ValueError("Invalid archive sizes")
            if len(names) != len(set(names)) or "mandat.sqlite3" not in names:
                raise ValueError("Invalid migration archive")
            if any(name != "mandat.sqlite3" and not re.fullmatch(r"documents/[a-f0-9]{64}", name) for name in names):
                raise ValueError("Unexpected archive entry")
            with archive.open("mandat.sqlite3") as stream, (root / "mandat.sqlite3").open("xb") as output:
                shutil.copyfileobj(stream, output)
            digests, counts = inventory(root / "mandat.sqlite3")
            if set(names) != {"mandat.sqlite3", *("documents/" + key for key in digests)}:
                raise ValueError("Incomplete migration archive")
            for digest in digests:
                with archive.open("documents/" + digest) as stream, (root / "documents" / digest).open("xb") as output:
                    shutil.copyfileobj(stream, output)
                verify_document(root / "documents" / digest, digest)
        root.rename(destination)
    return counts


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("pack", "restore"))
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    print((create_bundle if args.operation == "pack" else restore_bundle)(args.source, args.target))
