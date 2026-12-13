// SnapDragon
// Steps one layer (the "target", e.g. an animated playhead or highlight bracket) from layer
// to layer across a layout, such as the notes in a piece of sheet music. Each step moves the
// target onto the next layer's ANCHOR POINT and sets a position keyframe at the current time.
//
//   1. Pick the target layer (or leave it on "Current Selection").
//   2. Optionally type a Layer Filter so only layers with that text in their name count
//      as stops (e.g. "note").
//   3. Move the time marker to where the target should arrive, press ->, and the target's
//      anchor point lands on the next layer's anchor point in its row, with a keyframe.
//
// Rows and columns: layers within "Row (H)" pixels vertically of the target are in its
// row; layers within "Column (W)" pixels horizontally are in its column (a chord).
//
//   <- ->   previous / next layer in the row.   X only, linear keyframe: the target glides.
//   |<  >|  first / last layer in the row.      X only, jumps there.
//   ^  v    layer above / below in the column.  Y only, jumps there.
//   top bottom  first / last in the column.     Y only, jumps there.
//   Return  first layer of the next row down.   X and Y, jumps there (a new line of music).
//   <k  k>  move the time marker to the previous / next keyframe of the target.
//
// "Jumps" means the keyframe before it is set to hold, so the move happens at the moment
// of the keyframe instead of drifting across the whole interval.
//
// Size to Width: for a highlight bracket (a shape layer). Resizes the target so its width
// matches the layer it's sitting on, keyframed at the current time. The shape is STRETCHED,
// not scaled, so rounded ends and corners keep their shape and the stroke keeps its weight:
//   - rectangles / ellipses get a wider Size (corner roundness is untouched)
//   - bezier paths have the points on each side of the shape's center pushed apart, so the
//     end caps keep their shape and only the middle gets longer
//   - separate pieces (a left cap and a right cap) slide apart
// It grows evenly around the shape's center, so put the bracket's anchor point at its
// center. "Extra width" adds a fixed margin on top of the note's width.
// Tick "Size when stepping" to do this automatically with every step.
//
// Position is split into separate X / Y properties on the target (needed to key X alone).
// 2D layers only.
//
// Layout: 1. CORE (pure math)  2. AE access  3. UI
// ExtendScript is ES3: no Array.indexOf, String.trim, let/const, JSON.

