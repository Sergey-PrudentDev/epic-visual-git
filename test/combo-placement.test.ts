// Pure geometry tests for the branch combobox placement (src/combo-placement.ts).
// The 0.5.14 field bug — dropdowns that never appeared because fixed
// positioning was measured against the wrong coordinate space — is exactly
// what these numbers pin. Plain script style, same as the other tests here.
import assert from "node:assert/strict";
import { comboPlacement, comboDisplacement, COMBO_MIN_WIDTH } from "../src/combo-placement.ts";

const VP = { width: 1280, height: 768 };

// A trigger mid-panel: the popup sits below it, 4px under the trigger's bottom.
{
  const p = comboPlacement({ left: 100, top: 50, bottom: 74, width: 120 }, VP, 260);
  assert.equal(p.left, 100);
  assert.equal(p.top, 78);
  assert.equal(p.width, COMBO_MIN_WIDTH, "a narrow trigger still gets the 280px minimum");
}

// A wide trigger: the popup follows its width.
assert.equal(comboPlacement({ left: 40, top: 10, bottom: 34, width: 350 }, VP, 260).width, 350);

// Near the viewport bottom: flip ABOVE the trigger.
assert.equal(comboPlacement({ left: 100, top: 700, bottom: 724, width: 120 }, VP, 260).top, 700 - 260 - 4);

// No flip before the first paint (height unknown): always below for now.
assert.equal(comboPlacement({ left: 100, top: 700, bottom: 724, width: 120 }, VP, 0).top, 728);

// No flip when flipping would push the popup off the TOP edge: stay below.
{
  // below = 48; 48 + 260 = 308 > 292 (bottom limit), but above = 20 - 264 < 8
  const p = comboPlacement({ left: 100, top: 20, bottom: 44, width: 120 }, { width: 1280, height: 300 }, 260);
  assert.equal(p.top, 48);
}

// Right-edge clamp: a trigger near the right edge pulls the popup inside.
{
  const p = comboPlacement({ left: 1200, top: 50, bottom: 74, width: 120 }, VP, 260);
  assert.equal(p.left, VP.width - 8 - COMBO_MIN_WIDTH, "clamped so the right edge stays 8px inside");
}

// Left clamp for a trigger at (or off) the left edge.
assert.equal(comboPlacement({ left: -50, top: 50, bottom: 74, width: 100 }, VP, 260).left, 8);

// Displacement: the host shifted the popup; the correction cancels it out.
assert.deepEqual(comboDisplacement({ left: 260, top: 178 }, { left: 100, top: 78 }), { left: 160, top: 100 });

// Once the popup sits where its inline coordinates say, there is nothing to correct.
assert.equal(comboDisplacement({ left: 100, top: 78 }, { left: 100, top: 78 }), null);

// Sub-pixel disagreement is noise, not displacement.
assert.equal(comboDisplacement({ left: 100.2, top: 77.8 }, { left: 100, top: 78 }), null);

console.log("combo-placement test: OK — below/flip/clamp geometry and the one-step displacement correction");