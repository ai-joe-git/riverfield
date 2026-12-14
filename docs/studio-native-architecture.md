# Riverfield Studio — native Ref2VA creative architecture

## 1. Forensic comparison

### 1.1 The supplied working workflow

Artifact: `/home/zardoz/Downloads/r2v_2k_00003_.json`, video `/home/zardoz/Downloads/r2v_2k_00003_.mp4`.

| Step | Actual implementation |
|---|---|
| Creative input | `A 13-second multishot scene from a South Park episode, showing no more than two characters at a time. Cartman argues with an ATM machine that has a face, appearing on a green screen, while Kyle tries to reason with him. The scene takes place inside the ATM room, with natural dialogue throughout.` |
| Prompt generator | `TextGenerateV2` / “Video Prompt Writing Generator Minimax H3 (REF2VA)” |
| System prompt | node 34 `PrimitiveString`: the full-reference rewrite guide, **23,788 characters**, SHA-256 `1c4948910385e7f03ce0bc108ea6fd047423af466fbb8acfdc974a03127717e0` |
| Model | `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors` (Qwen3.8 27B Heretic W4A8 convrot), CLIP type `stable_diffusion` |
| CLIP patch | `PlatosKeyPatchCLIP` with `minimax_h3_32b_pk_lora_qwen3.8_27b.safetensors`, strength 1, `apply_to_pooled=false`, `inject_token0_sink=true` |
| Sampling | `max_length=2048`, `temperature=0.7`, `top_k=64`, `top_p=0.95`, `min_p=0.05`, `repetition_penalty=1.05`, `presence_penalty=0`, `seed=0`, `thinking=false`, `use_default_template=true`, `mtp=auto` |
| References | four actual images, each preprocessed by `SimpleMegapixels` 1 MP / lanczos / round-to-32, in this order: **Picture 1 Cartman, Picture 2 Kyle, Picture 3 ATM, Picture 4 ATM room** |
| Prompt generator output | one complete six-section Ref2VA prompt (`subject_definitions`, `summary`, `retention_analysis`, `detailed_description`, `overall_soundscape`, `non_diegetic_music`), including the three shots and all dialogue |
| Transformation between generator and H3 | **none** — `PreviewAny` feeds the generated string directly to both `MiniMaxH3ReferenceToVideo` prompt inputs |
| H3 stages | stage 1 `ref=match` at the low resolution, stage 2 `ref=max` at the high resolution; both receive the same prompt and the same four ordered pictures |
| Render config | `2+1 Fast (3 steps)`, seeds 4015/4016, euler, 124 configured frames; the delivered file is 1344×768, 24 fps, 13.667 s, H.264 + AAC 32 kHz stereo, 3.76 MB |
| Audio | native synchronized audio present; `mean_volume -31.7 dB`, `max_volume -9.7 dB` |
| Visual result | three genuine shots — Cartman close-up → Kyle medium → the room with both characters and the angry ATM face. The frame-contact sheet shows consistent character sheets and a readable environment. |

The key property is not the workflow plumbing. It is that **the native prompt generator sees the actual pictures and the whole 13-second scene, and writes the dialogue, shots and direction itself.** Nothing between the generator and H3 rewrites it.

### 1.2 The failed SUITE 404 Studio trace

Artifacts: `out/productions/suite-404/`, History `20261213-133309899-d3b5`, observation `95ddb4fd-7673-41de-b901-94a694966200`.