// ============================================================================
// 1. CORE
// ============================================================================
//#CORE-BEGIN
var SnapCore = (function () {

    // Affine matrix { a, b, c, d, e, f }:  x' = a*x + c*y + e,   y' = b*x + d*y + f
    // Layer transform t = { anchor, position, scale (percent), rotation (degrees) }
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

    function multiply(m1, m2) { // m1 after m2
        return {
            a: m1.a * m2.a + m1.c * m2.b, b: m1.b * m2.a + m1.d * m2.b,
            c: m1.a * m2.c + m1.c * m2.d, d: m1.b * m2.c + m1.d * m2.d,
            e: m1.a * m2.e + m1.c * m2.f + m1.e, f: m1.b * m2.e + m1.d * m2.f + m1.f
        };
    }

    function apply(m, p) {
        return [m.a * p[0] + m.c * p[1] + m.e, m.b * p[0] + m.d * p[1] + m.f];
    }

    // transforms = [layer, parent, grandparent ...]  ->  layer space to comp space
    function chainMatrix(transforms) {
        var m = fromTransform(transforms[0]);
        for (var i = 1; i < transforms.length; i++) m = multiply(fromTransform(transforms[i]), m);
        return m;
    }

    // Where a layer's anchor point sits in the comp (just its Position when it has no parent)
    function anchorInComp(transforms) {
        return apply(chainMatrix(transforms), transforms[0].anchor);
    }

    // Turn a movement in comp space into the movement of a layer's Position property, whose
    // values live in the parent's space. parentTransforms = [parent, grandparent ...]
    function toParentSpace(delta, parentTransforms) {
        if (parentTransforms.length === 0) return [delta[0], delta[1]];
        var m = chainMatrix(parentTransforms);
        var det = m.a * m.d - m.b * m.c;
        if (Math.abs(det) < 1e-12) return [delta[0], delta[1]];
        return [(m.d * delta[0] - m.c * delta[1]) / det, (-m.b * delta[0] + m.a * delta[1]) / det];
    }

    // How much a layer's own x-axis is stretched in the comp (scale, including its parents')
    function xScale(transforms) {
        var m = chainMatrix(transforms);
        return Math.sqrt(m.a * m.a + m.b * m.b);
    }

    // Width, in the comp, of a layer's source rect (axis-aligned bounds of its corners)
    function compWidth(rect, transforms) {
        var m = chainMatrix(transforms);
        var xs = [rect.left, rect.left + rect.width], ys = [rect.top, rect.top + rect.height];
        var min = Infinity, max = -Infinity;
        for (var i = 0; i < 2; i++) {
            for (var j = 0; j < 2; j++) {
                var x = apply(m, [xs[i], ys[j]])[0];
                if (x < min) min = x;
                if (x > max) max = x;
            }
        }
        return max - min;
    }

    // ---- stretching a shape wider without scaling it ----
    // Everything left of `center` moves left by delta/2, everything right moves right by
    // delta/2, so the total width grows by delta and each end keeps its exact shape.
    function stretchX(x, center, delta) {
        if (Math.abs(x - center) < 1e-6) return x;
        return x < center ? x - delta / 2 : x + delta / 2;
    }

    // A rectangle with center x `cx` and width `w`. If it spans the center it gets wider
    // (corner roundness is a separate property and is left alone). If it sits entirely on
    // one side it slides over instead. Returns { x, width }.
    function stretchRect(cx, w, center, delta) {
        var left = cx - w / 2, right = cx + w / 2;
        if (left < center && right > center) return { x: cx, width: Math.max(0, w + delta) };
        return { x: stretchX(cx, center, delta), width: w };
    }

    function stretchVertices(vertices, center, delta) {
        var out = [];
        for (var i = 0; i < vertices.length; i++) out.push([stretchX(vertices[i][0], center, delta), vertices[i][1]]);
        return out;
    }

    // ---- choosing where to step ----
    // points: [{ x, y, ... }] anchor points of the candidate layers; ref: {x, y} where the target is.
    // tolX / tolY: how far in x / y still counts as the same column / row.
    // command: next prev rowStart rowEnd down up colStart colEnd carriage here
    // Returns a point from `points`, or null.
    function pick(command, points, ref, tolX, tolY) {
        var i, p, best = null;

        function inRow(q) { return Math.abs(q.y - ref.y) <= tolY; }
        function inCol(q) { return Math.abs(q.x - ref.x) <= tolX; }
        // Prefer the smaller key; ties go to whichever is closer on the other axis
        function consider(q, key, tie) {
            if (best === null || key < best.key - 1e-9 || (Math.abs(key - best.key) <= 1e-9 && tie < best.tie)) {
                best = { q: q, key: key, tie: tie };
            }
        }

        if (command === "carriage") {
            var rowY = Infinity;
            for (i = 0; i < points.length; i++) if (points[i].y > ref.y + tolY && points[i].y < rowY) rowY = points[i].y;
            if (rowY === Infinity) return null;
            for (i = 0; i < points.length; i++) {
                p = points[i];
                if (Math.abs(p.y - rowY) <= tolY && p.y > ref.y + tolY) consider(p, p.x, Math.abs(p.y - rowY));
            }
            return best ? best.q : null;
        }

        for (i = 0; i < points.length; i++) {
            p = points[i];
            switch (command) {
                case "next":     if (inRow(p) && p.x > ref.x + tolX) consider(p, p.x, Math.abs(p.y - ref.y)); break;
                case "prev":     if (inRow(p) && p.x < ref.x - tolX) consider(p, -p.x, Math.abs(p.y - ref.y)); break;
                case "rowStart": if (inRow(p)) consider(p, p.x, Math.abs(p.y - ref.y)); break;
                case "rowEnd":   if (inRow(p)) consider(p, -p.x, Math.abs(p.y - ref.y)); break;
                case "down":     if (inCol(p) && p.y > ref.y + tolY) consider(p, p.y, Math.abs(p.x - ref.x)); break;
                case "up":       if (inCol(p) && p.y < ref.y - tolY) consider(p, -p.y, Math.abs(p.x - ref.x)); break;
                case "colStart": if (inCol(p)) consider(p, p.y, Math.abs(p.x - ref.x)); break;
                case "colEnd":   if (inCol(p)) consider(p, -p.y, Math.abs(p.x - ref.x)); break;
                case "here":     if (inRow(p) && inCol(p)) consider(p, Math.abs(p.x - ref.x) + Math.abs(p.y - ref.y), 0); break;
            }
        }
        return best ? best.q : null;
    }

    // What each command moves, and whether the move glides (linear) or jumps (hold before it)
    function commandInfo(command) {
        switch (command) {
            case "next": case "prev": return { x: true, y: false, glide: true };
            case "rowStart": case "rowEnd": return { x: true, y: false, glide: false };
            case "down": case "up": case "colStart": case "colEnd": return { x: false, y: true, glide: false };
            case "carriage": return { x: true, y: true, glide: false };
        }
        return null;
    }

    return {
        fromTransform: fromTransform, multiply: multiply, apply: apply, chainMatrix: chainMatrix,
        anchorInComp: anchorInComp, toParentSpace: toParentSpace, xScale: xScale, compWidth: compWidth,
        stretchX: stretchX, stretchRect: stretchRect, stretchVertices: stretchVertices,
        pick: pick, commandInfo: commandInfo
    };
})();
//#CORE-END


