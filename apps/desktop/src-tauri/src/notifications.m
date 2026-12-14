#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

typedef void (*StoaNotificationResult)(void *, int);
static void (*stoaOpenPane)(const char *);

@interface StoaNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation StoaNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
      willPresentNotification:(UNNotification *)notification
        withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
    // Foreground apps receive the same OS presentation, subject to the user's system settings.
    completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
                      UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
 didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        NSString *pane = response.notification.request.content.userInfo[@"paneId"];
        if ([pane isKindOfClass:[NSString class]] && stoaOpenPane) {
            stoaOpenPane(pane.UTF8String);
        }
    }
    completionHandler();
}
@end

static StoaNotificationDelegate *stoaDelegate;

static BOOL stoaHasNotificationIdentity(void) {
    return NSBundle.mainBundle.bundleIdentifier != nil &&
           [NSBundle.mainBundle.bundleURL.pathExtension isEqualToString:@"app"];
}

void stoa_notifications_initialize(void (*onOpen)(const char *)) {
    stoaOpenPane = onOpen;
    // Unit tests and unbundled development binaries do not have a notification identity.
    if (!stoaHasNotificationIdentity()) return;
    stoaDelegate = [StoaNotificationDelegate new];
    UNUserNotificationCenter.currentNotificationCenter.delegate = stoaDelegate;
}

void stoa_notifications_permission(bool request, StoaNotificationResult callback, void *context) {
    if (!stoaHasNotificationIdentity()) { callback(context, -1); return; }
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
            if (!request) { callback(context, 2); return; }
            [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                                  completionHandler:^(BOOL granted, NSError *error) {
                callback(context, error ? -1 : (granted ? 1 : 0));
            }];
        } else {
            callback(context, settings.authorizationStatus == UNAuthorizationStatusDenied ? 0 : 1);
        }
    }];
}

void stoa_notifications_remove(const char *identifier) {
    if (!stoaHasNotificationIdentity()) return;
    NSArray<NSString *> *identifiers = @[[NSString stringWithUTF8String:identifier]];
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    // A recall can reach a request the center has not delivered yet.
    [center removePendingNotificationRequestsWithIdentifiers:identifiers];
    [center removeDeliveredNotificationsWithIdentifiers:identifiers];
}

// The identifier is the Pane's, so a request replaces the notification its Pane showed.
void stoa_notifications_show(const char *identifier, const char *title, const char *body, const char *pane,
                               bool quiet, StoaNotificationResult callback, void *context) {
    if (!stoaHasNotificationIdentity()) { callback(context, -1); return; }
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = [NSString stringWithUTF8String:title];
    content.body = [NSString stringWithUTF8String:body];
    // An agent that goes on once its background work ends is shown without sound.
    content.sound = quiet ? nil : UNNotificationSound.defaultSound;
    content.userInfo = @{@"paneId": [NSString stringWithUTF8String:pane]};
    UNNotificationRequest *notification = [UNNotificationRequest
        requestWithIdentifier:[NSString stringWithUTF8String:identifier] content:content trigger:nil];
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusDenied ||
            settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
            callback(context, 0);
            return;
        }
        [center addNotificationRequest:notification withCompletionHandler:^(NSError *error) {
            callback(context, error ? -1 : 1);
        }];
    }];
}
