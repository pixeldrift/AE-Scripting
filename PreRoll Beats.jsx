// PreRoll Beats
// Plays an animation so that its IMPACT lands on layer markers, with the anticipation
// starting early enough to arrive on time.
//
//   Example: a kick-drum pedal swings forward and hits the drum. Animate that in a precomp
//   (wind-up, hit, rebound), drop the precomp in your comp, and put a marker on the layer
//   at every drum beat you hear. The pedal starts swinging BEFORE each marker and hits
//   exactly on it. Same idea for a crouch-jump-land: the marker is where the feet land.
//
// Setup (run this script with the precomp layer(s) selected):
//   - turns on Time Remap and stretches the layer across the comp
//   - adds two sliders, "Pre-Roll Frames" and "Beat Length (s)"
//   - applies the expression below to Time Remap
//
// Inside the precomp, build each beat as a slot that is `Beat Length` seconds long:
//
//   slot start                    impact                        slot end
//   |<------- Pre-Roll Frames ------->|<---- follow-through ---->|
//   rest pose  ... anticipation ...  HIT ... rebound ... back to rest
//
//   Beat 1 occupies 0 to Beat Length, beat 2 the next Beat Length, and so on. Use extra
//   slots for variations (left foot / right foot, soft hit / hard hit).
//
// Markers (on the precomp layer, in your main comp):
//   - the marker's TIME is where the hit lands
//   - the marker's COMMENT, if it's a number, picks the beat slot to play (default: 1)
//
// Behavior:
//   - between beats the layer rests on the first frame of the precomp
//   - if the next marker's anticipation starts before the current beat has finished, the
//     new beat takes over right then (it doesn't blend, so keep the first and last frames
//     of each slot at the same rest pose, and consider shorter follow-throughs for fast
//     passages)
//
// The expression is stored once, in EXPRESSION below.

var EXPRESSION = [
    "// PreRoll Beats: the hit lands on each marker; the anticipation starts early.",
    "var beatLength = Math.max(effect(\"Beat Length (s)\")(1), thisComp.frameDuration);",
    "var preRoll = Math.min(framesToTime(effect(\"Pre-Roll Frames\")(1)), beatLength);",
    "var defaultBeat = 1;   // used when a marker's comment isn't a number",
    "",
    "var result = 0;        // rest pose (first frame) unless a beat is playing",
    "if (marker.numKeys > 0) {",
    "  // The latest marker whose anticipation has started, i.e. whose hit is within preRoll of now",
    "  var k = marker.nearestKey(time + preRoll).index;",
    "  if (marker.key(k).time > time + preRoll) k--;",
    "  if (k >= 1) {",
    "    var m = marker.key(k);",
    "    var beat = parseInt(m.comment, 10);",
    "    if (isNaN(beat) || beat < 1) beat = defaultBeat;",
    "    var sinceHit = time - m.time;                  // negative during the pre-roll",
    "    if (sinceHit <= beatLength - preRoll) {        // still inside this beat's slot",
    "      result = (beat - 1) * beatLength + preRoll + sinceHit;",
    "    }",
    "  }",
    "}",
    "result;"
].join("\n");

// ---------------------------------------------------------------------------

function addSlider(layer, name, value) {
    var fx = layer.property("ADBE Effect Parade");
    if (fx.property(name)) return; // keep the user's setting if it's already there
    var slider = fx.addProperty("ADBE Slider Control");
    slider.name = name;
    slider.property("ADBE Slider Control-0001").setValue(value);
}

(function () {
    var comp = app.project.activeItem;
    if (!(comp instanceof CompItem)) { alert("Open a comp and select the precomp layer(s) first."); return; }
    var layers = comp.selectedLayers;
    if (layers.length === 0) { alert("Select the precomp layer(s) to set up."); return; }

    var skipped = [];
    app.beginUndoGroup("PreRoll Beats");
    try {
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            if (!(layer instanceof AVLayer) || !layer.canSetTimeRemapEnabled) { skipped.push(layer.name); continue; }

            addSlider(layer, "Pre-Roll Frames", 10);
            addSlider(layer, "Beat Length (s)", 1);

            layer.timeRemapEnabled = true;
            try { layer.outPoint = comp.duration; } catch (e) {} // let it play past the precomp's own length

            layer.property("ADBE Time Remapping").expression = EXPRESSION;
        }
    } finally {
        app.endUndoGroup();
    }

    var msg = "Done. Put markers on the layer where each hit should land (select it and press * on the numpad, or Layer > Add Marker).\n" +
        "A marker comment of 2, 3, ... plays that beat slot instead of beat 1.";
    if (skipped.length > 0) msg += "\n\nSkipped (can't time-remap): " + skipped.join(", ");
    alert(msg);
})();


// ---------------------------------------------------------------------------
// IDEAS FOR LATER (from the original notes; none of this is built)
// ---------------------------------------------------------------------------
//
// - Use markers INSIDE the precomp to define the beats, instead of fixed-length slots.
//   Each beat would be the span from one precomp marker to the next, with the hit at a
//   marker whose comment is "hit" (or the marker's own time). Beats could then differ in
//   length. In the expression: read the precomp's markers with
//   comp("Precomp Name").marker, which needs the precomp's name.
//
// - Use the marker DURATION to specify beat duration. A layer marker with a duration
//   could mean "play the follow-through for this long" (or stretch the slot to fit), via
//   marker.key(k).duration.
//
// - Use the COMMENT to specify pre-roll frames as well as the beat number, for example
//   "2:6" for beat 2 with 6 frames of pre-roll, or a "beat:preroll" pair. Parse with
//   split(":") and fall back to the slider when the second part is missing.
//
// - Named ranges? Marker comments that are names ("soft", "hard", "double") mapped to
//   slots through a lookup table at the top of the expression, instead of bare numbers.
//
// - Blending animation values? The beats hard-cut when one interrupts another. Blending
//   would mean crossfading between the outgoing beat's pose and the incoming one over a
//   few frames, which needs both poses evaluated at once. An expression on a single
//   time-remap can only return one time, so this probably needs two copies of the layer
//   (A/B, alternating on each marker) with opacity or a pose-matching crossfade.
//
// Loose fragments left in the same note, with no explanation (possibly a separate idea,
// for dialogue / talking-character animation):
//   Interrupting
//   Talking simultaneously
//   Info dumping
//   Tangents