| Step | Actual implementation |
|---|---|
| High-level intelligence | Halogen Qwen4-35B-A3B; production design, screenplay outline, every H3 window prompt |
| Screenplay | `StudioWriter` JSON contract; four scenes of 22.5 s each (90 s), six shots and six dialogue lines in scene 1 |
| Decomposition | `planActs` → `scaffoldScenes` → two H3 windows per scene; scene 1 window 1 = 8.71 s with **zero dialogue**, window 2 = 10.83 s with 30 words |
| H3 prompt generator | Halogen Qwen4 with the **correct** Ref2VA system prompt (`systemSha256 b638e0f2…`, the installed ref2va guide) but **no images** |
| Receipts | every `h3_prompt` receipt has `references: []`; `enable_thinking=true`, `reasoning_effort=high`, `temperature=1`, `top_p=0.95`, `top_k=20`, `max_tokens=57344`, `max_thinking_tokens=32768` |
| User prompt | a constructed per-window brief with a textual `<Picture N> = …` inventory, cast names, pre-written shot list and “verbatim” dialogue; not the short creative instruction and not the images |
| Raw vs final prompt | `compileWindows[i].prompt == scene.prompts[i]`: 5,304–5,554 characters, byte-identical. `normalizeRef2vaPrompt` and `applyLockedBlocks` made no change in this scene |
| References to H3 | correct: Daichi, Akari, karaoke lounge, microphone, in that order, with correct asset hashes |
| Delivered scene | 22.407 s, 1280×704, 24 fps, native audio, visually coherent |
| Creative result | technically competent but pre-decided by the screenplay/window pipeline; the prompt generator was a rewriter of a shot list, not the author of the scene |

The first scene’s raw/final prompts being identical is important: **the downstream composer did not cause the creative loss here.** The loss was already encoded upstream, before the generator ran.

## 2. Root causes

### Evidence

1. **The native prompt generator never saw the reference images.** In the working workflow the four images are wired to the generator’s `images.image1..4`. In Studio’s non-shot-contract path, `compileScene` called the text task with `{ system, prompt, maxTokens }` only. The receipts prove it: `references: []` on all `h3_prompt` tasks. The system prompt was correct; the visual evidence was missing.
2. **The prompt generator was Halogen, not the working Qwen3.8 configuration.** Studio used Qwen4-35B-A3B with high reasoning, thinking enabled, temperature 1.0 and up to 57k tokens. The working generator uses Qwen3.8-27B, temperature 0.7, top_k 64, min_p 0.05, repetition 1.05, thinking off, 2048 tokens. The task is a specialized audiovisual prompt-writing task, not a high-reasoning coding task.
3. **The screenplay and window layers had already authored the scene.** The Studio Writer fixed the story, dialogue and shot list; `compileScene` then split the scene into two windows and instructed the prompt generator with a long textual brief. The native generator’s responsibility — inventing shots, dialogue, timing and camera — was removed before it ran.
4. **Arbitrary timing authority.** Four equal 22.5 s scenes and two windows per scene forced a silent 8.7 s first window and a 10.8 s second window. The pacing allocator then declared shortfalls and the duration-repair loop spent more model calls trying to make the numbers fit. None of that is a filmmaking decision.
5. **No downstream transformation was the cause.** Raw and final prompts are identical in the inspected scene. Adding more reviewers, prompt normalisers or repair loops would not restore the missing visual understanding or the generator’s authorship.

### Hypotheses (not established)

- The Studio prompts’ length and high-reasoning style may independently encourage over-directed, prose-heavy prompts. This is plausible but not isolated from the missing images and wrong backend; the new configuration is the controlled comparison.
- Qwen4-35B may or may not be better than Qwen3.8-27B for native video prompts. The working workflow is the evidence baseline; the design does not assume that larger is better.

## 3. Old and new execution paths

### Old (legacy, preserved)

```
brief
→ production design (entities, settings, props, style)
→ Studio Writer screenplay JSON (acts, scenes, shots, dialogue)
→ planActs / scaffoldScenes (equal-duration scenes)
→ compileScene per window (text-only prompt generation)
→ pacing allocation / duration repair
→ DWD UltraFrame
→ observation / visual QA / comparison / repair
→ assembly
```

### New (native)

```
brief + canonical universe + actual reference images
→ creative intelligence (Halogen Qwen4): natural clip plan
→ for each clip: native Qwen3.8 Ref2VA Prompt Generator
   (exact supplied system prompt, actual ordered pictures, concise brief)
→ the generated six-section prompt goes directly to H3 DWD UltraFrame
   (same ordered pictures, no rewrite, no locked-block text injection)
→ technical candidate registration
→ native audiovisual assembly
```

