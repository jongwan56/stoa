#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>

// AppKit behavior of the main window that Tauri does not expose: a WebView without Writing Tools
// or its own white background, its process identifiers, a zoom that completes before the window
// is first shown, and full-screen transitions the hosted page has to follow.

typedef void (*StoaFullScreenCallback)(bool fullScreen, bool finished);

static const void *StoaFullScreenObserverKey = &StoaFullScreenObserverKey;
static const void *StoaNoWritingToolsAffordanceKey = &StoaNoWritingToolsAffordanceKey;

typedef void (*StoaScheduleWritingToolsAffordance)(id, SEL, NSRect, NSView *, id);
static StoaScheduleWritingToolsAffordance stoa_original_schedule_writing_tools_affordance;

@interface StoaFullScreenObserver : NSObject
@property(nonatomic, strong) NSMutableArray *tokens;
@end

@implementation StoaFullScreenObserver
- (void)dealloc {
    for (id token in self.tokens) [NSNotificationCenter.defaultCenter removeObserver:token];
}
@end

// Return a distinct failure when Launch Services has no handler for the URL.
int stoa_open_external_url(const char *address) {
    @autoreleasepool {
        NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:address]];
        if (!url || url.fileURL) return -1;
        NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
        if (![workspace URLForApplicationToOpenURL:url]) return 0;
        return [workspace openURL:url] ? 1 : -1;
    }
}

void *stoa_webview_configuration(void) {
    WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
    // Writing Tools put a button beside every text selection, including read-only conversation
    // text, and Stoa offers no use for it, so the WebView leaves them out. The SDK declares the
    // property only for a macOS 15 deployment target, and `@available` needs a compiler runtime
    // Rust does not link, so it is set by key, as NSWritingToolsBehaviorNone's value, where the
    // WebView has it.
    if ([configuration respondsToSelector:NSSelectorFromString(@"setWritingToolsBehavior:")])
        [configuration setValue:@(-1) forKey:@"writingToolsBehavior"];
    return (__bridge_retained void *)configuration;
}

static BOOL stoa_disallow_writing_tools_affordance(__unused id view, __unused SEL selector) {
    return NO;
}

static void stoa_schedule_writing_tools_affordance(id tools, SEL selector, NSRect rect,
                                                     NSView *view, id delegate) {
    if (objc_getAssociatedObject(view, StoaNoWritingToolsAffordanceKey)) return;
    stoa_original_schedule_writing_tools_affordance(tools, selector, rect, view, delegate);
}

void stoa_webview_disable_writing_tools_affordance(void *webview) {
    WKWebView *view = (__bridge WKWebView *)webview;
    Class viewClass = object_getClass(view);
    if (!viewClass || viewClass == WKWebView.class) return;
    // On macOS 27.2, WebKit can still allow the AppKit button for read-only selections with
    // Writing Tools disabled. Override that opt-in on Stoa's Wry subclass, leaving WebKit's
    // base class and normal text selection alone.
    SEL selector = NSSelectorFromString(@"allowsWritingToolsAffordance");
    Method method = class_getInstanceMethod(viewClass, selector);
    if (!method) return;
    class_replaceMethod(viewClass, selector, (IMP)stoa_disallow_writing_tools_affordance,
                        method_getTypeEncoding(method));

    // AppKit on macOS 27.2 can also schedule the blue selection button directly, even when
    // the WebView rejects the affordance. Filter that request by the view it is anchored to.
    objc_setAssociatedObject(view, StoaNoWritingToolsAffordanceKey, @YES,
                             OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        // WebKit loads this framework lazily. Keep it loaded after installing the callback.
        dlopen("/System/Library/PrivateFrameworks/WritingToolsUI.framework/WritingToolsUI",
               RTLD_LAZY | RTLD_LOCAL);
        Class toolsClass = NSClassFromString(@"WTWritingTools");
        SEL schedule = NSSelectorFromString(@"scheduleShowAffordanceForSelectionRect:ofView:forDelegate:");
        Method presentation = class_getInstanceMethod(toolsClass, schedule);
        if (!presentation) return;
        stoa_original_schedule_writing_tools_affordance =
            (StoaScheduleWritingToolsAffordance)method_getImplementation(presentation);
        method_setImplementation(presentation, (IMP)stoa_schedule_writing_tools_affordance);
    });
}

