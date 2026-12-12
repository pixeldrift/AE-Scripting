// ========================================
// Batch Renamer Panel - v0.60
// ========================================
//
// Renames things from spreadsheet data, either:
//   - comps: sends them to the Render Queue with output names built from the data
//   - files: renames existing files on disk
//
// Workflow: load a CSV/TSV/JSON table, select ONE master comp and click "Create Comps from
// Data": it's duplicated once per row ("Lower Third 01", "Lower Third 02", ...) and the
// copies are queued with outputs named from the data. (Or duplicate by hand, select the
// comps, and use Rename Now.) The number in each comp's
// name picks the data row (row 1 = first row under the header), so the output names come
// from the content, e.g. template "{First} {Last}".
//
// File layout (all in this one file):
//   1. CORE  - parsing, numbering, templates, conflict planning. No UI, no AE objects.
//   2. AE    - reading the selection / render queue, applying renames.
//   3. UI    - the panel.
//
// ExtendScript is ES3: no Array.indexOf, String.trim, JSON (on older AE), let/const.

#target aftereffects

// ============================================================================
// 1. CORE (no UI, no After Effects objects)  -- keep these markers; tests use them
// ============================================================================
//#CORE-BEGIN
var RenamerCore = (function () {

    function arrayContains(arr, val) {
        for (var i = 0; i < arr.length; i++) {
            if (arr[i] === val) return true;
        }
        return false;
    }

    function trim(s) {
        return String(s).replace(/^[\s﻿\xA0]+|[\s﻿\xA0]+$/g, "");
    }

    function escapeRegExp(s) {
        return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function isArray(x) {
        return Object.prototype.toString.call(x) === "[object Array]";
    }

    // ---------- Data parsing ----------

    // Pick the delimiter from the header line (ignoring anything inside quotes).
    // Tab wins ties, since pasting from a spreadsheet gives tabs.
    function detectDelimiter(text) {
        var counts = { "\t": 0, ",": 0, ";": 0 };
        var inQuotes = false;
        for (var i = 0; i < text.length; i++) {
            var c = text.charAt(i);
            if (c === '"') { inQuotes = !inQuotes; continue; }
            if (inQuotes) continue;
            if (c === "\n" || c === "\r") break;
            if (counts.hasOwnProperty(c)) counts[c]++;
        }
        if (counts["\t"] > 0 && counts["\t"] >= counts[","] && counts["\t"] >= counts[";"]) return "\t";
        if (counts[";"] > counts[","]) return ";";
        return ",";
    }

    // RFC 4180-style parser: quoted fields, "" for a literal quote, delimiters and
    // line breaks inside quotes, CRLF / LF / CR line endings. Returns an array of
    // rows, each an array of strings. A quote only opens a quoted field at the very
    // start of a field, so 5" tall stays literal.
    function parseDelimited(text, delim) {
        var rows = [], row = [], field = "";
        var inQuotes = false;
        var i = 0, n = text.length, c;

        if (n > 0 && text.charCodeAt(0) === 0xFEFF) i = 1; // byte order mark

        while (i < n) {
            c = text.charAt(i);
            if (inQuotes) {
                if (c === '"') {
                    if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
                    inQuotes = false; i++; continue;
                }
                field += c; i++; continue;
            }
            if (c === '"' && field === "") { inQuotes = true; i++; continue; }
            if (c === delim) { row.push(field); field = ""; i++; continue; }
            if (c === "\r" || c === "\n") {
                if (c === "\r" && text.charAt(i + 1) === "\n") i++;
                row.push(field); rows.push(row);
                row = []; field = ""; i++;
                continue;
            }
            field += c; i++;
        }
        if (inQuotes) throw new Error("Data has an opening quote with no closing quote.");
        if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
        return rows;
    }

    function uniqueHeaders(raw) {
        var out = [], seen = {};
        for (var i = 0; i < raw.length; i++) {
            var h = trim(raw[i]);
            if (h === "") { out.push(""); continue; }
            var name = h, k = 2;
            while (seen.hasOwnProperty(name)) { name = h + "_" + k; k++; }
            seen[name] = true;
            out.push(name);
        }
        return out;
    }

    function parseJSONText(text) {
        if (typeof JSON !== "undefined" && JSON && JSON.parse) return JSON.parse(text);
        // Older ExtendScript has no JSON: use the json2.js safety check, then eval
        var t = text.replace(/\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4})/g, "@")
                    .replace(/"[^"\\\n\r]*"|true|false|null|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?/g, "]")
                    .replace(/(?:^|:|,)(?:\s*\[)+/g, "");
        if (!/^[\],:{}\s]*$/.test(t)) throw new Error("Data isn't valid JSON.");
        return eval("(" + text + ")");
    }

    function parseJSONData(text) {
        var value = parseJSONText(text);
        var list = null;

        if (isArray(value)) {
            list = value;
        } else if (value && typeof value === "object") {
            // {"rows": [...]} -> use the one array property; otherwise a single row
            var arrayKeys = [];
            for (var key in value) {
                if (value.hasOwnProperty(key) && isArray(value[key])) arrayKeys.push(key);
            }
            list = arrayKeys.length === 1 ? value[arrayKeys[0]] : [value];
        }
        if (!list) throw new Error("JSON should be an array of objects.");

        var headers = [], seen = {}, rows = [];
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (!item || typeof item !== "object" || isArray(item)) {
                throw new Error("JSON should be an array of objects (item " + (i + 1) + " isn't).");
            }
            var row = {};
            for (var k in item) {
                if (!item.hasOwnProperty(k)) continue;
                if (!seen.hasOwnProperty(k)) { seen[k] = true; headers.push(k); }
                row[k] = (item[k] === null || item[k] === undefined) ? "" : String(item[k]);
            }
            rows.push(row);
        }
        return { rows: rows, headers: headers, format: "JSON" };
    }

    // Returns { rows: [ {header: value} ], headers: [...], format: "CSV"|"TSV"|... }
    // Throws an Error with a readable message if the data can't be read.
    function parseData(text) {
        text = String(text || "");
        if (text.charCodeAt(0) === 0xFEFF) text = text.substring(1);
        var trimmed = trim(text);
        if (trimmed === "") return { rows: [], headers: [], format: "" };

        var first = trimmed.charAt(0);
        if (first === "{" || first === "[") return parseJSONData(trimmed);

        var delim = detectDelimiter(text);
        var table = parseDelimited(text, delim);

        // Drop blank lines
        var lines = [];
        for (var i = 0; i < table.length; i++) {
            var blank = true;
            for (var j = 0; j < table[i].length; j++) {
                if (trim(table[i][j]) !== "") { blank = false; break; }
            }
            if (!blank) lines.push(table[i]);
        }
        if (lines.length < 2) throw new Error("Need a header row plus at least one row of data.");

        var headers = uniqueHeaders(lines[0]);
        var rows = [];
        for (var r = 1; r < lines.length; r++) {
            var obj = {};
            for (var c = 0; c < headers.length; c++) {
                if (headers[c] === "") continue;
                obj[headers[c]] = c < lines[r].length ? lines[r][c] : "";
            }
            rows.push(obj);
        }

        var usable = [];
        for (var h = 0; h < headers.length; h++) if (headers[h] !== "") usable.push(headers[h]);

        var fmt = delim === "\t" ? "TSV" : (delim === ";" ? "CSV (;)" : "CSV");
        return { rows: rows, headers: usable, format: fmt };
    }

    // ---------- Numbers in names ----------

    // Last run of digits in a name: { pre, number, post, pad } or null
    function lastNumber(name) {
        var m = /^([\s\S]*?)(\d+)(\D*)$/.exec(String(name));
        if (!m) return null;
        return { pre: m[1], number: m[2], post: m[3], pad: m[2].length };
    }

    // Pull the number out of a name using a pattern like "Lower Third {#}".
    // Returns the digits as a string, or null if the pattern has no {#} or doesn't match.
    function patternNumber(name, pattern) {
        pattern = String(pattern || "");
        var parts = pattern.split("{#}");
        if (parts.length < 2) return null;

        var src = escapeRegExp(parts[0]) + "(\\d+)";
        for (var i = 1; i < parts.length; i++) {
            src += escapeRegExp(parts[i]);
            if (i < parts.length - 1) src += "\\d+"; // any further {#} just has to be digits
        }
        var re;
        try { re = new RegExp(src); } catch (e) { return null; }
        var m = re.exec(String(name));
        return m ? m[1] : null;
    }

    function padNumber(n, width) {
        var s = String(n);
        while (s.length < width) s = "0" + s;
        return s;
    }

    // ---------- Templates ----------

    // Replace {#} and {Header} tokens in one pass (so values are never re-scanned).
    // Returns { text, unresolved: ["{Foo}", ...] }
    function fillTemplate(template, number, row) {
        var unresolved = [];
        var text = String(template).replace(/\{([^{}]*)\}/g, function (whole, key) {
            if (key === "#") return number;
            if (row && row.hasOwnProperty(key)) return String(row[key]);
            unresolved.push(whole);
            return whole;
        });
        return { text: text, unresolved: unresolved };
    }

    // Make a string safe to use as a file name on macOS and Windows
    function sanitizeName(s) {
        s = String(s)
            .replace(/[\u0000-\u001F]/g, " ")
            .replace(/[\/\\:*?"<>|]/g, "-")
            .replace(/\s+/g, " ");
        s = trim(s);
        s = s.replace(/^\.+/, "").replace(/[. ]+$/, "");
        return s;
    }

    // ---------- Suggestions for the UI ----------

    function suggestPattern(stem) {
        var n = lastNumber(stem);
        return n ? n.pre + "{#}" + n.post : "";
    }

    function suggestToken(headers) {
        if (!headers || headers.length === 0) return "{#}";
        var firstIdx = -1, lastIdx = -1, nameIdx = -1;
        for (var i = 0; i < headers.length; i++) {
            var h = String(headers[i]).toLowerCase().replace(/\s+/g, "");
            if (firstIdx === -1 && h.indexOf("first") !== -1) firstIdx = i;
            if (lastIdx === -1 && h.indexOf("last") !== -1) lastIdx = i;
            if (nameIdx === -1 && h.indexOf("name") !== -1) nameIdx = i;
        }
        if (firstIdx !== -1 && lastIdx !== -1) return "{" + headers[firstIdx] + "} {" + headers[lastIdx] + "}";
        if (nameIdx !== -1) return "{" + headers[nameIdx] + "}";
        return "{#}";
    }

    // Template that swaps the number in a name for a data token: "Lower Third 02" -> "Lower Third {Name}"
    function suggestTemplate(stem, headers) {
        var token = suggestToken(headers);
        var seps = ["_", "-", " "];
        var n = lastNumber(stem);
        if (n) {
            var sep = "_";
            if (n.pre.length === 0 || arrayContains(seps, n.pre.charAt(n.pre.length - 1))) sep = "";
            return n.pre + sep + token + n.post;
        }
        var lastChar = stem.charAt(stem.length - 1);
        return stem + (arrayContains(seps, lastChar) ? "" : " ") + token;
    }

    // ---------- Names for comps duplicated from a master ----------

    // Names for `count` copies of a master comp: "Lower Third 01", "Lower Third 02", ...
    // Uses the numbering pattern if it fits the master's name, otherwise the master's own
    // number is swapped out, otherwise " {#}" is added. `existing` lists comp names already
    // in the project; any that clash come back in `clashes`.
    function planCompNames(masterName, pattern, count, existing) {
        var pat = "";
        if (patternNumber(masterName, pattern) !== null) pat = pattern;
        if (pat === "") pat = suggestPattern(masterName);
        if (pat === "") pat = masterName + (/[\s_\-]$/.test(masterName) ? "" : " ") + "{#}";

        var width = Math.max(String(count).length, 2);
        var ln = lastNumber(masterName);
        if (ln && ln.pad > width) width = ln.pad;

        var taken = {};
        for (var e = 0; e < existing.length; e++) taken[String(existing[e]).toLowerCase()] = true;

        var names = [], clashes = [];
        for (var i = 1; i <= count; i++) {
            var name = pat.split("{#}").join(padNumber(i, width));
            names.push(name);
            if (taken.hasOwnProperty(name.toLowerCase())) clashes.push(name);
        }
        return { pattern: pat, names: names, clashes: clashes };
    }

    // ---------- Building the new names ----------

    function keyOf(dir, name) {
        return ((dir === null || dir === undefined) ? "" : dir) + "/" + name;
    }

    // items: [{ name, stem, ext, dir, isFile }]  (dir may be null)
    // opts:  { pattern, template, rows, lookup }  lookup: "number" (row = number in name) or "order"
    // Returns one result per item; result.error is set if a name can't be built.
    function buildResults(items, opts) {
        var rows = opts.rows || [];
        var results = [];

        for (var idx = 0; idx < items.length; idx++) {
            var item = items[idx];
            var stem = item.stem;

            // 1) number from the user's pattern, 2) last number in the name, 3) position
            var number = patternNumber(stem, opts.pattern);
            if (number === null) {
                var ln = lastNumber(stem);
                if (ln) number = ln.number;
            }
            var fromName = number !== null;
            if (!fromName) number = padNumber(idx + 1, 2);

            // Which data row?
            var rowIndex = idx;
            if (opts.lookup === "number" && fromName) rowIndex = parseInt(number, 10) - 1;
            var row = rows[rowIndex];

            var r = {
                index: idx,
                before: item.name,
                number: number,
                rowIndex: rowIndex,
                ext: item.ext || "",
                dir: item.dir === undefined ? null : item.dir,
                sourceKey: (item.isFile && item.dir) ? keyOf(item.dir, item.name).toLowerCase() : null,
                base: "",
                after: "",
                final: "",
                action: "rename",
                note: "",
                error: ""
            };

            if (rows.length > 0 && !row) {
                r.error = "No data row " + (rowIndex + 1) + " (data has " + rows.length + ")";
            } else {
                var filled = fillTemplate(opts.template, number, row || {});
                if (filled.unresolved.length > 0) {
                    r.error = "Unknown field " + filled.unresolved.join(", ");
                } else {
                    r.base = sanitizeName(filled.text);
                    if (r.base === "") r.error = "Name came out empty";
                }
            }
            r.after = r.base + r.ext;
            r.final = r.after;
            results.push(r);
        }
        return results;
    }

    // Decide what happens to each result given the conflict policy:
    //   "halt" | "skip" | "keep" | "overwrite"
    // existsFn(dir, name) says whether a file is already there. Sets r.action to one of
    //   rename | overwrite | skip | unchanged | conflict | error   (and r.final / r.note)
    function planConflicts(results, policy, existsFn) {
        var used = {};     // names claimed so far in this batch
        var sources = {};  // files that are part of this batch (about to be renamed)
        var i, r;

        for (i = 0; i < results.length; i++) {
            if (results[i].sourceKey) sources[results[i].sourceKey] = true;
        }

        for (i = 0; i < results.length; i++) {
            r = results[i];
            if (r.error) { r.action = "error"; continue; }

            r.final = r.after;
            r.action = "rename";
            r.note = "";

            var key = keyOf(r.dir, r.after).toLowerCase();

            if (r.sourceKey && r.sourceKey === key) { // already has this name
                r.action = "unchanged";
                used[key] = true;
                continue;
            }

            var inBatch = used.hasOwnProperty(key);
            var onDisk = r.dir !== null && existsFn(r.dir, r.after);

            if (!inBatch && !onDisk) { used[key] = true; continue; }

            // Overwriting must never hit another item of this batch
            if (policy === "overwrite" && (inBatch || sources[key])) {
                r.action = "error";
                r.error = inBatch ? "Two items would get the name " + r.after
                                  : r.after + " is another file in this batch";
                continue;
            }

            if (policy === "skip") { r.action = "skip"; r.note = r.after + " already exists"; continue; }

            if (policy === "keep") {
                var k = 2, cand, ckey;
                do {
                    cand = r.base + "_" + k + r.ext;
                    ckey = keyOf(r.dir, cand).toLowerCase();
                    k++;
                } while (used.hasOwnProperty(ckey) || sources[ckey] || (r.dir !== null && existsFn(r.dir, cand)));
                r.final = cand;
                r.note = "kept both";
                used[ckey] = true;
                continue;
            }

            if (policy === "overwrite") { r.action = "overwrite"; r.note = "overwrites existing"; used[key] = true; continue; }

            // halt
            r.action = "conflict";
            r.note = r.after + (inBatch ? " is used twice in this batch" : " already exists");
        }
        return results;
    }

    // Any result that should stop the whole run?
    function blockers(results) {
        var out = [];
        for (var i = 0; i < results.length; i++) {
            if (results[i].action === "error" || results[i].action === "conflict") out.push(results[i]);
        }
        return out;
    }

    return {
        parseData: parseData,
        parseDelimited: parseDelimited,
        detectDelimiter: detectDelimiter,
        lastNumber: lastNumber,
        patternNumber: patternNumber,
        fillTemplate: fillTemplate,
        sanitizeName: sanitizeName,
        suggestPattern: suggestPattern,
        suggestTemplate: suggestTemplate,
        planCompNames: planCompNames,
        buildResults: buildResults,
        planConflicts: planConflicts,
        blockers: blockers,
        trim: trim
    };
})();
//#CORE-END