The new path is the default for MCP/HTTP commissions. The old path remains only for the preserved `studio-suite-404-mxlr54a4` state and explicit `creative_architecture: "legacy"` comparisons.

## 4. Native implementation

- `server/studio-native.ts` defines the creative clip-plan contract, the exact structural prompt check, the content-addressed prompt key and the native generator constants.
- `StudioOptions.creative` selects native or legacy. New MCP/HTTP commissions default native; a run persisted before the option keeps legacy.
- Standalone native commissions start at **3 seconds**. A 13-second commission is exactly one natural multishot clip: the creative director returns one 13-second clip, one prompt, one H3 window, no forced subdivision, padding or legacy screenplay scaffold.
- `StudioService.prepareNative`:
  - sends the commission, canonical catalog and up to six actual reference images to the creative director (Halogen);
  - accepts only a JSON clip plan of 3–15 s multishot clips (one DWD part each), with natural boundaries and canonical keys;
  - for each clip, builds the ordered picture list from `sceneReferences`, reads the actual image bytes and calls the **installed `prompt-enhancer` app with `writer_backend: "comfyui"`, `prompt_mode: "ref2va"` and the four/nine picture slots**;
  - stores the generated prompt unchanged, with a durable receipt naming the backend, model, system hash, brief hash and every picture slot/hash;
  - builds one H3 segment window per clip and persists the prepared run.
- `ProductionRunEngine` skips observation/comparison/artistic QA for native clips; candidate registration already probes the media technically. Native approval requires the registered candidate and validation only. Native `renderContext()` is explicitly native: it carries the preceding approved clip ID, candidate ID, technical validation, duration and the current clip's creative continuity note. It never calls `resolveAcceptedObservation()` or `deriveObservedState()`.
- Native clips receive durable production-scene records for candidate bindings (idempotently), even though they have no observation ledger. A missing scene record is created at prepare/resume, not during candidate registration.
- Native technical validation rejects a registered output whose media probe failed (`verified: false`) or whose output list is empty. File integrity, media probing and durable candidate registration remain mandatory.
- Native `global_prompt` is set to the compiled native prompt, so H3 executes that prompt directly even if a legacy fallback would otherwise have been consulted.
- The conditioning preflight validates reference associations but accepts a native prompt's malformed closing delimiter (for example `<Picture 2)` or `<Picture 3]`) as the intended citation. The prompt bytes are not rewritten; the tolerance is validation-only.
- No screenplay, production design, shot contract, pacing allocator, duration repair, deterministic H3 prompt, prompt normaliser, locked-block prompt injection or creative repair loop is on the native path.

The installed prompt generator manifest now has:
- `writer_backend` control (`halogen` comparison / `comfyui` canonical), explicitly selected; no silent fallback;
- the supplied Ref2VA system prompt byte-for-byte (23,788 chars, SHA-256 `1c4948…`);
- the working `max_length=2048`, with the workflow’s native sampling `temperature=0.7, top_k=64, top_p=0.95, min_p=0.05, repetition_penalty=1.05, thinking=false, seed=0`.

## 5. Component audit

| Component | Classification | Decision |
|---|---|---|
| Production design | replaceable by native intelligence | not used by native |
| Screenplay contract / Studio Writer | actively harmful (pre-authors dialogue and shots) | removed from native |
| Shot contract | harmful (splits by camera shot) | removed from native |
| Studio prompt compiler / `compileScene` window brief | harmful (text-only, pre-digests the scene) | removed from native |
| Deterministic H3 prompt | harmful | removed from native |
| Pacing allocator | harmful to storytelling authority | removed from native |
| Duration repair | harmful / expensive | removed from native |
| Creative revision loops | harmful | removed from native |
| Prompt normalisation / locked-block text injection | redundant for a complete native prompt | not used by native |
| Artistic QA / observers / comparison / repair | not a quality source | skipped by native (legacy only) |
| Canonical assets, identity blocks, reference library | essential | retained |
| Production/season/episode store | essential | retained |
| DWD UltraFrame, H3 optimized profile, GPU handoff | essential | retained |
| Durable checkpoints, content-addressed reuse, recovery | essential | retained |
| Assembly, native audio, MCP, UI | essential | retained |
| Legacy creative path | preserved only for the existing failed production and comparisons | retained behind `legacy` |

