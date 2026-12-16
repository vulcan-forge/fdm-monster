"""Local, fail-closed adaptation of Bambuddy's calibrated plate comparison.

AGPL-3.0: see BAMBUDDY-NOTICE.md and BAMBUDDY-LICENSE.txt alongside this file.
No network, camera, printer motion or adaptive background learning. A matching
image is evidence within the visible calibrated region, never an object guarantee.
"""
import base64
import hashlib
import io
import json
import math
import re
import sys
import warnings

import cv2
import numpy as np
import PIL
from PIL import Image, ImageDraw, ImageOps

PROVIDER = "local-bambuddy-opencv-v1"
DEPENDENCIES = {"pillow": "13.0.0", "opencv": "4.12.0", "numpy": "2.2.6"}
cv2.setNumThreads(1)
cv2.ocl.setUseOpenCL(False)
Image.MAX_IMAGE_PIXELS = 12_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)
MAX_IMAGE_BYTES = 4 * 1024 * 1024
MAX_DEBUG_BYTES = 256 * 1024
CLEAR_DIFFERENCE_PERCENT = .8
OCCUPIED_DIFFERENCE_PERCENT = 1.2


def answer(result, reason, metrics=None, coverage=False, selected=None, debug=None):
    value = {"result": result, "reason": reason, "provider": PROVIDER, "coverageValidated": coverage}
    if metrics is not None:
        value["metrics"] = metrics
    if selected is not None:
        value["selectedReferenceId"] = selected
    if debug is not None:
        value["debugImageBase64"] = base64.b64encode(debug).decode("ascii")
    return value


def decode(value):
    if not isinstance(value, str) or len(value) > 5_592_408:
        raise ValueError("Missing or oversized image")
    data = base64.b64decode(value, validate=True)
    if not data or len(data) > MAX_IMAGE_BYTES:
        raise ValueError("Missing or oversized image")
    with Image.open(io.BytesIO(data)) as image:
        if image.format not in ("JPEG", "PNG") or image.width < 128 or image.height < 96:
            raise ValueError("Unsupported image")
        if image.width > 4096 or image.height > 4096 or image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("Oversized dimensions")
        image.load()
        return ImageOps.exif_transpose(image).convert("RGB"), data


def polygon_mask(size, polygon):
    if polygon is None:
        return np.full((size[1], size[0]), 255, dtype=np.uint8), False
    if not isinstance(polygon, list) or len(polygon) != 4:
        raise ValueError("Bed region must have four corners")
    for point in polygon:
        if not isinstance(point, list) or len(point) != 2 or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not 0 <= v <= 1 for v in point):
            raise ValueError("Invalid bed corner")
    points = np.array(polygon, dtype=np.float64)
    crosses = []
    for i in range(4):
        a, b = points[(i + 1) % 4] - points[i], points[(i + 2) % 4] - points[(i + 1) % 4]
        crosses.append(float(a[0] * b[1] - a[1] * b[0]))
    area = abs(float(np.dot(points[:, 0], np.roll(points[:, 1], -1)) - np.dot(points[:, 1], np.roll(points[:, 0], -1)))) / 2
    if area < .08 - 1e-9 or not (all(v > 1e-9 for v in crosses) or all(v < -1e-9 for v in crosses)):
        raise ValueError("Bed region is too small, crossed or non-convex")
    mask = np.zeros((size[1], size[0]), dtype=np.uint8)
    coordinates = np.rint(points * np.array([size[0] - 1, size[1] - 1])).astype(np.int32)
    cv2.fillConvexPoly(mask, coordinates, 255)
    return mask, True


def quality(rgb, region):
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    values = gray[region]
    edges = np.abs(cv2.Laplacian(gray, cv2.CV_32F))
    return {"brightness": float(np.mean(values)), "range": float(np.percentile(values, 95) - np.percentile(values, 5)),
            "clipped": float(np.mean((values < 8) | (values > 247))), "edge": float(np.mean(edges[region]))}


def bad_quality(q):
    return q["brightness"] < 22 or q["brightness"] > 232 or q["range"] < 18 or q["clipped"] > .45 or q["edge"] < 1.5


def preprocess(rgb, mask):
    """Bambuddy core: grayscale, heavy Gaussian blur and min/max normalization.

    The polygon mask replaces its rectangular ROI; only visible bed pixels
    contribute to the normalized mean absolute difference.
    """
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    blurred = cv2.GaussianBlur(gray, (51, 51), 0)
    return cv2.normalize(blurred, None, 0, 255, cv2.NORM_MINMAX, mask=mask)


def largest_component(mask):
    count, _, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    return 0 if count < 2 else int(stats[1:, cv2.CC_STAT_AREA].max())


