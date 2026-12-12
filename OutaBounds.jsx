// OutaBounds
// Bounding-box tools for selected layers in After Effects.
//
//   Precompose in Place  - precomposes the selected layers into a comp cropped to their
//                          combined bounds (plus padding) and puts it back exactly where
//                          the layers were. Made for rigs: arms, legs and a head from
//                          Illustrator / Photoshop can be grouped without anything moving.
//   Draw Bounds          - draws the bounds (and padded bounds) as a shape layer.
//   Crop Comp to Bounds  - resizes the comp to the bounds, shifting everything to match.
//
// Bounds are computed in comp space by walking each layer's transform and its parents
// (anchor, scale, rotation, position), so rotation, flips, off-center anchors, parenting
// and negative coordinates are all handled. 2D layers only.
//
// Layout: 1. CORE (pure math, no AE objects)  2. AE access  3. UI
// ExtendScript is ES3: no Array.indexOf, String.trim, let/const, JSON.

// ============================================================================
// 1. CORE
// ============================================================================
//#CORE-BEGIN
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

var MAX_SAMPLES = 100;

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

function is3D(layer) {
    return (layer instanceof CameraLayer) || (layer instanceof LightLayer) ||
        (layer.threeDLayer === true);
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
        ? BoundsCore.sampleTimes(Math.max(0, span.start), Math.min(comp.duration, span.end), comp.frameDuration, MAX_SAMPLES)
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

// Names of 3D layers / cameras / lights among these layers and their parents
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
// 3. UI
// ============================================================================
(function (thisObj) {

    var win = (thisObj instanceof Panel) ? thisObj : new Window("palette", "OutaBounds", undefined, { resizeable: true });
    win.orientation = "column";
    win.alignChildren = ["fill", "top"];

    // Padding
    var groupPad = win.add("group");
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
    var groupTime = win.add("group");
    groupTime.add("statictext", undefined, "Bounds from:");
    var dropTime = groupTime.add("dropdownlist", undefined, ["Current frame", "Whole layer duration"]);
    dropTime.selection = 0;
    dropTime.helpTip = "Whole layer duration samples the bounds across the layers' in/out points, " +
        "so animated parts stay inside the crop.";

    var checkExtents = win.add("checkbox", undefined, "Include strokes and text box");
    checkExtents.value = true;
    checkExtents.helpTip = "On: shape strokes count toward the bounds. Effects (glows, shadows) never do - use padding.";

    var groupName = win.add("group");
    groupName.add("statictext", undefined, "Precomp name:");
    var textName = groupName.add("edittext", undefined, "");
    textName.characters = 16;
    textName.helpTip = "Leave blank to name it after the top layer.";

    var buttonPrecomp = win.add("button", undefined, "Precompose in Place");
    var buttonDraw = win.add("button", undefined, "Draw Bounds");
    var buttonCrop = win.add("button", undefined, "Crop Comp to Bounds");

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
            alert("OutaBounds only handles 2D layers. These are 3D, cameras or lights (or parented to one):\n\n" + listNames(bad, 8));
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

    // Wrap an action: undo group + error alert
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
            alert("This comp has 3D layers, cameras or lights, which OutaBounds can't crop:\n\n" + listNames(bad, 8));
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

    // ---------- small helpers ----------
    // Characters that can't go in a comp name safely are fine in AE; just trim
    function cleanName(s) {
        return String(s).replace(/^\s+|\s+$/g, "");
    }

    // Three-button question: returns 1, 2 or 3
    function askThree(message, label1, label2, label3) {
        var dlg = new Window("dialog", "OutaBounds");
        dlg.orientation = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.margins = 15;
        var text = dlg.add("statictext", undefined, message, { multiline: true });
        text.preferredSize = [380, 140];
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

    // Show it
    if (win instanceof Window) {
        win.center();
        win.show();
    } else {
        win.layout.layout(true);
        win.onResizing = win.onResize = function () { this.layout.resize(); };
    }

})(this);