The native path adds one creative planning contract and one explicit native generator adapter. It removes eight creative layers from execution. It does not add a reviewer, validator, agent, constraint or repair layer.

### Submission transaction and recovery

- All deterministic DWD validation (window prompts, reference preflight, part topology, installed apps, frozen workflow checks) runs **before** a History parent is created or reopened. A preflight rejection cannot leave a queued parent with no backend work.
- A render reservation is a local transaction, not a GPU attempt. A proven pre-admission failure is recorded as a failed no-job audit row, refunds `rendersUsed`/prompt-enhancer budget and restores `scene.attempts`; it is retried automatically once, then pauses with the exact cause.
- A reservation without a durable job ID is reconciled by the stable `requestId` through History. `retry` means no backend work; `resubmit` reuses an existing DWD batch manifest and verified completed parts; `submitted` attaches to an active job; `succeeded` registers/reuses the candidate; `ambiguous` never duplicates.
- DWD parent entries are recognized through their manifest and valid child jobs, not by requiring a direct backend job ID. A restart keeps such a parent queued; the next request restarts its durable loop and reuses verified children.
- Active DWD batch loops are tracked in-process. A re-submission either returns the active view or restarts the loop after a process restart.

### H3 frame grid

H3 samples in `17k+5` frame steps. A requested 7-second clip is 168 frames at 24 fps, but the nearest H3 grid is 175 frames (7.2917 s). Native run scenes now snap requested clip lengths to that grid. A persisted clip rendered on the grid is normalized to its actual grid frame count before technical validation; the creative prompt and its bytes are unchanged. Assembly uses the normalized per-clip frame counts, so a 30-second four-clip plan can legitimately assemble to 734 frames rather than a nonexistent 720-frame grid.

### Technical media validation

Native approval requires deterministic evidence, not candidate registration alone:

- one readable video output with a matching content hash;
- a successful ffprobe technical probe;
- a native audio stream;
- the expected frame count (`target_frames`), 24 fps and plausible dimensions;
- a duration consistent with the frame count;
- a binding to the intended production scene and a durable source History job.

No artistic observation, comparison or creative QA is introduced. Genuine GPU work is never refunded; pre-admission failures are.

### Lossless assembly and durable delivery

- Native assembly calls `concatMany(paths, plannedFrames)` with the exact per-clip frame counts. Stream-copy assembly verifies 24 fps, native audio, compatible codecs/dimensions and the total planned frames.
- The generic re-encoding fallback is never used for a native episode. A genuine stream incompatibility is exposed as a precise error and all accepted clips remain.
- Candidate media is revalidated before assembly.
- A durable `studio.assembly` checkpoint records the assembly key, path, hash and media metadata. A restart after assembly reuses the existing verified file; after archive it reuses the episode asset.
- Episode asset identity is derived from the stable assembly key, so repeated recovery cannot duplicate the episode asset.
- `reconcile()` resumes completed native runs that have no `studio.delivery`, so a restart during or after assembly cannot leave a completed clip plan without a retrievable episode.
- Delivery references the real verified file. Native delivery remains `unverified` for artistic QA and does not claim artistic verification.

### Native status authority and progress

- `referenceStatusOverlay()` is the single authority for reference health. A historical reference failure is active only when the currently computed plan still contains the same mandatory job. A successfully computed empty plan produces no reference blocker, and the old failure remains visible under `references` / `resolved_reference_error`.
- Current execution blockers precede reference blockers. A completed production exposes no active blockers.
- Progress derives from `run.scenePlan`, not from a stale `studio.progress.scenesTotal`: a four-clip native run reports `completedScenes/scenesTotal/percent` against four clips even before the next sync.
- `studio_status`, the HTTP status endpoint, the UI and the MCP receipt use the same counters.