// ============================================================================
// 2. AFTER EFFECTS ACCESS
// ============================================================================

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
        anchor: [anchor[0], anchor[1]], position: [pos[0], pos[1]],
        scale: [scale[0], scale[1]], rotation: tr.rotation.valueAtTime(time, false)
    };
}

function transformChain(layer, time) {
    var chain = [];
    for (var l = layer; l; l = l.parent) chain.push(readTransform(l, time));
    return chain;
}

function parentChain(layer, time) {
    var chain = [];
    for (var l = layer.parent; l; l = l.parent) chain.push(readTransform(l, time));
    return chain;
}

function is3D(layer) {
    return (layer instanceof CameraLayer) || (layer instanceof LightLayer) || (layer.threeDLayer === true);
}

function nameMatches(layer, filter) {
    if (filter === "") return true;
    return layer.name.toLowerCase().indexOf(filter.toLowerCase()) !== -1;
}

// Add a linear keyframe and, when `jump` is set, make the keyframe before it hold
function setKey(prop, time, value, jump) {
    prop.setValueAtTime(time, value);
    var idx = prop.nearestKeyIndex(time);
    prop.setInterpolationTypeAtKey(idx, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);
    if (jump && idx > 1) {
        prop.setInterpolationTypeAtKey(idx - 1, prop.keyInInterpolationType(idx - 1), KeyframeInterpolationType.HOLD);
    }
}

// Times of all position keyframes on the target
function positionKeyTimes(layer) {
    var tr = layer.transform;
    var props = tr.position.dimensionsSeparated
        ? [tr.property("ADBE Position_0"), tr.property("ADBE Position_1")]
        : [tr.position];
    var times = [];
    for (var p = 0; p < props.length; p++) {
        for (var k = 1; k <= props[p].numKeys; k++) times.push(props[p].keyTime(k));
    }
    return times;
}

// Stretch every shape in a layer's contents by `delta` (in the layer's own units) about `center`
// (x, in layer space), keyframed at `time`. Returns how many shapes it changed; anything it
// can't touch (expressions, unsupported shape types) is added to `notes`.
function stretchContents(group, center, delta, time, notes) {
    var changed = 0;
    for (var i = 1; i <= group.numProperties; i++) {
        var p = group.property(i);
        var prop;

        if (p.matchName === "ADBE Vector Group") {
            changed += stretchContents(p.property("ADBE Vectors Group"), center, delta, time, notes);

        } else if (p.matchName === "ADBE Vector Shape - Rect" || p.matchName === "ADBE Vector Shape - Ellipse") {
            var isRect = p.matchName === "ADBE Vector Shape - Rect";
            var sizeProp = p.property(isRect ? "ADBE Vector Rect Size" : "ADBE Vector Ellipse Size");
            var posProp = p.property(isRect ? "ADBE Vector Rect Position" : "ADBE Vector Ellipse Position");
            if (sizeProp.expressionEnabled || posProp.expressionEnabled) { notes.push(p.name + " has an expression"); continue; }
            var size = sizeProp.valueAtTime(time, false), pos = posProp.valueAtTime(time, false);
            var r = SnapCore.stretchRect(pos[0], size[0], center, delta);
            setKey(sizeProp, time, [r.width, size[1]], false);
            if (Math.abs(r.x - pos[0]) > 1e-9) setKey(posProp, time, [r.x, pos[1]], false);
            changed++;

        } else if (p.matchName === "ADBE Vector Shape - Group") {
            prop = p.property("ADBE Vector Shape");
            if (prop.expressionEnabled) { notes.push(p.name + " has an expression"); continue; }
            var shape = prop.valueAtTime(time, false);
            var stretched = new Shape();
            stretched.vertices = SnapCore.stretchVertices(shape.vertices, center, delta);
            stretched.inTangents = shape.inTangents;   // tangents are relative to their vertex, so the end curves keep their shape
            stretched.outTangents = shape.outTangents;
            stretched.closed = shape.closed;
            setKey(prop, time, stretched, false);
            changed++;
        }
    }
    return changed;
}