// ============================================================================
// 2. AFTER EFFECTS ACCESS (selection, render queue, files)
// ============================================================================

function decodeName(name) {
    try { return decodeURI(name); } catch (e) { return name; }
}

// "clip.final.mov" -> { stem: "clip.final", ext: ".mov" }
function splitExtension(fileName) {
    var dot = fileName.lastIndexOf(".");
    if (dot > 0) return { stem: fileName.substring(0, dot), ext: fileName.substring(dot) };
    return { stem: fileName, ext: "" };
}

function getSelectedComps() {
    var sel = app.project.selection || [];
    var out = [];
    for (var i = 0; i < sel.length; i++) {
        if (sel[i] instanceof CompItem) out.push(sel[i]);
    }
    return out;
}

// First render queue item for a comp, or null
function findQueueItem(comp) {
    var rq = app.project.renderQueue;
    for (var i = 1; i <= rq.numItems; i++) {
        var item = rq.item(i);
        if (item.comp && item.comp.id === comp.id) return item;
    }
    return null;
}

// Where a queued comp currently renders to: { dir, ext } (dir null if not queued yet)
function queueTarget(comp) {
    var rqItem = findQueueItem(comp);
    if (!rqItem) return { dir: null, ext: "" };
    var file = rqItem.outputModule(1).file;
    if (!file) return { dir: Folder.myDocuments.fsName, ext: "" };
    return {
        dir: file.parent ? file.parent.fsName : Folder.myDocuments.fsName,
        ext: splitExtension(decodeName(file.name)).ext
    };
}