## 6. Regression results

- `test/studio-native-e2e.test.ts`:
  - a 13-second native production completes from commission to delivery;
  - a 30-second four-clip native production renders every clip, assembles all four in order and registers final delivery;
  - the first clip is approved with no observation, and clips 2–4 render with no observation dependency;
  - a persisted run with one approved clip and four compiled prompts resumes with 0 prompt calls and renders only the remaining three;
  - native technical validation rejects unverified media;
  - legacy productions still fail without a genuine observation;
  - empty reference plans do not expose historical reference failures, and current render errors take precedence;
  - four-clip progress counters and completed-production blockers are correct.
- `test/studio-native.test.ts`:
  - the actual ordered picture bytes reach the native prompt generator as `image1/image2`;
  - the creative director also receives the actual pictures;
  - the generator receives `writer_backend=comfyui`, `prompt_mode=ref2va` and the working model;
  - the six-section output is stored and sent to H3 byte-for-byte;
  - the H3 window carries the same ordered picture slots and manifest;
  - the receipt records every picture slot/hash;
  - a second preparation reuses the content-addressed clip without calling the generator again;
  - the installed system prompt is exactly the supplied 23,788-character guide.
- `test/local-writer.test.ts`: `writer_backend=comfyui` is not routed to Halogen.
- Full suite: **798 tests, 795 passed, 0 failed, 3 skipped.**

Passing tests are not evidence of filmmaking quality. The acceptance test remains actual generated media against the supplied workflow.

## 7. Preserved failed production

`studio-suite-404-mxlr54a4` is paused. Its completed scene 1 MP4 (`out/history/20261213-133309899-d3b5/out-01.mp4`), both verified windows, candidate, observation and receipts are untouched. Scene 2 also completed before the pause; scene 3 failed under the old architecture. No further GPU generation was performed for this episode after the redesign instruction. The old run remains available for the forensic comparison.

## 8. Remaining limitations and unresolved questions

- No native episode has been generated yet; the instruction forbade replacement videos and benchmarks during the redesign. The code path is complete and CPU-tested, but the actual Qwen3.8 ComfyUI call and the resulting film quality still require the authorized acceptance run.
- The creative planner’s clip-boundary judgment is a new prompt contract. It may need evidence-based tuning after the first accepted film; it should not be "fixed" by adding pacing rules.
- The native path requires reference-bearing cast/settings. A new production with no reference images pauses before a prompt generator can invent visual identities; that is deliberate.
- The legacy creative code remains in the tree for the preserved production and comparison. Once the native path passes the media acceptance test, it can be deleted rather than maintained.
- The supplied working workflow uses `max_length=2048`; the app now uses that exact value. If a future story needs a longer native prompt, the controlled comparison should test it rather than raising the budget by default.
- The obsolete 20-second Studio floor was removed from the MCP schema, the HTTP/Studio service (`durationOf`), and the commission form. The floor is now 3 seconds; the native clip planner handles 3-15 second clips and longer requests by natural story boundaries.

## 9. Native identity bootstrap (original productions and new identities)

### Provenance

Each native commission records its provenance:

- **original** — a new production with no existing universe. The creative director must establish the visual universe.
- **franchise** — a production based on a known franchise/library. Existing canonical characters are reused; missing sheets can be generated.
- **existing** — a new episode of an existing production. Its cast, environments, props and assets are reused; a genuinely new identity may be introduced when the story needs one.

### One structured creative response

The native plan response now carries both the identity catalog and the clip plan:

