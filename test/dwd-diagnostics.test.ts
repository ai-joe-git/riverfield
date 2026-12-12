import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackendLogTap, diagnosticsSummary, parseDiagnosticLine, summarizeDiagnostics } from "../server/dwd-diagnostics.ts";

test("the SLA summary yields the actual sequence length and sparse/dense dispatch", () => {
  const summary = parseDiagnosticLine("\u001b[32m[INFO]\u001b[0m [H3Utils] SLA: 50 calls | S=32160 | blocks 121/503 kept (75.9% sparse, asked 80%) | 21 pinned | BLK=64x64 | 0 dense fall-throughs (on attention_pytorch) | displaced attention_pytorch");
  assert.equal(summary && "kind" in summary && summary.kind, "summary");
  assert.equal(summary && "seqLen" in summary && summary.seqLen, 32160);
  assert.equal(summary && "sparsePct" in summary && summary.sparsePct, 75.9);
  assert.equal(summary && "denseFallthroughs" in summary && summary.denseFallthroughs, 0);
});

test("the first-stage dense warning and the sparse path remain distinguishable", () => {
  const dense = parseDiagnosticLine("[WARNING] [H3Utils] SLA: patch installed but never invoked -- attention was NOT sparsified. (100 dense fall-throughs; check that the model going into the sampler is the one this node returned.)");
  assert.equal(dense && "kind" in dense && dense.kind, "dense-fallthrough");
  assert.equal(dense && "denseFallthroughs" in dense && dense.denseFallthroughs, 100);
  const sparse = parseDiagnosticLine("[INFO] [H3Utils] SLA: sparse path = sol_attn (comfy-kitchen HIP), tail=True -- Triton kernel bypassed");
  assert.equal(sparse && "kind" in sparse && sparse.kind, "sparse-path");
});

test("model load lines are captured as lightweight identity evidence", () => {
  const requested = parseDiagnosticLine("[INFO] Requested to load MiniMaxH3");
  assert.equal(requested && "model" in requested && requested.model, "MiniMaxH3");
  const loaded = parseDiagnosticLine("[INFO] loaded completely; 19996.14 MB loaded, full load: True");
  assert.equal(loaded && "loadedMb" in loaded && loaded.loadedMb, 19996.14);
});

test("a log tap only reads lines appended after it is armed", () => {
  const dir = mkdtempSync(join(tmpdir(), "dwd-tap-"));
  const log = join(dir, "backend.log");
  try {
    writeFileSync(log, "old line\n");
    const tap = new BackendLogTap(log);
    assert.deepEqual(tap.poll(), [], "the first poll arms the tail at the current end");
    appendFileSync(log, "[INFO] Requested to load MiniMaxH3DWD\n[INFO] [H3Utils] SLA: 100 calls | S=16978 | 68.8% sparse | 0 dense fall-throughs\n");
    const events = tap.poll();
    assert.equal(events.length, 2);
    assert.deepEqual(summarizeDiagnostics(events).loads.map((event) => event.model), ["MiniMaxH3DWD"]);
    assert.equal(diagnosticsSummary(summarizeDiagnostics(events))!.seqLen, 16978);
    assert.equal(diagnosticsSummary(summarizeDiagnostics(events))!.denseFallthroughs, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the durable diagnostics record is bounded and keeps the dispatch facts", () => {
  const events = [
    parseDiagnosticLine("[INFO] [H3Utils] SLA: 100 calls | S=16978 | 68.8% sparse | 0 dense fall-throughs"),
    parseDiagnosticLine("[INFO] [H3Utils] SLA: sparse path = sol_attn"),
    parseDiagnosticLine("[INFO] Requested to load MiniMaxH3"),
    parseDiagnosticLine("[INFO] loaded completely; 19996.14 MB loaded, full load: True"),
  ].filter((event): event is NonNullable<typeof event> => Boolean(event));
  const summary = summarizeDiagnostics(events);
  assert.equal(summary.attention.length, 2);
  assert.equal(summary.loads.length, 2);
  const compact = diagnosticsSummary(summary)!;
  assert.equal(compact.seqLen, 16978);
  assert.equal(compact.sparsePct, 68.8);
  assert.equal(compact.sparsePath, true);
  assert.deepEqual(compact.loadedModels, ["MiniMaxH3"]);
  assert.deepEqual(compact.loadedMb, [19996.14]);
});

test("the opt-in dispatch line captures S, dtypes, backend, reason and dtype policy", () => {
  const event = parseDiagnosticLine("[INFO] [H3Utils][diag] S=16978 q=bf16 k=bf16 v=bf16 backend=attention_pytorch mode=dense reason=below_min_seq_len min_seq_len=8192 dense_steps=- dense_last_steps=0 dense_layers=- step=0/3 converted=no upcast=not-applied-by-node patch=sla.patch model=attention_pytorch");
  assert.equal(event && "kind" in event && event.kind, "stage");
  assert.equal(event && "seqLen" in event && event.seqLen, 16978);
  assert.equal(event && "q" in event && event.q, "bf16");
  assert.equal(event && "backend" in event && event.backend, "attention_pytorch");
  assert.equal(event && "mode" in event && event.mode, "dense");
  assert.equal(event && "reason" in event && event.reason, "below_min_seq_len");
  assert.equal(event && "minSeqLen" in event && event.minSeqLen, 8192);
  assert.equal(event && "converted" in event && event.converted, "no");
  const summary = summarizeDiagnostics([event!]);
  assert.equal(summary.stages.length, 1);
  const compact = diagnosticsSummary(summary)!;
  assert.equal(compact.dispatch[0].seqLen, 16978);
  assert.equal(compact.dispatch[0].reason, "below_min_seq_len");
  assert.equal(compact.dispatch[0].backend, "attention_pytorch");
});

test("the conditioning line captures reference dimensions, dtype, encode time and retention", () => {
  const event = parseDiagnosticLine("[INFO] [H3Utils][cond] stage=image index=1 in_size=1440x1440 ref_image_size=max resized=1440x1440 in_dtype=torch.float32 resized_dtype=torch.float32 device=cuda:0 vae_dtype=torch.float16 encode_ms=1234.5 sync_ms=12.3 mem_before_alloc=1024.0 mem_after_alloc=2048.0 latent=1x24x90x90 retained=1 items=1");
  assert.equal(event && "kind" in event && event.kind, "cond");
  assert.equal(event && "stage" in event && event.stage, "image");
  assert.equal(event && "fields" in event && event.fields.in_size, "1440x1440");
  assert.equal(event && "fields" in event && event.fields.ref_image_size, "max");
  assert.equal(event && "fields" in event && event.fields.encode_ms, "1234.5");
  assert.equal(event && "fields" in event && event.fields.retained, "1");
  const summary = summarizeDiagnostics([event!]);
  assert.equal(summary.conditioning.length, 1);
  const compact = diagnosticsSummary(summary)!;
  assert.equal(compact.conditioning[0].stage, "image");
  assert.equal(compact.conditioning[0].latent, "1x24x90x90");
  assert.equal(compact.conditioning[0].ref_image_size, "max");
});
