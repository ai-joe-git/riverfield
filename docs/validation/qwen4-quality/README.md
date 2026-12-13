# Qwen4 validation evidence

| Path | What it records |
|---|---|
| `RUNTIME.md` | Installed Halogen 0.23.1 thinking/budget semantics and the official Qwen4 source. |
| `effective-prompt.json`, `ref2va-high.txt`, `ref2va-xhigh.txt` | The exact native template render for the Ref2VA system/user prompt and ordered images. |
| `ref2va-metadata/` | Focused Ref2VA run with authoritative dialogue metadata. `high.txt` and `xhigh.txt` are the accepted answers; `.candidate.txt` is the raw final answer before validation. `results.json` carries the metadata block, budgets and reasoning/answer consumption. |
| `reference-qa/` | Correct and wrong-character reference candidates with the model verdict and the deterministic acceptance. |
| `ltx/` | LTX HIGH/XHIGH with one bounded format correction. Every raw candidate is saved separately; the validation error, when present, is only in `results.json`. |
| `studio-*/` | Screenplay outline, repair, revision, design QA, design patch, adjudication and full design repair. |
| `reviewers/` | Independent visual observation, intent comparison (the user prompt does not reveal the defect) and senior continuity. |
| `attempt-1/`, `attempt-2/` | Historical runs before authoritative dialogue metadata and before raw candidate capture. Their `run-*.txt` files contain only the validator error string; they are kept for provenance and are superseded by the focused directories above. |

## Raw candidate rule

A rejected or corrected writer answer is stored as its own text file, never merged with the
validator message. `results.json` holds the error, token accounting and hashes. The current
scripts write `<label>.candidate-N.txt` for every response, so a first rejected answer and a
bounded corrected answer can be inspected independently.
