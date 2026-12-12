//@target illustrator
//@script "Name-O-Matic"
//@targetengine "main"

// Name-O-Matic
// Batch-rename the layers / objects you get from Release to Layers, or any group of items,
// using a name template.
//
//   Rename:  Sublayers of the active layer   (e.g. after Release to Layers on "Leaves")
//            Selected objects                (rename whatever is selected on the artboard)
//            Items inside selected groups    (each group's children, numbered per group)
//
//   Template tokens:
//     {parent}    name of the enclosing layer / group          Leaves
//     {singular}  the same, made singular                      Leaf
//     {name}      the item's current name
//     {#}         the number, zero-padded                      01, 02, ...
//
//   "{singular} {#}" turns a layer "Leaves" full of sublayers into Leaf 01, Leaf 02, ...
//
// Layout: 1. CORE (pure text logic, no Illustrator objects)  2. Illustrator access  3. UI
// ExtendScript is ES3: no Array.indexOf, String.trim, let/const, JSON.

// ============================================================================
// 1. CORE
// ============================================================================
//#CORE-BEGIN
var NameCore = (function () {

    var IRREGULAR = {
        leaves: "leaf", knives: "knife", lives: "life", wolves: "wolf", shelves: "shelf",
        halves: "half", loaves: "loaf", thieves: "thief", scarves: "scarf", elves: "elf",
        men: "man", women: "woman", children: "child", feet: "foot", teeth: "tooth",
        mice: "mouse", geese: "goose", people: "person"
    };

    function trim(s) {
        return String(s).replace(/^\s+|\s+$/g, "");
    }

    function matchCase(original, replacement) {
        if (original === original.toUpperCase() && original.length > 1) return replacement.toUpperCase();
        if (original.charAt(0) === original.charAt(0).toUpperCase() &&
            original.charAt(0) !== original.charAt(0).toLowerCase()) {
            return replacement.charAt(0).toUpperCase() + replacement.substring(1);
        }
        return replacement;
    }

    // Best-effort singular of the LAST word ("Tree Leaves" -> "Tree Leaf"). English has too
    // many exceptions to be perfect, so the preview always shows the result before you rename.
    function singularize(text) {
        text = String(text);
        var m = /^([\s\S]*?)([A-Za-z]+)([^A-Za-z]*)$/.exec(text);
        if (!m) return text;
        var before = m[1], word = m[2], after = m[3];
        var lower = word.toLowerCase();
        var out = null;

        if (IRREGULAR.hasOwnProperty(lower)) {
            out = IRREGULAR[lower];
        } else if (/ies$/.test(lower) && lower.length > 4) {
            out = lower.substring(0, lower.length - 3) + "y";
        } else if (/(sses|ches|shes|xes|zes)$/.test(lower)) {
            out = lower.substring(0, lower.length - 2);
        } else if (/s$/.test(lower) && !/(ss|us|is)$/.test(lower) && lower.length > 2) {
            out = lower.substring(0, lower.length - 1);
        }
        if (out === null) return text;
        return before + matchCase(word, out) + after;
    }

    function padNumber(n, width) {
        var s = String(n);
        while (s.length < width) s = "0" + s;
        return s;
    }

    // ctx: { name, parent, number (string) }. Returns { text, unknown: ["{foo}"] }
    function fillTemplate(template, ctx) {
        var unknown = [];
        var text = String(template).replace(/\{([^{}]*)\}/g, function (whole, key) {
            switch (key) {
                case "#": return ctx.number;
                case "name": return ctx.name;
                case "parent": return ctx.parent;
                case "singular": return singularize(ctx.parent);
            }
            unknown.push(whole);
            return whole;
        });
        return { text: text, unknown: unknown };
    }

    // items: [{ name, parent }] in stacking order (top first).
    // opts:  { template, start, minDigits, reverse }
    // Returns [{ before, after, error }] in the same order. Numbers count from `start` down
    // the stack (or up from the bottom when `reverse` is set).
    function planNames(items, opts) {
        var count = items.length;
        var start = isNaN(opts.start) ? 1 : opts.start;
        var width = Math.max(opts.minDigits || 1, String(Math.max(start + count - 1, 0)).length);
        var out = [];

        for (var i = 0; i < count; i++) {
            var n = opts.reverse ? start + (count - 1 - i) : start + i;
            var filled = fillTemplate(opts.template, {
                name: items[i].name, parent: items[i].parent, number: padNumber(n, width)
            });
            var result = { before: items[i].name, after: trim(filled.text), error: "" };
            if (filled.unknown.length > 0) result.error = "Unknown token " + filled.unknown.join(", ");
            else if (result.after === "") result.error = "Name would be empty";
            out.push(result);
        }
        return out;
    }

    return { singularize: singularize, fillTemplate: fillTemplate, planNames: planNames, padNumber: padNumber, trim: trim };
})();
//#CORE-END