function compItems(comps) {
    var items = [];
    for (var i = 0; i < comps.length; i++) {
        var t = queueTarget(comps[i]);
        items.push({ name: comps[i].name, stem: comps[i].name, ext: t.ext, dir: t.dir, isFile: false, ref: comps[i] });
    }
    return items;
}

function fileItems(files) {
    var items = [];
    for (var i = 0; i < files.length; i++) {
        var name = decodeName(files[i].name);
        var parts = splitExtension(name);
        items.push({
            name: name, stem: parts.stem, ext: parts.ext,
            dir: files[i].parent.fsName, isFile: true, ref: files[i]
        });
    }
    return items;
}

function allCompNames() {
    var out = [];
    for (var i = 1; i <= app.project.numItems; i++) {
        if (app.project.item(i) instanceof CompItem) out.push(app.project.item(i).name);
    }
    return out;
}

function fileExists(dir, name) {
    return new File(dir + "/" + name).exists;
}

function ensureQueued(comps) {
    for (var i = 0; i < comps.length; i++) {
        if (!findQueueItem(comps[i])) app.project.renderQueue.items.add(comps[i]);
    }
}

// Carry out the renames in `results` (already planned and free of blockers).
// Sets r.status to "done" | "failed: ..." for the report.
function applyFileRenames(results, items) {
    for (var i = 0; i < results.length; i++) {
        var r = results[i];
        if (r.action !== "rename" && r.action !== "overwrite") continue;
        try {
            var file = items[i].ref;
            if (!file.exists) { r.status = "failed: source file is missing"; continue; }
            if (r.action === "overwrite") {
                var existing = new File(r.dir + "/" + r.final);
                if (existing.exists) existing.remove();
            }
            r.status = file.rename(r.final) ? "done" : "failed: rename was refused";
        } catch (e) {
            r.status = "failed: " + e.toString();
        }
    }
}