```json
{
  "title": "...",
  "logline": "...",
  "style": "visual medium, palette, light and rendering language",
  "identities": [
    { "key": "JAKE", "kind": "character", "label": "Jake", "entityKind": "human", "description": "complete physical visual description" },
    { "key": "APARTMENT", "kind": "setting", "label": "Apartment", "description": "geography, architecture, light", "zones": [], "fixtures": [] },
    { "key": "SMARTPHONE", "kind": "prop", "label": "Smartphone", "description": "ordinary object description",
      "referenceRole": "optional", "referenceView": "product", "critical": true },
    { "key": "DISH_TOWEL", "kind": "prop", "label": "Dish towel", "description": "ordinary incident",
      "referenceRole": "optional", "critical": false }
  ],
  "clips": [
    { "title": "...", "seconds": 8, "brief": "...", "characters": ["JAKE"], "location": "Apartment", "props": ["SMARTPHONE"] }
  ]
}
```

For an original production the director establishes the identities. For an existing production/franchise it reuses catalog keys and adds only genuinely new identities.

**Narrative importance does not imply visual identity dependency.** Three independent questions decide a reference:

1. **Narrative importance** — does the object or action matter to the story? `critical`.
2. **Visual identity importance** — must its specific appearance remain recognizable and consistent?
3. **Visual reference dependency** — does native generation genuinely need a dedicated reference image? `referenceRole`.

`referenceRole` is the actual image dependency:

- `required` — a canonical reference is generated before the first render: characters, environments, and props whose specific appearance carries meaning or continuity (a unique fictional device, a branded product, a distinctive magical object, a specific damaged clue, a user-supplied product reference).
- `optional` — an ordinary object used by the scene. It may be narratively important and still remain ordinary scene content: a phone, keys, cup, bottle, takeout container, dish towel. The clip brief stages it; it is never a mandatory image dependency and never consumes a Picture slot.
- `fixture` — fixed furniture or an installation that belongs to the environment geography (couch, table, lamp, counter). The environment plate carries it.

`critical: true` is narrative meaning only. It never makes a prop reference-worthy by itself, and `referenceRole: required` never makes an object narratively critical. `requiredAttributes` contains only appearance requirements the user explicitly stated; flexible choices invented by the creative director never become hidden hard requirements.

`referenceView` selects the representation: `turnaround` for characters, `plate` for environments, `product` for a simple prop (one clean isolated product image), `multi-view` only when an object genuinely needs several angles. There is no universal four-panel prop contract.

### Persist before strict validation

`bootNativeIdentities` writes the definitions into the existing Production Engine and Locked Block registry **before** any strict reference check:

- new CHARACTER/SETTING/PROP blocks, with stable keys and `source.method = "text"`;
- the canonical STYLE block when the production has none;
- cast and setting rows in the Studio identity state;
- stable command keys (`native-identity:<production>:<kind>:<key>:<episode>`) so a restart cannot duplicate a block.

Existing reference-bearing canonical blocks win. The creative plan never overwrites their text or assets. Each block receives its per-identity `authority`, `referenceRole`, `referenceView` and `designIntent` metadata before any reference validation. Re-running the bootstrap is idempotent: it reconciles missing metadata and never creates a duplicate block.

If an already-persisted plan predates the `identities` field (the failed `studio-we-need-to-talk-mxmbyw8e` case), one `identity_bootstrap` call defines the universe from the persisted clips. It does not retell the story, change clip boundaries or rerun the creative planning call.

### Reference plan and resume

Missing-reference validation remains strict for actual required identities:

- every character and environment used by a clip must have a reference;
- every `required` prop must have a reference;
- an `optional`/`fixture` prop is scene content or environment geography, never a missing-image blocker, even when `critical` is true;
- a visually distinctive prop must be marked `referenceRole: required`; narrative importance alone never creates a dependency;
- unknown keys are still rejected after bootstrap.

`referencePlan` builds only the required missing set from the persisted blocks and cast. `studio_control(action="references")` generates the sheets, empty plates and required props with the existing native reference-generation machinery, attaches each asset to its block and resumes the same production. If no mandatory jobs remain, it follows the same durable resume path instead of leaving the run in a zero-job reference state. The external MCP client never creates an image, a locked block or a duplicate identity. The nine-Picture capacity is respected; a mandatory prop that cannot fit is still an error, while optional scene content is never a dependency.