void stoa_webview_clear_background(void *webview) {
    NSView *view = (__bridge NSView *)webview;
    if (!view) return;
    // WKWebView paints white until the first page draws, which flashed before the start page and
    // between pages. Without its own background the window's shell color shows through instead.
    // wry's transparent mode turns off the same WKWebView key; check it exists rather than raise.
    if (![view respondsToSelector:NSSelectorFromString(@"_setDrawsBackground:")] &&
        ![view respondsToSelector:NSSelectorFromString(@"setDrawsBackground:")])
        return;
    [view setValue:@NO forKey:@"drawsBackground"];
}

// WebKit's process identifiers are SPI (WKWebViewPrivate.h); a WebView without one reports 0.
static int32_t stoa_process_identifier(id object, NSString *name) {
    SEL selector = NSSelectorFromString(name);
    if (!object || ![object respondsToSelector:selector]) return 0;
    return ((pid_t (*)(id, SEL))objc_msgSend)(object, selector);
}

void stoa_webview_process_identifiers(void *webview, int32_t *web_content, int32_t *gpu) {
    WKWebView *view = (__bridge WKWebView *)webview;
    *web_content = stoa_process_identifier(view, @"_webProcessIdentifier");
    *gpu = stoa_process_identifier(view, @"_gpuProcessIdentifier");
}

void stoa_window_zoom(void *ns_window) {
    NSWindow *window = (__bridge NSWindow *)ns_window;
    // Tauri queues its maximize on the main queue, so a window shown right after would zoom on
    // screen. Zooming here keeps the restored frame as the frame the zoom button returns to.
    if (window && !window.isZoomed) [window zoom:nil];
}

void stoa_window_observe_full_screen(void *ns_window, StoaFullScreenCallback callback) {
    NSWindow *window = (__bridge NSWindow *)ns_window;
    if (!window || !callback || objc_getAssociatedObject(window, StoaFullScreenObserverKey)) return;
    StoaFullScreenObserver *observer = [StoaFullScreenObserver new];
    observer.tokens = [NSMutableArray array];
    // Each transition reports the state it moves to; the "will" notifications come before AppKit
    // animates, so the page lays out for the new state during the animation.
    NSArray *transitions = @[
        @[ NSWindowWillEnterFullScreenNotification, @YES, @NO ],
        @[ NSWindowDidEnterFullScreenNotification, @YES, @YES ],
        @[ NSWindowWillExitFullScreenNotification, @NO, @NO ],
        @[ NSWindowDidExitFullScreenNotification, @NO, @YES ],
    ];
    for (NSArray *transition in transitions) {
        bool fullScreen = [transition[1] boolValue];
        bool finished = [transition[2] boolValue];
        [observer.tokens addObject:[NSNotificationCenter.defaultCenter
                                       addObserverForName:transition[0]
                                                   object:window
                                                    queue:nil
                                               usingBlock:^(__unused NSNotification *note) {
                                                   callback(fullScreen, finished);
                                               }]];
    }
    // The window owns the observer, so the observations end with it.
    objc_setAssociatedObject(window, StoaFullScreenObserverKey, observer,
                             OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

// Browser Panes keep their own navigation, popups and permissions, apart from the main WebView.
typedef void (*StoaBrowserError)(const void *context, bool popup);
static const void *StoaBrowserDelegateKey = &StoaBrowserDelegateKey;

@interface StoaBrowserDelegate : NSObject<WKUIDelegate, WKNavigationDelegate>
@property(nonatomic, weak) id<WKNavigationDelegate> navigation;
@property(nonatomic) StoaBrowserError reportError;
@property(nonatomic) const void *context;
@end

@implementation StoaBrowserDelegate
- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.navigation respondsToSelector:selector];
}

