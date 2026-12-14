#import <AppKit/AppKit.h>
#import <objc/runtime.h>

// AppKit re-runs its own title bar layout on resize, zoom, full-screen exit, appearance changes,
// de-miniaturize and title changes, restoring the default button origin. Tauri re-applies its
// inset only when a webview-covered view happens to draw, so the buttons stayed in the corner.
// This pin watches the title bar and button frames and puts them back on the next main-queue turn.

static const void *StoaTrafficLightsKey = &StoaTrafficLightsKey;

@interface StoaTrafficLights : NSObject
@property(nonatomic, weak) NSWindow *window;
// Close button's leading edge, in points from the window's left edge.
@property(nonatomic) CGFloat left;
// Button center, in points from the window's top edge.
@property(nonatomic) CGFloat centerY;
// AppKit's own spacing between button origins, measured before the first move.
@property(nonatomic) CGFloat pitch;
@property(nonatomic) BOOL scheduled;
@property(nonatomic) BOOL applying;
@property(nonatomic, strong) NSMutableArray *windowObservers;
@property(nonatomic, strong) NSMutableArray *viewObservers;
@property(nonatomic, strong) NSPointerArray *observedViews;
@end

@implementation StoaTrafficLights

- (NSArray<NSButton *> *)buttons {
    NSWindow *window = self.window;
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    NSButton *minimize = [window standardWindowButton:NSWindowMiniaturizeButton];
    NSButton *zoom = [window standardWindowButton:NSWindowZoomButton];
    if (!close || !minimize) return @[];
    return zoom ? @[ close, minimize, zoom ] : @[ close, minimize ];
}

- (void)schedule {
    if (self.scheduled) return;
    self.scheduled = YES;
    // A view's frame cannot be corrected from inside its own frame-changed notification: AppKit
    // finishes its layout pass afterwards. One coalesced main-queue turn runs after that pass.
    __weak StoaTrafficLights *weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        StoaTrafficLights *strongSelf = weakSelf;
        if (!strongSelf) return;
        strongSelf.scheduled = NO;
        [strongSelf apply];
    });
}

// AppKit may rebuild the title bar views (for example after full screen), so observers follow
// whichever container and buttons are current.
- (void)observeViews:(NSArray<NSView *> *)views {
    BOOL same = self.observedViews.count == views.count;
    for (NSUInteger index = 0; same && index < views.count; index++) {
        same = [self.observedViews pointerAtIndex:index] == (__bridge void *)views[index];
    }
    if (same) return;
    for (id token in self.viewObservers) [NSNotificationCenter.defaultCenter removeObserver:token];
    [self.viewObservers removeAllObjects];
    self.observedViews = [NSPointerArray weakObjectsPointerArray];
    __weak StoaTrafficLights *weakSelf = self;
    for (NSView *view in views) {
        view.postsFrameChangedNotifications = YES;
        [self.observedViews addPointer:(__bridge void *)view];
        [self.viewObservers addObject:[NSNotificationCenter.defaultCenter
                                          addObserverForName:NSViewFrameDidChangeNotification
                                                      object:view
                                                       queue:nil
                                                  usingBlock:^(__unused NSNotification *note) {
                                                      [weakSelf correct];
                                                  }]];
    }
}

// Title bar relayouts (appearance or title changes) move the buttons in the same display pass that
// draws them, so correct them at once; the scheduled pass catches any later write in that pass.
- (void)correct {
    [self apply];
    [self schedule];
}