Reference prompts are subject-scoped. A prop prompt receives only its own object description, the production palette/medium and material response. Character cosmetics (skin, hair, hands, face), production entity/setting words and cinematic scene lighting are filtered out of prop style transfer. A T2I reference uses the `h3-image` app, which has no image inputs at all; a new prop cannot inherit a previous character image, conversation turn or conditioning state.

### Visual-first canonical identity establishment

**Before the first accepted image, an original identity is a design proposal. After the first accepted image, its observed appearance is the identity.**

Authority is resolved per identity, not per production:

| authority | meaning | reference policy |
|---|---|---|
| `original-unestablished` | a genuinely new character/environment/prop with no accepted image yet | visual-first establishment |
| `original-established` | an original identity whose first reference was accepted | strict continuity from the accepted image |
| `user-constrained` | an original identity with explicit user appearance requirements | establishment, but every required attribute is blocking |
| `franchise` | a known franchise/existing canonical identity with an accepted image | strict continuity; no silent redesign |
| `derivative` | an angle/state/outfit/variant of an accepted canonical parent | must preserve the parent |

A new character introduced inside an existing franchise is `original-unestablished`; the franchise's established characters remain `franchise`.

Acceptance for `original-unestablished`/`user-constrained` references distinguishes essential violations from flexible creative variation:

- Reject: wrong entity type or species, inconsistent identity across turnaround views, extra subject, non-isolated character/prop sheet, unauthorized addition, severe generation defect, unusable file, or a missing explicit user requirement.
- Warn, do not reject: hairstyle or bangs, eye colour, minor facial features, makeup, mole placement, exact clothing shade, incidental material detail, and neutral studio lighting. `matches_description` is advisory and can never override this distinction. The deterministic acceptance check also downgrades a cosmetic defect even when the inspector labels it essential, forces a genuinely structural defect to remain essential even when the inspector tries to downgrade it, and keeps every explicit `requiredAttributes` item essential.

When the first reference is accepted:

1. the generated asset ID and content hash are bound to the canonical block;
2. `source.observedAppearance` records only what is visible in the accepted image;
3. `source.designIntent` preserves the original creative description for audit;
4. `source.authority` moves to `original-established` and `establishedAt` is recorded;
5. explicit `requiredAttributes` are retained;
6. every later reference request uses the accepted parent image or observed appearance, never the contradictory initial proposal.

An accepted image is never replaced to make a later QA result pass. Established/franchise/derivative validation keeps the original strict `referenceQaAcceptance` behavior; `referenceEligibility()` and asset hashes are not weakened.

Reference presentation is separated from cinematic staging. Character and prop sheets keep the transferable medium, palette and surface but exclude scene-specific dusk/amber lighting, depth of field, camera position and atmosphere. Environment plates may keep their intended light because it belongs to the place. This is what caused the live Mia rejection: a correct neutral turnaround sheet was failed for not reproducing the apartment's cinematic lighting.

### Recovery of previously rejected candidates

Before generating a fresh reference for a new original identity, `studio_control(action="references")` inspects that identity's existing rejected candidates under the current establishment contract. A candidate is considered only when its file, hash and canonical block still match. If accepted:

- the asset's QA becomes `accepted` with `reinspectedAt` and the complete previous rejection under `previous`;
- the block is bound to the same immutable asset ID and hash;
- no new image is generated and no duplicate asset or identity record is created.

If no candidate is structurally usable, normal bounded generation proceeds. A rejected candidate is never manually marked accepted and its historical QA is never falsified.

### Reference representation

A reference is not always a four-panel turnaround. `referenceView` selects the contract that matches the subject:

- `turnaround` — a recurring character: consistent front/three-quarter/profile/back views.
- `plate` — an empty environment: architecture, fixtures and intended light.
- `product` — a simple distinctive prop: ONE clean isolated three-quarter product image.
- `multi-view` — a complex prop that genuinely needs several angles.