// ============================================================================
// 2. ILLUSTRATOR ACCESS
// ============================================================================

// Name of the nearest enclosing layer or group that has a name
function enclosingName(item) {
    var p = item.parent;
    for (var guard = 0; p && guard < 50; guard++) {
        if (p.typename === "Document") break;
        if (p.name && p.name !== "") return p.name;
        p = p.parent;
    }
    return "";
}

function describeItem(item, parentName) {
    return { ref: item, name: item.name ? item.name : "", parent: parentName };
}

// Returns { batches: [ [ {ref, name, parent}, ... ], ... ], problem: "" }
// Each batch is numbered on its own.
function collectBatches(mode) {
    var doc = app.activeDocument;
    var batches = [];
    var i, k;

    if (mode === 0) { // sublayers of the active layer
        var layer = doc.activeLayer;
        if (layer.layers.length === 0) {
            return { batches: [], problem: "The active layer \"" + layer.name + "\" has no sublayers. Run Release to Layers first, or pick \"Selected objects\"." };
        }
        var subs = [];
        for (k = 0; k < layer.layers.length; k++) subs.push(describeItem(layer.layers[k], layer.name));
        batches.push(subs);
        return { batches: batches, problem: "" };
    }

    var sel = doc.selection;
    if (!sel || typeof sel === "string" || !sel.length) {
        return { batches: [], problem: "Nothing is selected." };
    }

    if (mode === 1) { // selected objects
        var items = [];
        for (i = 0; i < sel.length; i++) {
            if (sel[i].typename === undefined) continue;
            items.push(describeItem(sel[i], enclosingName(sel[i])));
        }
        if (items.length === 0) return { batches: [], problem: "Nothing renamable is selected." };
        batches.push(items);
        return { batches: batches, problem: "" };
    }

    // mode 2: items inside each selected group
    for (i = 0; i < sel.length; i++) {
        if (sel[i].typename !== "GroupItem") continue;
        var group = sel[i];
        var groupName = (group.name && group.name !== "") ? group.name : enclosingName(group);
        var kids = [];
        for (k = 0; k < group.pageItems.length; k++) kids.push(describeItem(group.pageItems[k], groupName));
        if (kids.length > 0) batches.push(kids);
    }
    if (batches.length === 0) return { batches: [], problem: "Select one or more groups." };
    return { batches: batches, problem: "" };
}

// Plan every batch. Returns { rows: [{ref, before, after, error}], problem }
function planAll(mode, opts) {
    var found = collectBatches(mode);
    if (found.problem) return { rows: [], problem: found.problem };
    var rows = [];
    for (var b = 0; b < found.batches.length; b++) {
        var batch = found.batches[b];
        var plan = NameCore.planNames(batch, opts);
        for (var i = 0; i < batch.length; i++) {
            rows.push({ ref: batch[i].ref, before: plan[i].before, after: plan[i].after, error: plan[i].error });
        }
    }
    return { rows: rows, problem: "" };
}


