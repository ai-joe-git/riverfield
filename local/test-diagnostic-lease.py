"""CPU tests for the diagnostic-lease reconciler.

No GPU, no HTTP: the queue, history and cancel calls are injected.

    python3 local/test-diagnostic-lease.py -v
"""
from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load():
    spec = importlib.util.spec_from_file_location("diagnostic_lease_under_test", HERE / "diagnostic-lease.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["diagnostic_lease_under_test"] = module
    spec.loader.exec_module(module)
    return module


lease = _load()


class Clock:
    def __init__(self):
        self.t = 1000.0

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds


class Fake:
    """Queue/history state machine with optional failure injection."""

    def __init__(self, prompt="p1", state="queued", running=None):
        self.prompt = prompt
        self.state = state          # queued | running | done | absent
        self.running_first = running
        self.calls = {"delete": 0, "interrupt": 0}
        self.queue_fails = False
        self.delete_moves = True
        self.interrupt_moves = True
        self.history_entry = None

    def queue(self):
        if self.queue_fails:
            raise OSError("queue unavailable")
        if self.state == "queued":
            return [], [[0, self.prompt, {}, {}, {}]]
        if self.state == "running":
            return [[0, self.running_first or self.prompt, {}, {}, {}]], []
        return [], []

    def history(self, prompt):
        return self.history_entry if self.state == "done" else None

    def delete(self, prompt):
        self.calls["delete"] += 1
        if self.delete_moves:
            self.state = "absent"

    def interrupt(self):
        self.calls["interrupt"] += 1
        if self.interrupt_moves:
            self.state = "done"
            self.history_entry = {"status": {"status_str": "success", "completed": True}}


def deps(fake, clock):
    return lease.Deps(fake.queue, fake.history, fake.delete, fake.interrupt,
                      sleep=clock.sleep, now=clock.now)


class WhereTests(unittest.TestCase):
    def test_queued(self):
        c, f = Clock(), Fake(state="queued")
        self.assertEqual(lease.where_is("p1", deps(f, c)), ("queued", True))

    def test_running_ours(self):
        c, f = Clock(), Fake(state="running")
        self.assertEqual(lease.where_is("p1", deps(f, c)), ("running", True))

    def test_a_foreign_running_prompt_leaves_ours_absent(self):
        # where_is only reports "running" for the leased prompt, so a foreign job
        # can never make us interrupt it.
        c, f = Clock(), Fake(state="running", running="other")
        self.assertEqual(lease.where_is("p1", deps(f, c)), ("absent", True))

    def test_done_then_absent(self):
        c, f = Clock(), Fake(state="done")
        f.history_entry = {"status": {}}
        self.assertEqual(lease.where_is("p1", deps(f, c)), ("done", True))
        f.state = "absent"
        self.assertEqual(lease.where_is("p1", deps(f, c)), ("absent", True))


class ReconcileTests(unittest.TestCase):
    def test_queued_prompt_is_deleted_and_verified(self):
        c, f = Clock(), Fake(state="queued")
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=10)
        self.assertTrue(out["verified"])
        self.assertFalse(out["leaseKept"])
        self.assertEqual(f.calls["delete"], 1)
        self.assertEqual(f.calls["interrupt"], 0)

    def test_running_ours_is_interrupted_then_verified_by_history(self):
        c, f = Clock(), Fake(state="running")
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=10)
        self.assertTrue(out["verified"])
        self.assertFalse(out["leaseKept"])
        self.assertEqual(f.calls["interrupt"], 1)
        self.assertIn("interrupt requested", out["actions"])

    def test_foreign_running_prompt_is_never_interrupted(self):
        c, f = Clock(), Fake(state="running", running="other")
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=10)
        self.assertTrue(out["verified"])
        self.assertFalse(out["leaseKept"])
        self.assertEqual(f.calls["interrupt"], 0)
        self.assertEqual(f.calls["delete"], 0)

    def test_unreadable_queue_keeps_the_lease(self):
        c, f = Clock(), Fake(state="queued")
        f.queue_fails = True
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=10)
        self.assertFalse(out["verified"])
        self.assertTrue(out["leaseKept"])
        self.assertIn("queue unreadable", out["reason"])

    def test_already_terminal_releases_without_actions(self):
        c, f = Clock(), Fake(state="done")
        f.history_entry = {"status": {"status_str": "success"}}
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=10)
        self.assertTrue(out["verified"])
        self.assertFalse(out["leaseKept"])
        self.assertEqual(f.calls["delete"] + f.calls["interrupt"], 0)

    def test_a_job_that_never_leaves_the_queue_keeps_the_lease(self):
        c, f = Clock(), Fake(state="queued")
        f.delete_moves = False          # delete acknowledged but nothing happened
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=6)
        self.assertFalse(out["verified"])
        self.assertTrue(out["leaseKept"])
        self.assertIn("unverified", out["reason"])

    def test_an_interrupt_that_does_not_land_keeps_the_lease(self):
        c, f = Clock(), Fake(state="running")
        f.interrupt_moves = False       # interrupt acknowledged, job still running
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=6)
        self.assertFalse(out["verified"])
        self.assertTrue(out["leaseKept"])
        self.assertIn("still running", out["reason"])

    def test_a_worker_that_is_not_listening_has_no_queue(self):
        # Connection refused is mapped to an empty queue by the transport layer: a
        # worker that is not running cannot be running a job.
        c, f = Clock(), Fake(state="absent")
        out = lease.reconcile({"prompt_id": "p1"}, deps(f, c), timeout=5)
        self.assertTrue(out["verified"])
        self.assertFalse(out["leaseKept"])
        self.assertEqual(out["where"], "absent")

    def test_no_prompt_id_means_nothing_to_protect(self):
        c, f = Clock(), Fake()
        out = lease.reconcile({"owner_pid": 999999}, deps(f, c), timeout=5)
        self.assertTrue(out["verified"])
        self.assertFalse(out["leaseKept"])
        self.assertEqual(f.calls["delete"] + f.calls["interrupt"], 0)


if __name__ == "__main__":
    unittest.main()
