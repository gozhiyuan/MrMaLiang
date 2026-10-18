import sys
import time

from malaclaw import jobs
from malaclaw.jobs import JobSpec, Limits, WorkspacePlan
from malaclaw.store import Store


def occupy_slot(home):
    """Hold the only worker slot with a harmless sleeping job; returns a release function."""
    s = JobSpec(app="t", job_type="hold", version="1", inputs={"t": str(time.time())}, adapter="script",
                adapter_options={"argv": [sys.executable, "-c", "import time; time.sleep(120)"]}, prompt="",
                workspace=WorkspacePlan(), outputs=[], limits=Limits(wall_seconds=120), reuse=False)
    adm = jobs.submit(s, home=home)
    store = Store(home)

    def release():
        jobs.cancel(store, home, adm.run_id)
        jobs.wait_run(store, adm.run_id, timeout=30)
    return release
