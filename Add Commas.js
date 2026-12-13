// Add Commas
// Expression for a text layer's Source Text. Formats a number with thousands separators:
//   1234567    ->  $1,234,567
//   -1234.5    ->  -$1,234.50   (with decimals = 2)
//
// Setup: add Effect > Expression Controls > Slider Control to the text layer, name it
// "Money Amount", animate it, and paste this into Source Text.

var prefix = "$";      // currency symbol, or "" for a plain number
var decimals = 0;      // digits after the decimal point

function addCommas(value, places) {
  var fixed = Math.abs(value).toFixed(places);     // "1234567.50"
  var parts = fixed.split(".");
  var whole = parts[0];
  var out = "";

  while (whole.length > 3) {                       // peel groups of three off the right side
    out = "," + whole.slice(-3) + out;
    whole = whole.slice(0, -3);
  }
  out = whole + out;
  if (parts.length > 1) out += "." + parts[1];

  var negative = value < 0 && parseFloat(fixed) !== 0;   // don't show "-0"
  return (negative ? "-" : "") + prefix + out;
}

addCommas(effect("Money Amount")(1), decimals);
