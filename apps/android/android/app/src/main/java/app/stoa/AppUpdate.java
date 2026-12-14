package app.stoa;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.UserManager;
import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.IntentCompat;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Installs a newer Stoa APK from the Server on screen, as the person asked on the About settings page. The
 * Server's `/api/releases` names the release, its file and its SHA-256; the APK is streamed into a
 * PackageInstaller session, checked against that SHA-256 and only then committed. Android itself
 * refuses an APK not signed with the installed app's key.
 */
final class AppUpdate {
    static final String STATUS_ACTION = "app.stoa.APP_UPDATE_STATUS";
    /** Not in the SDK this app compiles with: Android 16 QPR2 (36.1) adds it to an install that
     * developer verification stopped. */
    static final String EXTRA_DEVELOPER_VERIFICATION_FAILURE_REASON =
        "android.content.pm.extra.DEVELOPER_VERIFICATION_FAILURE_REASON";
    private static final String PREFERENCES = "stoa.app-update";
    /** The version committed from inside the app, which the replaced app announces once. */
    private static final String COMMITTED = "committed";
    private static final String CHANNEL = "app-updates";
    private static final int NOTIFICATION = 1;
    private static final Pattern SEMVER = Pattern.compile(
        "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)"
            + "(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?");

    /** Network and install work, off the plugin thread that serves the page's other calls. */
    static final ExecutorService WORK = Executors.newSingleThreadExecutor();

    private AppUpdate() {}

    /** A newer release on a Server: what an install downloads and checks. */
    static final class Release {
        final String origin;
        final String version;
        final String url;
        final String sha256;
        final long size;

        Release(String origin, String version, String url, String sha256, long size) {
            this.origin = origin;
            this.version = version;
            this.url = url;
            this.sha256 = sha256;
            this.size = size;
        }
    }

    /** Receives what the system says about a committed session. */
    interface Listener {
        void onInstallStatus(int status, String message, Intent confirmation, boolean verification);
    }

    private static Listener listener;

    static synchronized void listen(Listener next) {
        listener = next;
    }

    static synchronized void unlisten(Listener current) {
        if (listener == current) listener = null;
    }