- (id)forwardingTargetForSelector:(SEL)selector {
    if ([self.navigation respondsToSelector:selector]) return self.navigation;
    return [super forwardingTargetForSelector:selector];
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    if (action.targetFrame && !action.targetFrame.isMainFrame) {
        decisionHandler(WKNavigationActionPolicyAllow);
    } else if ([self.navigation respondsToSelector:_cmd]) {
        [self.navigation webView:view decidePolicyForNavigationAction:action
                  decisionHandler:decisionHandler];
    } else {
        decisionHandler(WKNavigationActionPolicyCancel);
    }
}

- (void)webView:(__unused WKWebView *)view didFailProvisionalNavigation:(__unused WKNavigation *)navigation
       withError:(NSError *)error {
    if (error.code != NSURLErrorCancelled && self.reportError) self.reportError(self.context, false);
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self webView:view didFailProvisionalNavigation:navigation withError:error];
}

- (WKWebView *)webView:(__unused WKWebView *)view
createWebViewWithConfiguration:(__unused WKWebViewConfiguration *)configuration
  forNavigationAction:(__unused WKNavigationAction *)navigationAction
       windowFeatures:(__unused WKWindowFeatures *)windowFeatures {
    if (self.reportError) self.reportError(self.context, true);
    return nil;
}

// Like an ordinary browser, a site asks before it uses the camera or microphone. Each site's answer
// holds for every browser Pane until Stoa quits, so quitting undoes a wrong choice.
- (void)webView:(WKWebView *)view
requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
initiatedByFrame:(__unused WKFrameInfo *)frame
           type:(WKMediaCaptureType)type
decisionHandler:(void (^)(WKPermissionDecision))decisionHandler {
    static NSMutableDictionary<NSString *, NSNumber *> *decisions;
    if (!decisions) decisions = [NSMutableDictionary new];
    NSString *site = origin.port
        ? [NSString stringWithFormat:@"%@://%@:%ld", origin.protocol, origin.host, (long)origin.port]
        : [NSString stringWithFormat:@"%@://%@", origin.protocol, origin.host];
    // The bundle's language, which the Rust side (`i18n.rs`) also picks from the same preferences.
    BOOL korean = [NSBundle.mainBundle.preferredLocalizations.firstObject hasPrefix:@"ko"];
    NSString *camera = korean ? @"카메라" : @"Camera";
    NSString *microphone = korean ? @"마이크" : @"Microphone";
    NSArray<NSString *> *devices = type == WKMediaCaptureTypeCamera ? @[ camera ]
        : type == WKMediaCaptureTypeMicrophone ? @[ microphone ]
        : @[ camera, microphone ];
    NSMutableArray<NSString *> *undecided = [NSMutableArray new];
    for (NSString *device in devices) {
        NSNumber *decision = decisions[[site stringByAppendingFormat:@" %@", device]];
        if (decision && !decision.boolValue) {
            decisionHandler(WKPermissionDecisionDeny);
            return;
        }
        if (!decision) [undecided addObject:device];
    }
    if (undecided.count == 0) {
        decisionHandler(WKPermissionDecisionGrant);
        return;
    }
    if (!view.window) {
        decisionHandler(WKPermissionDecisionDeny);
        return;
    }
    NSAlert *alert = [NSAlert new];
    alert.messageText = [NSString stringWithFormat:korean ? @"%@에서 권한을 요청합니다"
                                                          : @"%@ is asking for permission",
                                                   origin.host];
    alert.informativeText = [[undecided componentsJoinedByString:@" · "]
        stringByAppendingString:korean ? @"\n\n선택은 Stoa를 종료할 때까지 이 사이트에 적용됩니다."
                                       : @"\n\nYour choice applies to this site until you quit Stoa."];
    [alert addButtonWithTitle:korean ? @"허용" : @"Allow"];
    [alert addButtonWithTitle:korean ? @"차단" : @"Block"];
    [alert beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse response) {
        BOOL allowed = response == NSAlertFirstButtonReturn;
        for (NSString *device in undecided)
            decisions[[site stringByAppendingFormat:@" %@", device]] = @(allowed);
        decisionHandler(allowed ? WKPermissionDecisionGrant : WKPermissionDecisionDeny);
    }];
}
@end

