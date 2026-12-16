# Bambuddy-derived bed comparison

`vision-analyzer.py` adapts the grayscale / 51×51 Gaussian blur / min-max
normalization / mean absolute difference comparison and best-reference selection
from Bambuddy's `backend/app/services/plate_detection.py`, by maziggy and the
Bambuddy contributors.

Pinned source commit: `ce9853c056262890e1b8b7b7d08e4d6aa24012a5` (2026-10-18).

- Source: https://github.com/maziggy/bambuddy/blob/ce9853c056262890e1b8b7b7d08e4d6aa24012a5/backend/app/services/plate_detection.py
- Upstream license: https://github.com/maziggy/bambuddy/blob/ce9853c056262890e1b8b7b7d08e4d6aa24012a5/LICENSE
- Feature documentation: https://wiki.bambuddy.cool/features/camera/#build-plate-empty-detection

The adapted analyzer is distributed under GNU AGPL version 3. The full upstream
license is included in `BAMBUDDY-LICENSE.txt`. Preserve this notice and license
with distributions of the analyzer. Source is supplied alongside the compiled
FDM Monster provider.

FDM Monster adaptation (2026-11-10): bounded local stdin-only processing;
normalized convex polygon ROI; maximum five confirmed references; selection of
one reference consistently across multiple fresh frames; image-quality,
lighting, camera-pose and fine localized-change guards; separate inconclusive
band around the upstream 1% threshold; explicit full-bed coverage validation;
bounded annotated diagnostic JPEG. All missing-input, runtime and analysis errors
fail closed. The upstream permissive `is_empty=True` error policy and its
heuristic confidence number are not used.

This is reference-image comparison, not a trained object classifier or a
guarantee that all possible objects can be detected. A reference must be
physically confirmed empty. Coverage validation is a separate operator action.
