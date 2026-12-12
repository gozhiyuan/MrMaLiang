"""Deterministic source preparation: immutable bundle, text extraction, catalogue, inventory. No model calls."""

from __future__ import annotations

import dataclasses
import hashlib
import io
import json
import re
import shutil
import subprocess
import tarfile
from dataclasses import dataclass, field
from pathlib import Path

from .locators import pdf_pages  # noqa: F401  (moved to locators; re-exported here)

TEXT_EXT = {".md", ".markdown", ".txt"}
MANIFEST = "manifest.json"


def content_manifest(root: Path) -> dict[str, str]:
    """Hash of every stored file except the bundle's own root manifest (nested manifest.json files count)."""
    out = {}
    for p in sorted(Path(root).rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file() and rel != MANIFEST:
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out
PDF_EXT = {".pdf"}
REQUIRED_META = ("dataset", "method", "configuration", "units")


class PreparationError(Exception):
    def __init__(self, problems: list[str]):
        super().__init__("source preparation failed:\n" + "\n".join(f"- {p}" for p in problems))
        self.problems = problems


@dataclass
class RepoSpec:
    path: str
    commit: str
    paths: list[str] = field(default_factory=lambda: ["."])


@dataclass
class SourceEntry:
    key: str
    kind: str
    title: str
    original_path: str
    sha256: str
    extraction: str
    pages: int | None = None
    lines: int | None = None
    identity: str = "declared"
    identity_source: str = "extraction"
    csl: dict = field(default_factory=dict)
    data_meta: dict | None = None
    problems: list[str] = field(default_factory=list)


@dataclass
class Bundle:
    dir: Path
    entries: list[SourceEntry]

    def entry(self, key: str) -> SourceEntry:
        for e in self.entries:
            if e.key == key:
                return e
        raise KeyError(key)

    def keys(self) -> set[str]:
        return {e.key for e in self.entries}

    def text_path(self, key: str) -> Path:
        return self.dir / "text" / f"{key}.txt"

    def page_count(self, key: str) -> int | None:
        return self.entry(key).pages

    def line_count(self, key: str) -> int | None:
        return self.entry(key).lines

    def page_text(self, key: str, page: int) -> str:
        return pdf_pages(self.text_path(key).read_text()).get(page, "")

    def repo_path(self, rel: str) -> Path | None:
        p = self.dir / "repo" / rel
        if not p.is_file() or not p.resolve().is_relative_to((self.dir / "repo").resolve()):
            return None
        return p

    def repo_lines(self, rel: str) -> int | None:
        p = self.repo_path(rel)
        return len(p.read_text(errors="replace").splitlines()) if p is not None else None

    def verified_text(self, path: Path) -> str:
        """Read and hash the same stored bytes that will be used as evidence."""
        rel = path.relative_to(self.dir).as_posix()
        try:
            manifest = json.loads((self.dir / MANIFEST).read_text())
            if not path.resolve().is_relative_to(self.dir.resolve()):
                raise ValueError("path escapes the bundle")
            data = path.read_bytes()
        except (OSError, ValueError) as exc:
            raise ValueError(f"cannot verify bundle file {rel}: {exc}") from exc
        if not isinstance(manifest, dict) or manifest.get(rel) != hashlib.sha256(data).hexdigest():
            raise ValueError(f"bundle file changed or is unrecorded: {rel}")
        with io.TextIOWrapper(io.BytesIO(data), errors="replace") as text:
            return text.read()

    def sha(self) -> str:
        """Identity of the bundle: the hash of its recorded content manifest (every stored file)."""
        m = self.dir / MANIFEST
        if m.exists():
            return hashlib.sha256(m.read_bytes()).hexdigest()
        return hashlib.sha256((self.dir / "inventory.json").read_bytes()).hexdigest()

    def verify(self) -> list[str]:
        """Problems if stored files (originals, extracted text, repo snapshot) differ from the manifest."""
        m = self.dir / MANIFEST
        if not m.exists():
            return [f"bundle {self.dir.name} has no content manifest; it cannot be verified"]
        recorded = json.loads(m.read_text())
        current = content_manifest(self.dir)
        problems = [f"bundle file changed: {p}" for p in sorted(set(recorded) | set(current))
                    if recorded.get(p) != current.get(p)]
        if any(p not in recorded and p.endswith("/" + MANIFEST) for p in current):
            problems.append("this bundle may predate integrity for nested manifest.json files and cannot be "
                            "verified; prepare the sources again")
        return problems


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _expand(paths: list[Path]) -> list[Path]:
    out: list[Path] = []
    for p in paths:
        p = Path(p)
        if p.is_dir():
            out += [f for f in p.rglob("*") if f.is_file() and f.suffix.lower() in TEXT_EXT | PDF_EXT]
        else:
            out.append(p)
    return sorted(set(out), key=str)


def _extract_pdf(path: Path) -> tuple[str, int, int]:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    chunks, empty = [], 0
    for i, page in enumerate(reader.pages, 1):
        try:
            t = page.extract_text() or ""
        except Exception:
            t = ""
        if not re.sub(r"\s", "", t):
            empty += 1
        chunks.append(f"<<page {i}>>\n{t.strip()}\n")
    return "".join(chunks), len(reader.pages), empty


def _title(text: str, fallback: str) -> str:
    for line in text.splitlines():
        m = re.match(r"#\s+(.+?)\s*(\{#[^}]*\})?\s*$", line)
        if m:
            return m.group(1)
    for line in text.splitlines():
        line = line.strip()
        if line and not line.startswith("<<page"):
            return line[:120]
    return fallback


def _document(path: Path, key: str, bdir: Path, relative_to: Path | None = None) -> SourceEntry:
    if not path.is_file():
        (bdir / "text" / f"{key}.txt").write_text("")
        return SourceEntry(key=key, kind="document", title=path.name, original_path=str(path), sha256="",
                           extraction="failed", problems=[f"{path}: not found"])
    ext = path.suffix.lower()
    dest = bdir / "files" / f"{key}{ext}"
    shutil.copy2(path, dest)
    original = path.resolve()
    e = SourceEntry(key=key, kind="document", title=path.stem, sha256=_sha(path), extraction="ok",
                    original_path=original.relative_to(relative_to).as_posix() if relative_to else str(original))
    text = ""
    if ext in TEXT_EXT:
        text = path.read_text(errors="replace")
        e.lines = len(text.splitlines())
        if not text.strip():
            e.extraction, e.problems = "failed", [f"{path.name}: empty file"]
    elif ext in PDF_EXT:
        e.kind = "pdf"
        try:
            text, e.pages, empty = _extract_pdf(path)
        except Exception as exc:
            e.extraction, e.problems = "failed", [f"{path.name}: unreadable PDF ({exc})"]
        else:
            if e.pages == 0 or empty == e.pages:
                e.extraction = "failed"
                e.problems = [f"{path.name}: no extractable text (scanned or image-only PDF?)"]
            elif empty:
                e.extraction = "partial"
                e.problems = [f"{path.name}: {empty} of {e.pages} pages have no extractable text"]
    else:
        e.extraction, e.problems = "failed", [f"{path.name}: unsupported file type {ext}"]
    (bdir / "text" / f"{key}.txt").write_text(text)
    e.title = _title(text, path.stem) if text.strip() else path.stem
    e.csl = {"title": e.title}
    return e


def _repo(spec: RepoSpec, bdir: Path) -> SourceEntry:
    root = Path(spec.path)
    git = lambda *a: subprocess.run(["git", "-C", str(root), *a], capture_output=True, check=True)
    try:
        commit = git("rev-parse", f"{spec.commit}^{{commit}}").stdout.decode().strip()
        data = git("archive", "--format=tar", commit, "--", *spec.paths).stdout
    except (subprocess.CalledProcessError, OSError) as e:
        detail = e.stderr.decode(errors="replace").strip() if isinstance(e, subprocess.CalledProcessError) else str(e)
        raise PreparationError([f"repository {root}@{spec.commit} paths {spec.paths}: {detail}"]) from None
    with tarfile.open(fileobj=io.BytesIO(data)) as tf:
        tf.extractall(bdir / "repo", filter="data")
    try:
        url = git("remote", "get-url", "origin").stdout.decode().strip()
    except subprocess.CalledProcessError:
        url = None
    csl = {"title": root.resolve().name, "commit": commit, "version": commit[:12]}
    if url:
        csl["URL"] = url
    return SourceEntry(key="repo", kind="repo", title=root.resolve().name, original_path=str(root.resolve()),
                       sha256=hashlib.sha256(data).hexdigest(), extraction="ok", identity="pinned",
                       identity_source="git", csl={**csl, "paths": spec.paths})


def _results(csv: Path, meta: Path, key: str, bdir: Path) -> SourceEntry:
    shutil.copy2(csv, bdir / "files" / f"{key}.csv")
    text = csv.read_text(errors="replace")
    (bdir / "text" / f"{key}.txt").write_text(text)
    m = json.loads(Path(meta).read_text())
    missing = [k for k in REQUIRED_META if not m.get(k)]
    return SourceEntry(key=key, kind="empirical", title=m.get("dataset") or csv.stem,
                       original_path=str(csv.resolve()), sha256=_sha(csv), extraction="ok",
                       lines=len(text.splitlines()), csl={"title": m.get("dataset") or csv.stem},
                       data_meta={**m, "complete": not missing, "missing": missing},
                       problems=[f"{csv.name}: results metadata missing {', '.join(missing)}"] if missing else [])


def parse_bibtex(text: str) -> dict[str, dict]:
    entries = {}
    for m in re.finditer(r"@(\w+)\s*\{\s*([^,\s]+)\s*,(.*?)\n\}", text, re.S):
        etype, key, body = m.groups()
        fields = {k.lower(): (v1 or v2).strip() for k, v1, v2 in
                  re.findall(r"(\w+)\s*=\s*(?:\{((?:[^{}]|\{[^{}]*\})*)\}|\"([^\"]*)\")", body)}
        csl: dict = {"type": etype.lower()}
        if "title" in fields:
            csl["title"] = fields["title"].replace("{", "").replace("}", "")
        if "author" in fields:
            authors = []
            for a in re.split(r"\s+and\s+", fields["author"]):
                fam, _, giv = a.partition(",")
                authors.append({"family": fam.strip(), "given": giv.strip()} if giv else {"literal": a.strip()})
            csl["author"] = authors
        if fields.get("year", "").isdigit():
            csl["issued"] = {"date-parts": [[int(fields["year"])]]}
        for src, dst in (("doi", "DOI"), ("url", "URL"), ("eprint", "arXiv"), ("journal", "container-title")):
            if src in fields:
                csl[dst] = fields[src]
        entries[key] = csl
    return entries


def prepare_bundle(paths: list[Path], out_dir: Path, repo: RepoSpec | None = None, bib: Path | None = None,
                   results: list[tuple[Path, Path]] = (), bib_map: dict[str, str] | None = None,
                   relative_to: Path | None = None) -> Bundle:
    """Freeze `paths` into `out_dir`. With `relative_to`, documents record `original_path` relative to that
    directory instead of as an absolute path, so the bundle bytes do not depend on where the sources live."""
    out_dir = Path(out_dir)
    relative_to = Path(relative_to).resolve() if relative_to is not None else None
    for sub in ("files", "text"):
        (out_dir / sub).mkdir(parents=True, exist_ok=True)
    entries = [_document(p, f"src{i:02d}", out_dir, relative_to) for i, p in enumerate(_expand(paths), 1)]
    if repo is not None:
        entries.append(_repo(repo, out_dir))
    entries += [_results(Path(c), Path(m), f"data{i:02d}", out_dir) for i, (c, m) in enumerate(results, 1)]
    if bib is not None:
        bibs = parse_bibtex(Path(bib).read_text(errors="replace"))
        stem_to_key = {Path(e.original_path).stem: e.key for e in entries}
        mapping = dict(bib_map or {})
        for bkey in bibs:
            if bkey not in mapping and bkey in stem_to_key:
                mapping[bkey] = stem_to_key[bkey]
        for bkey, skey in mapping.items():
            for e in entries:
                if e.key == skey and bkey in bibs:
                    e.csl = {**e.csl, **bibs[bkey]}
                    e.title = e.csl.get("title", e.title)
                    e.identity_source = "bibtex"  # supplied metadata is declared, never verified
    usable = [e for e in entries if e.extraction != "failed"]
    if not usable:
        problems = [p for e in entries for p in e.problems] or ["no sources were supplied"]
        raise PreparationError(problems)
    data = [dataclasses.asdict(e) for e in entries]
    (out_dir / "inventory.json").write_text(json.dumps(data, indent=1))
    (out_dir / "catalogue.json").write_text(json.dumps(
        [{k: d[k] for k in ("key", "kind", "title", "pages", "lines", "extraction", "sha256")} for d in data],
        indent=1))
    rows = ["| key | kind | title | pages/lines | extraction |", "|---|---|---|---|---|"]
    for e in entries:
        size = f"{e.pages} pages" if e.pages else (f"{e.lines} lines" if e.lines else "-")
        rows.append(f"| {e.key} | {e.kind} | {e.title} | {size} | {e.extraction} |")
    (out_dir / "catalogue.md").write_text("\n".join(rows) + "\n")
    (out_dir / MANIFEST).write_text(json.dumps(content_manifest(out_dir), indent=1, sort_keys=True))
    return Bundle(out_dir, entries)


def load_bundle(dir: Path) -> Bundle:
    dir = Path(dir)
    return Bundle(dir, [SourceEntry(**d) for d in json.loads((dir / "inventory.json").read_text())])
