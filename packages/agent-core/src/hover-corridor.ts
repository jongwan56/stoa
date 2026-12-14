export type RectLike = { left: number; right: number; top: number; bottom: number };

type HoverSafeZoneTrackerInput = {
  getTriggerRect(): RectLike | null;
  getContentRect(): RectLike | null;
  onEnterSafeZone(): void;
  onLeaveSafeZone(): void;
};

function contains(rect: RectLike | null, x: number, y: number) {
  return rect && rect.left <= x && x <= rect.right && rect.top <= y && y <= rect.bottom;
}

function traversingGap(one: RectLike, two: RectLike, x: number, y: number) {
  const xmin = Math.min(one.left, two.left);
  const xmax = Math.max(one.right, two.right);
  const ymin = Math.min(one.top, two.top);
  const ymax = Math.max(one.bottom, two.bottom);
  if (x < xmin || x > xmax || y < ymin || y > ymax) return false;
  const nextX = Math.max(one.left, two.left);
  const endX = Math.min(one.right, two.right);
  const nextY = Math.max(one.top, two.top);
  const endY = Math.min(one.bottom, two.bottom);
  return (endX < nextX && endX <= x && x <= nextX) || (endY < nextY && endY <= y && y <= nextY);
}

export function createHoverSafeZoneTracker(input: HoverSafeZoneTrackerInput) {
  let hovered = true;
  function outside() {
    if (hovered) {
      hovered = false;
      input.onLeaveSafeZone();
    }
  }

  return {
    pointerMoved(x: number, y: number) {
      const trigger = input.getTriggerRect();
      const card = input.getContentRect();
      if (
        contains(trigger, x, y) ||
        contains(card, x, y) ||
        (trigger && card && traversingGap(trigger, card, x, y))
      ) {
        hovered = true;
        input.onEnterSafeZone();
      } else {
        outside();
      }
    },
    pointerLeftWindow: outside,
    windowBlurred: outside,
  };
}
