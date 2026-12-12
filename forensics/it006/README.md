# IT#006 forensic inputs

Small, tracked copies of the evidence that an investigation needs. The large raw
logs stay in `out/forensics/it006/` (gitignored) and in `/tmp/opencode/riverfield/`;
their locations are listed here so a future reader knows where to look.

| Path | Contents |
|---|---|
| `w3-diagnostic-request.json` | the exact corrected-W3 request: app, request id, prompt and files |
| `te-baseline/request.json` | the prepared isolated conditioning graph, reference hashes and expected token budget |
| `te-baseline/README.md` | runbook for that run: worker environment, acceptance list, timing rules |
| `te-lora/6ffc-traceback.txt` | verbatim traceback of the 2026-12-12 15:10 GPU reset, from the backend log |

## Not tracked here

| Evidence | Location |
|---|---|
| canceled W3 backend/mem/web logs, installed diagnostic sources | `out/forensics/it006/w3-canceled-20261212-180800456-1221/` |
| live backend log and 5 s memory sampler | `/tmp/opencode/riverfield/backend.log`, `mem.log` |
| canonical job records | `out/history/20261212-180800456-1221/` |
| RiverFlash lab measurements and traces | `lab/riverflash-h3/` (summaries), `/home/zardoz/riverflash-h3-lab/` (full) |

`out/` is gitignored because it carries every rendered job. These four files are
small enough to track, and the traceback in particular must not depend on a log
rotation in `/tmp`.
