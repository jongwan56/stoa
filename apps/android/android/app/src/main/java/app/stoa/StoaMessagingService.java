package app.stoa;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/**
 * Handles data pushes even when the Activity/WebView is not running. Each Pane has one
 * notification: a newer event replaces the one its Pane shows. Capacitor's service keeps handling
 * new tokens; any other message is dropped.
 */
public final class StoaMessagingService extends MessagingService {
    static final String CHANNEL = "agent-completions";
    /** An agent that finished but goes on once its background work ends; shown without sound. */
    static final String PROGRESS_CHANNEL = "agent-progress";
    /** The event a shown notification belongs to, so a recall of another event leaves it alone. */
    static final String EVENT = "app.stoa.notificationId";
    static final String DISMISS = "agentNotificationDismissed";
    private static final String TOMBSTONES = "stoa-dismissed-notifications";
    /** Per Pane, the newest event shown: `<received ms> <createdAt> <notificationId>`. */
    private static final String PANES = "stoa-pane-notifications";
    /** The Server's event time, UTC with milliseconds, which sorts as text. */
    private static final String CREATED_AT = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
    // Longer than the Server's one-day FCM TTL, including messages already in flight.
    private static final long RETENTION_MS = 2L * 24 * 60 * 60 * 1000;
    private static final Object LOCK = new Object();

    @Override
    public void onMessageReceived(RemoteMessage message) {
        handle(this, message.getData());
    }

    static void handle(Context context, Map<String, String> data) {
        String type = data.get("type");
        if (!DISMISS.equals(type) && !"agentCompleted".equals(type) && !"agentQuestion".equals(type)) {
            return;
        }
        String id = data.get("notificationId");
        if (id == null || !id.matches("[A-Za-z0-9_-]{43}")) return;
        synchronized (LOCK) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            SharedPreferences preferences = context.getSharedPreferences(TOMBSTONES, Context.MODE_PRIVATE);
            long now = System.currentTimeMillis();
            SharedPreferences.Editor editor = preferences.edit();
            for (Map.Entry<String, ?> entry : preferences.getAll().entrySet()) {
                if (entry.getValue() instanceof Long && (Long) entry.getValue() < now - RETENTION_MS) {
                    editor.remove(entry.getKey());
                }
            }
            if (DISMISS.equals(type)) {
                // Persist before cancelling, so a delayed show cannot resurrect this notification.
                editor.putLong(id, now).commit();
                StatusBarNotification shown = shown(manager, id);
                if (shown != null) manager.cancel(shown.getTag(), shown.getId());
                return;
            }
            editor.apply();
            if (preferences.getLong(id, 0) >= now - RETENTION_MS) return;
            String createdAt = data.get("createdAt");
            if (createdAt == null || !createdAt.matches(CREATED_AT)) return;
            String pane = data.get("paneId");
            String title = data.get("title");
            String body = data.get("body");
            String sealed = data.get("sealed");
            String sealedKey = data.get("sealedKey");
            boolean quiet = false;
            if (sealed != null && sealedKey != null) {
                // Only this app reads a sealed title and preview; one it cannot open still says
                // that something happened.
                org.json.JSONObject content = NotificationKey.open(id, sealedKey, sealed);
                title = content == null ? null : content.optString("title", null);
                body = content == null ? null : content.optString("body", null);
                Object marked = content == null ? null : content.opt("quiet");
                if (title == null || body == null || !(marked instanceof Boolean)) {
                    title = "Stoa";
                    body = context.getString(R.string.notification_sealed_fallback);
                } else {
                    quiet = (Boolean) marked;
                }
            }
            if (title == null || body == null) return;
            if (pane == null || !pane.matches("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")) return;
            // The Server that sent it, which a tap opens.
            String origin = Servers.origin(data.get("origin"));
            if (origin == null) return;
            // FCM may deliver a Pane's events late, out of order or twice. Only an event newer than
            // the one the Pane last showed replaces it, even after that one was swiped away. Events
            // recorded in the same millisecond are ordered by ID, so they cannot replace each other
            // back and forth.
            SharedPreferences panes = context.getSharedPreferences(PANES, Context.MODE_PRIVATE);
            SharedPreferences.Editor paneEditor = panes.edit();
            for (Map.Entry<String, ?> entry : panes.getAll().entrySet()) {
                String[] record = String.valueOf(entry.getValue()).split(" ");
                if (record.length != 3 || Long.parseLong(record[0]) < now - RETENTION_MS) {
                    paneEditor.remove(entry.getKey());
                }
            }
            paneEditor.apply();
            if (panes.contains(pane)) {
                String[] last = panes.getString(pane, "").split(" ");
                int order = createdAt.compareTo(last[1]);
                if (order < 0 || order == 0 && id.compareTo(last[2]) <= 0) return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel channel = quiet
                    ? new NotificationChannel(PROGRESS_CHANNEL,
                        context.getString(R.string.notification_channel_progress), NotificationManager.IMPORTANCE_LOW)
                    : new NotificationChannel(CHANNEL,
                        context.getString(R.string.notification_channel_agent), NotificationManager.IMPORTANCE_DEFAULT);
                if (quiet) {
                    channel.setDescription(context.getString(R.string.notification_channel_progress_description));
                } else {
                    channel.setDescription(context.getString(R.string.notification_channel_agent_description));
                    channel.enableVibration(true);
                }
                manager.createNotificationChannel(channel);
            }
            String url = "/open?paneId=" + pane;
            Intent open = new Intent(context, MainActivity.class)
                .setAction(Intent.ACTION_VIEW)
                // Exact event identity keeps PendingIntents for different turns independent.
                .setData(Uri.parse(origin + url + "&notificationId=" + id))
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("google.message_id", id)
                .putExtra("paneId", pane)
                .putExtra("url", url);
            PendingIntent action = PendingIntent.getActivity(context, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Bundle event = new Bundle();
            event.putString(EVENT, id);
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, quiet ? PROGRESS_CHANNEL : CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_stoa)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(action)
                .setAutoCancel(true)
                .setDefaults(Notification.DEFAULT_ALL)
                .setPriority(quiet ? NotificationCompat.PRIORITY_LOW : NotificationCompat.PRIORITY_DEFAULT)
                .addExtras(event);
            // Android 8 and later leave sound to the quiet channel, which the user may change.
            if (quiet && Build.VERSION.SDK_INT < Build.VERSION_CODES.O) builder.setSilent(true);
            panes.edit().putString(pane, now + " " + createdAt + " " + id).commit();
            // The Pane is the tag, so this replaces whatever its Pane showed and alerts as new.
            manager.notify(pane, 0, builder.build());
        }
    }

    /** The notification this event shows, if its Pane still shows this event. */
    private static StatusBarNotification shown(NotificationManager manager, String id) {
        for (StatusBarNotification notification : manager.getActiveNotifications()) {
            if (id.equals(notification.getNotification().extras.getString(EVENT))) return notification;
        }
        return null;
    }
}
