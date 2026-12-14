package app.stoa;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import com.google.firebase.messaging.RemoteMessage;
import java.util.HashMap;
import java.util.Map;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class StoaMessagingServiceTest {
    private static final String FIRST = "a".repeat(43);
    private static final String SECOND = "b".repeat(43);
    private static final String PANE = "01991111-1111-7111-8111-111111111111";
    private static final String OTHER_PANE = "01992222-2222-7222-8222-222222222222";
    private Context context;
    private NotificationManager manager;

    @Before
    public void setup() {
        context = RuntimeEnvironment.getApplication();
        manager = context.getSystemService(NotificationManager.class);
        manager.cancelAll();
        context.getSharedPreferences("stoa-dismissed-notifications", Context.MODE_PRIVATE).edit().clear().commit();
        context.getSharedPreferences("stoa-pane-notifications", Context.MODE_PRIVATE).edit().clear().commit();
    }

    /** The Server records SECOND after FIRST. */
    private Map<String, String> show(String id) {
        Map<String, String> data = new HashMap<>();
        data.put("type", "agentCompleted");
        data.put("notificationId", id);
        data.put("createdAt", id.equals(SECOND) ? "2026-12-08T01:00:02.000Z" : "2026-12-08T01:00:01.000Z");
        data.put("paneId", PANE);
        data.put("origin", "https://stoa.example.com");
        data.put("title", "완료 · 작업");
        data.put("body", "에이전트의 실제 응답\nWorkspace · Host");
        return data;
    }

    private Map<String, String> dismiss(String id) {
        return Map.of("type", StoaMessagingService.DISMISS, "notificationId", id);
    }

    @Test
    public void serviceDisplaysAndDismissesWithoutAnActivityOrWebView() {
        StoaMessagingService service = Robolectric.buildService(StoaMessagingService.class).create().get();
        service.onMessageReceived(new RemoteMessage.Builder("test").setData(show(FIRST)).build());
        var notification = manager.getActiveNotifications()[0].getNotification();
        assertEquals("에이전트의 실제 응답\nWorkspace · Host", notification.extras.getString("android.bigText"));
        assertEquals(StoaMessagingService.CHANNEL, notification.getChannelId());
        service.onMessageReceived(new RemoteMessage.Builder("test").setData(dismiss(FIRST)).build());
        assertEquals(0, manager.getActiveNotifications().length);
    }

    @Test
    public void aPaneShowsOnlyItsLatestEventAndALateReadLeavesItVisible() {
        StoaMessagingService.handle(context, show(FIRST));
        StoaMessagingService.handle(context, show(SECOND));
        assertEquals(1, manager.getActiveNotifications().length);
        assertEquals(PANE, manager.getActiveNotifications()[0].getTag());
        assertEquals(SECOND, manager.getActiveNotifications()[0].getNotification().extras.getString(StoaMessagingService.EVENT));
        StoaMessagingService.handle(context, dismiss(FIRST));
        assertEquals(1, manager.getActiveNotifications().length);
        StoaMessagingService.handle(context, dismiss(SECOND));
        assertEquals(0, manager.getActiveNotifications().length);
    }

    @Test
    public void aLateOrRepeatedEarlierEventNeverReplacesTheNewerOne() {
        StoaMessagingService.handle(context, show(SECOND));
        // Delivered after the newer event, or delivered again after it was replaced.
        StoaMessagingService.handle(context, show(FIRST));
        assertEquals(1, manager.getActiveNotifications().length);
        assertEquals(SECOND, manager.getActiveNotifications()[0].getNotification().extras.getString(StoaMessagingService.EVENT));
        // Swiping it away does not let a redelivery alert again.
        manager.cancelAll();
        StoaMessagingService.handle(context, show(SECOND));
        StoaMessagingService.handle(context, show(FIRST));
        assertEquals(0, manager.getActiveNotifications().length);
        // Events recorded in the same millisecond settle on one instead of replacing each other.
        manager.cancelAll();
        context.getSharedPreferences("stoa-pane-notifications", Context.MODE_PRIVATE).edit().clear().commit();
        Map<String, String> first = show(FIRST);
        Map<String, String> second = show(SECOND);
        second.put("createdAt", first.get("createdAt"));
        StoaMessagingService.handle(context, first);
        StoaMessagingService.handle(context, second);
        StoaMessagingService.handle(context, first);
        assertEquals(SECOND, manager.getActiveNotifications()[0].getNotification().extras.getString(StoaMessagingService.EVENT));
    }

    @Test
    @Config(sdk = 25)
    public void androidSevenSilencesAQuietNotificationItself() throws Exception {
        Map<String, String> data = show(FIRST);
        data.remove("title");
        data.remove("body");
        String[] sealed = NotificationKeyTest.seal(FIRST, "{\"title\":\"진행 중 · 작업\",\"body\":\"이어서\",\"quiet\":true}");
        data.put("sealedKey", sealed[0]);
        data.put("sealed", sealed[1]);
        Map<String, String> done = show(SECOND);
        NotificationKey.testKey = NotificationKeyTest.privateKey();
        try {
            StoaMessagingService.handle(context, data);
            Notification progress = manager.getActiveNotifications()[0].getNotification();
            assertEquals(0, progress.defaults & (Notification.DEFAULT_SOUND | Notification.DEFAULT_VIBRATE));
            StoaMessagingService.handle(context, done);
            Notification completion = manager.getActiveNotifications()[0].getNotification();
            assertEquals(Notification.DEFAULT_ALL, completion.defaults);
        } finally {
            NotificationKey.testKey = null;
        }
    }

    @Test
    public void aSealedNoticeWithoutItsQuietMarkIsUnreadable() throws Exception {
        Map<String, String> data = show(FIRST);
        data.remove("title");
        data.remove("body");
        String[] sealed = NotificationKeyTest.seal(FIRST, "{\"title\":\"완료 · 작업\",\"body\":\"끝\"}");
        data.put("sealedKey", sealed[0]);
        data.put("sealed", sealed[1]);
        NotificationKey.testKey = NotificationKeyTest.privateKey();
        try {
            StoaMessagingService.handle(context, data);
            assertEquals("Stoa", manager.getActiveNotifications()[0].getNotification().extras.getString(Notification.EXTRA_TITLE));
        } finally {
            NotificationKey.testKey = null;
        }
    }

    @Test
    public void eachPaneKeepsItsOwnNotification() {
        StoaMessagingService.handle(context, show(FIRST));
        Map<String, String> other = show(SECOND);
        other.put("paneId", OTHER_PANE);
        StoaMessagingService.handle(context, other);
        assertEquals(2, manager.getActiveNotifications().length);
        StoaMessagingService.handle(context, dismiss(FIRST));
        assertEquals(1, manager.getActiveNotifications().length);
        assertEquals(OTHER_PANE, manager.getActiveNotifications()[0].getTag());
    }

    @Test
    public void anAgentStillWorkingInTheBackgroundIsShownWithoutSound() throws Exception {
        Map<String, String> data = show(FIRST);
        data.remove("title");
        data.remove("body");
        String[] sealed = NotificationKeyTest.seal(FIRST, "{\"title\":\"진행 중 · 작업\",\"body\":\"이어서\",\"quiet\":true}");
        data.put("sealedKey", sealed[0]);
        data.put("sealed", sealed[1]);
        Map<String, String> done = show(SECOND);
        done.remove("title");
        done.remove("body");
        String[] loud = NotificationKeyTest.seal(SECOND, "{\"title\":\"완료 · 작업\",\"body\":\"끝\",\"quiet\":false}");
        done.put("sealedKey", loud[0]);
        done.put("sealed", loud[1]);
        NotificationKey.testKey = NotificationKeyTest.privateKey();
        try {
            StoaMessagingService.handle(context, data);
            Notification progress = manager.getActiveNotifications()[0].getNotification();
            assertEquals(StoaMessagingService.PROGRESS_CHANNEL, progress.getChannelId());
            // The channel, which the user may change, decides the sound; no forced silent group.
            assertNull(progress.getGroup());
            assertEquals(NotificationManager.IMPORTANCE_LOW,
                manager.getNotificationChannel(StoaMessagingService.PROGRESS_CHANNEL).getImportance());
            // The completion that follows replaces it on the channel that alerts.
            StoaMessagingService.handle(context, done);
            assertEquals(1, manager.getActiveNotifications().length);
            Notification completion = manager.getActiveNotifications()[0].getNotification();
            assertEquals(StoaMessagingService.CHANNEL, completion.getChannelId());
            assertEquals("완료 · 작업", completion.extras.getString(Notification.EXTRA_TITLE));
            // A replacement alerts like a new notification.
            assertEquals(0, completion.flags & Notification.FLAG_ONLY_ALERT_ONCE);
        } finally {
            NotificationKey.testKey = null;
        }
    }

    @Test
    public void dismissBeforeShowSurvivesNewServiceInstanceAndDuplicateDelivery() {
        StoaMessagingService.handle(context, dismiss(FIRST));
        StoaMessagingService service = Robolectric.buildService(StoaMessagingService.class).create().get();
        service.onMessageReceived(new RemoteMessage.Builder("test").setData(show(FIRST)).build());
        StoaMessagingService.handle(context, dismiss(FIRST));
        assertEquals(0, manager.getActiveNotifications().length);
        StoaMessagingService.handle(context, show(SECOND));
        assertEquals(1, manager.getActiveNotifications().length);
    }

    @Test
    public void tappingOpensOnlyTheMatchingPaneThroughExistingCapacitorAction() {
        Map<String, String> data = show(FIRST);
        data.put("url", "https://untrusted.example/");
        StoaMessagingService.handle(context, data);
        Intent intent = shadowOf(manager.getActiveNotifications()[0].getNotification().contentIntent).getSavedIntent();
        assertEquals(MainActivity.class.getName(), intent.getComponent().getClassName());
        assertEquals("/open?paneId=" + PANE, intent.getStringExtra("url"));
        assertEquals(FIRST, intent.getStringExtra("google.message_id"));
        assertEquals("stoa.example.com", intent.getData().getHost());
    }

    @Test
    public void sealedContentShowsOnlyToThisApp() throws Exception {
        Map<String, String> data = show(FIRST);
        data.remove("title");
        data.remove("body");
        String[] sealed = NotificationKeyTest.seal(FIRST, "{\"title\":\"완료 · 봉인\",\"body\":\"비밀 미리보기\",\"quiet\":false}");
        data.put("sealedKey", sealed[0]);
        data.put("sealed", sealed[1]);
        NotificationKey.testKey = NotificationKeyTest.privateKey();
        try {
            StoaMessagingService.handle(context, data);
            Notification shown = manager.getActiveNotifications()[0].getNotification();
            assertEquals("완료 · 봉인", shown.extras.getString(Notification.EXTRA_TITLE));
            assertEquals("비밀 미리보기", shown.extras.getString(Notification.EXTRA_TEXT));
        } finally {
            NotificationKey.testKey = null;
        }
        // Without the key the notification still says something happened, never anything else.
        manager.cancelAll();
        Map<String, String> other = show(SECOND);
        other.remove("title");
        other.remove("body");
        String[] unreadable = NotificationKeyTest.seal(FIRST, "{\"title\":\"x\",\"body\":\"y\",\"quiet\":false}");
        other.put("sealedKey", unreadable[0]);
        other.put("sealed", unreadable[1]);
        NotificationKey.testKey = NotificationKeyTest.privateKey();
        try {
            StoaMessagingService.handle(context, other);
            Notification shown = manager.getActiveNotifications()[0].getNotification();
            assertEquals("Stoa", shown.extras.getString(Notification.EXTRA_TITLE));
        } finally {
            NotificationKey.testKey = null;
        }
    }

    @Test
    public void tappingOpensTheServerThatSentIt() {
        Map<String, String> data = show(FIRST);
        data.put("origin", "https://stoa.team.example");
        StoaMessagingService.handle(context, data);
        Intent intent = shadowOf(manager.getActiveNotifications()[0].getNotification().contentIntent).getSavedIntent();
        assertEquals("https://stoa.team.example/open?paneId=" + PANE + "&notificationId=" + FIRST,
            intent.getData().toString());
        manager.cancelAll();
        // A tap could not open a Server without an `https` origin, so nothing is shown.
        Map<String, String> unsafe = show(SECOND);
        unsafe.put("origin", "http://stoa.team.example");
        StoaMessagingService.handle(context, unsafe);
        Map<String, String> unnamed = show(SECOND);
        unnamed.remove("origin");
        StoaMessagingService.handle(context, unnamed);
        assertEquals(0, manager.getActiveNotifications().length);
    }

    @Test
    public void duplicateShowKeepsOneNotificationAndMalformedPushesShowNothing() {
        StoaMessagingService.handle(context, show(FIRST));
        Map<String, String> again = show(FIRST);
        again.put("title", "다시 보낸 제목");
        StoaMessagingService.handle(context, again);
        assertEquals(1, manager.getActiveNotifications().length);
        // Not posted again, so it does not alert again either.
        assertEquals("완료 · 작업",
            manager.getActiveNotifications()[0].getNotification().extras.getString(Notification.EXTRA_TITLE));
        manager.cancelAll();
        StoaMessagingService.handle(context, Map.of("type", "agentCompleted", "paneId", PANE));
        Map<String, String> unordered = show(SECOND);
        unordered.remove("createdAt");
        StoaMessagingService.handle(context, unordered);
        Map<String, String> untitled = show(SECOND);
        untitled.remove("title");
        StoaMessagingService.handle(context, untitled);
        assertEquals(0, manager.getActiveNotifications().length);
    }
}
