// Line Connector
// Draws a stroked line between selected layers. Each line is a shape layer whose
// path is driven by an expression, so it follows the layers when they move.
//
// Usage: select 2+ layers in a comp, run the script, pick options.
// Lines can go on one shape layer each, or all on a single "Line Connector" layer.
// Re-running skips pairs that already have a line (and adds to the single layer if
// it exists). Layers made by this script are tagged, so they're ignored if they're
// still selected on a later run.
//
// "Curved lines" bows each line using a "Curve Amount" slider effect (percent of the
// line's length; negative flips the side). With one layer per line each line has its
// own slider; with a single shared layer, all lines share one.
//
// Note: selection order isn't preserved by After Effects; "Chain" follows layer
// order in the timeline (top to bottom).

(function () {
    var TAG = "LineConnector";
    var SLIDER = "Curve Amount";

    // ---------- helpers ----------
    function findLayerByName(comp, name) {
        for (var i = 1; i <= comp.numLayers; i++) {
            if (comp.layer(i).name === name) return comp.layer(i);
        }
        return null;
    }

    // Make a layer name safe inside a double-quoted expression string
    function exprString(name) {
        return '"' + name.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    }

    function buildExpression(nameA, nameB, curved) {
        var a = exprString(nameA);
        var b = exprString(nameB);
        var head =
            "var la = thisComp.layer(" + a + ");\n" +
            "var lb = thisComp.layer(" + b + ");\n" +
            "var A = fromComp(la.toComp(la.anchorPoint));\n" +
            "var B = fromComp(lb.toComp(lb.anchorPoint));\n";
        if (!curved) return head + "createPath([A, B], [], [], false);";

        // Bow the line sideways by (amount% of its length), as a curve through
        // a control point C offset from the midpoint
        return head +
            "var amt = effect(\"" + SLIDER + "\")(\"Slider\") / 100;\n" +
            "var d = B - A;\n" +
            "var len = length(d);\n" +
            "var n = len > 0 ? [-d[1] / len, d[0] / len] : [0, 0];\n" +
            "var C = (A + B) / 2 + n * len * amt;\n" +
            "createPath([A, B], [[0, 0], (C - B) * 2 / 3], [(C - A) * 2 / 3, [0, 0]], false);";
    }

    // Adds the Curve Amount slider to a layer if it doesn't have one
    function ensureSlider(layer) {
        var fx = layer.property("ADBE Effect Parade");
        if (fx.property(SLIDER)) return;
        var slider = fx.addProperty("ADBE Slider Control");
        slider.name = SLIDER;
        slider.property("ADBE Slider Control-0001").setValue(opts.curve);
    }

    function askOptions() {
        var w = new Window("dialog", "Line Connector");
        w.orientation = "column";
        w.alignChildren = "fill";

        var modeGroup = w.add("group");
        modeGroup.add("statictext", undefined, "Connect:");
        var mode = modeGroup.add("dropdownlist", undefined, ["All pairs", "Chain (layer order)"]);
        mode.selection = 0;

        var layoutGroup = w.add("group");
        layoutGroup.add("statictext", undefined, "Shape layers:");
        var layout = layoutGroup.add("dropdownlist", undefined, ["One layer per line", "Single layer for all lines"]);
        layout.selection = 0;

        var widthGroup = w.add("group");
        widthGroup.add("statictext", undefined, "Stroke width:");
        var width = widthGroup.add("edittext", undefined, "2");
        width.characters = 5;

        var colorGroup = w.add("group");
        colorGroup.add("statictext", undefined, "Color (hex):");
        var color = colorGroup.add("edittext", undefined, "FFFFFF");
        color.characters = 8;

        var curved = w.add("checkbox", undefined, "Curved lines");
        var curveGroup = w.add("group");
        curveGroup.add("statictext", undefined, "Curve amount (%):");
        var curve = curveGroup.add("edittext", undefined, "25");
        curve.characters = 5;
        curveGroup.enabled = false;
        curved.onClick = function () { curveGroup.enabled = curved.value; };

        var behind = w.add("checkbox", undefined, "Send lines behind the connected layers");
        behind.value = true;

        var buttons = w.add("group");
        buttons.alignment = "right";
        buttons.add("button", undefined, "Cancel", { name: "cancel" });
        buttons.add("button", undefined, "Connect", { name: "ok" });

        if (w.show() !== 1) return null;

        var strokeWidth = parseFloat(width.text);
        if (isNaN(strokeWidth) || strokeWidth <= 0) strokeWidth = 2;

        var hex = color.text.replace(/[^0-9a-fA-F]/g, "");
        if (hex.length !== 6) hex = "FFFFFF";
        var rgb = [
            parseInt(hex.substr(0, 2), 16) / 255,
            parseInt(hex.substr(2, 2), 16) / 255,
            parseInt(hex.substr(4, 2), 16) / 255
        ];

        var curveAmount = parseFloat(curve.text);
        if (isNaN(curveAmount)) curveAmount = 25;

        return {
            curved: curved.value,
            curve: curveAmount,
            chain: mode.selection.index === 1,
            single: layout.selection.index === 1,
            width: strokeWidth,
            color: rgb,
            behind: behind.value
        };
    }

    // ---------- checks ----------
    var comp = app.project ? app.project.activeItem : null;
    if (!(comp && comp instanceof CompItem)) {
        alert("Please open a composition and select at least two layers.");
        return;
    }

    // Selected layers, minus any lines we made earlier
    var nodes = [];
    for (var s = 0; s < comp.selectedLayers.length; s++) {
        var layer = comp.selectedLayers[s];
        if (layer.comment !== TAG) nodes.push(layer);
    }
    if (nodes.length < 2) {
        alert("Select at least two layers to connect.");
        return;
    }

    // selectedLayers is already in index order (top to bottom)
    var opts = askOptions();
    if (!opts) return;

    // Build the list of pairs
    var pairs = [];
    if (opts.chain) {
        for (var c = 0; c < nodes.length - 1; c++) pairs.push([nodes[c], nodes[c + 1]]);
    } else {
        for (var i = 0; i < nodes.length; i++) {
            for (var j = i + 1; j < nodes.length; j++) pairs.push([nodes[i], nodes[j]]);
        }
    }

    // Lowest selected layer (largest index), used for "send behind"
    var bottom = nodes[0];
    for (var n = 1; n < nodes.length; n++) {
        if (nodes[n].index > bottom.index) bottom = nodes[n];
    }

    // ---------- build ----------
    var created = 0;
    var skipped = 0;
    var errors = [];

    app.beginUndoGroup("Connect Layers with Lines");

    var singleLayer = null; // shared layer when opts.single is on

    // Adds one path+stroke group to a shape layer's contents
    function addLineGroup(contents, groupName, nameA, nameB) {
        var group = contents.addProperty("ADBE Vector Group");
        group.name = groupName;
        var groupContents = group.property("ADBE Vectors Group");

        var path = groupContents.addProperty("ADBE Vector Shape - Group");
        path.property("ADBE Vector Shape").expression = buildExpression(nameA, nameB, opts.curved);

        var stroke = groupContents.addProperty("ADBE Vector Graphic - Stroke");
        stroke.property("ADBE Vector Stroke Color").setValue(opts.color);
        stroke.property("ADBE Vector Stroke Width").setValue(opts.width);
        stroke.property("ADBE Vector Stroke Line Cap").setValue(2); // round
    }

    function hasGroup(contents, groupName) {
        for (var g = 1; g <= contents.numProperties; g++) {
            if (contents.property(g).name === groupName) return true;
        }
        return false;
    }

    if (opts.single) {
        // Reuse the layer from an earlier run if it's still there
        singleLayer = findLayerByName(comp, "Line Connector");
        if (singleLayer && singleLayer.comment !== TAG) singleLayer = null;
    }

    for (var p = 0; p < pairs.length; p++) {
        var a = pairs[p][0];
        var b = pairs[p][1];
        var lineName = "Line - " + a.name + " to " + b.name;

        try {
            if (opts.single) {
                if (!singleLayer) {
                    singleLayer = comp.layers.addShape();
                    singleLayer.name = "Line Connector";
                    singleLayer.comment = TAG;
                    if (opts.behind) singleLayer.moveAfter(bottom);
                }
                if (opts.curved) ensureSlider(singleLayer); // one slider shared by all lines
                var shared = singleLayer.property("ADBE Root Vectors Group");
                if (hasGroup(shared, lineName)) {
                    skipped++;
                    continue;
                }
                addLineGroup(shared, lineName, a.name, b.name);
            } else {
                if (findLayerByName(comp, lineName)) {
                    skipped++;
                    continue;
                }
                var line = comp.layers.addShape();
                line.name = lineName;
                line.comment = TAG;
                if (opts.curved) ensureSlider(line);
                addLineGroup(line.property("ADBE Root Vectors Group"), "Line Path", a.name, b.name);
                if (opts.behind) line.moveAfter(bottom);
            }
            created++;
        } catch (err) {
            errors.push(a.name + " / " + b.name + ": " + err.toString());
        }
    }

    // Put the selection back on the original layers
    for (var d = 1; d <= comp.numLayers; d++) comp.layer(d).selected = false;
    for (var r = 0; r < nodes.length; r++) nodes[r].selected = true;

    app.endUndoGroup();

    var msg = "Created " + created + " line" + (created === 1 ? "" : "s") + ".";
    if (skipped) msg += "\nSkipped " + skipped + " that already existed.";
    if (errors.length) msg += "\n\nErrors:\n" + errors.join("\n");
    if (created === 0 || errors.length) alert(msg);
})();