// ============================================================================
// 3. UI
// ============================================================================
(function (thisObj) {

    if ($.global.nameOMaticWindow instanceof Window) {
        try { $.global.nameOMaticWindow.close(); } catch (e) {}
    }

    var win = (thisObj instanceof Panel) ? thisObj : new Window("palette", "Name-O-Matic", undefined);
    $.global.nameOMaticWindow = win;
    win.orientation = "column";
    win.alignChildren = ["fill", "top"];

    var groupMode = win.add("group");
    groupMode.add("statictext", undefined, "Rename:");
    var dropMode = groupMode.add("dropdownlist", undefined,
        ["Sublayers of the active layer", "Selected objects", "Items inside selected groups"]);
    dropMode.selection = 0;

    var groupName = win.add("group");
    groupName.add("statictext", undefined, "Name:");
    var textTemplate = groupName.add("edittext", undefined, "{singular} {#}");
    textTemplate.characters = 28;
    textTemplate.active = true;
    win.add("statictext", undefined, "{parent}  {singular}  {name}  {#}").enabled = false;

    var groupNumber = win.add("group");
    groupNumber.add("statictext", undefined, "Start at:");
    var textStart = groupNumber.add("edittext", undefined, "1");
    textStart.characters = 4;
    groupNumber.add("statictext", undefined, "Digits:");
    var textDigits = groupNumber.add("edittext", undefined, "2");
    textDigits.characters = 3;
    var checkReverse = groupNumber.add("checkbox", undefined, "Number from the bottom");

    var labelPreview = win.add("statictext", undefined, "", { multiline: true });
    labelPreview.preferredSize = [320, 70];

    var groupButtons = win.add("group");
    groupButtons.alignment = "right";
    var buttonRefresh = groupButtons.add("button", undefined, "Refresh");
    var buttonRename = groupButtons.add("button", undefined, "Rename");

    function options() {
        var start = parseInt(textStart.text, 10);
        var digits = parseInt(textDigits.text, 10);
        return {
            template: textTemplate.text,
            start: isNaN(start) ? 1 : start,
            minDigits: isNaN(digits) || digits < 1 ? 1 : digits,
            reverse: checkReverse.value
        };
    }

    function hasDocument() {
        return app.documents.length > 0;
    }

    function refresh() {
        buttonRename.enabled = false;
        if (!hasDocument()) { labelPreview.text = "Open a document first."; return; }

        var plan = planAll(dropMode.selection.index, options());
        if (plan.problem) { labelPreview.text = plan.problem; return; }

        var lines = [];
        var shown = Math.min(plan.rows.length, 4);
        var errors = 0;
        for (var i = 0; i < plan.rows.length; i++) if (plan.rows[i].error) errors++;
        for (var j = 0; j < shown; j++) {
            var r = plan.rows[j];
            lines.push((r.before === "" ? "(unnamed)" : r.before) + "  ->  " + (r.error ? "! " + r.error : r.after));
        }
        if (plan.rows.length > shown) lines.push("...and " + (plan.rows.length - shown) + " more");
        lines.push(plan.rows.length + " item" + (plan.rows.length === 1 ? "" : "s"));
        labelPreview.text = lines.join("\n");
        buttonRename.enabled = errors === 0 && plan.rows.length > 0;
    }

    function rename() {
        if (!hasDocument()) return;
        var plan = planAll(dropMode.selection.index, options());
        if (plan.problem || plan.rows.length === 0) { refresh(); return; }

        var failed = [];
        for (var i = 0; i < plan.rows.length; i++) {
            if (plan.rows[i].error) continue;
            try {
                plan.rows[i].ref.name = plan.rows[i].after;
            } catch (e) {
                failed.push(plan.rows[i].before === "" ? "(unnamed)" : plan.rows[i].before);
            }
        }
        app.redraw();
        refresh();
        if (failed.length > 0) {
            alert("Couldn't rename " + failed.length + " item" + (failed.length === 1 ? "" : "s") +
                " (locked?):\n\n" + failed.slice(0, 8).join("\n"));
        }
    }

    dropMode.onChange = refresh;
    textTemplate.onChanging = refresh;
    textStart.onChanging = refresh;
    textDigits.onChanging = refresh;
    checkReverse.onClick = refresh;
    buttonRefresh.onClick = refresh;
    buttonRename.onClick = rename;
    win.onActivate = refresh; // selection changes while the palette is open

    if (win instanceof Window) {
        win.center();
        win.show();
    } else {
        win.layout.layout(true);
    }
    refresh();

})(this);
