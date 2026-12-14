import { nativeHaptic } from "../native-bridge";

export interface TouchSensorProps {
  /** The touchstart that may begin sorting. */
  event: TouchEvent;
  /** The row the touch began on. */
  active: string;
  onStart(point: { x: number; y: number }): void;
  onMove(point: { x: number; y: number }): void;
  onEnd(): void;
  onCancel(): void;
  /** The touch ended or moved away before the long press began sorting. */
  onAbort(active: string): void;
}

export const SORTABLE_TOUCH_DELAY = 300;
const TOUCH_TOLERANCE = 8;

// Drawer observes touchmove in document capture. Observe at window capture so
// early movement cancels sorting even when Drawer consumes it, and an activated
// long press owns subsequent moves before Drawer can start dismissing itself.
export class SortableTouchSensor {
  private started = false;
  private finished = false;
  private timer: ReturnType<typeof setTimeout>;
  private window: Window;
  private origin: Touch;

  constructor(private props: TouchSensorProps) {
    const origin = props.event.touches[0];
    const ownerWindow = (props.event.target as HTMLElement).ownerDocument.defaultView;
    if (!origin || !ownerWindow) throw new Error("Touch sorting requires a mounted touch target");
    this.origin = origin;
    this.window = ownerWindow;
    this.window.addEventListener("touchmove", this.move, { capture: true, passive: false });
    this.window.addEventListener("touchend", this.end, true);
    this.window.addEventListener("touchcancel", this.cancel, true);
    this.window.addEventListener("touchstart", this.additionalTouch, true);
    this.window.addEventListener("keydown", this.keydown, true);
    this.window.addEventListener("contextmenu", this.contextmenu, true);
    this.window.addEventListener("blur", this.cancel);
    this.window.addEventListener("resize", this.cancel);
    this.window.document.addEventListener("visibilitychange", this.cancel);
    this.timer = setTimeout(() => {
      this.started = true;
      // The row lifts under the finger with the platform's long-press feedback.
      nativeHaptic("longPress");
      this.window.getSelection()?.removeAllRanges();
      this.window.addEventListener("click", this.suppressClick, true);
      props.onStart({ x: this.origin.clientX, y: this.origin.clientY });
    }, SORTABLE_TOUCH_DELAY);
  }

  private move = (event: TouchEvent) => {
    const touch = Array.from(event.touches).find(
      (item) => item.identifier === this.origin.identifier,
    );
    if (!touch || event.touches.length !== 1 || !event.cancelable) return this.cancel();
    if (!this.started) {
      if (
        Math.hypot(touch.clientX - this.origin.clientX, touch.clientY - this.origin.clientY) >
        TOUCH_TOLERANCE
      ) {
        this.cancel();
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.props.onMove({ x: touch.clientX, y: touch.clientY });
  };

  private suppressClick = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  private contextmenu = (event: Event) => event.preventDefault();
  private additionalTouch = () => this.cancel();
  private keydown = (event: KeyboardEvent) => {
    if (event.code === "Escape") {
      event.preventDefault();
      this.cancel();
    }
  };
  private end = () => this.finish(false);
  private cancel = () => this.finish(true);

  private finish(cancelled: boolean) {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.timer);
    this.window.removeEventListener("touchmove", this.move, true);
    this.window.removeEventListener("touchend", this.end, true);
    this.window.removeEventListener("touchcancel", this.cancel, true);
    this.window.removeEventListener("touchstart", this.additionalTouch, true);
    this.window.removeEventListener("keydown", this.keydown, true);
    this.window.removeEventListener("contextmenu", this.contextmenu, true);
    this.window.removeEventListener("blur", this.cancel);
    this.window.removeEventListener("resize", this.cancel);
    this.window.document.removeEventListener("visibilitychange", this.cancel);
    // The browser may synthesize a click immediately after touchend.
    setTimeout(() => this.window.removeEventListener("click", this.suppressClick, true), 50);
    if (!this.started) this.props.onAbort(this.props.active);
    if (cancelled || !this.started) this.props.onCancel();
    else this.props.onEnd();
  }

  /** Ends the press as cancelled, as when its row goes away. */
  dispose(): void {
    this.finish(true);
  }
}
