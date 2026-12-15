#!/usr/bin/env python3
"""Builds what the installer (installer/) uploads into a visitor's account: the Ownsend Worker bundle, its static
assets with content hashes, the D1 migrations and the settings from wrangler.jsonc, under installer/public/install/bundle/.

  scripts/build-installer-bundle.py            # from the repository root

The output is a build product (gitignored). It builds from the working tree as it is, with the version wrangler.jsonc
carries: the release workflow runs it on the tagged commit, then deploys the installer."""
import hashlib, json, mimetypes, pathlib, re, shutil, subprocess, sys, tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "installer/public/install/bundle"

def jsonc(text: str):
    """JSON with // and /* */ comments and trailing commas; strings are left alone."""
    out, i, n, s = [], 0, len(text), None
    while i < n:
        c = text[i]
        if s:
            out.append(c)
            if c == "\\": out.append(text[i + 1]); i += 2; continue
            if c == s: s = None
        elif c == '"': s = c; out.append(c)
        elif text.startswith("//", i): i = text.find("\n", i); i = n if i < 0 else i; continue
        elif text.startswith("/*", i): i = text.index("*/", i) + 2; continue
        else: out.append(c)
        i += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))

cfg = jsonc((ROOT / "wrangler.jsonc").read_text())
with tempfile.TemporaryDirectory() as tmp:
    subprocess.run(["npx", "wrangler", "deploy", "--dry-run", "--outdir", tmp], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    built = sorted(p.name for p in pathlib.Path(tmp).iterdir() if not p.name.endswith(".map") and p.name != "README.md")
    if built != ["index.js"]:
        sys.exit(f"unexpected bundle output {built}: the installer uploads one module")
    code = (pathlib.Path(tmp) / "index.js").read_bytes()

if OUT.exists(): shutil.rmtree(OUT)
(OUT / "files").mkdir(parents=True)
(OUT / "worker.js").write_bytes(code)

assets_dir = ROOT / cfg["assets"]["directory"]
files = []
for p in sorted(assets_dir.rglob("*")):
    if not p.is_file() or p.name == ".DS_Store": continue
    rel = p.relative_to(assets_dir).as_posix()
    data = p.read_bytes()
    dest = OUT / "files" / rel; dest.parent.mkdir(parents=True, exist_ok=True); dest.write_bytes(data)
    files.append({"path": rel, "hash": hashlib.sha256(data).hexdigest()[:32], "size": len(data),
                  "type": mimetypes.guess_type(rel)[0] or "application/octet-stream"})

v = cfg["vars"]
manifest = {
    "version": v["COURIER_VERSION"],
    "compatibility_date": cfg["compatibility_date"],
    "compatibility_flags": cfg.get("compatibility_flags", []),
    # Install-specific values (Access, the public host) are not carried: a fresh install has neither.
    "vars": {k: v[k] for k in ("COURIER_VERSION", "D1_DATABASE_NAME")},
    "crons": cfg["triggers"]["crons"],
    "d1": {"binding": cfg["d1_databases"][0]["binding"], "name": cfg["d1_databases"][0]["database_name"]},
    "kv": {"binding": cfg["kv_namespaces"][0]["binding"], "title": "courier"},
    "r2": {"binding": cfg["r2_buckets"][0]["binding"], "bucket": cfg["r2_buckets"][0]["bucket_name"]},
    "queues": cfg["queues"],
    "assets": {"binding": cfg["assets"]["binding"], "run_worker_first": cfg["assets"].get("run_worker_first", False), "files": files},
    "migrations": [{"name": p.name, "sql": p.read_text()} for p in sorted((ROOT / cfg["d1_databases"][0]["migrations_dir"]).glob("*.sql"))],
}
(OUT / "manifest.json").write_text(json.dumps(manifest, indent=1))
print(f"Ownsend {manifest['version']}: worker.js {len(code)//1024} KiB, {len(files)} assets, {len(manifest['migrations'])} migrations → {OUT.relative_to(ROOT)}")