The prop prompt and inspector use the same representation. A single clean product image is complete and must not be rejected for lacking four views. Conversely, a multi-view job must return a completed view-consistency verdict, and an isolated prop containing unrelated people is still rejected. Legacy prop blocks without a `referenceView` keep the original multi-view behavior.

### Failed production recovery evidence

`studio-we-need-to-talk-mxmbyw8e` persisted:

- four clips of 8 + 7 + 7 + 8 = 30 seconds;
- characters JAKE and MIA, location APARTMENT, props SMARTPHONE, TAKEOUT_BOXES, BEER_BOTTLE, COUCH, DISH_TOWEL;
- no identities, 0 blocks, 0 assets;
- `NATIVE_PLAN_UNKNOWN_CHARACTER: "JAKE"`.

A dry run on a copy of that persisted production (mocked identity inference, no live resume) confirmed the repaired path:

- `creative_plan` calls: **0** (the persisted clips are reused);
- `identity_bootstrap` calls: **1**;
- native prompt generator calls: **0** before references exist;
- 8 canonical blocks created (2 characters, 1 setting, 5 props) plus a STYLE block;
- visual-first establishment then accepted JAKE, adopted the reinspected MIA candidate, and accepted APARTMENT on its first attempt;
- the two SMARTPHONE candidates are legitimate structural rejects and remain preserved for audit;
- under the corrected classification SMARTPHONE is optional scene content: narratively relevant, visually generic, not a visual identity dependency. TAKEOUT_BOXES, BEER_BOTTLE, DISH_TOWEL and COUCH are optional/fixture scene content;
- required visual references are exactly JAKE, MIA and APARTMENT; all three are accepted;
- `referencePlan` returns **zero** mandatory jobs; `creative_plan` calls remain **0**, `identity_bootstrap` calls remain **0**, and no new image generation is needed.

The live production is left untouched and paused. `studio_control(action="resume")` reconciles the role metadata and continues into native Ref2VA prompt generation and DWD UltraFrame execution. `studio_control(action="references")` is also safe with zero outstanding jobs: it follows the same durable resume path instead of stranding the run. No accepted asset, clip, dialogue, duration, episode, asset, attempt history or rejected candidate is deleted or replaced.

### Smartphone reference incident (diagnosed)

The actual first submitted prompt was:

`Prop reference sheet on a plain pale background: Screen shows a plain dark-mode messaging interface ... Four views of the SAME object ... Photoreal ... soft skin with subtle subsurface scattering and visible pores, realistic hand and hair detail ...`

The smartphone's own identity sentence had been removed by `identityAppearanceText()` because it contained the word **camera** in "camera punch-hole". The sentence was mistaken for cinematic camera language. What remained was a screen description plus a production style containing skin, hair and hands. The T2I request had no image inputs, no parent assets and no prompt-enhancer turn (`expand:false`), so the human male turnaround was the model's response to an under-specified subject plus character-cosmetic style, not cross-entity image conditioning or conversation leakage.

The correction prompt was appended to the same already-truncated base prompt, so the second attempt still lacked the smartphone identity. The fix preserves physical words such as "camera punch-hole" and "camera lens", removes only actual lighting/staging language, and filters character cosmetics from prop style transfer. The submitted prompt now begins with the full smartphone description.

### MCP contract

The native and legacy surfaces are now explicitly separated in the MCP descriptions:

- `studio_produce` describes native clips, native identity establishment and the native prompt generator; it is the high-level path.
- `studio_status` states that native runs carry technical media validation, not the legacy artistic QA fields.
- `studio_control(action="references")` states that it reinspects previously rejected original candidates, generates only the missing required references and resumes; the client does not create blocks or images.
- `locked_blocks` documents the authority/reference-role metadata while remaining an engineering/legacy surface.
- `run_app` is prefixed **LEGACY ENGINEERING SURFACE**: its pacing, locked-block text injection and systematic artistic review apply only to explicit single-app/Director engineering, never to a native Studio commission.
