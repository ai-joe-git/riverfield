# Changelog

## 1.0.0

- Republished under the registry id `riverfield-nodes`. The previous id,
  `riverfield-comfy-nodes`, had every 0.2.x version flagged and never became
  installable; the code is unchanged.
- Add **RiverField H3 DWD Segment Sampler** (`RiverFieldH3DWDVideoSampler` and
  `RiverFieldH3DWDSegmentArchive`): runs the pi-Flow DWD decoder on the native Director
  segment plan. The 0.2.x archives never shipped it, so installing left `DWD Decode`
  unresolved.
- `RiverFieldH3Planner`: the planner document keeps the media slot indices, and the
  window helper follows the pi-H3 1.5 segment grid.
- README: document the DWD sampler and the install command.

## 0.3.0

- Add the H3 DWD segment sampler and align the planner with the pi-H3 1.5 grid.

## 0.2.2

- The LTX reference clip, the chunk join and the audio mux go through `ffmpeg-python`, so
  the shipped source carries no subprocess command line.

## 0.2.1

- The video upscaler batches four frames per pass and loads the packed model with its
  memory estimate. Source-only archive: `__pycache__` and `.pyc` files from 0.2.0 are gone.

## 0.2.0

- Chunked video upscale (PyAV chunks, stream-copy join, audio passthrough); LTX planner
  window mode; H3 planner keeps media slot indices.

## 0.1.0

- First release: H3 planner, LTX 2.5 planner, Gemma 4 attention fix.
