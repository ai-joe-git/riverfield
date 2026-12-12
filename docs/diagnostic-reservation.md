# Diagnostic reservation and honest cancellation

Prepared 2026-12-12. Implementation only; nothing restarted, nothing executed.

The audited runner (commit 3774f1d) had real holes: a lifecycle flock is not an
inference reservation, direct submission to ComfyUI bypassed the Riverfield
scheduler, `/interrupt` is global, SIGKILL defeated the signal handlers, the
`unreconciled` branch could still read as "cancelled", and monitoring treated
missing data as fine.

## 1. A reservation the scheduler actually honours

The Riverfield web app calls `GET /riverfield/admission` before every render
(`server/runner.ts:451`). That is the choke point, so the diagnostic owns it:

- `infra/gateway.py` reads **`$RIVERFIELD_LOG/diagnostics/lease.json`** on each
  admission and on `prepare`.
- While a lease is held by a **live** pid and has not expired, admission returns
  `409 DIAGNOSTIC_LEASE` and `prepare` refuses, so the app can neither submit a
  render nor unload models under the run.
- A dead owner is ignored by everyone: the lease cannot lock the scheduler. There
  is no cleanup a crashed monitor must perform to unblock production.
- `GET /riverfield/diagnostic` reports the current lease read-only.

The lease is a single atomic file written by the diagnostic process (tmp + rename).
It carries `owner`, `owner_pid`, `label`, `started_at`, `expires_at`, `prompt_id`,
so an orphaned job is recoverable from the lease alone.

Why a file and not gateway state: the gateway keeps its pantry in memory, so a
gateway restart would forget the reservation; and the diagnostic must be able to
record the prompt id it is about to create. The file is the durable record, the
gateway is the enforcement.

## 2. Submission and cancellation

- **Submission** is still direct to ComfyUI `:8189`, which is a deliberate bypass of
  the app scheduler — but only after the lease makes the scheduler stand down. That
  is what makes the bypass safe, and it is recorded in the evidence.
- **Cancellation is targeted.** `/queue` is read first:
  - a prompt that is still *pending* is removed with `{"delete": [prompt_id]}`;
  - `/interrupt` is called **only** when `queue_running[0][1] == our prompt_id`;
  - if something else is running, nothing is interrupted and the reason is recorded.
- ComfyUI has no per-prompt interrupt, so the residual race is: a manual submission
  from outside Riverfield between the queue read and the interrupt. Holding the lease
  makes that the only way in, and the runner reports it when it sees it.
- **Orphans.** `local/diagnostic-lease.py` reads the lease and the queue:
  `status` shows owner/pid/prompt and where the prompt is; `reconcile` only acts when
  the owner is dead, and only on the recorded prompt id; `clear --force` removes a
  lease whose owner is alive but abandoned.
- **SIGKILL.** No handler can run. The lease file survives, the pid is dead, the
  gateway ignores the lease immediately, and `reconcile` cancels the orphan. That is
  the designed recovery, not a best-effort handler.

## 3. Honest terminal state

The verdict separates the request from the outcome:

```json
{"requestedCancel": true, "status": "unreconciled", "terminalConfirmed": false,
 "reason": "sustained resource pressure", "cancel": {"interrupted": true}}
```

- `status` is only what `/history/{id}` says (`success`, `error`, `canceled`, …).
- `terminalConfirmed` is the worker's own `completed` flag.
- If no history entry appears within 90 s of a cancel, the run ends `unreconciled`
  and **never** claims the job stopped. The lease is still removed (the owner is
  exiting), but the evidence keeps the prompt id so `reconcile` can finish the job.

## 4. Monitoring that fails safe

Each 2 s sample records RAM free, GTT and worker RSS. If **any** of them cannot be
read three samples in a row, the run treats its own monitoring as lost, cancels,
and records `resource monitoring unavailable` — missing data is never read as
"safety". The pressure rule is unchanged: three consecutive samples below 15 GB
free RAM or above 70 GB GTT.

The worker identity and environment are re-checked before submission; a worker that
is not the expected process aborts the preflight rather than measuring the wrong
thing.

## 5. Files

| File | Change |
|---|---|
| `infra/gateway.py` | reads the lease in `admission` and `prepare`; `GET /riverfield/diagnostic` |
| `local/run-te-conditioning.py` | takes and releases the lease, targeted cancel, fail-safe monitoring, honest verdict |
| `local/diagnostic-lease.py` | `status` / `reconcile` / `clear --force` |

No restart is performed here. The gateway change takes effect the next time the
gateway is restarted, which belongs to the authorised run, not to this commit.