def pose_moved(reference, current, anchors):
    gray_ref = cv2.cvtColor(reference, cv2.COLOR_RGB2GRAY).astype(np.float32)
    gray_now = cv2.cvtColor(current, cv2.COLOR_RGB2GRAY).astype(np.float32)
    yy, xx = np.where(anchors)
    keep = (xx > 6) & (xx < reference.shape[1] - 7) & (yy > 6) & (yy < reference.shape[0] - 7)
    yy, xx = yy[keep][::7], xx[keep][::7]
    if len(xx) < 100:
        return False
    target = gray_ref[yy, xx]
    def score(dx, dy):
        delta = gray_now[yy + dy, xx + dx] - target
        return float(np.mean(np.abs(delta - np.median(delta))))
    original = score(0, 0)
    best = min((score(dx, dy), dx, dy) for dy in (-6, -4, -2, 0, 2, 4, 6) for dx in (-6, -4, -2, 0, 2, 4, 6))
    return (best[1] != 0 or best[2] != 0) and original - best[0] > 1.5 and best[0] < original * .78


def debug_image(reference, current, mask, difference, selected, result):
    width, height = current.shape[1], current.shape[0]
    panel_width = min(width, 384)
    panel_height = round(height * panel_width / width)
    canvas = Image.new("RGB", (panel_width * 3, panel_height + 28), (20, 20, 20))
    amount = np.clip(difference.astype(np.float32) * 5 / 255, 0, .85) * (mask > 0)
    heat = (current * (1 - amount[:, :, None]) + np.array([255, 20, 20]) * amount[:, :, None]).astype(np.uint8)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for index, array in enumerate((reference.copy(), current.copy(), heat)):
        cv2.drawContours(array, contours, -1, (40, 220, 80), 2)
        canvas.paste(Image.fromarray(array).resize((panel_width, panel_height), Image.Resampling.BILINEAR), (index * panel_width, 28))
    draw = ImageDraw.Draw(canvas)
    draw.text((6, 6), "Empty reference " + selected[:40], fill="white")
    draw.text((panel_width + 6, 6), "Current: " + result, fill="white")
    draw.text((panel_width * 2 + 6, 6), "Normalized difference (amplified)", fill="white")
    for quality_value in (78, 60, 40):
        output = io.BytesIO()
        canvas.save(output, format="JPEG", quality=quality_value)
        if len(output.getvalue()) <= MAX_DEBUG_BYTES:
            return output.getvalue()
    return None


def compare(reference, frames, mask, region, anchors, outside):
    ref_quality = quality(reference, region)
    if bad_quality(ref_quality):
        return {"failure": "The empty reference is too dark, washed out or featureless to verify the bed."}
    processed_ref = preprocess(reference, mask)
    ref_fine = cv2.GaussianBlur(reference, (3, 3), .5).astype(np.float32)
    reports, hard_masks, differences = [], [], []
    for frame in frames:
        q = quality(frame, region)
        if bad_quality(q):
            return {"failure": "The current bed view is too dark, overexposed or obstructed."}
        if q["edge"] < ref_quality["edge"] * .48:
            return {"failure": "Bed detail is lost; blur, a missing plate or an obstruction prevents verification."}
        if pose_moved(reference, frame, anchors):
            return {"failure": "Camera or bed pose moved relative to the confirmed empty reference."}
        fine = cv2.GaussianBlur(frame, (3, 3), .5).astype(np.float32)
        bias = np.median((fine - ref_fine)[anchors], axis=0)
        if float(np.max(np.abs(bias))) > 10:
            return {"failure": "Lighting or exposure changed too much to verify the bed."}
        residual = np.max(np.abs(fine - ref_fine - bias), axis=2)
        if np.any(outside) and (float(np.mean(residual[outside])) > 10 or float(np.mean(residual[outside] >= 18)) > .12):
            return {"failure": "The camera background changed; pose, lighting or a blocked view needs checking."}
        hard = (residual >= 18) & region
        soft = (residual >= 7) & region
        difference = cv2.absdiff(processed_ref, preprocess(frame, mask))
        difference_percent = float(np.mean(difference[region]) / 255 * 100)
        report = {"differencePercent": round(difference_percent, 4), "changedFraction": round(float(np.mean(hard[region])), 6),
                  "smallDifferenceFraction": round(float(np.mean(soft[region])), 6), "largestChangePixels": largest_component(hard),
                  "largestSmallChangePixels": largest_component(soft),
                  "meanFineDifference": round(float(np.mean(residual[region])), 3)}
        if report["changedFraction"] > .30:
            return {"failure": "A large part of the bed view changed; the plate, pose or camera coverage cannot be verified."}
        reports.append(report)
        hard_masks.append(hard)
        differences.append(difference)
    return {"reports": reports, "persistent": largest_component(np.logical_and.reduce(hard_masks)),
            "difference": differences[-1], "score": max(report["differencePercent"] for report in reports)}


