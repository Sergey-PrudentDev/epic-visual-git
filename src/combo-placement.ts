// Placement decisions for the branch combobox popup (BranchCombo), extracted
// as pure functions so the geometry is unit-testable without a DOM
// (test/combo-placement.test.ts). The 0.5.11..0.5.14 combobox fixes each
// shipped a field-reported placement bug the tests could not see, so the
// numbers now live here where they CAN be seen.
//
// The popup is position:fixed at VIEWPORT coordinates inside a body-level
// portal (0.5.15). These helpers answer: where does it want to sit (below the
// trigger, flipped above near the viewport bottom, clamped to the 8px edges,
// width following the trigger with a 280px minimum) and how far did the host
// displace it (the one-step correction for ancestors that still displace
// fixed positioning despite the portal).

export interface ComboTriggerRect {
  left: number
  top: number
  bottom: number
  width: number
}

export interface ComboViewportSize {
  width: number
  height: number
}

export interface ComboPlacement {
  left: number
  top: number
  width: number
}

export const COMBO_MIN_WIDTH = 280
export const COMBO_EDGE = 8
export const COMBO_GAP = 4

/** Where the popup wants to sit: below the trigger, flipped above when the
 *  viewport bottom would clip it (only once a painted height is known),
 *  clamped so the 8px edges always stay visible, width = trigger width with
 *  the 280px minimum. */
export function comboPlacement(
  trigger: ComboTriggerRect,
  viewport: ComboViewportSize,
  popupHeight: number,
): ComboPlacement {
  const width = Math.max(trigger.width, COMBO_MIN_WIDTH)
  let left = Math.max(COMBO_EDGE, trigger.left)
  if (left + width > viewport.width - COMBO_EDGE) {
    left = Math.max(COMBO_EDGE, viewport.width - COMBO_EDGE - width)
  }
  const below = trigger.bottom + COMBO_GAP
  const above = trigger.top - popupHeight - COMBO_GAP
  const flips = popupHeight > 0 && below + popupHeight > viewport.height - COMBO_EDGE && above >= COMBO_EDGE
  return { left, top: Math.max(COMBO_EDGE, flips ? above : below), width }
}

/** How far the popup's painted position disagrees with its inline coordinates:
 *  the offset a transformed/contained ancestor adds to fixed positioning even
 *  inside the body portal. null when the popup sits exactly where it should
 *  (sub-pixel disagreement is noise), so the correction converges in one step. */
export function comboDisplacement(
  actual: { left: number; top: number },
  inline: { left: number; top: number },
): { left: number; top: number } | null {
  const left = actual.left - inline.left
  const top = actual.top - inline.top
  return Math.abs(left) < 0.5 && Math.abs(top) < 0.5 ? null : { left, top }
}