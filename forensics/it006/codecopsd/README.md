# CodecOPSD proxy mask — IT#006 references

CPU-only measurement of the CodecOPSD codec-pruning decision on the four original
W3 references, produced by `local/codecopsd-proxy-mask.py`.
CodecOPSD source audited at commit `c714689fb1eebf7ebde8302409fc18796b65e312`.

**This is a proxy, not the official mask.** The official signal comes from x264's
*coded* macroblock residual, read by the closed `codecopsd-codec` wheel. That wheel
is not installed (installing it was out of scope), so this run reproduces the
encoding pipeline with the system ffmpeg and substitutes the *decoded* residual.
The thresholds, their short-side scaling and the VLM scale are the official ones.

| file | mode | tokens | DiT kept | VLM kept |
|---|---|---|---|---|
| `proxy-mask-max.json` | `ref_image_size=max` (1440/1920 px) | 8115 | 4797 (59.1 %) | 7634 (94.1 %) |
| `proxy-mask-match.json` | `match` (480/640 px) | 895 | 608 (67.9 %) | 852 (95.2 %) |

Pictures are threshold-pruned only; the `priority` drop applies to videos
(`t > 1`). The VLM mask is the picture threshold at ×0.25, i.e. a superset of the
DiT mask, which is why the VLM keeps far more.

Mask previews (`*-dit-mask.jpg`) are the DiT keep mask over the encoded image:
brightened = kept, dimmed = dropped. They exist to check that eyes, hands, prop
details and fixtures survive; that check is visual and must be done on real
renders before any adoption.

Regenerate:

```bash
python3 local/codecopsd-proxy-mask.py --ref-image-size max --canvas 1280x704 \
  --images out/history/20261212-180800456-1221/input-image{1,2,3,4}.png \
  --out out/forensics/it006/te-baseline/codecopsd-proxy-max
```
