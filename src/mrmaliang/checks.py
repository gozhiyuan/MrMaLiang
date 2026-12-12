"""Plain-code checks. Pure functions of files; results feed the delivery report and readiness."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path

from . import provenance, render, sanitize, tools
from .digests import directory_files, directory_sha256, file_sha256
from .items import inventory
from .safe_eval import EvalRejected, evaluate
from .sources import Bundle
from .locators import locator_problem
from .xref import AssetIndex, rewrite

NAMES = ["citations", "crossrefs", "content", "figures", "tables", "equations", "codebase"]
EQ_RE = re.compile(r"\$\$(.+?)\$\$\s*\{#eq:([^}\s]+)\}", re.S)
GREEK = {"alpha", "beta", "gamma", "delta", "epsilon", "varepsilon", "zeta", "eta", "theta", "vartheta", "iota",
         "kappa", "lambda", "mu", "nu", "xi", "pi", "rho", "sigma", "tau", "upsilon", "phi", "varphi", "chi", "psi",
         "omega", "Gamma", "Delta", "Theta", "Lambda", "Xi", "Pi", "Sigma", "Phi", "Psi", "Omega"}
CHECK_EXIT_CODES = {"pass": 0, "fail": 1, "blocked": 3}
INPUT_DIGEST_VERSION = 2  # Version 1 concatenated unframed paths and file bytes.


@dataclass
class CheckResult:
    name: str
    items: dict[str, dict] = field(default_factory=dict)  # blocked items also carry status="blocked"
    inputs_sha: str = ""

    def add(self, item_id: str, ok: bool | None, message: str = "", severity: str = "error") -> None:
        self.items[item_id] = {"pass": ok, "message": message, "severity": severity}

    def block(self, item_id: str, message: str) -> None:
        self.items[item_id] = {"pass": None, "status": "blocked", "message": message, "severity": "error"}

    def passed(self) -> bool:
        return self.status() == "pass"

    def status(self) -> str:
        if self.blockers():
            return "blocked"
        return "fail" if self.failures() else "pass"

    def exit_code(self) -> int:
        return CHECK_EXIT_CODES[self.status()]

    def failures(self) -> dict[str, dict]:
        return {k: v for k, v in self.items.items() if v["pass"] is False and v["severity"] == "error"}

    def blockers(self) -> dict[str, dict]:
        return {k: v for k, v in self.items.items() if v.get("status") == "blocked"}


def _sha(*parts) -> str:
    h = hashlib.sha256()
    for p in parts:
        if not isinstance(p, Path):
            value = str(p).encode()
            h.update(b"V" + len(value).to_bytes(8, "big") + value)
        elif p.is_dir():
            h.update(b"D" + bytes.fromhex(directory_sha256(directory_files(p))))
        elif p.exists():
            h.update(b"F" + bytes.fromhex(file_sha256(p)))
        else:
            h.update(b"M")
    return h.hexdigest()


def input_digests(out_dir: Path, bundle: Bundle) -> dict[str, str]:
    """Current check identities, independent of when any check report was written."""
    md = out_dir / "manuscript.md"
    assets = out_dir / "assets"
    bundle_sha = bundle.sha()
    citations = _sha(md, bundle_sha)
    return {"citations": citations, "codebase": citations,
            "figures": _sha(md, assets / "figures", bundle_sha),
            "tables": _sha(md, assets / "tables", bundle_sha),
            "crossrefs": _sha(md, assets), "content": _sha(md, assets / "figures"),
            "equations": _sha(md, assets / "symbols.json", assets / "checks")}


def equation_tex(md: str) -> dict[str, str]:
    return {m.group(2): m.group(1).strip() for m in EQ_RE.finditer(md)}


def equation_symbols(tex: str) -> set[str]:
    t = re.sub(r"\\(?:mathrm|text|operatorname|mathit|mathbf|mathcal)\{[^}]*\}", " ", tex)
    t = re.sub(r"[_^](\{[^}]*\}|\\?[A-Za-z0-9])", " ", t)
    syms = {"\\" + g for g in re.findall(r"\\([A-Za-z]+)", t) if g in GREEK}
    t = re.sub(r"\\[A-Za-z]+", " ", t)
    syms |= set(re.findall(r"[A-Za-z]", t))
    return syms


def asset_index(out_dir: Path | None, render_root: Path, suffix=lambda label: "", *,
                assets_dir: Path | None = None) -> AssetIndex:
    """Index of renderable assets. Only host-rendered outputs are referenced; anything that failed to
    load or render becomes an explicit unavailable placeholder (the original stays as evidence).
    Assets are read from `assets_dir` when given, otherwise from `out_dir/assets`."""
    from .assets import load_figure, load_table
    from .sanitize import escape_text

    idx = AssetIndex()
    assets_root = Path(assets_dir) if assets_dir is not None else out_dir / "assets"
    froot = assets_root / "figures"
    for d in sorted(p for p in froot.glob("*") if p.is_dir()) if froot.exists() else []:
        a = load_figure(d)
        rendered = render_root / f"fig-{d.name}"
        img = "figure.png" if (rendered / "figure.png").exists() else (
            "figure.svg" if (rendered / "figure.svg").exists() else None)
        entry = {"caption": escape_text(a.caption) + suffix(a.label)}
        if a.ok and img:
            entry["image"] = f"assets/figures/{d.name}/{img}"
        else:
            entry["unavailable"] = "; ".join(a.problems) or "figure could not be rendered"
        idx.figures[d.name] = entry
    troot = assets_root / "tables"
    for d in sorted(p for p in troot.glob("*") if p.is_dir()) if troot.exists() else []:
        a = load_table(d)
        r = render.render_table(d)
        entry = {"caption": escape_text(a.caption) + suffix(a.label)}
        if r["markdown"]:
            entry["markdown"] = r["markdown"]
        else:
            entry["unavailable"] = "; ".join(r["problems"])
        idx.tables[d.name] = entry
    return idx


def run_checks(out_dir: Path, bundle: Bundle, pandoc: "tools.Pandoc | str | None", dest: Path | None = None,
               attestations: dict | None = None, review_supported: set[str] = frozenset()) -> dict[str, CheckResult]:
    pandoc = tools.as_pandoc(pandoc)  # a blocked Pandoc blocks the content and equation checks
    out_dir = Path(out_dir)
    dest = Path(dest or out_dir.parent / "checks")
    render_root = dest / "render"
    render_root.mkdir(parents=True, exist_ok=True)
    md_path = out_dir / "manuscript.md"
    md = md_path.read_text(errors="replace")
    it = inventory(md, out_dir)
    fingerprints = input_digests(out_dir, bundle)
    res = {n: CheckResult(n, inputs_sha=fingerprints[n]) for n in NAMES}

    # citations
    c = res["citations"]
    cb = res["codebase"]
    repo_keys = {e.key for e in bundle.entries if e.kind == "repo"}
    cited = set()
    for cit in it.citations:
        cited.add(cit.key)
        msg = locator_problem(bundle, cit.key, cit.locator)
        result = cb if cit.key in repo_keys else c
        result.add(cit.id, msg is None, msg or f"@{cit.key} {cit.locator or ''}".strip())
    seen_ids: dict[str, str] = {}
    for e in bundle.entries:
        ident = e.csl.get("DOI") or e.sha256
        if ident in seen_ids:
            c.add(f"source:{e.key}", False, f"duplicate identity with {seen_ids[ident]}")
        seen_ids.setdefault(ident, e.key)
        if e.key not in cited and f"source:{e.key}" not in c.items:
            c.add(f"source:{e.key}", False, "unused source", severity="warning")
        if e.key in cited and e.kind != "repo":
            missing = [f for f in ("title", "author", "issued") if not e.csl.get(f)]
            if missing:
                c.add(f"meta:{e.key}", False, f"missing metadata: {', '.join(missing)}", severity="warning")
        if ":" in e.key:
            c.add(f"source:{e.key}", False, "source key collides with reserved label namespace")

    # figures (rendered first so the asset index can point at PNGs)
    f = res["figures"]
    fig_root = out_dir / "assets" / "figures"
    for fid in it.figures:
        d = fig_root / fid
        if not d.is_dir():
            f.add(f"fig:{fid}", False, "figure placeholder without assets/figures/" + fid)
            continue
        try:
            r = render.render_figure(d, render_root / f"fig-{fid}")
            st = provenance.data_status(d, bundle, review_supported=f"asset:fig:{fid}" in review_supported,
                                        attestations=attestations)
            if st["status"] == "conceptual":
                ok = r["ok"]
            else:
                ok = r["ok"] and not r["problems"] and provenance.is_audited(st["status"])
            f.add(f"fig:{fid}", ok, f"data_status={st['status']}; " + "; ".join(r["problems"] + st["problems"]))
        except Exception as e:  # an internal error is a failed check, never a pass
            f.add(f"fig:{fid}", False, f"internal error while checking: {e!r}")

    # tables
    t = res["tables"]
    tbl_root = out_dir / "assets" / "tables"
    for tid in it.tables:
        d = tbl_root / tid
        if not d.is_dir():
            if "{{table:" + tid + "}}" in md:
                t.add(f"tbl:{tid}", False, "table placeholder without assets/tables/" + tid)
            continue  # inline pipe table with a caption label: nothing to audit as an asset
        try:
            r = render.render_table(d)
            st = provenance.data_status(d, bundle, review_supported=f"asset:tbl:{tid}" in review_supported,
                                        attestations=attestations)
            audited = provenance.is_audited(st["status"]) or st["status"] == "qualitative"
            t.add(f"tbl:{tid}", r["ok"] and audited,
                  f"data_status={st['status']}; " + "; ".join(r["problems"] + st["problems"]))
        except Exception as e:
            t.add(f"tbl:{tid}", False, f"internal error while checking: {e!r}")

    # crossrefs
    x = res["crossrefs"]
    _, xprobs = rewrite(md, asset_index(out_dir, render_root))
    for p in xprobs:
        x.add(p.split(": ", 1)[-1] if p.startswith("unreferenced") else p, False, p,
              severity="warning" if p.startswith("unreferenced") else "error")

    # content
    ct = res["content"]
    found = sanitize.markdown_problems(md, pandoc)
    if found is None:
        ct.block("markdown", pandoc.blocked)
    for p in found or []:
        ct.add(f"md:{len(ct.items) + 1}", False, p)
    for label, tex in equation_tex(md).items():
        bad = sanitize.math_problems(tex)
        if bad:
            ct.add(f"eq:{label}", False, "denied TeX: " + " ".join(bad))
    for fid in it.figures:
        svg = fig_root / fid / "figure.svg"
        if svg.exists():
            try:
                sanitize.clean_svg(svg.read_text())
            except sanitize.SvgRejected as e:
                ct.add(f"svg:{fid}", False, str(e))

    # equations
    eqr = res["equations"]
    symbols = {}
    sym_path = out_dir / "assets" / "symbols.json"
    if sym_path.exists():
        try:
            symbols = json.loads(sym_path.read_text())
        except json.JSONDecodeError:
            pass
    known = {k.lstrip("\\") for k in symbols} | set(symbols)
    for label, tex in equation_tex(md).items():
        if not pandoc.ok:
            eqr.block(f"eq:{label}", pandoc.blocked)
            continue
        msgs, ok = [], True
        if sanitize.math_problems(tex):
            ok = False
            msgs.append("denied TeX")
        undefined = sorted(s for s in equation_symbols(tex) if s not in known and s.lstrip("\\") not in known)
        if undefined:
            ok = False
            msgs.append("undefined symbols: " + ", ".join(undefined))
        chk = out_dir / "assets" / "checks" / f"{label}.json"
        if chk.exists():
            try:
                for spot in json.loads(chk.read_text()).get("checks", []):
                    vals = {k: float(v) for k, v in spot.get("values", {}).items()}
                    lhs, rhs = evaluate(spot["lhs"], vals), evaluate(spot["rhs"], vals)
                    if abs(lhs - rhs) > float(spot.get("tolerance", 1e-9)) * max(1.0, abs(lhs)):
                        ok = False
                        msgs.append(f"spot check failed: {spot['lhs']}={lhs:g} vs {spot['rhs']}={rhs:g}")
                    else:
                        msgs.append(f"spot check ok ({spot['lhs']} = {spot['rhs']})")
            except (EvalRejected, KeyError, ValueError, json.JSONDecodeError) as e:
                ok = False
                msgs.append(f"spot check rejected: {e}")
        if ok:
            r = pandoc.run(["-f", "markdown", "-t", "html", pandoc.mathml_arg], cwd=out_dir,
                           input=f"$${tex}$$".encode())
            if r is None:
                eqr.block(f"eq:{label}", pandoc.blocked)
                continue
            if r.stderr.strip():
                ok = False
                msgs.append("pandoc could not render: " + r.stderr.decode(errors="replace")[:200])
        msgs.append("dimensions not_assessed")
        eqr.add(f"eq:{label}", ok, "; ".join(msgs))

    dest.mkdir(parents=True, exist_ok=True)
    for name, r in res.items():
        (dest / f"{name}.json").write_text(json.dumps(asdict(r), indent=1))
    return res


def load_checks(dest: Path) -> dict[str, CheckResult]:
    out = {}
    for n in NAMES:
        p = Path(dest) / f"{n}.json"
        if p.exists():
            out[n] = CheckResult(**json.loads(p.read_text()))
    return out