def inspect(request):
    frames = request.get("frames")
    if not isinstance(frames, list) or not 3 <= len(frames) <= 5:
        return answer("unavailable", "Three to five fresh camera frames are required.")
    references = request.get("references", [{"id": "legacy", "image": request.get("reference")}])
    if not isinstance(references, list) or not 1 <= len(references) <= 5:
        return answer("unavailable", "One to five physically confirmed empty references are required.")
    try:
        ids = [reference["id"] for reference in references]
        if len(set(ids)) != len(ids) or any(not isinstance(value, str) or re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", value) is None for value in ids):
            raise ValueError("Invalid reference identifiers")
        decoded_refs = [decode(reference["image"]) for reference in references]
        decoded_frames = [decode(frame) for frame in frames]
        if sum(len(data) for _, data in decoded_refs + decoded_frames) > 24 * 1024 * 1024:
            raise ValueError("Oversized total input")
        if len({hashlib.sha256(data).digest() for _, data in decoded_frames}) == 1:
            return answer("inconclusive", "The camera returned identical frames; capture freshness cannot be verified.")
        original_size = decoded_refs[0][0].size
        if any(image.size != original_size for image, _ in decoded_refs + decoded_frames):
            return answer("inconclusive", "Camera dimensions or orientation changed; recalibrate the empty references.")
        ratio = min(640 / original_size[0], 480 / original_size[1], 1)
        size = (round(original_size[0] * ratio), round(original_size[1] * ratio))
        arrays = [np.array(image.resize(size, Image.Resampling.BILINEAR)) for image, _ in decoded_refs + decoded_frames]
        ref_arrays, frame_arrays = arrays[:len(references)], arrays[len(references):]
        mask, explicit = polygon_mask(size, request.get("bedPolygon"))
    except Exception:
        return answer("unavailable", "A camera image, reference or calibrated bed region could not be decoded safely.")
    region = mask > 0
    region[:2, :] = region[-2:, :] = region[:, :2] = region[:, -2:] = False
    outside = mask == 0
    outside[:7, :] = outside[-7:, :] = outside[:, :7] = outside[:, -7:] = False
    if int(np.sum(region)) < 1000:
        return answer("inconclusive", "Too little bed area is visible for local comparison.")
    anchors = outside if np.sum(outside) >= np.sum(region) * .15 else region
    coverage = request.get("coverageValidated") is True and explicit
    metrics = {"comparisonWidth": size[0], "comparisonHeight": size[1], "regionPixels": int(np.sum(region)),
               "regionExplicit": explicit, "coverageValidated": coverage, "referenceCount": len(references),
               "method": "bambuddy-blur-normalize-difference-with-quality-guards",
               "clearBelowDifferencePercent": CLEAR_DIFFERENCE_PERCENT, "occupiedAboveDifferencePercent": OCCUPIED_DIFFERENCE_PERCENT}
    candidates = [compare(reference, frame_arrays, mask, region, anchors, outside) for reference in ref_arrays]
    valid = [(candidate["score"], index, candidate) for index, candidate in enumerate(candidates) if "failure" not in candidate]
    if not valid:
        return answer("inconclusive", candidates[0]["failure"], metrics, coverage)
    _, selected_index, candidate = min(valid, key=lambda value: value[0])
    selected = ids[selected_index]
    reports = candidate["reports"]
    metrics.update({"frames": reports, "persistentChangePixels": candidate["persistent"],
                    "referenceScores": [{"id": ids[index], "differencePercent": round(item["score"], 4)} for index, item in enumerate(candidates) if "failure" not in item]})
    minimum_object = max(20, math.ceil(np.sum(region) * .002))
    metrics["minimumObjectPixels"] = minimum_object
    result, reason = "inconclusive", "Small or inconsistent changes are visible; the bed cannot be confirmed empty."
    if candidate["persistent"] >= minimum_object and all(report["differencePercent"] > OCCUPIED_DIFFERENCE_PERCENT and report["changedFraction"] >= .004 for report in reports):
        result, reason = "occupied", "A persistent object-sized change is visible in the comparison area; a part or other object may remain on the bed."
    elif any(CLEAR_DIFFERENCE_PERCENT <= report["differencePercent"] <= OCCUPIED_DIFFERENCE_PERCENT for report in reports):
        reason = "The image difference is near the detection threshold; the bed cannot be confirmed empty."
    elif all(report["differencePercent"] < CLEAR_DIFFERENCE_PERCENT and report["largestChangePixels"] == 0 and report["largestSmallChangePixels"] == 0 and report["meanFineDifference"] <= 1.5 for report in reports):
        if coverage:
            result, reason = "clear", "The validated visible bed region matches a confirmed empty reference within image thresholds. Small or hidden objects can still be missed."
        else:
            reason = "The visible comparison area looks unchanged, but its bed region and full-bed coverage have not been validated. Manual confirmation is still required."
    diagnostic = debug_image(ref_arrays[selected_index], frame_arrays[-1], mask, candidate["difference"], selected, result)
    return answer(result, reason, metrics, coverage, selected, diagnostic)


def main():
    if sys.argv[1:] == ["--self-test"]:
        installed = {"pillow": PIL.__version__, "opencv": cv2.__version__, "numpy": np.__version__}
        print(json.dumps({"ready": installed == DEPENDENCIES, "provider": PROVIDER, "dependencies": installed}))
        return
    payload = sys.stdin.buffer.read(36 * 1024 * 1024 + 1)
    try:
        if len(payload) > 36 * 1024 * 1024:
            raise ValueError("Oversized request")
        request = json.loads(payload)
        if not isinstance(request, dict):
            raise ValueError("Invalid request")
        value = inspect(request)
    except Exception:
        value = answer("unavailable", "The local image analyzer could not process the camera request.")
    print(json.dumps(value, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