    /** The Android release `origin` lists, when it is newer than this app's `current` version. */
    static Release check(String origin, String current) throws IOException, JSONException {
        HttpURLConnection connection = open(origin + "/api/releases");
        try {
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                throw new IOException("HTTP " + connection.getResponseCode());
            }
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                for (int read; (read = input.read(buffer)) != -1; ) {
                    body.write(buffer, 0, read);
                    // The list is a few kilobytes; anything far larger is not one.
                    if (body.size() > 1 << 20) throw new IOException("Release list too large");
                }
                return newer(origin, current,
                    new JSONObject(new String(body.toByteArray(), StandardCharsets.UTF_8)));
            }
        } finally {
            connection.disconnect();
        }
    }

    /** The Android release in a `/api/releases` body when it is newer than `current` and well formed. */
    static Release newer(String origin, String current, JSONObject releases) {
        JSONArray downloads = releases.optJSONArray("downloads");
        if (downloads == null) return null;
        for (int index = 0; index < downloads.length(); index++) {
            JSONObject download = downloads.optJSONObject(index);
            if (download == null
                    || !"android".equals(download.optString("product"))
                    || !"android".equals(download.optString("platform"))) continue;
            String version = download.optString("version");
            String url = download.optString("url");
            String sha256 = download.optString("sha256");
            long size = download.optLong("size", -1);
            Integer order = compareVersions(current, version);
            if (order == null || order >= 0 || !sha256.matches("[0-9a-f]{64}") || size <= 0
                    || !isHttps(url)) return null;
            return new Release(origin, version, url, sha256, size);
        }
        return null;
    }

    private static boolean isHttps(String url) {
        try {
            URI uri = new URI(url);
            return "https".equals(uri.getScheme()) && uri.getHost() != null;
        } catch (URISyntaxException error) {
            return false;
        }
    }

    /** SemVer precedence of `left` against `right` (-1, 0 or 1), or null when either is not SemVer. */
    static Integer compareVersions(String left, String right) {
        Matcher a = SEMVER.matcher(left == null ? "" : left);
        Matcher b = SEMVER.matcher(right == null ? "" : right);
        if (!a.matches() || !b.matches()) return null;
        for (int group = 1; group <= 3; group++) {
            int order = new BigInteger(a.group(group)).compareTo(new BigInteger(b.group(group)));
            if (order != 0) return order;
        }
        String x = a.group(4);
        String y = b.group(4);
        // A release ranks above its pre-releases.
        if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
        String[] p = x.split("\\.");
        String[] q = y.split("\\.");
        for (int index = 0; index < Math.max(p.length, q.length); index++) {
            if (index >= p.length) return -1;
            if (index >= q.length) return 1;
            if (p[index].equals(q[index])) continue;
            boolean pNumber = p[index].matches("\\d+");
            boolean qNumber = q[index].matches("\\d+");
            if (pNumber && qNumber) return new BigInteger(p[index]).compareTo(new BigInteger(q[index]));
            if (pNumber != qNumber) return pNumber ? -1 : 1;
            return p[index].compareTo(q[index]) < 0 ? -1 : 1;
        }
        return 0;
    }

    interface Progress {
        void report(long downloaded, long total);
    }

    /**
     * Copies `input` to `output` and returns the bytes' SHA-256 in lowercase hex. Progress is
     * reported about a hundred times over a known `total`, and once more at the end.
     */
    static String copy(InputStream input, OutputStream output, long total, Progress progress)
            throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
        byte[] buffer = new byte[64 * 1024];
        long done = 0;
        long step = total > 0 ? Math.max(1, total / 100) : 1 << 20;
        long next = step;
        for (int read; (read = input.read(buffer)) != -1; ) {
            output.write(buffer, 0, read);
            digest.update(buffer, 0, read);
            done += read;
            if (done >= next) {
                progress.report(done, total);
                next = done + step;
            }
        }
        progress.report(done, total);
        StringBuilder hex = new StringBuilder();
        for (byte value : digest.digest()) hex.append(String.format("%02x", value));
        return hex.toString();
    }

    /** Whether a device policy forbids installing from unknown sources for this person. */
    static boolean restricted(Context context) {
        UserManager users = context.getSystemService(UserManager.class);
        if (users == null) return false;
        return users.hasUserRestriction(UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES)
            || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && users.hasUserRestriction(UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES_GLOBALLY));
    }

    /**
     * The page's error code for a result that ended the update: `aborted` when the person (or
     * developer verification, `verification`) declined it, `blocked` for a device policy or a
     * package verifier, `signature` for a package the installed app conflicts with (another
     * signing key), `storage`, and `install` for the rest.
     */
    static String failure(int status, boolean verification) {
        if (verification) return "verification";
        switch (status) {
            case PackageInstaller.STATUS_FAILURE_ABORTED:
                return "aborted";
            case PackageInstaller.STATUS_FAILURE_BLOCKED:
                return "blocked";
            case PackageInstaller.STATUS_FAILURE_CONFLICT:
                return "signature";
            case PackageInstaller.STATUS_FAILURE_STORAGE:
                return "storage";
            default:
                return "install";
        }
    }

    /** Opens a session for this app's own package, downloads `release` into it and checks it. */
    @RequiresApi(Build.VERSION_CODES.O)
    static int session(Context context, Release release, Progress progress) throws IOException, Checksum {
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
            new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(release.size);
        params.setInstallReason(PackageManager.INSTALL_REASON_USER);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // An app updating itself may skip the confirmation on Android 12 and later; the
            // system still asks when it decides to (STATUS_PENDING_USER_ACTION).
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        int id = installer.createSession(params);
        boolean kept = false;
        try (PackageInstaller.Session session = installer.openSession(id)) {
            HttpURLConnection connection = open(release.url);
            try {
                if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                    throw new IOException("HTTP " + connection.getResponseCode());
                }
                long length = connection.getContentLengthLong();
                if (length > 0 && length != release.size) throw new Checksum();
                String sha256;
                try (InputStream input = connection.getInputStream();
                     OutputStream output = session.openWrite("stoa.apk", 0, release.size)) {
                    sha256 = copy(input, output, release.size, progress);
                    session.fsync(output);
                }
                if (!sha256.equals(release.sha256)) throw new Checksum();
            } finally {
                connection.disconnect();
            }
            kept = true;
            return id;
        } finally {
            if (!kept) installer.abandonSession(id);
        }
    }

    /** The downloaded file is not the one the Server listed. */
    static final class Checksum extends Exception {
        Checksum() {
            super("The APK does not match the Server's SHA-256");
        }
    }

    /** Commits a checked session; the system answers through {@link AppUpdateReceiver}. */
    static void commit(Context context, int id, String version) throws IOException {
        // Written before the commit: Android may end this process as soon as it replaces the app.
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            .edit().putString(COMMITTED, version).commit();
        Intent status = new Intent(context, AppUpdateReceiver.class).setAction(STATUS_ACTION);
        // The system adds the result to this intent, so it must be mutable.
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
            | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        PendingIntent receiver = PendingIntent.getBroadcast(context, id, status, flags);
        try (PackageInstaller.Session session =
                 context.getPackageManager().getPackageInstaller().openSession(id)) {
            session.commit(receiver.getIntentSender());
        }
    }

    /** What the system said about a committed session. */
    static void delivered(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status != PackageInstaller.STATUS_PENDING_USER_ACTION
                && status != PackageInstaller.STATUS_SUCCESS) {
            context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().remove(COMMITTED).apply();
        }
        Intent confirmation = status == PackageInstaller.STATUS_PENDING_USER_ACTION
            ? IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent.class) : null;
        Listener current;
        synchronized (AppUpdate.class) {
            current = listener;
        }
        if (current != null) {
            current.onInstallStatus(status, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE),
                confirmation, intent.hasExtra(EXTRA_DEVELOPER_VERIFICATION_FAILURE_REASON));
        }
    }

    /**
     * After Android replaces the app it has ended, and nothing opens it again; a background start
     * would be blocked. When the update was committed from inside the app, a notification says it
     * is done and opens the new version.
     */
    static void replaced(Context context) {
        SharedPreferences preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
        String version = preferences.getString(COMMITTED, null);
        if (version == null) return;
        preferences.edit().remove(COMMITTED).apply();
        if (!version.equals(BuildConfig.VERSION_NAME)
                || !NotificationManagerCompat.from(context).areNotificationsEnabled()) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel =
                new NotificationChannel(CHANNEL, context.getString(R.string.app_update_channel),
                    NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription(context.getString(R.string.app_update_channel_description));
            manager.createNotificationChannel(channel);
        }
        Intent open = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (open == null) return;
        PendingIntent action = PendingIntent.getActivity(context, 0, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_stoa)
            .setContentTitle(context.getString(R.string.app_update_done, version))
            .setContentText(context.getString(R.string.app_update_open))
            .setContentIntent(action)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build();
        manager.notify(CHANNEL, NOTIFICATION, notification);
    }

    private static HttpURLConnection open(String url) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(30_000);
        connection.setUseCaches(false);
        return connection;
    }
}