void stoa_browser_configure(const void *webview, StoaBrowserError reportError, const void *context) {
    WKWebView *view = (__bridge WKWebView *)webview;
    StoaBrowserDelegate *delegate = [StoaBrowserDelegate new];
    delegate.navigation = view.navigationDelegate;
    delegate.reportError = reportError;
    delegate.context = context;
    objc_setAssociatedObject(view, StoaBrowserDelegateKey, delegate, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    view.UIDelegate = delegate;
    view.navigationDelegate = delegate;
}

// The Pane's rounded CSS clip cannot reach this view above the page, so its layer takes the same
// corners. Radii run top-left, top-right, bottom-right, bottom-left, as in CSS.
void stoa_browser_round(const void *webview, const double *radii) {
    WKWebView *view = (__bridge WKWebView *)webview;
    view.wantsLayer = YES;
    CGRect bounds = view.layer.bounds;
    CGFloat limit = MIN(CGRectGetWidth(bounds), CGRectGetHeight(bounds)) / 2;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (radii[0] <= 0 && radii[1] <= 0 && radii[2] <= 0 && radii[3] <= 0) {
        view.layer.mask = nil;
    } else {
        CGFloat top = view.isFlipped ? CGRectGetMinY(bounds) : CGRectGetMaxY(bounds);
        CGFloat bottom = view.isFlipped ? CGRectGetMaxY(bounds) : CGRectGetMinY(bounds);
        CGFloat left = CGRectGetMinX(bounds), right = CGRectGetMaxX(bounds);
        CGMutablePathRef path = CGPathCreateMutable();
        CGPathMoveToPoint(path, NULL, (left + right) / 2, top);
        CGPathAddArcToPoint(path, NULL, right, top, right, bottom, MIN(radii[1], limit));
        CGPathAddArcToPoint(path, NULL, right, bottom, left, bottom, MIN(radii[2], limit));
        CGPathAddArcToPoint(path, NULL, left, bottom, left, top, MIN(radii[3], limit));
        CGPathAddArcToPoint(path, NULL, left, top, right, top, MIN(radii[0], limit));
        CGPathCloseSubpath(path);
        CAShapeLayer *mask = [view.layer.mask isKindOfClass:CAShapeLayer.class]
            ? (CAShapeLayer *)view.layer.mask
            : [CAShapeLayer layer];
        mask.frame = bounds;
        mask.path = path;
        CGPathRelease(path);
        view.layer.mask = mask;
    }
    [CATransaction commit];
}

bool stoa_browser_has_focus(const void *webview) {
    WKWebView *view = (__bridge WKWebView *)webview;
    NSResponder *focus = view.window.firstResponder;
    return !view.hidden && [focus isKindOfClass:NSView.class] && [(NSView *)focus isDescendantOf:view];
}

void stoa_browser_stop(const void *webview) {
    WKWebView *view = (__bridge WKWebView *)webview;
    view.navigationDelegate = nil;
    view.UIDelegate = nil;
    StoaBrowserDelegate *delegate = objc_getAssociatedObject(view, StoaBrowserDelegateKey);
    delegate.reportError = NULL;
    objc_setAssociatedObject(view, StoaBrowserDelegateKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [view stopLoading];
    [view loadHTMLString:@"" baseURL:nil];
}
