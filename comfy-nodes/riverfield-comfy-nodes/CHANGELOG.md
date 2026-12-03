# Changelog

## 0.3.0

- Add **RiverField H3 DWD Segment Sampler** (`RiverFieldH3DWDVideoSampler` and
  `RiverFieldH3DWDSegmentArchive`): runs the pi-Flow DWD decoder on the native Director
  segment plan. This is the node the published 0.2.x archive was missing, so installing
  from the registry left `DWD Decode` unresolved.
- `RiverFieldH3Planner`: the planner document now keeps the media slot indices, and the
  window helper follows the pi-H3 1.5 segment grid.
- README: document the DWD sampler and state the ComfyUI version the pack is tested on.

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
