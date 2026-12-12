// Rebound
// Move layers between a precomp and the comp that contains it, without anything moving.
//
//   Precompose in Place   - precomposes the selected layers into a comp cropped to their
//                          combined bounds (plus padding) and puts it back exactly where
//                          the layers were. Made for rigs: arms, legs and a head from
//                          Illustrator / Photoshop can be grouped without anything moving.
//   Draw Bounds           - draws the bounds (and padded bounds) as a shape layer.
//   Crop Comp to Bounds   - resizes the comp to the bounds, shifting everything to match.
//
//   Breakup Selected     - the reverse of Precompose in Place. Run it from INSIDE a precomp: the selected layers are pulled out
//                          and dropped into the enclosing comp, right above the precomp
//                          layer, looking exactly the same.
//   Breakup Precomp Layer - select a precomp layer: all of its layers are spilled into the
//                          comp you're in, optionally removing the precomp layer.
//
// How it stays put: a layer inside a precomp lives in the precomp's coordinate space, and
// the precomp layer's own transform (position, scale, rotation, parenting) maps that space
// into the enclosing comp. On the way out, the precomp layer's transform is multiplied into
// the layer's own, then split back into position / rotation / scale. Parenting between the
// layers you move is kept. If anything involved is animated, the result is baked to a
// keyframe per frame, because combined motion isn't linear.
//
// If a moved layer is parented to a layer that stays behind, you're asked whether to
// replace that parent with a null (it follows the original, live) or to bake the parent's
// motion into the layer.
//
// 2D layers only. Needs After Effects CC 2014 or later (copyToComp, setParentWithJump).
//
// Layout: 1. CORE (pure math)  2. AE access  3. Breakup  4. UI
// ExtendScript is ES3: no Array.indexOf, String.trim, let/const, JSON.

// ============================================================================
// 1. CORE (no AE objects)
// ============================================================================
//#CORE-BEGIN
var ReboundCore = (function () {

    // Affine matrix { a, b, c, d, e, f }:  x' = a*x + c*y + e,   y' = b*x + d*y + f

    // Layer transform t = { anchor:[x,y], position:[x,y], scale:[sx,sy] percent, rotation: degrees }
    // as a matrix. Same order as After Effects: anchor offset, scale, rotate, position.
    function fromTransform(t) {
        var r = t.rotation * Math.PI / 180;
        var cs = Math.cos(r), sn = Math.sin(r);
        var sx = t.scale[0] / 100, sy = t.scale[1] / 100;
        var a = cs * sx, b = sn * sx, c = -sn * sy, d = cs * sy;
        return {
            a: a, b: b, c: c, d: d,
            e: t.position[0] - (a * t.anchor[0] + c * t.anchor[1]),
            f: t.position[1] - (b * t.anchor[0] + d * t.anchor[1])
        };
    }

    // m1 after m2 (m2 is applied to the point first)
    function multiply(m1, m2) {
        return {
            a: m1.a * m2.a + m1.c * m2.b,
            b: m1.b * m2.a + m1.d * m2.b,
            c: m1.a * m2.c + m1.c * m2.d,
            d: m1.b * m2.c + m1.d * m2.d,
            e: m1.a * m2.e + m1.c * m2.f + m1.e,
            f: m1.b * m2.e + m1.d * m2.f + m1.f
        };
    }

    function apply(m, p) {
        return [m.a * p[0] + m.c * p[1] + m.e, m.b * p[0] + m.d * p[1] + m.f];
    }

    // Combined matrix of a layer and its chain of ancestors: chain = [layer, parent, grandparent...]
    function chainMatrix(transforms) {
        var m = fromTransform(transforms[0]);
        for (var i = 1; i < transforms.length; i++) m = multiply(fromTransform(transforms[i]), m);
        return m;
    }

    // Split a matrix back into position / rotation / scale, keeping the layer's anchor.
    // Returns { position, rotation, scale, skewed, degenerate }. A matrix with shear
    // (non-uniform scale on a parent above a rotated child) can't be written as a layer
    // transform: `skewed` is set and the values are the closest fit.
    function decompose(m, anchor) {
        var sx = Math.sqrt(m.a * m.a + m.b * m.b);
        var out = { position: apply(m, anchor), rotation: 0, scale: [100, 100], skewed: false, degenerate: false };
        if (sx < 1e-9) { out.degenerate = true; return out; }

        var det = m.a * m.d - m.b * m.c;
        var sy = det / sx;
        var len1 = Math.sqrt(m.c * m.c + m.d * m.d);
        out.rotation = Math.atan2(m.b, m.a) * 180 / Math.PI;
        out.scale = [sx * 100, sy * 100];
        out.skewed = Math.abs(m.a * m.c + m.b * m.d) > 1e-4 * sx * Math.max(len1, 1e-9);
        return out;
    }

    // Keep an angle within 180 degrees of the previous one (no sudden 360 flips between keys)
    function unwrapAngle(previous, angle) {
        while (angle - previous > 180) angle -= 360;
        while (angle - previous < -180) angle += 360;
        return angle;
    }

    // Times from start up to (not including) end, one per frame, plus the last frame
    function frameTimes(start, end, frameDuration) {
        var times = [];
        if (!(end > start)) return [start];
        var n = Math.max(1, Math.round((end - start) / frameDuration));
        for (var i = 0; i < n; i++) times.push(start + i * frameDuration);
        return times;
    }

    return {
        fromTransform: fromTransform,
        multiply: multiply,
        apply: apply,
        chainMatrix: chainMatrix,
        decompose: decompose,
        unwrapAngle: unwrapAngle,
        frameTimes: frameTimes
    };
})();