function applyQueueRenames(results, items) {
    for (var i = 0; i < results.length; i++) {
        var r = results[i];
        if (r.action !== "rename" && r.action !== "overwrite") continue;
        try {
            var rqItem = findQueueItem(items[i].ref);
            if (!rqItem) { r.status = "failed: comp isn't in the render queue"; continue; }
            var om = rqItem.outputModule(1);
            var dir = om.file && om.file.parent ? om.file.parent.fsName : Folder.myDocuments.fsName;
            om.file = new File(dir + "/" + r.final);
            r.status = "done";
        } catch (e) {
            r.status = "failed: " + e.toString();
        }
    }
}


// ============================================================================
// 3. UI
// ============================================================================

// Close the panel from a previous run
if ($.global.batchRenamerWindow instanceof Window) {
    try { $.global.batchRenamerWindow.close(); } catch (e) {}
    $.global.batchRenamerWindow = null;
}

function batchRenamerPanel() {

    // ---------- State ----------
    var dataRows = [];                // parsed data rows
    var dataHeaders = [];             // header names, for suggestions and the token list
    var selectedFiles = [];           // File objects in file mode
    var patternEdited = false;        // user typed in the pattern field
    var templateEdited = false;       // user typed in the template field
    var previewIndex = 0;
    var previewCount = 0;
    var lastAutoTemplate = "";

    var HELPER_TEXT = "Paste data here (CSV, TSV, or JSON)";
    var dataHintActive = true;

    // ---------- Window ----------
    var win = new Window("palette", "Batch Rename Utility", undefined, { resizeable: true });
    $.global.batchRenamerWindow = win;
    win.orientation = "column";
    win.alignChildren = ["fill", "top"];
    win.margins = 10;

    // ---------- 1: Renaming mode ----------
    var panelMode = win.add("panel", undefined, "1: Renaming Mode");
    panelMode.orientation = "column";
    panelMode.alignChildren = "fill";
    panelMode.margins = 10;

    var radioComps = panelMode.add("radiobutton", undefined, "Send named items to Queue");
    var radioFiles = panelMode.add("radiobutton", undefined, "Rename existing files");
    radioComps.value = true;

    var groupSelect = panelMode.add("group");
    groupSelect.orientation = "row";
    groupSelect.alignChildren = ["right", "center"];
    groupSelect.alignment = ["fill", "center"];
    groupSelect.spacing = 10;

    var buttonCreate = groupSelect.add("button", undefined, "Create Comps from Data");
    buttonCreate.helpTip = "Select ONE master comp. It's duplicated once per data row, each copy named " +
        "with the row number and queued with its output named from the data.";
    var buttonSelect = groupSelect.add("button", undefined, "Refresh Selection");
    var labelSelect = groupSelect.add("statictext", undefined, "No comps selected");
    labelSelect.justify = "right";
    labelSelect.alignment = ["right", "center"];
    labelSelect.preferredSize.width = 180;

    // ---------- 2: Data source ----------
    var panelData = win.add("panel", undefined, "2: Data Source");
    panelData.orientation = "column";
    panelData.alignChildren = "fill";
    panelData.margins = 10;

    var textData = panelData.add("edittext", undefined, HELPER_TEXT, { multiline: true });
    textData.preferredSize.height = 80;

    var groupDataButtons = panelData.add("group");
    groupDataButtons.orientation = "row";
    groupDataButtons.alignChildren = "left";
    groupDataButtons.add("statictext", undefined, "Or:");
    var buttonChooseFile = groupDataButtons.add("button", undefined, "Choose Data File...");
    var labelData = groupDataButtons.add("statictext", undefined, "No data loaded");
    labelData.justify = "right";
    labelData.alignment = ["right", "center"];
    labelData.preferredSize.width = 160;

    // ---------- 3: Numbering pattern ----------
    var panelPattern = win.add("panel", undefined, "3: Numbering Pattern");
    panelPattern.orientation = "column";
    panelPattern.alignChildren = "fill";
    panelPattern.margins = 10;

    panelPattern.add("statictext", undefined, "Use {#} to mark the number in the original name.");
    var textPattern = panelPattern.add("edittext", undefined, "");
    textPattern.helpTip = "e.g. Lower Third {#}";
    textPattern.preferredSize.height = 25;

    var groupLookup = panelPattern.add("group");
    groupLookup.orientation = "row";
    groupLookup.add("statictext", undefined, "Pick data row by:");
    var dropLookup = groupLookup.add("dropdownlist", undefined, ["Number in name", "Selection order"]);
    dropLookup.selection = 0;
    dropLookup.helpTip = "Number in name: 'Lower Third 03' uses data row 3 (falls back to order if the name has no number).";

    // ---------- 4: Filename template ----------
    var panelTemplate = win.add("panel", undefined, "4: Filename Template");
    panelTemplate.orientation = "column";
    panelTemplate.alignChildren = "fill";
    panelTemplate.margins = 10;

    var labelFields = panelTemplate.add("statictext", undefined, "Available tokens: {#}");
    labelFields.justify = "left";
    labelFields.preferredSize.width = 300;

    var textTemplate = panelTemplate.add("edittext", undefined, "{#}");
    textTemplate.preferredSize.height = 25;

    var groupPreview = panelTemplate.add("group");
    groupPreview.orientation = "row";
    groupPreview.alignChildren = ["fill", "center"];
    var labelPreview = groupPreview.add("statictext", undefined, "");
    labelPreview.alignment = ["fill", "center"];
    labelPreview.preferredSize.width = 300;

    var groupNav = panelTemplate.add("group");
    groupNav.orientation = "row";
    groupNav.alignChildren = ["center", "center"];
    groupNav.spacing = 6;
    var buttonPrev = groupNav.add("button", undefined, "<");
    buttonPrev.preferredSize.width = 25;
    var textPreviewIndex = groupNav.add("edittext", undefined, "1");
    textPreviewIndex.preferredSize.width = 30;
    textPreviewIndex.justify = "center";
    var labelPreviewOf = groupNav.add("statictext", undefined, "of 0");
    var buttonNext = groupNav.add("button", undefined, ">");
    buttonNext.preferredSize.width = 25;

    // ---------- 5: Conflicts ----------
    var panelConflicts = win.add("panel", undefined, "5: Filename Conflicts");
    panelConflicts.orientation = "column";
    panelConflicts.alignChildren = "left";
    panelConflicts.margins = 10;

    var radioHalt = panelConflicts.add("radiobutton", undefined, "Halt on conflict");
    var radioSkip = panelConflicts.add("radiobutton", undefined, "Skip existing items");
    var radioKeep = panelConflicts.add("radiobutton", undefined, "Keep both");
    var radioOverwrite = panelConflicts.add("radiobutton", undefined, "Overwrite existing files");
    radioHalt.value = true; // safe default

    // ---------- Run buttons ----------
    var groupRun = win.add("group");
    groupRun.orientation = "row";
    groupRun.alignment = ["right", "top"];
    groupRun.spacing = 10;
    var buttonDryRun = groupRun.add("button", undefined, "Dry Run (Report only)");
    var buttonRename = groupRun.add("button", undefined, "Rename Now!");
    buttonDryRun.enabled = false;
    buttonRename.enabled = false;

    // ---------- Helpers ----------
    function inFileMode() { return radioFiles.value; }

    function conflictPolicy() {
        if (radioSkip.value) return "skip";
        if (radioKeep.value) return "keep";
        if (radioOverwrite.value) return "overwrite";
        return "halt";
    }

    function currentItems() {
        return inFileMode() ? fileItems(selectedFiles) : compItems(getSelectedComps());
    }

    function currentOptions() {
        return {
            pattern: textPattern.text,
            template: textTemplate.text,
            rows: dataRows,
            lookup: dropLookup.selection && dropLookup.selection.index === 1 ? "order" : "number"
        };
    }

    function currentResults(items) {
        return RenamerCore.buildResults(items || currentItems(), currentOptions());
    }

    // ---------- Preview ----------
    function updatePreviewNav() {
        textPreviewIndex.text = String(previewIndex + 1);
        labelPreviewOf.text = "of " + previewCount;
        buttonPrev.enabled = previewIndex > 0;
        buttonNext.enabled = previewIndex < previewCount - 1;
    }

    function updatePreview(index) {
        if (index === undefined) index = previewIndex;
        var results = currentResults();
        previewCount = results.length;
        previewIndex = previewCount === 0 ? 0 : Math.max(0, Math.min(index, previewCount - 1));

        if (previewCount === 0) {
            labelPreview.text = "No preview available";
        } else {
            var r = results[previewIndex];
            labelPreview.text = r.error ? "Problem: " + r.error : "Preview: " + r.after;
        }
        updatePreviewNav();
    }

    function updateRunButtons() {
        var ok = currentItems().length > 0 && dataRows.length > 0;
        buttonDryRun.enabled = ok;
        buttonRename.enabled = ok;
        buttonCreate.enabled = !inFileMode() && dataRows.length > 0 && getSelectedComps().length === 1;
    }

    function updateSelectionLabel() {
        if (inFileMode()) {
            labelSelect.text = selectedFiles.length === 0 ? "No files selected" : "Files selected: " + selectedFiles.length;
        } else {
            var n = getSelectedComps().length;
            labelSelect.text = n === 0 ? "No comps selected" : "Comps selected: " + n;
        }
    }

    // Suggest the numbering pattern and filename template from the first item's name
    function autoSuggest() {
        var items = currentItems();
        var stem = items.length > 0 ? items[0].stem : "";
        if (stem === "") return;

        if (!patternEdited) {
            textPattern.text = RenamerCore.suggestPattern(stem);
            panelPattern.text = "3: Numbering Pattern (Autodetected)";
        }
        if (!templateEdited) {
            textTemplate.text = RenamerCore.suggestTemplate(stem, dataHeaders);
            lastAutoTemplate = textTemplate.text;
            panelTemplate.text = "4: Filename Template (Autodetected)";
        }
    }

    function refreshAll() {
        updateSelectionLabel();
        autoSuggest();
        updatePreview(previewIndex);
        updateRunButtons();
    }

    // ---------- Data ----------
    function loadData(text) {
        dataRows = [];
        dataHeaders = [];
        labelFields.text = "Available tokens: {#}";

        if (!text || text === HELPER_TEXT) {
            labelData.text = "No data loaded";
            return;
        }
        try {
            var parsed = RenamerCore.parseData(text);
            dataRows = parsed.rows;
            dataHeaders = parsed.headers;
            labelData.text = dataRows.length === 0 ? "No data loaded" : dataRows.length + " rows (" + parsed.format + ")";
            var tokens = ["{#}"];
            for (var i = 0; i < dataHeaders.length; i++) tokens.push("{" + dataHeaders[i] + "}");
            labelFields.text = "Available tokens: " + tokens.join(", ");
        } catch (e) {
            labelData.text = "Unable to read data";
            alert("Couldn't read the data:\n" + e.message);
        }
    }

    // ---------- Report ----------
    function describe(r) {
        if (r.error) return "ERROR   " + r.before + "  :  " + r.error;
        if (r.action === "conflict") return "CONFLICT   " + r.before + "  →  " + r.after + "  (" + r.note + ")";
        if (r.action === "skip") return "SKIPPED   " + r.before + "  (" + r.note + ")";
        if (r.action === "unchanged") return "UNCHANGED   " + r.before;
        var line = r.before + "   →   " + r.final;
        if (r.note) line += "   (" + r.note + ")";
        if (r.status && r.status !== "done") line += "   [" + r.status + "]";
        return line;
    }

    function showReport(title, headline, results) {
        var dlg = new Window("dialog", title);
        dlg.orientation = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.margins = 15;

        var lines = [headline, "------------------------------------", ""];
        for (var i = 0; i < results.length; i++) lines.push(describe(results[i]));

        var box = dlg.add("edittext", undefined, lines.join("\n"), { multiline: true, scrolling: true });
        box.preferredSize = [640, 320];
        dlg.add("button", undefined, "OK", { name: "ok" });
        dlg.show();
    }

    // Build the full plan (names + conflicts). In comp mode, queue targets are looked up
    // fresh so existing output files are checked too.
    function makePlan() {
        var items = currentItems();
        var results = currentResults(items);
        RenamerCore.planConflicts(results, conflictPolicy(), fileExists);
        return { items: items, results: results };
    }

    function countActions(results, wanted) {
        var n = 0;
        for (var i = 0; i < results.length; i++) if (results[i].action === wanted) n++;
        return n;
    }

    function blockedHeadline(results) {
        var b = RenamerCore.blockers(results).length;
        return "NOTHING WAS RENAMED. " + b + " item" + (b === 1 ? " needs" : "s need") + " attention first.";
    }

    // ---------- Events ----------
    function setMode() {
        buttonSelect.text = inFileMode() ? "Select Files to Rename..." : "Refresh Selection";
        buttonCreate.visible = !inFileMode();
        refreshAll();
    }
    radioComps.onClick = setMode;
    radioFiles.onClick = setMode;

    buttonSelect.onClick = function () {
        if (!inFileMode()) { refreshAll(); return; }

        var picked = File.openDialog("Select files (or cancel to select a folder)", "", true);
        var chosen = [];
        if (picked) {
            chosen = picked instanceof Array ? picked : [picked];
        } else {
            var folder = Folder.selectDialog("Select a folder containing files");
            if (!folder) return;
            var all = folder.getFiles();
            for (var i = 0; i < all.length; i++) if (all[i] instanceof File) chosen.push(all[i]);
        }
        selectedFiles = chosen;
        refreshAll();
    };

    // Data box: clear the hint on focus, restore it when left empty
    textData.onActivate = function () {
        if (dataHintActive) { textData.text = ""; dataHintActive = false; }
    };
    textData.onDeactivate = function () {
        if (RenamerCore.trim(textData.text) === "") { textData.text = HELPER_TEXT; dataHintActive = true; }
    };
    textData.onChange = function () {
        loadData(textData.text);
        autoSuggest();
        updatePreview(0);
        updateRunButtons();
    };

    buttonChooseFile.onClick = function () {
        var f = File.openDialog("Select CSV/TSV/JSON file");
        if (!f) return;
        f.encoding = "UTF-8";
        f.open("r");
        var contents = f.read();
        f.close();
        textData.text = contents;
        dataHintActive = false;
        loadData(contents);
        autoSuggest();
        updatePreview(0);
        updateRunButtons();
    };

    textPattern.onChanging = function () { patternEdited = true; updatePreview(0); };
    textTemplate.onChanging = function () {
        if (textTemplate.text !== lastAutoTemplate) templateEdited = true;
        updatePreview(0);
    };
    dropLookup.onChange = function () { updatePreview(previewIndex); };

    buttonPrev.onClick = function () { updatePreview(previewIndex - 1); };
    buttonNext.onClick = function () { updatePreview(previewIndex + 1); };
    function commitPreviewIndex() {
        var n = parseInt(textPreviewIndex.text, 10);
        if (isNaN(n)) { updatePreviewNav(); return; }
        updatePreview(n - 1);
    }
    textPreviewIndex.onChange = commitPreviewIndex;
    textPreviewIndex.onDeactivate = commitPreviewIndex;

    win.onActivate = function () { // pick up project selection changes
        if (!inFileMode()) { updateSelectionLabel(); updateRunButtons(); }
    };
    win.onResizing = win.onResize = function () { this.layout.resize(); };

    buttonDryRun.onClick = function () {
        var plan = makePlan();
        var blocked = RenamerCore.blockers(plan.results).length;
        var headline = "DRY RUN - nothing has been changed. " +
            countActions(plan.results, "rename") + " to rename" +
            (blocked ? ", " + blocked + " need attention." : ".");
        showReport("Dry Run Report", headline, plan.results);
    };

    buttonRename.onClick = function () {
        var plan = makePlan();

        if (RenamerCore.blockers(plan.results).length > 0) {
            showReport("Can't Rename Yet", blockedHeadline(plan.results), plan.results);
            return;
        }

        if (inFileMode()) {
            var n = countActions(plan.results, "rename") + countActions(plan.results, "overwrite");
            if (n === 0) { alert("Nothing to rename."); return; }
            if (!confirm("Rename " + n + " file" + (n === 1 ? "" : "s") + " on disk? This can't be undone from After Effects.")) return;
            applyFileRenames(plan.results, plan.items);
            selectedFiles = [];
        } else {
            app.beginUndoGroup("Batch Rename: Send to Render Queue");
            try {
                var comps = getSelectedComps();
                ensureQueued(comps);
                // Plan again now that every comp is queued, so output folders are known
                plan = makePlan();
                if (RenamerCore.blockers(plan.results).length > 0) {
                    showReport("Can't Rename Yet",
                        blockedHeadline(plan.results) + " (The comps were added to the Render Queue.)", plan.results);
                    return;
                }
                applyQueueRenames(plan.results, plan.items);
            } finally {
                try { app.endUndoGroup(); } catch (e) {}
            }
        }

        showReport("Renaming Report", "RENAMING REPORT - " + countActions(plan.results, "rename") + " renamed.", plan.results);
        refreshAll();
    };

    // Duplicate the selected master comp once per data row, name the copies by number,
    // queue them, and name their outputs from the data.
    buttonCreate.onClick = function () {
        var masters = getSelectedComps();
        if (masters.length !== 1) { alert("Select exactly one master comp."); return; }
        if (dataRows.length === 0) { alert("Load some data first."); return; }

        var master = masters[0];
        var plan = RenamerCore.planCompNames(master.name, textPattern.text, dataRows.length, allCompNames());

        if (plan.clashes.length > 0) {
            alert("Comps with these names already exist:\n" + plan.clashes.slice(0, 5).join("\n") +
                (plan.clashes.length > 5 ? "\n...and " + (plan.clashes.length - 5) + " more" : "") +
                "\n\nIf the master is named like one of the copies (e.g. \"" + master.name +
                "\"), rename the master first, for example by removing its number.");
            return;
        }

        // Check the names before creating anything
        var opts = currentOptions();
        opts.pattern = plan.pattern;
        opts.lookup = "number";
        var virtual = [];
        for (var v = 0; v < plan.names.length; v++) {
            virtual.push({ name: plan.names[v], stem: plan.names[v], ext: "", dir: null, isFile: false });
        }
        var dry = RenamerCore.planConflicts(RenamerCore.buildResults(virtual, opts), conflictPolicy(), fileExists);
        if (RenamerCore.blockers(dry).length > 0) {
            showReport("Can't Create Comps Yet", blockedHeadline(dry).replace("RENAMED", "CREATED"), dry);
            return;
        }

        var wanted = [];
        for (var d = 0; d < dry.length; d++) {
            if (dry[d].action === "rename" || dry[d].action === "overwrite") wanted.push(plan.names[d]);
        }
        if (wanted.length === 0) { alert("Nothing to create."); return; }
        if (!confirm("Duplicate \"" + master.name + "\" " + wanted.length + " time" + (wanted.length === 1 ? "" : "s") +
            " (" + wanted[0] + " ... " + wanted[wanted.length - 1] + ") and add them to the Render Queue?")) return;

        app.beginUndoGroup("Batch Rename: Create Comps from Data");
        try {
            var copies = [];
            for (var i = 0; i < wanted.length; i++) {
                var copy = master.duplicate();
                copy.name = wanted[i];
                copies.push(copy);
            }
            ensureQueued(copies);

            var items = compItems(copies);
            var results = RenamerCore.buildResults(items, opts);
            RenamerCore.planConflicts(results, conflictPolicy(), fileExists);
            if (RenamerCore.blockers(results).length > 0) {
                showReport("Output Name Problem",
                    blockedHeadline(results).replace("NOTHING WAS RENAMED.", "COMPS WERE CREATED AND QUEUED, BUT OUTPUTS WEREN'T NAMED.") +
                    " (Undo will remove the copies.)", results);
                return;
            }
            applyQueueRenames(results, items);
            showReport("Create Comps Report",
                "CREATED " + copies.length + " comps from \"" + master.name + "\" and queued them.", results);
        } finally {
            try { app.endUndoGroup(); } catch (e) {}
        }
        refreshAll();
    };

    // ---------- Open ----------
    refreshAll();
    win.center();
    win.show();
}

batchRenamerPanel();
