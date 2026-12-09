import hashlib
import json

import pytest

from mrmaliang import tools


def test_doctor_records_identity(home, pandoc):
    rec = tools.doctor(home, pandoc_path=pandoc)
    assert rec["pandoc"]["version"] >= "2.11" and len(rec["pandoc"]["sha256"]) == 64
    probed = tools.probe_pandoc(home)
    record_bytes = home.tools_path.read_bytes()
    assert probed.ok and probed.path == rec["pandoc"]["path"]
    assert probed.record_sha == hashlib.sha256(record_bytes).hexdigest()
    assert json.loads(record_bytes)["pandoc"]["path"] == rec["pandoc"]["path"]


def test_pandoc_sha_drift_detected(home, pandoc, tmp_path):
    fake = tmp_path / "pandoc"
    fake.write_text("#!/bin/sh\nprintf 'pandoc 2.14.2\\nhttps://pandoc.org\\n'\n")
    fake.chmod(0o755)
    tools.doctor(home, pandoc_path=str(fake))
    fake.write_text("#!/bin/sh\necho 'pandoc 9.9'\n# changed\n")
    assert not tools.probe_pandoc(home).ok


def test_old_pandoc_refused(home, tmp_path):
    fake = tmp_path / "pandoc"
    fake.write_text("#!/bin/sh\nprintf 'pandoc 2.9.1\\nhttps://pandoc.org\\n'\n")
    fake.chmod(0o755)
    with pytest.raises(tools.ToolError):
        tools.doctor(home, pandoc_path=str(fake))


def test_no_doctor_means_no_pandoc(home):
    assert not tools.probe_pandoc(home).ok