- (void)apply {
    NSWindow *window = self.window;
    // Moving the buttons posts the frame notifications this pin observes.
    if (!window || self.applying) return;
    // Full screen moves the buttons into AppKit's own reveal toolbar; leave them there.
    if (window.styleMask & NSWindowStyleMaskFullScreen) return;
    NSArray<NSButton *> *buttons = self.buttons;
    if (buttons.count == 0) return;
    NSView *titlebar = buttons[0].superview;
    NSView *container = titlebar.superview;
    if (!titlebar || !container) return;
    self.applying = YES;
    [self observeViews:[@[ container ] arrayByAddingObjectsFromArray:buttons]];

    // Window coordinates have a bottom-left origin, so the title line sits below the top edge.
    CGFloat windowHeight = NSHeight(window.frame);
    // Keep the container centered on the title line and anchored to the window top.
    CGFloat containerHeight = ceil(self.centerY * 2);
    NSRect containerFrame = container.frame;
    NSRect containerTarget = NSMakeRect(NSMinX(containerFrame), windowHeight - containerHeight,
                                        NSWidth(containerFrame), containerHeight);
    if (!NSEqualRects(containerFrame, containerTarget)) container.frame = containerTarget;

    for (NSUInteger index = 0; index < buttons.count; index++) {
        NSButton *button = buttons[index];
        NSSize size = button.frame.size;
        NSPoint centerInWindow = NSMakePoint(self.left + index * self.pitch + size.width / 2,
                                             windowHeight - self.centerY);
        // Converting through the superview handles its flipping and offset inside the title bar.
        NSPoint center = [button.superview convertPoint:centerInWindow fromView:nil];
        NSRect target = [button.superview
            backingAlignedRect:NSMakeRect(center.x - size.width / 2, center.y - size.height / 2,
                                          size.width, size.height)
                       options:NSAlignAllEdgesNearest];
        if (!NSEqualPoints(button.frame.origin, target.origin)) [button setFrameOrigin:target.origin];
    }
    self.applying = NO;
}

- (void)dealloc {
    for (id token in self.viewObservers) [NSNotificationCenter.defaultCenter removeObserver:token];
    for (id token in self.windowObservers) [NSNotificationCenter.defaultCenter removeObserver:token];
}

@end

void stoa_traffic_lights_pin(void *ns_window, double left, double center_y) {
    NSWindow *window = (__bridge NSWindow *)ns_window;
    if (!window) return;
    StoaTrafficLights *pin = objc_getAssociatedObject(window, StoaTrafficLightsKey);
    if (!pin) {
        pin = [StoaTrafficLights new];
        pin.window = window;
        pin.windowObservers = [NSMutableArray array];
        pin.viewObservers = [NSMutableArray array];
        NSArray<NSButton *> *buttons = pin.buttons;
        CGFloat pitch = buttons.count > 1 ? NSMinX(buttons[1].frame) - NSMinX(buttons[0].frame) : 0;
        pin.pitch = pitch > 0 ? pitch : 20;
        __weak StoaTrafficLights *weakPin = pin;
        // An animated zoom resizes inside AppKit's own loop, so a main-queue re-apply lands only after
        // the last frame and every frame in between draws the default corner position. AppKit posts
        // didResize for each step after its title bar layout and before drawing, so re-apply there
        // at once; the scheduled pass still covers any layout that follows.
        [pin.windowObservers addObject:[NSNotificationCenter.defaultCenter
                                           addObserverForName:NSWindowDidResizeNotification
                                                       object:window
                                                        queue:nil
                                                   usingBlock:^(__unused NSNotification *note) {
                                                       [weakPin correct];
                                                   }]];
        // Window transitions that rebuild the title bar without moving an observed view.
        for (NSNotificationName name in @[
                 NSWindowDidEndLiveResizeNotification, NSWindowDidBecomeKeyNotification,
                 NSWindowDidResignKeyNotification, NSWindowDidExitFullScreenNotification,
                 NSWindowDidDeminiaturizeNotification, NSWindowDidChangeBackingPropertiesNotification
             ]) {
            [pin.windowObservers addObject:[NSNotificationCenter.defaultCenter
                                               addObserverForName:name
                                                           object:window
                                                            queue:nil
                                                       usingBlock:^(__unused NSNotification *note) {
                                                           [weakPin schedule];
                                                       }]];
        }
        // The window owns the pin, so observers end with it.
        objc_setAssociatedObject(window, StoaTrafficLightsKey, pin, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    pin.left = left;
    pin.centerY = center_y;
    [pin apply];
}
