// SnapDragon
// Steps one layer (the "target", e.g. an animated playhead) from layer to layer across a
// layout, such as the notes in a piece of sheet music, setting a position keyframe at the
// current time each time you step.
//
//   1. Pick the target layer (or leave it on "Current Selection").
//   2. Optionally type a Layer Filter so only layers with that text in their name count
//      as stops (e.g. "note").
//   3. Move the time marker to where the playhead should arrive, press -> and the target
//      snaps onto the next layer to the right in its row, with a keyframe at that time.
//
// Rows and columns: layers within "Row (H)" pixels vertically of the target are in its
// row; layers within "Column (W)" pixels horizontally are in its column (a chord).
//
//   <- ->   previous / next layer in the row.   X only, linear keyframe: the playhead glides.
//   |<  >|  first / last layer in the row.      X only, jumps there.
//   ^  v    layer above / below in the column.  Y only, jumps there.
//   top bottom  first / last in the column.     Y only, jumps there.
//   Return  first layer of the next row down.   X and Y, jumps there (a new line of music).
//   <k  k>  move the time marker to the previous / next keyframe of the target.
//
// "Jumps" means the keyframe before it is set to hold, so the move happens at the moment
// of the keyframe instead of drifting across the whole interval.
//
// Snap points: choose which point of the note (A) lands on which point of the target (B),
// on a 3x3 grid. The default is center on center.
//
// Position is split into separate X / Y properties on the target (needed to key X alone).
// Only the target's position changes: no scaling, no color. 2D layers only.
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

    // Turn a movement in comp space into the movement of a layer's Position property, whose
    // values live in the parent's space: delta_parent = inverse(parent's linear part) * delta.
    // parentTransforms = [parent, grandparent ...] (empty when the layer has no parent)
    function toParentSpace(delta, parentTransforms) {
        if (parentTransforms.length === 0) return [delta[0], delta[1]];
        var m = chainMatrix(parentTransforms);
        var det = m.a * m.d - m.b * m.c;
        if (Math.abs(det) < 1e-12) return [delta[0], delta[1]];
        return [(m.d * delta[0] - m.c * delta[1]) / det, (-m.b * delta[0] + m.a * delta[1]) / det];
    }

    // Axis-aligned bounds of a layer's source rect corners, given its chain of transforms
    function compBounds(rect, transforms) {
        var m = chainMatrix(transforms);
        var corners = [[rect.left, rect.top], [rect.left + rect.width, rect.top],
                       [rect.left + rect.width, rect.top + rect.height], [rect.left, rect.top + rect.height]];
        var b = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
        for (var i = 0; i < corners.length; i++) {
            var p = apply(m, corners[i]);
            if (p[0] < b.left) b.left = p[0];
            if (p[0] > b.right) b.right = p[0];
            if (p[1] < b.top) b.top = p[1];
            if (p[1] > b.bottom) b.bottom = p[1];
        }
        return b;
    }

    // Point on a bounds box by 3x3 grid index: 0 1 2 / 3 4 5 / 6 7 8 (4 = center)
    function gridPoint(b, index) {
        var col = index % 3, row = Math.floor(index / 3);
        return [col === 0 ? b.left : (col === 1 ? (b.left + b.right) / 2 : b.right),
                row === 0 ? b.top : (row === 1 ? (b.top + b.bottom) / 2 : b.bottom)];
    }

    // Choose the stop to snap to.
    // points: [{ x, y, ... }] snap points of the candidate layers; ref: {x, y} where the target is now.
    // tolX / tolY: how far in x / y still counts as the same column / row.
    // command: next prev rowStart rowEnd down up colStart colEnd carriage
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
        toParentSpace: toParentSpace, compBounds: compBounds, gridPoint: gridPoint,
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

// Comp-space bounds of a layer at a time, or null if it has none
function layerBounds(layer, time) {
    var rect;
    try { rect = layer.sourceRectAtTime(time, true); } catch (e) { return null; }
    if (!rect || !(rect.width > 0 || rect.height > 0)) return null;
    return SnapCore.compBounds(rect, transformChain(layer, time));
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

    // ---------- snap points ----------
    function gridPicker(title, startIndex) {
        var g = win.add("group");
        g.orientation = "column";
        g.alignChildren = ["center", "top"];
        g.add("statictext", undefined, title);
        var radios = [];
        for (var r = 0; r < 3; r++) {
            var row = g.add("group");
            row.orientation = "row";
            for (var c = 0; c < 3; c++) {
                var rb = row.add("radiobutton", undefined, "");
                rb.index = r * 3 + c;
                radios.push(rb);
                rb.onClick = function () { // one choice across all nine (the rows are separate groups)
                    for (var i = 0; i < radios.length; i++) radios[i].value = (radios[i] === this);
                };
            }
        }
        radios[startIndex].value = true;
        return {
            radios: radios,
            value: function () {
                for (var i = 0; i < radios.length; i++) if (radios[i].value) return radios[i].index;
                return 4;
            }
        };
    }
    var pickNote = gridPicker("Snap point on the note (A):", 4);
    var pickTarget = gridPicker("Snap point on the target (B):", 4);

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
            // Where the target is now, and the stops it can go to
            var tb = layerBounds(target, time);
            if (!tb) { alert("The target layer has no bounds to snap with."); return; }
            var here = SnapCore.gridPoint(tb, pickTarget.value());
            var ref = { x: here[0], y: here[1] };

            var filter = textFilter.text;
            var stops = [];
            for (var i = 1; i <= comp.numLayers; i++) {
                var l = comp.layer(i);
                if (l.index === target.index || !l.enabled || is3D(l) || !nameMatches(l, filter)) continue;
                var b = layerBounds(l, time);
                if (!b) continue;
                var pt = SnapCore.gridPoint(b, pickNote.value());
                stops.push({ x: pt[0], y: pt[1], layer: l });
            }
            if (stops.length === 0) { alert("No layers to snap to" + (filter ? " matching \"" + filter + "\"" : "") + "."); return; }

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
        } catch (e) {
            alert("SnapDragon error: " + e.message + (e.line ? " (line " + e.line + ")" : ""));
        } finally {
            app.endUndoGroup();
        }
    }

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