var BoundsCore = (function () {

    // t = { anchor:[x,y], position:[x,y], scale:[sx,sy] (percent), rotation: degrees }
    // Maps a point from a layer's own space into its parent's space (or the comp's).
    // Order is the same as After Effects: anchor offset, scale, rotate, then position.
    function transformPoint(t, p) {
        var x = (p[0] - t.anchor[0]) * t.scale[0] / 100;
        var y = (p[1] - t.anchor[1]) * t.scale[1] / 100;
        var r = t.rotation * Math.PI / 180;
        var c = Math.cos(r), s = Math.sin(r);
        return [x * c - y * s + t.position[0], x * s + y * c + t.position[1]];
    }

    // chain = transforms from the layer up through its parents: [layer, parent, grandparent...]
    function toComp(chain, p) {
        for (var i = 0; i < chain.length; i++) p = transformPoint(chain[i], p);
        return p;
    }

    // rect = { left, top, width, height } as returned by sourceRectAtTime
    function rectCorners(rect) {
        return [
            [rect.left, rect.top],
            [rect.left + rect.width, rect.top],
            [rect.left + rect.width, rect.top + rect.height],
            [rect.left, rect.top + rect.height]
        ];
    }

    function emptyBounds() {
        return { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    }

    function isEmpty(b) {
        return !(b.right > b.left && b.bottom > b.top);
    }

    function extendBounds(b, p) {
        if (p[0] < b.left) b.left = p[0];
        if (p[0] > b.right) b.right = p[0];
        if (p[1] < b.top) b.top = p[1];
        if (p[1] > b.bottom) b.bottom = p[1];
    }

    // Grow by `amount` pixels and snap outward to whole pixels, so the crop is an integer
    // size and an integer offset (nothing gets resampled by a half-pixel shift).
    function padBox(b, amount) {
        var box = {
            left: Math.floor(b.left - amount),
            top: Math.floor(b.top - amount),
            right: Math.ceil(b.right + amount),
            bottom: Math.ceil(b.bottom + amount)
        };
        box.width = box.right - box.left;
        box.height = box.bottom - box.top;
        return box;
    }

    // Times to sample between start and end (seconds), at most maxSamples of them,
    // never closer together than one frame
    function sampleTimes(start, end, frameDuration, maxSamples) {
        var times = [];
        if (!(end > start)) return [start];
        var step = Math.max(frameDuration, (end - start) / maxSamples);
        for (var t = start; t < end; t += step) times.push(t);
        times.push(Math.max(start, end - frameDuration)); // the last frame
        return times;
    }

    return {
        transformPoint: transformPoint,
        toComp: toComp,
        rectCorners: rectCorners,
        emptyBounds: emptyBounds,
        isEmpty: isEmpty,
        extendBounds: extendBounds,
        padBox: padBox,
        sampleTimes: sampleTimes
    };
})();
//#CORE-END


// ============================================================================
// 2. AFTER EFFECTS ACCESS
// ============================================================================

var MAX_BAKE_FRAMES = 6000;

function readTransform(layer, time) {
    var tr = layer.transform;
    var pos;
    if (tr.position.dimensionsSeparated) {
        pos = [tr.property("ADBE Position_0").valueAtTime(time, false),
               tr.property("ADBE Position_1").valueAtTime(time, false)];
    } else {
        pos = tr.position.valueAtTime(time, false);
    }
    var anchor = tr.anchorPoint.valueAtTime(time, false);
    var scale = tr.scale.valueAtTime(time, false);
    return {
        anchor: [anchor[0], anchor[1]],
        position: [pos[0], pos[1]],
        scale: [scale[0], scale[1]],
        rotation: tr.rotation.valueAtTime(time, false)
    };
}

function propIsAnimated(prop) {
    return prop.numKeys > 0 || prop.expressionEnabled;
}

function transformIsAnimated(layer) {
    var tr = layer.transform;
    var props = [tr.anchorPoint, tr.scale, tr.rotation];
    if (tr.position.dimensionsSeparated) {
        props.push(tr.property("ADBE Position_0"), tr.property("ADBE Position_1"));
    } else {
        props.push(tr.position);
    }
    for (var i = 0; i < props.length; i++) if (propIsAnimated(props[i])) return true;
    return false;
}

function is3D(layer) {
    return (layer instanceof CameraLayer) || (layer instanceof LightLayer) || (layer.threeDLayer === true);
}

// Names of 3D layers / cameras / lights among these layers and all their parents
function find3D(layers) {
    var bad = [];
    for (var i = 0; i < layers.length; i++) {
        var l = layers[i];
        while (l) {
            if (is3D(l)) { bad.push(l.name); break; }
            l = l.parent;
        }
    }
    return bad;
}

function listNames(names, max) {
    var shown = names.slice(0, max);
    return shown.join("\n") + (names.length > max ? "\n...and " + (names.length - max) + " more" : "");
}

function exprString(s) {
    return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Every layer in the project that uses `comp` as its source: [{ comp, layer }]
function findInstances(comp) {
    var found = [];
    for (var i = 1; i <= app.project.numItems; i++) {
        var item = app.project.item(i);
        if (!(item instanceof CompItem)) continue;
        for (var j = 1; j <= item.numLayers; j++) {
            var l = item.layer(j);
            if (l.source && l.source.id === comp.id) found.push({ comp: item, layer: l });
        }
    }
    return found;
}

// Copy a transform property (keyframes, easing and expression included) onto another layer's
function copyProp(src, dst) {
    if (src.expressionEnabled) { dst.expression = src.expression; return; }
    if (src.numKeys === 0) { dst.setValue(src.value); return; }

    var k;
    for (k = 1; k <= src.numKeys; k++) dst.setValueAtTime(src.keyTime(k), src.keyValue(k));
    for (k = 1; k <= src.numKeys; k++) {
        try {
            var inType = src.keyInInterpolationType(k), outType = src.keyOutInterpolationType(k);
            dst.setInterpolationTypeAtKey(k, inType, outType);
            if (inType === KeyframeInterpolationType.BEZIER || outType === KeyframeInterpolationType.BEZIER) {
                dst.setTemporalEaseAtKey(k, src.keyInTemporalEase(k), src.keyOutTemporalEase(k));
                dst.setTemporalContinuousAtKey(k, src.keyTemporalContinuous(k));
                dst.setTemporalAutoBezierAtKey(k, src.keyTemporalAutoBezier(k));
            }
            if (src.isSpatial) {
                dst.setSpatialTangentsAtKey(k, src.keyInSpatialTangent(k), src.keyOutSpatialTangent(k));
                dst.setSpatialContinuousAtKey(k, src.keySpatialContinuous(k));
                dst.setSpatialAutoBezierAtKey(k, src.keySpatialAutoBezier(k));
            }
        } catch (e) {}
    }
}

// A null that has exactly the same local transform as `srcLayer` (independent copy)
function makeTransformCopyNull(comp, srcLayer, name) {
    var n = comp.layers.addNull();
    n.name = name;
    var s = srcLayer.transform, d = n.transform;
    copyProp(s.anchorPoint, d.anchorPoint);
    if (s.position.dimensionsSeparated) {
        d.position.dimensionsSeparated = true;
        copyProp(s.property("ADBE Position_0"), d.property("ADBE Position_0"));
        copyProp(s.property("ADBE Position_1"), d.property("ADBE Position_1"));
    } else {
        copyProp(s.position, d.position);
    }
    copyProp(s.scale, d.scale);
    copyProp(s.rotation, d.rotation);
    return n;
}

// A null whose transform is a live link to `target` (a layer in another comp)
function makeLinkedNull(comp, targetComp, target, name, timeOffset) {
    var n = comp.layers.addNull();
    n.name = name;
    var ref = "comp(" + exprString(targetComp.name) + ").layer(" + exprString(target.name) + ").transform.";
    var at = timeOffset !== 0 ? "time - (" + timeOffset + ")" : "time";
    var d = n.transform;
    d.anchorPoint.expression = ref + "anchorPoint.valueAtTime(" + at + ")";
    d.position.expression = ref + "position.valueAtTime(" + at + ")";
    d.scale.expression = ref + "scale.valueAtTime(" + at + ")";
    d.rotation.expression = ref + "rotation.valueAtTime(" + at + ")";
    return n;
}

function clearProp(prop) {
    while (prop.numKeys > 0) prop.removeKey(prop.numKeys);
    try { if (prop.expression !== "") prop.expression = ""; } catch (e) {}
}

// Replace a layer's position / scale / rotation with computed values.
// samples: [{ time, position, rotation, scale }]; one sample = a constant value.
function writeTransform(layer, samples) {
    var tr = layer.transform;
    if (tr.position.dimensionsSeparated) tr.position.dimensionsSeparated = false;
    var props = [tr.position, tr.scale, tr.rotation];
    for (var p = 0; p < props.length; p++) clearProp(props[p]);

    if (samples.length === 1) {
        tr.position.setValue(samples[0].position);
        tr.scale.setValue(samples[0].scale);
        tr.rotation.setValue(samples[0].rotation);
        return;
    }
    for (var i = 0; i < samples.length; i++) {
        tr.position.setValueAtTime(samples[i].time, samples[i].position);
        tr.scale.setValueAtTime(samples[i].time, samples[i].scale);
        tr.rotation.setValueAtTime(samples[i].time, samples[i].rotation);
    }
}



// ---------- Bounds and precompose in place ----------
var MAX_BOUNDS_SAMPLES = 100;

// Transforms of a layer and all its parents at a time, layer first
function transformChain(layer, time) {
    var chain = [];
    var l = layer;
    while (l) {
        chain.push(readTransform(l, time));
        l = l.parent;
    }
    return chain;
}

// Layers that shouldn't define the box (they still get precomposed)
function isBoundsLayer(layer) {
    if (layer instanceof CameraLayer || layer instanceof LightLayer) return false;
    if (layer.nullLayer === true) return false;
    if (layer.adjustmentLayer === true) return false;
    return true;
}

function layerSpan(layers) {
    var start = Infinity, end = -Infinity;
    for (var i = 0; i < layers.length; i++) {
        if (layers[i].inPoint < start) start = layers[i].inPoint;
        if (layers[i].outPoint > end) end = layers[i].outPoint;
    }
    return { start: start, end: end };
}

// Combined bounds of layers in comp space.
// opts: { includeExtents: bool, overTime: bool }
function computeBounds(comp, layers, opts) {
    var span = layerSpan(layers);
    var times = opts.overTime
        ? BoundsCore.sampleTimes(Math.max(0, span.start), Math.min(comp.duration, span.end), comp.frameDuration, MAX_BOUNDS_SAMPLES)
        : [comp.time];

    var bounds = BoundsCore.emptyBounds();
    for (var t = 0; t < times.length; t++) {
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            if (!isBoundsLayer(layer)) continue;
            if (times[t] < layer.inPoint || times[t] >= layer.outPoint) continue; // not on screen then

            var rect;
            try { rect = layer.sourceRectAtTime(times[t], opts.includeExtents); } catch (e) { continue; }
            if (!rect || !(rect.width > 0 || rect.height > 0)) continue;

            var chain = transformChain(layer, times[t]);
            var corners = BoundsCore.rectCorners(rect);
            for (var c = 0; c < corners.length; c++) {
                BoundsCore.extendBounds(bounds, BoundsCore.toComp(chain, corners[c]));
            }
        }
    }
    return bounds;
}

function selectedOrAllLayers(comp) {
    var sel = comp.selectedLayers;
    if (sel.length > 0) return sel;
    var all = [];
    for (var i = 1; i <= comp.numLayers; i++) all.push(comp.layer(i));
    return all;
}

// Move a position property by (-dx, -dy), including keyframes. Notes anything it can't move.
function shiftProp(prop, dx, dy, layer, notes) {
    if (prop.expressionEnabled) {
        notes.push(layer.name + ": position is driven by an expression and wasn't offset");
        return;
    }
    var isNumber = (typeof prop.value === "number");
    var isX = (prop.matchName === "ADBE Position_0"); // separated X/Y properties are plain numbers
    function shifted(v) {
        if (isNumber) return v - (isX ? dx : dy);
        var out = [v[0] - dx, v[1] - dy];
        for (var k = 2; k < v.length; k++) out.push(v[k]);
        return out;
    }
    if (prop.numKeys > 0) {
        for (var i = 1; i <= prop.numKeys; i++) prop.setValueAtKey(i, shifted(prop.keyValue(i)));
    } else {
        prop.setValue(shifted(prop.value));
    }
}

// Slide a top-level layer so that content at (dx, dy) ends up at (0, 0)
function shiftLayer(layer, dx, dy, notes) {
    var tr = layer.transform;
    if (tr.position.dimensionsSeparated) {
        shiftProp(tr.property("ADBE Position_0"), dx, 0, layer, notes);
        shiftProp(tr.property("ADBE Position_1"), 0, dy, layer, notes);
    } else {
        shiftProp(tr.position, dx, dy, layer, notes);
    }
}

function shiftTopLevelLayers(comp, dx, dy, notes) {
    for (var i = 1; i <= comp.numLayers; i++) {
        var layer = comp.layer(i);
        if (layer.parent === null) shiftLayer(layer, dx, dy, notes);
    }
}

// Layers outside the selection that are parented to it, or are parents of it
function parentLinkedOutsiders(comp, selected) {
    var inSel = {};
    var i;
    for (i = 0; i < selected.length; i++) inSel[selected[i].index] = true;

    var outsiders = {}, names = [];
    function add(l) {
        if (!inSel[l.index] && !outsiders[l.index]) { outsiders[l.index] = l; names.push(l.name); }
    }
    for (i = 0; i < selected.length; i++) {
        if (selected[i].parent) add(selected[i].parent);
    }
    for (i = 1; i <= comp.numLayers; i++) {
        var l = comp.layer(i);
        if (l.parent && inSel[l.parent.index] && !inSel[l.index]) add(l);
    }
    var list = [];
    for (var k in outsiders) if (outsiders.hasOwnProperty(k)) list.push(outsiders[k]);
    return { layers: list, names: names };
}

function findPrecompLayer(comp, precomp) {
    for (var i = 1; i <= comp.numLayers; i++) {
        var l = comp.layer(i);
        if (l.source && l.source.id === precomp.id) return l;
    }
    return null;
}


// ============================================================================
// 3. BREAKUP
// ============================================================================

// Move `layers` (top-level choice of the user, layers of comp `src`) into comp `dest`,
// just above `precompLayer` (the layer in `dest` whose source is `src`).
// opts: { keepOriginals, ancestorMode: "null" | "bake" }
// Returns { moved: [new layers], notes: [strings] }
function breakup(src, layers, dest, precompLayer, opts) {
    var notes = [];
    var i, j;

    // ---- what's in the move, by index in src ----
    var sorted = layers.slice(0);
    sorted.sort(function (x, y) { return x.index - y.index; });
    var inSet = {};
    for (i = 0; i < sorted.length; i++) inSet[sorted[i].index] = true;

    var offset = precompLayer.startTime; // src time 0 sits here in dest
    var copies = {};                      // src index -> new layer in dest
    var standIns = {};                    // src index -> stand-in null for a parent left behind
    var pCopyNull = null;                 // null that carries the precomp layer's transform

    function getPCopyNull() {
        if (!pCopyNull) {
            pCopyNull = makeTransformCopyNull(dest, precompLayer, "Rebound - " + precompLayer.name + " transform");
            if (precompLayer.parent) pCopyNull.setParentWithJump(precompLayer.parent);
            pCopyNull.moveBefore(precompLayer);
        }
        return pCopyNull;
    }

    // ---- 1. copy the layers across, keeping their stacking order, just above the precomp layer ----
    for (i = 0; i < sorted.length; i++) {
        sorted[i].copyToComp(dest);
        var c = dest.layer(1);
        c.moveBefore(precompLayer);
        if (offset !== 0) c.startTime = c.startTime + offset;
        try { // don't outlive the precomp layer's own span
            if (c.inPoint < precompLayer.inPoint) c.inPoint = precompLayer.inPoint;
            if (c.outPoint > precompLayer.outPoint) c.outPoint = precompLayer.outPoint;
        } catch (e) {}
        copies[sorted[i].index] = c;
    }

    // ---- 2. wire up parents ----
    function standInFor(x) {
        if (standIns[x.index]) return standIns[x.index];
        var n = makeLinkedNull(dest, src, x, "Parent - " + x.name, offset);
        n.moveBefore(precompLayer);
        standIns[x.index] = n;

        // This stand-in sits under whatever x sat under
        if (!x.parent) n.setParentWithJump(getPCopyNull());
        else if (inSet[x.parent.index]) n.setParentWithJump(copies[x.parent.index]);
        else n.setParentWithJump(standInFor(x.parent));
        return n;
    }

    for (i = 0; i < sorted.length; i++) {
        var q = sorted[i];
        var qCopy = copies[q.index];

        // Walk up through layers that are staying behind
        var ancestors = [];
        var up = q.parent;
        while (up && !inSet[up.index]) { ancestors.push(up); up = up.parent; }
        var reentry = up; // a moved layer above them, or null

        if (ancestors.length === 0 && reentry) { // plain child of another moved layer
            qCopy.setParentWithJump(copies[reentry.index]);
            continue;
        }

        if (ancestors.length > 0 && opts.ancestorMode === "null") {
            qCopy.setParentWithJump(standInFor(ancestors[0]));
            continue;
        }

        // Otherwise this layer's transform has to absorb everything above it:
        // the ancestors that stay behind, and (if nothing moved is above it) the precomp layer.
        var includeP = !reentry;
        var chainLayers = [q].concat(ancestors);

        var animated = transformIsAnimated(q) || (includeP && transformIsAnimated(precompLayer));
        for (j = 0; j < ancestors.length && !animated; j++) animated = transformIsAnimated(ancestors[j]);

        var times;
        if (animated) {
            var start = Math.max(0, q.inPoint), end = Math.min(src.duration, q.outPoint);
            times = ReboundCore.frameTimes(start, end, dest.frameDuration);
            if (times.length > MAX_BAKE_FRAMES) {
                times = times.slice(0, MAX_BAKE_FRAMES);
                notes.push(q.name + ": very long, baked only the first " + MAX_BAKE_FRAMES + " frames");
            }
        } else {
            times = [Math.max(0, q.inPoint)];
        }

        var samples = [], skewed = false, degenerate = false, prevRot = null;
        for (var t = 0; t < times.length; t++) {
            var tSrc = times[t], tDest = tSrc + offset;
            var transforms = [];
            for (j = 0; j < chainLayers.length; j++) transforms.push(readTransform(chainLayers[j], tSrc));
            var m = ReboundCore.chainMatrix(transforms);
            if (includeP) m = ReboundCore.multiply(ReboundCore.fromTransform(readTransform(precompLayer, tDest)), m);

            var anchor = readTransform(q, tSrc).anchor;
            var d = ReboundCore.decompose(m, anchor);
            if (d.skewed) skewed = true;
            if (d.degenerate) degenerate = true;
            if (prevRot !== null) d.rotation = ReboundCore.unwrapAngle(prevRot, d.rotation);
            prevRot = d.rotation;
            samples.push({ time: tDest, position: d.position, rotation: d.rotation, scale: d.scale });
        }

        if (skewed && includeP && ancestors.length === 0) {
            // Exact only with a helper: keep the layer's own values and hang it off a copy of the precomp layer's transform
            qCopy.setParentWithJump(getPCopyNull());
            notes.push(q.name + ": the precomp layer's non-uniform scale can't be folded into the layer, so it hangs from the null \"" + pCopyNull.name + "\"");
            continue;
        }
        if (degenerate) notes.push(q.name + ": scaled to zero at some point; its position may not match there");
        if (skewed) notes.push(q.name + ": has skew from its parents that layers can't hold; shown as the closest fit");

        writeTransform(qCopy, samples);
        if (animated) notes.push(q.name + ": motion baked to a keyframe per frame");
        if (includeP) { if (precompLayer.parent) qCopy.setParentWithJump(precompLayer.parent); }
        else qCopy.setParentWithJump(copies[reentry.index]);
    }

    // ---- 3. take the originals out of the precomp ----
    if (!opts.keepOriginals) {
        for (i = 0; i < sorted.length; i++) {
            try { sorted[i].remove(); } catch (e) { notes.push("Couldn't remove " + sorted[i].name + " from the precomp"); }
        }
    }

    var moved = [];
    for (i = 0; i < sorted.length; i++) moved.push(copies[sorted[i].index]);
    return { moved: moved, notes: notes };
}

// Things about the precomp layer that the moved layers won't inherit
function precompLayerWarnings(p) {
    var w = [];
    if (p.transform.opacity.value < 100 || propIsAnimated(p.transform.opacity)) w.push("the precomp layer's opacity");
    if (p.effect && p.effect.numProperties > 0) w.push("effects on the precomp layer");
    if (p.mask && p.mask.numProperties > 0) w.push("masks on the precomp layer");
    if (p.blendingMode !== BlendingMode.NORMAL) w.push("the precomp layer's blending mode");
    if (p.motionBlur === true) w.push("motion blur settings");
    return w;
}

function precompLayerBlockers(p) {
    var b = [];
    if (p.timeRemapEnabled) b.push("time remapping");
    if (p.stretch !== 100) b.push("a time stretch of " + p.stretch + "%");
    return b;
}


// ============================================================================
// 4. UI
// ============================================================================
(function (thisObj) {

    var win = (thisObj instanceof Panel) ? thisObj : new Window("palette", "Rebound", undefined, { resizeable: true });
    win.orientation = "column";
    win.alignChildren = ["fill", "top"];

    // ---------- Precompose in Place ----------
    var panelBounds = win.add("panel", undefined, "Bounds");
    panelBounds.orientation = "column";
    panelBounds.alignChildren = ["fill", "top"];
    panelBounds.margins = 10;

    // Padding
    var groupPad = panelBounds.add("group");
    groupPad.add("statictext", undefined, "Padding (px):");
    var sliderPad = groupPad.add("slider", undefined, 0, 0, 500);
    sliderPad.preferredSize.width = 140;
    var textPad = groupPad.add("edittext", undefined, "0");
    textPad.characters = 5;
    sliderPad.onChanging = function () { textPad.text = String(Math.round(sliderPad.value)); };
    textPad.onChange = function () {
        var n = parseInt(textPad.text, 10);
        if (isNaN(n) || n < 0) { n = 0; textPad.text = "0"; }
        sliderPad.value = Math.min(n, 500);
    };

    // Bounds options
    var groupTime = panelBounds.add("group");
    groupTime.add("statictext", undefined, "Bounds from:");
    var dropTime = groupTime.add("dropdownlist", undefined, ["Current frame", "Whole layer duration"]);
    dropTime.selection = 0;
    dropTime.helpTip = "Whole layer duration samples the bounds across the layers' in/out points, " +
        "so animated parts stay inside the crop.";

    var checkExtents = panelBounds.add("checkbox", undefined, "Include strokes and text box");
    checkExtents.value = true;
    checkExtents.helpTip = "On: shape strokes count toward the bounds. Effects (glows, shadows) never do - use padding.";

    var groupName = panelBounds.add("group");
    groupName.add("statictext", undefined, "Precomp name:");
    var textName = groupName.add("edittext", undefined, "");
    textName.characters = 16;
    textName.helpTip = "Leave blank to name it after the top layer.";

    var buttonPrecomp = panelBounds.add("button", undefined, "Precompose in Place");
    var groupBoundsTools = panelBounds.add("group");
    var buttonDraw = groupBoundsTools.add("button", undefined, "Draw Bounds");
    var buttonCrop = groupBoundsTools.add("button", undefined, "Crop Comp to Bounds");

    // ---------- Breakup ----------
    var panelBreakup = win.add("panel", undefined, "Breakup");
    panelBreakup.orientation = "column";
    panelBreakup.alignChildren = ["fill", "top"];
    panelBreakup.margins = 10;

    var buttonSelected = panelBreakup.add("button", undefined, "Breakup Selected Layers");
    buttonSelected.helpTip = "Run from inside a precomp. Moves the selected layers up into the comp that contains it, without moving them.";
    var buttonWhole = panelBreakup.add("button", undefined, "Breakup Precomp Layer");
    buttonWhole.helpTip = "Select a precomp layer. Spills all of its layers into this comp, without moving them.";

    var checkKeep = panelBreakup.add("checkbox", undefined, "Keep originals (copy instead of move)");
    var checkRemove = panelBreakup.add("checkbox", undefined, "Remove precomp layer after Breakup Precomp Layer");
    checkRemove.value = true;

    // ---------- helpers ----------
    function run(undoName, fn) {
        app.beginUndoGroup(undoName);
        try {
            fn();
        } catch (e) {
            alert("Error: " + e.message + (e.line ? "  (line " + e.line + ")" : ""));
        } finally {
            app.endUndoGroup();
        }
    }

    function requireSupport() {
        var probe = app.project.activeItem;
        if (probe instanceof CompItem && probe.numLayers > 0 &&
            (typeof probe.layer(1).copyToComp !== "function" || typeof probe.layer(1).setParentWithJump !== "function")) {
            alert("Rebound needs After Effects CC 2014 or later.");
            return false;
        }
        return true;
    }

    function askThree(message, label1, label2, label3) {
        var dlg = new Window("dialog", "Rebound");
        dlg.orientation = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.margins = 15;
        var text = dlg.add("statictext", undefined, message, { multiline: true });
        text.preferredSize = [420, 150];
        var row = dlg.add("group");
        row.alignment = "right";
        var answer = 3;
        var b1 = row.add("button", undefined, label1);
        var b2 = row.add("button", undefined, label2);
        var b3 = row.add("button", undefined, label3, { name: "cancel" });
        b1.onClick = function () { answer = 1; dlg.close(); };
        b2.onClick = function () { answer = 2; dlg.close(); };
        b3.onClick = function () { answer = 3; dlg.close(); };
        dlg.show();
        return answer;
    }

    function pickInstance(instances, title) {
        var dlg = new Window("dialog", "Rebound");
        dlg.orientation = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.margins = 15;
        dlg.add("statictext", undefined, title);
        var labels = [];
        for (var i = 0; i < instances.length; i++) labels.push(instances[i].comp.name + "  >  " + instances[i].layer.name);
        var list = dlg.add("dropdownlist", undefined, labels);
        list.selection = 0;
        var row = dlg.add("group");
        row.alignment = "right";
        row.add("button", undefined, "OK", { name: "ok" });
        row.add("button", undefined, "Cancel", { name: "cancel" });
        if (dlg.show() !== 1) return null;
        return instances[list.selection.index];
    }

    // Shared checks and prompts. Returns options for breakup(), or null to stop.
    function confirmMove(src, layers, precompLayer, allowKeepPrompt) {
        var blockers = precompLayerBlockers(precompLayer);
        if (blockers.length > 0) {
            alert("Can't break this precomp up: the precomp layer \"" + precompLayer.name + "\" uses " + blockers.join(" and ") +
                ", which would change when the layers play.");
            return null;
        }

        var bad = find3D(layers.concat([precompLayer]));
        if (bad.length > 0) {
            alert("Rebound only handles 2D layers. These are 3D, cameras or lights (or parented to one):\n\n" + listNames(bad, 8));
            return null;
        }

        var inSet = {}, i;
        for (i = 0; i < layers.length; i++) inSet[layers[i].index] = true;

        var opts = { keepOriginals: checkKeep.value, ancestorMode: "null" };

        // Layers that stay behind but are parented to a layer that's leaving would jump once it's gone
        if (allowKeepPrompt && !opts.keepOriginals) {
            var orphans = [];
            for (i = 1; i <= src.numLayers; i++) {
                var l = src.layer(i);
                if (l.parent && inSet[l.parent.index] && !inSet[l.index]) orphans.push(l);
            }
            if (orphans.length > 0) {
                var names = [];
                for (i = 0; i < orphans.length; i++) names.push(orphans[i].name);
                var a1 = askThree(
                    "These layers are parented to layers you're moving out, but aren't selected:\n\n" + listNames(names, 8) +
                    "\n\nIf the originals are removed, these would jump.",
                    "Include Them", "Copy Only", "Cancel");
                if (a1 === 3) return null;
                if (a1 === 2) opts.keepOriginals = true;
                else {
                    for (i = 0; i < orphans.length; i++) { layers.push(orphans[i]); inSet[orphans[i].index] = true; }
                }
            }
        }

        // Moved layers parented to layers that stay behind
        var staying = {}, stayingNames = [];
        for (i = 0; i < layers.length; i++) {
            var up = layers[i].parent;
            while (up && !inSet[up.index]) {
                if (!staying[up.index]) { staying[up.index] = true; stayingNames.push(up.name); }
                up = up.parent;
            }
        }
        if (stayingNames.length > 0) {
            var a2 = askThree(
                "Some of these layers are parented to layers that will stay in the precomp:\n\n" + listNames(stayingNames, 8) +
                "\n\nReplace those parents with nulls that follow the originals, so the layers keep the same motion? " +
                "Or bake the parents' motion into the layers (they stay put but stop following the parents).",
                "Replace with Nulls", "Bake Into Layers", "Cancel");
            if (a2 === 3) return null;
            opts.ancestorMode = a2 === 1 ? "null" : "bake";
        }

        var bad3D = find3D(layers);
        if (bad3D.length > 0) {
            alert("Rebound only handles 2D layers. These are 3D, cameras or lights (or parented to one):\n\n" + listNames(bad3D, 8));
            return null;
        }
        return opts;
    }

    function finish(result, dest, extraNotes) {
        for (var i = 1; i <= dest.numLayers; i++) dest.layer(i).selected = false;
        for (var j = 0; j < result.moved.length; j++) { try { result.moved[j].selected = true; } catch (e) {} }
        var notes = extraNotes.concat(result.notes);
        if (notes.length > 0) alert("Done, with notes:\n\n" + listNames(notes, 12));
    }

    function cleanName(s) {
        return String(s).replace(/^\s+|\s+$/g, "");
    }

    // ---------- shared setup ----------
    function boundsOptions() {
        return { includeExtents: checkExtents.value, overTime: dropTime.selection.index === 1 };
    }

    function padding() {
        var n = parseInt(textPad.text, 10);
        return (isNaN(n) || n < 0) ? 0 : n;
    }

    // Active comp + the layers to work on, or null after telling the user why not
    function getTarget(needSelection) {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) { alert("Open a composition first."); return null; }
        if (needSelection && comp.selectedLayers.length === 0) { alert("Select the layers first."); return null; }

        var layers = needSelection ? comp.selectedLayers : selectedOrAllLayers(comp);
        var bad = find3D(layers);
        if (bad.length > 0) {
            alert("Rebound only handles 2D layers. These are 3D, cameras or lights (or parented to one):\n\n" + listNames(bad, 8));
            return null;
        }
        return { comp: comp, layers: layers };
    }

    function getBox(target) {
        var bounds = computeBounds(target.comp, target.layers, boundsOptions());
        if (BoundsCore.isEmpty(bounds)) {
            alert("Couldn't find any visible bounds in those layers.");
            return null;
        }
        return { bounds: bounds, box: BoundsCore.padBox(bounds, padding()) };
    }

    function restoreSelection(comp, layers) {
        for (var i = 1; i <= comp.numLayers; i++) comp.layer(i).selected = false;
        for (var j = 0; j < layers.length; j++) { try { layers[j].selected = true; } catch (e) {} }
    }

    function tellNotes(notes) {
        if (notes.length > 0) alert("Done, with notes:\n\n" + listNames(notes, 10));
    }

    // ---------- Precompose in Place ----------
    buttonPrecomp.onClick = function () {
        var target = getTarget(true);
        if (!target) return;
        var comp = target.comp;
        var selected = target.layers;

        // Parent links that cross the selection edge would break (and layers would jump).
        // Offer to pull in the linked layers; repeat in case that exposes more of the rig.
        for (var pass = 0; pass < 10; pass++) {
            var outsiders = parentLinkedOutsiders(comp, selected);
            if (outsiders.layers.length === 0) break;

            var answer = askThree(
                "These layers are parented to / from your selection but aren't selected:\n\n" +
                listNames(outsiders.names, 8) +
                "\n\nPrecomposing without them breaks the parent links and the layers can jump.",
                "Include Them", "Continue Anyway", "Cancel");
            if (answer === 3) return;
            if (answer === 2) break;

            selected = selected.concat(outsiders.layers);
            var bad3D = find3D(selected);
            if (bad3D.length > 0) { alert("Can't include 3D layers or cameras:\n\n" + listNames(bad3D, 8)); return; }
        }

        var notes = [];
        run("Precompose in Place", function () {
            var found = getBox({ comp: comp, layers: selected });
            if (!found) return;
            var box = found.box;
            if (box.width < 1 || box.height < 1 || box.width > 30000 || box.height > 30000) {
                throw new Error("Bounds came out " + box.width + " x " + box.height + " px.");
            }

            var span = layerSpan(selected);
            var indices = [];
            for (var i = 0; i < selected.length; i++) indices.push(selected[i].index);
            indices.sort(function (a, b) { return a - b; });

            var name = cleanName(textName.text);
            if (name === "") {
                var topName = selected[0].name;
                for (var n = 0; n < selected.length; n++) if (selected[n].index < selected[0].index) topName = selected[n].name;
                name = "Precomp " + (topName.length > 26 ? topName.substring(0, 26) : topName);
            }

            // 1) Precompose with everything moved in. The new comp is the same size as the
            //    old one, so every layer keeps exactly the same position inside it.
            var result = comp.layers.precompose(indices, name, true);
            var precomp = null;
            if (result instanceof CompItem) precomp = result;
            else if (typeof result === "number") precomp = comp.layer(result).source;
            if (!precomp) throw new Error("Couldn't find the new precomp.");
            var precompLayer = findPrecompLayer(comp, precomp);
            if (!precompLayer) throw new Error("Couldn't find the precomp layer.");

            // 2) Crop the precomp to the box and slide its top-level layers so they fill it
            precomp.width = box.width;
            precomp.height = box.height;
            shiftTopLevelLayers(precomp, box.left, box.top, notes);

            // 3) Put the precomp layer back so the content lands exactly where it was
            precompLayer.transform.anchorPoint.setValue([box.width / 2, box.height / 2]);
            precompLayer.transform.position.setValue([box.left + box.width / 2, box.top + box.height / 2]);
            precompLayer.transform.scale.setValue([100, 100]);
            precompLayer.transform.rotation.setValue(0);

            // 4) Trim the precomp layer to the span of the layers it replaced
            try {
                precompLayer.inPoint = Math.max(0, span.start);
                precompLayer.outPoint = Math.min(comp.duration, span.end);
            } catch (e) {}

            for (var d = 1; d <= comp.numLayers; d++) comp.layer(d).selected = false;
            precompLayer.selected = true;
        });
        tellNotes(notes);
    };

    // ---------- Draw Bounds ----------
    function addRectGroup(shapeLayer, groupName, box, opacity) {
        var root = shapeLayer.property("ADBE Root Vectors Group");
        var group = root.addProperty("ADBE Vector Group");
        group.name = groupName;
        var contents = group.property("ADBE Vectors Group");

        var rect = contents.addProperty("ADBE Vector Shape - Rect");
        rect.property("ADBE Vector Rect Size").setValue([box.width, box.height]);
        rect.property("ADBE Vector Rect Position").setValue([box.left + box.width / 2, box.top + box.height / 2]);

        var stroke = contents.addProperty("ADBE Vector Graphic - Stroke");
        stroke.property("ADBE Vector Stroke Color").setValue([1, 0, 0]);
        stroke.property("ADBE Vector Stroke Width").setValue(1);
        stroke.property("ADBE Vector Stroke Opacity").setValue(opacity);
    }

    buttonDraw.onClick = function () {
        var target = getTarget(false);
        if (!target) return;
        var originalSelection = target.comp.selectedLayers;

        run("Draw Bounds", function () {
            var found = getBox(target);
            if (!found) return;

            var tight = BoundsCore.padBox(found.bounds, 0);
            var shape = target.comp.layers.addShape();
            shape.name = "Bounding Box";
            shape.transform.anchorPoint.setValue([0, 0]);   // draw in plain comp coordinates
            shape.transform.position.setValue([0, 0]);

            addRectGroup(shape, "Bounds", tight, 50);
            if (padding() > 0) addRectGroup(shape, "Padded Bounds", found.box, 100);

            restoreSelection(target.comp, originalSelection);
        });
    };

    // ---------- Crop Comp to Bounds ----------
    buttonCrop.onClick = function () {
        var target = getTarget(false);
        if (!target) return;
        var comp = target.comp;

        // Cameras and lights anywhere in the comp would need moving too
        var every = [];
        for (var i = 1; i <= comp.numLayers; i++) every.push(comp.layer(i));
        var bad = find3D(every);
        if (bad.length > 0) {
            alert("This comp has 3D layers, cameras or lights, which Rebound can't crop:\n\n" + listNames(bad, 8));
            return;
        }

        var notes = [];
        run("Crop Comp to Bounds", function () {
            var found = getBox(target);
            if (!found) return;
            var box = found.box;
            if (box.width < 4 || box.height < 4 || box.width > 30000 || box.height > 30000) {
                throw new Error("Bounds came out " + box.width + " x " + box.height + " px.");
            }
            var originalSelection = comp.selectedLayers;
            comp.width = box.width;
            comp.height = box.height;
            shiftTopLevelLayers(comp, box.left, box.top, notes);
            restoreSelection(comp, originalSelection);
        });
        tellNotes(notes);
    };

    // ---------- Breakup Selected Layers ----------
    buttonSelected.onClick = function () {
        var src = app.project.activeItem;
        if (!(src instanceof CompItem)) { alert("Open the precomp you want to pull layers out of."); return; }
        if (src.selectedLayers.length === 0) { alert("Select the layers to move up."); return; }
        if (!requireSupport()) return;

        var instances = findInstances(src);
        if (instances.length === 0) { alert("\"" + src.name + "\" isn't used as a precomp in any other comp."); return; }
        var target = instances.length === 1 ? instances[0] : pickInstance(instances, "\"" + src.name + "\" is used more than once. Move the layers into:");
        if (!target) return;

        var layers = src.selectedLayers.slice(0);
        var opts = confirmMove(src, layers, target.layer, true);
        if (!opts) return;

        var warn = precompLayerWarnings(target.layer);
        var extra = warn.length > 0 ? ["Not carried over to the moved layers: " + warn.join(", ")] : [];

        run("Rebound: Breakup Selected Layers", function () {
            var result = breakup(src, layers, target.comp, target.layer, opts);
            finish(result, target.comp, extra);
        });
    };

    // ---------- Breakup Precomp Layer ----------
    buttonWhole.onClick = function () {
        var dest = app.project.activeItem;
        if (!(dest instanceof CompItem)) { alert("Open the comp that contains the precomp layer."); return; }
        var sel = dest.selectedLayers;
        if (sel.length !== 1 || !(sel[0].source instanceof CompItem)) { alert("Select exactly one precomp layer."); return; }
        if (!requireSupport()) return;

        var precompLayer = sel[0];
        var src = precompLayer.source;
        if (src.numLayers === 0) { alert("That precomp is empty."); return; }

        var layers = [];
        for (var i = 1; i <= src.numLayers; i++) layers.push(src.layer(i));

        var opts = confirmMove(src, layers, precompLayer, false);
        if (!opts) return;
        opts.keepOriginals = true; // never touch the precomp itself; it may be used elsewhere

        var warn = precompLayerWarnings(precompLayer);
        var extra = warn.length > 0 ? ["Not carried over to the moved layers: " + warn.join(", ")] : [];
        var remove = checkRemove.value;

        run("Rebound: Breakup Precomp Layer", function () {
            var result = breakup(src, layers, dest, precompLayer, opts);
            if (remove) {
                try { precompLayer.remove(); } catch (e) { extra.push("Couldn't remove the precomp layer"); }
            }
            finish(result, dest, extra);
        });
    };

    if (win instanceof Window) {
        win.center();
        win.show();
    } else {
        win.layout.layout(true);
        win.onResizing = win.onResize = function () { this.layout.resize(); };
    }

})(this);