// ============================================================================
// 3. UI
// ============================================================================
(function (thisObj) {

    var win = (thisObj instanceof Panel) ? thisObj : new Window("palette", "SnapDragon", undefined, { resizeable: true });
    win.orientation = "column";
    win.alignChildren = ["fill", "top"];
    win.margins = 12;
    win.spacing = 8;
    win.onResizing = win.onResize = function () { this.layout.resize(); };

    // ---------- target ----------
    win.add("statictext", undefined, "Target layer:");
    var groupTarget = win.add("group");
    var dropTarget = groupTarget.add("dropdownlist", undefined, ["-Current Selection-"]);
    dropTarget.selection = 0;
    dropTarget.preferredSize.width = 160;
    var buttonRefresh = groupTarget.add("button", undefined, "↻");
    buttonRefresh.preferredSize.width = 30;
    buttonRefresh.helpTip = "Refresh the layer list.";
    var targetLayers = []; // layer names by dropdown position - 1

    // ---------- filter ----------
    var groupFilter = win.add("group");
    groupFilter.add("statictext", undefined, "Layer filter:");
    var textFilter = groupFilter.add("edittext", undefined, "");
    textFilter.preferredSize.width = 120;
    textFilter.helpTip = "Only snap to layers with this text in their name.";

    // ---------- tolerances ----------
    function toleranceRow(label, tip, start) {
        var g = win.add("group");
        g.orientation = "row";
        var l = g.add("statictext", undefined, label);
        l.preferredSize.width = 80;
        var s = g.add("slider", undefined, start, 0, 200);
        s.preferredSize.width = 90;
        s.helpTip = tip;
        var t = g.add("edittext", undefined, String(start));
        t.preferredSize.width = 38;
        s.onChanging = s.onChange = function () { t.text = String(Math.round(s.value)); };
        t.onChange = function () {
            var n = parseFloat(t.text);
            if (isNaN(n) || n < 0) n = 0;
            t.text = String(n);
            s.value = Math.min(n, 200);
        };
        return { slider: s, text: t };
    }
    var tolX = toleranceRow("Column (W):", "How close in x (pixels) layers must be to count as the same column.", 10);
    var tolY = toleranceRow("Row (H):", "How close in y (pixels) layers must be to count as the same row.", 50);

    function tolerance(t) {
        var n = parseFloat(t.text);
        return isNaN(n) || n < 0 ? 0 : n;
    }

    // ---------- navigation ----------
    var panelNav = win.add("panel", undefined, "Step");
    panelNav.orientation = "column";
    panelNav.alignChildren = ["center", "top"];
    panelNav.margins = 12;

    function buttonRow(parent, defs) {
        var g = parent.add("group");
        g.orientation = "row";
        for (var i = 0; i < defs.length; i++) {
            var b = g.add("button", undefined, defs[i].label);
            b.preferredSize = [38, 28];
            b.helpTip = defs[i].tip;
            b.onClick = defs[i].onClick;
        }
        return g;
    }

    function step(command) {
        return function () { snap(command); };
    }

    buttonRow(panelNav, [
        { label: "⇤", tip: "First layer in the row (jumps).", onClick: step("rowStart") },
        { label: "←", tip: "Previous layer in the row (glides).", onClick: step("prev") },
        { label: "→", tip: "Next layer in the row (glides).", onClick: step("next") },
        { label: "⇥", tip: "Last layer in the row (jumps).", onClick: step("rowEnd") }
    ]);
    buttonRow(panelNav, [
        { label: "⤒", tip: "First layer in the column (jumps).", onClick: step("colStart") },
        { label: "↑", tip: "Layer above in the column (jumps).", onClick: step("up") },
        { label: "↓", tip: "Layer below in the column (jumps).", onClick: step("down") },
        { label: "⤓", tip: "Last layer in the column (jumps).", onClick: step("colEnd") }
    ]);
    buttonRow(panelNav, [
        { label: "↵", tip: "Carriage return: first layer of the next row down (jumps).", onClick: step("carriage") },
        { label: "⤝", tip: "Move the time marker to the target's previous keyframe.", onClick: function () { seekKey(-1); } },
        { label: "⤞", tip: "Move the time marker to the target's next keyframe.", onClick: function () { seekKey(1); } }
    ]);

    // ---------- size to width ----------
    var panelSize = win.add("panel", undefined, "Highlight");
    panelSize.orientation = "column";
    panelSize.alignChildren = ["fill", "top"];
    panelSize.margins = 12;

    var buttonSize = panelSize.add("button", undefined, "↔  Size to Width");
    buttonSize.helpTip = "Stretch the target (a shape layer) to the width of the layer it's sitting on, keyframed at the current time.";
    var groupExtra = panelSize.add("group");
    groupExtra.add("statictext", undefined, "Extra width (px):");
    var textExtra = groupExtra.add("edittext", undefined, "0");
    textExtra.preferredSize.width = 45;
    var checkAuto = panelSize.add("checkbox", undefined, "Size when stepping");
    checkAuto.helpTip = "Also size the target to each layer it steps onto.";

    // ---------- target / candidates ----------
    function refreshList() {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) { alert("Open a composition."); return; }
        while (dropTarget.items.length > 0) dropTarget.remove(0);
        dropTarget.add("item", "-Current Selection-");
        targetLayers = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            dropTarget.add("item", i + ". " + comp.layer(i).name);
            targetLayers.push(comp.layer(i).name);
        }
        dropTarget.selection = 0;
    }
    buttonRefresh.onClick = refreshList;

    function getTarget(comp) {
        var idx = dropTarget.selection ? dropTarget.selection.index : 0;
        var layer = null;
        if (idx === 0) {
            layer = comp.selectedLayers.length > 0 ? comp.selectedLayers[0] : null;
            if (!layer) alert("Select the target layer (the playhead) first, or pick it in the list.");
        } else {
            var name = targetLayers[idx - 1];
            for (var i = 1; i <= comp.numLayers && !layer; i++) {
                if (comp.layer(i).name === name) layer = comp.layer(i);
            }
            if (!layer) alert("Couldn't find \"" + name + "\". Press the refresh button.");
        }
        return layer;
    }

    // Anchor point of every layer that can be a stop: [{ x, y, layer }]
    function collectStops(comp, target, time) {
        var filter = textFilter.text;
        var stops = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            var l = comp.layer(i);
            if (l.index === target.index || !l.enabled || is3D(l) || !nameMatches(l, filter)) continue;
            var pt = SnapCore.anchorInComp(transformChain(l, time));
            stops.push({ x: pt[0], y: pt[1], layer: l });
        }
        return stops;
    }

    // Stretch the target so it's as wide as `stopLayer`
    function sizeToLayer(target, stopLayer, time) {
        if (!(target instanceof ShapeLayer)) { alert("Size to Width needs a shape layer as the target."); return; }

        var noteRect, ownRect;
        try { noteRect = stopLayer.sourceRectAtTime(time, true); ownRect = target.sourceRectAtTime(time, false); } catch (e) { return; }
        if (!noteRect || !ownRect || !(ownRect.width > 0)) return;

        var extra = parseFloat(textExtra.text);
        if (isNaN(extra)) extra = 0;

        var wanted = SnapCore.compWidth(noteRect, transformChain(stopLayer, time)) + extra;   // in the comp
        var scaleX = SnapCore.xScale(transformChain(target, time));                          // layer units -> comp
        if (scaleX < 1e-9) return;
        var delta = wanted / scaleX - ownRect.width;                                          // in layer units
        if (Math.abs(delta) < 1e-6) return;

        var notes = [];
        var center = ownRect.left + ownRect.width / 2;
        var changed = stretchContents(target.property("ADBE Root Vectors Group"), center, delta, time, notes);
        if (changed === 0) notes.push("No rectangles, ellipses or paths found to stretch");
        if (notes.length > 0) alert("Size to Width:\n\n" + notes.join("\n"));
    }

    function snap(command) {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) { alert("Open a composition."); return; }
        var target = getTarget(comp);
        if (!target) return;
        if (is3D(target)) { alert("SnapDragon only handles 2D layers."); return; }

        var tr = target.transform;
        var time = comp.time;
        var info = SnapCore.commandInfo(command);

        app.beginUndoGroup("SnapDragon");
        try {
            var here = SnapCore.anchorInComp(transformChain(target, time));
            var ref = { x: here[0], y: here[1] };

            var stops = collectStops(comp, target, time);
            if (stops.length === 0) {
                alert("No layers to snap to" + (textFilter.text ? " matching \"" + textFilter.text + "\"" : "") + ".");
                return;
            }

            var stop = SnapCore.pick(command, stops, ref, tolerance(tolX.text), tolerance(tolY.text));
            if (!stop) return; // nothing further in that direction

            // Movement in comp space -> change of the target's Position property
            var d = SnapCore.toParentSpace([stop.x - ref.x, stop.y - ref.y], parentChain(target, time));

            // Key X and/or Y separately, so a step along the row leaves Y alone
            if (!tr.position.dimensionsSeparated) {
                if (tr.position.expressionEnabled) { alert("The target's position has an expression."); return; }
                tr.position.dimensionsSeparated = true;
            }
            var xProp = tr.property("ADBE Position_0"), yProp = tr.property("ADBE Position_1");
            if (xProp.expressionEnabled || yProp.expressionEnabled) { alert("The target's position has an expression."); return; }

            if (info.x && Math.abs(d[0]) > 1e-6) setKey(xProp, time, xProp.valueAtTime(time, false) + d[0], !info.glide);
            if (info.y && Math.abs(d[1]) > 1e-6) setKey(yProp, time, yProp.valueAtTime(time, false) + d[1], !info.glide);

            if (checkAuto.value) sizeToLayer(target, stop.layer, time);
        } catch (e) {
            alert("SnapDragon error: " + e.message + (e.line ? " (line " + e.line + ")" : ""));
        } finally {
            app.endUndoGroup();
        }
    }

    buttonSize.onClick = function () {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) { alert("Open a composition."); return; }
        var target = getTarget(comp);
        if (!target) return;

        app.beginUndoGroup("SnapDragon: Size to Width");
        try {
            var time = comp.time;
            var here = SnapCore.anchorInComp(transformChain(target, time));
            var stop = SnapCore.pick("here", collectStops(comp, target, time), { x: here[0], y: here[1] },
                Math.max(tolerance(tolX.text), 1), Math.max(tolerance(tolY.text), 1));
            if (!stop) { alert("The target isn't sitting on one of the layers. Step onto one first, or raise the Column / Row tolerances."); return; }
            sizeToLayer(target, stop.layer, time);
        } catch (e) {
            alert("SnapDragon error: " + e.message + (e.line ? " (line " + e.line + ")" : ""));
        } finally {
            app.endUndoGroup();
        }
    };

    function seekKey(direction) {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) { alert("Open a composition."); return; }
        var target = getTarget(comp);
        if (!target) return;

        var eps = comp.frameDuration / 2;
        var times = positionKeyTimes(target);
        var found = null;
        for (var i = 0; i < times.length; i++) {
            if (direction > 0 && times[i] > comp.time + eps && (found === null || times[i] < found)) found = times[i];
            if (direction < 0 && times[i] < comp.time - eps && (found === null || times[i] > found)) found = times[i];
        }
        if (found !== null) comp.time = found;
    }

    if (win instanceof Window) {
        win.center();
        win.show();
    } else {
        win.layout.layout(true);
    }
    refreshList();

})(this);
