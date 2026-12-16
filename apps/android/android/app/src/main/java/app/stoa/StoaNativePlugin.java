package app.stoa;

import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import android.view.HapticFeedbackConstants;
import android.webkit.CookieManager;
import androidx.activity.result.ActivityResult;
import androidx.annotation.RequiresApi;
import androidx.lifecycle.Lifecycle;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "StoaNative")
public final class StoaNativePlugin extends Plugin {

    /** The Server this activity shows, or null while it lists the Servers. */
    private String serverOrigin() {
        String server = getBridge().getServerUrl();
        return server == null ? null : Servers.originOf(Uri.parse(server));
    }

    /** The origin of the page the bridge serves: the Server's, or the bundled Server list's. */
    private String appOrigin() {
        String server = serverOrigin();
        if (server != null) return server;
        Uri app = Uri.parse(getBridge().getAppUrl());
        return app.getScheme() + "://" + app.getAuthority();
    }

    static Intent appIntent(String address) {
        if (address == null || !address.matches("[a-z][a-z0-9+.-]+:.*")
                || address.contains("\\") || address.contains("\t")
                || address.matches("(?i).*%0[ad].*")) return null;
        Uri uri = Uri.parse(address);
        String scheme = uri.getScheme();
        if (scheme == null || scheme.matches("https?|mailto|file|smb|afp|nfs|cifs|javascript|vbscript|data|blob|about|chrome(-.*)?|edge|moz-extension|resource|view-source|filesystem|content|intent|android-app|shell|command|powershell|ms-.*|search(-ms)?|stoa|tauri|ipc|capacitor")) return null;
        String action = scheme.equals("tel") ? Intent.ACTION_DIAL
                : scheme.equals("sms") ? Intent.ACTION_SENDTO : Intent.ACTION_VIEW;
        Intent intent = new Intent(action, uri);
        if (action.equals(Intent.ACTION_VIEW)) intent.addCategory(Intent.CATEGORY_BROWSABLE);
        return intent;
    }

    @PluginMethod
    public void openAppLink(PluginCall call) {
        Intent intent = appIntent(call.getString("url"));
        if (intent == null) {
            call.reject("Blocked external address");
            return;
        }
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException missing) {
            call.reject("NO_HANDLER");
        } catch (SecurityException denied) {
            call.reject("Cannot open address", denied);
        }
    }

    @PluginMethod
    public void environment(PluginCall call) {
        JSObject result = new JSObject();
        result.put("protocolMajor", 2);
        result.put("protocolMinor", 11);
        result.put("shellVersion", BuildConfig.VERSION_NAME);
        result.put("platform", "android");
        result.put("appOrigin", appOrigin());
        JSArray capabilities = new JSArray();
        capabilities.put("lifecycleV1");
        capabilities.put("keyboardHapticsV1");
        capabilities.put("appLinkV1");
        capabilities.put("pushV1");
        capabilities.put("deepLinkV1");
        capabilities.put("downloadV1");
        capabilities.put("imageDownloadV1");
        capabilities.put("downloadStatusV1");
        capabilities.put("releaseDownloadV1");
        capabilities.put("hapticsV1");
        capabilities.put("serversV1");
        if (androidx.webkit.WebViewFeature.isFeatureSupported(androidx.webkit.WebViewFeature.WEB_MESSAGE_LISTENER)) {
            capabilities.put("sealedDaemonPickerV1");
        }
        capabilities.put("sealedPushV1");
        if (getActivity() instanceof MainActivity && ((MainActivity) getActivity()).supportsPreviewFrame()) {
            capabilities.put("previewFrameV1");
        }
        if (getActivity() instanceof MainActivity activity && activity.supportsBrowserPane()) {
            capabilities.put("browserPaneV1");
        }
        // Android 8 made installing from an app a permission of that app ("Install unknown apps").
        capabilities.put("inviteFragmentV1");
        capabilities.put("invitationConfirmV1");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) capabilities.put("appUpdateV1");
        result.put("capabilities", capabilities);
        call.resolve(result);
    }

    @PluginMethod
    public void browserPane(PluginCall call) {
        if (!(getActivity() instanceof MainActivity activity)) {
            call.reject(getContext().getString(R.string.browser_pane_unavailable));
            return;
        }
        activity.runOnUiThread(() -> {
            if (!activity.supportsBrowserPane() || serverOrigin() == null) {
                call.reject(activity.getString(R.string.browser_pane_unsupported));
                return;
            }
            try {
                call.resolve(activity.browserPanes().run(
                    call.getString("paneId", ""), call.getObject("action"), getBridge().getWebView()));
            } catch (org.json.JSONException | RuntimeException error) {
                call.reject(activity.getString(R.string.browser_command_failed), error);
            }
        });
    }

    /** The notification key a Server seals Agent notification content to. */
    @PluginMethod
    public void notificationKey(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("key", NotificationKey.publicKey());
            call.resolve(result);
        } catch (java.security.GeneralSecurityException | java.io.IOException | RuntimeException error) {
            call.reject("Notification key unavailable", error instanceof Exception ? (Exception) error : null);
        }
    }

    /** The Servers this app keeps, and which one is on screen. */
    @PluginMethod
    public void servers(PluginCall call) {
        String current = serverOrigin();
        JSArray servers = new JSArray();
        for (String origin : Servers.list(getContext())) {
            JSObject server = new JSObject();
            server.put("origin", origin);
            server.put("current", origin.equals(current));
            servers.put(server);
        }
        JSObject result = new JSObject();
        result.put("servers", servers);
        call.resolve(result);
    }

    /** Registers the Server of an invitation link or address. Only the Server list adds. */
    @PluginMethod
    public void serverAdd(PluginCall call) {
        if (serverOrigin() != null) {
            call.reject("Only the Server list may add a Server");
            return;
        }
        String[] added = Servers.invitation(call.getString("input", ""));
        if (added == null) {
            call.reject(getContext().getString(R.string.servers_invitation_or_address));
            return;
        }
        try {
            Servers.add(getContext(), added[0]);
        } catch (IllegalStateException error) {
            call.reject(error.getMessage());
            return;
        }
        JSObject result = new JSObject();
        result.put("origin", added[0]);
        result.put("path", added[1]);
        call.resolve(result);
    }

    /** Removes a Server from the list. Only the Server list removes. */
    @PluginMethod
    public void serverRemove(PluginCall call) {
        if (serverOrigin() != null) {
            call.reject("Only the Server list may remove a Server");
            return;
        }
        Servers.remove(getContext(), call.getString("origin", ""));
        call.resolve();
    }

    /** Shows a registered Server, opening an invitation page there when given. */
    @PluginMethod
    public void serverOpen(PluginCall call) {
        String origin = call.getString("origin", "");
        String path = call.getString("path");
        if (path != null && !Servers.invitationPath(path)) {
            call.reject("Invalid invitation path");
            return;
        }
        try {
            Servers.select(getContext(), origin, path);
        } catch (IllegalArgumentException error) {
            call.reject(error.getMessage());
            return;
        }
        // An invitation the Server list opens is one the person just confirmed there.
        if (path != null && serverOrigin() == null) Servers.confirmInvitation(origin, path);
        call.resolve();
        getActivity().runOnUiThread(() -> ((MainActivity) getActivity()).recreateForServerSelection());
    }

    /**
     * Whether the person confirmed, in the Server list, the invitation this Server's page shows. It
     * answers once; a link that reached the page any other way was never confirmed.
     */
    @PluginMethod
    public void invitationConfirmed(PluginCall call) {
        if (serverOrigin() == null) {
            call.reject("Only a Server's page may ask");
            return;
        }
        getActivity().runOnUiThread(() -> {
            JSObject result = new JSObject();
            result.put("confirmed", Servers.takeConfirmedInvitation(getBridge().getWebView().getUrl()));
            call.resolve(result);
        });
    }

    /** Leaves the Server for the list, where a Daemon from another Server is added. */
    @PluginMethod
    public void launcherOpen(PluginCall call) {
        if (serverOrigin() == null) {
            call.resolve();
            return;
        }
        Servers.showList(getContext());
        call.resolve();
        getActivity().runOnUiThread(() -> ((MainActivity) getActivity()).recreateForServerSelection());
    }

    @PluginMethod
    public void daemonPickerOpen(PluginCall call) {
        String current = serverOrigin();
        String daemonId = call.getString("daemonId");
        if (!Servers.isRegistered(getContext(), current) || (daemonId != null && !Servers.daemonId(daemonId))) {
            call.reject("Invalid Daemon chooser request");
            return;
        }
        MainActivity activity = (MainActivity) getActivity();
        String page;
        java.util.List<DaemonPicker.Choice> catalog;
        try {
            org.json.JSONArray daemons = call.getArray("daemons");
            if (daemons == null) throw new org.json.JSONException("Missing Daemon catalog");
            catalog = DaemonPicker.parse(current, daemons);
            page = DaemonPicker.page(activity);
        } catch (java.io.IOException error) {
            call.reject("Host chooser unavailable", error);
            return;
        } catch (org.json.JSONException invalid) {
            call.reject("Invalid Daemon catalog");
            return;
        }
        activity.runOnUiThread(() -> activity.daemonPicker.show(
            activity, page, call.getObject("anchor"), current, daemonId, catalog, error -> {
                if (!activity.isDestroyed() && !activity.isFinishing()) getBridge().getWebView().requestFocus();
                if (error == null) call.resolve();
                else call.reject(error);
            }, choice -> {
                if (choice.origin.equals(current)) {
                    getBridge().getWebView().evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('stoa-native-daemon-selection', {detail: "
                        + org.json.JSONObject.quote(choice.id) + "}))", null);
                } else {
                    Servers.select(activity, choice.origin, "/#daemon=" + choice.id);
                    activity.recreateForServerSelection();
                }
            }));
    }

    @PluginMethod
    public void keyboardHaptic(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            // Uses the user's system haptic setting; no VIBRATE permission or override flags.
            getBridge().getWebView().performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
            call.resolve();
        });
    }

    /**
     * The platform's feedback for a gesture that commits something: a long press that lifts a row
     * ("longPress") or a switch that flips ("toggle"). It follows the user's system haptic setting.
     */
    @PluginMethod
    public void haptic(PluginCall call) {
        String kind = call.getString("kind", "");
        int feedback;
        if ("longPress".equals(kind)) {
            feedback = HapticFeedbackConstants.LONG_PRESS;
        } else if ("toggle".equals(kind)) {
            feedback = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                ? HapticFeedbackConstants.TOGGLE_ON
                : HapticFeedbackConstants.CLOCK_TICK;
        } else {
            call.reject("Unknown haptic kind");
            return;
        }
        getActivity().runOnUiThread(() -> {
            getBridge().getWebView().performHapticFeedback(feedback);
            call.resolve();
        });
    }

    /**
     * Downloads a Host file, or a release file its Server keeps, through Android's download
     * manager, which shows progress, survives the app closing and resumes interrupted transfers.
     * Only the app's own download routes are accepted, since the request carries the user's
     * session cookie.
     */
    @PluginMethod
    public synchronized void download(PluginCall call) {
        Uri uri = Uri.parse(call.getString("url", ""));
        if (!isDownloadRoute(uri, serverOrigin())) {
            call.reject("Only Stoa file downloads are supported");
            return;
        }
        String fileName = safeFileName(call.getString("fileName"));
        String key = call.getString("key", uri.toString());
        android.content.SharedPreferences records = downloadRecords();
        JSObject active = findActiveDownload(getContext(), key);
        if (active != null) {
            active.put("reused", true);
            call.resolve(active);
            return;
        }
        DownloadManager.Request request = new DownloadManager.Request(uri);
        String cookie = CookieManager.getInstance().getCookie(uri.toString());
        if (cookie != null) {
            request.addRequestHeader("Cookie", cookie);
        }
        String mimeType = call.getString("mimeType");
        if (mimeType != null && !mimeType.isEmpty()) {
            request.setMimeType(mimeType);
        }
        request.setTitle(fileName);
        request.setNotificationVisibility(
            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        // Public Downloads needs no storage permission from Android 10; older versions keep the
        // file in the app's own download folder, which the notification still opens.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
        } else {
            request.setDestinationInExternalFilesDir(
                getContext(), Environment.DIRECTORY_DOWNLOADS, fileName);
        }
        DownloadManager manager =
            (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) {
            call.reject("Android download manager is unavailable");
            return;
        }
        try {
            long id = manager.enqueue(request);
            JSObject saved = new JSObject();
            saved.put("key", key);
            saved.put("url", uri.toString());
            saved.put("fileName", fileName);
            saved.put("createdAt", System.currentTimeMillis());
            records.edit().putString(Long.toString(id), saved.toString()).apply();
            call.resolve(downloadSnapshot(getContext(), Long.toString(id), saved));
        } catch (RuntimeException error) {
            call.reject("Could not start the download", error);
        }
    }

    static JSObject findActiveDownload(Context context, String key) {
        android.content.SharedPreferences records = context.getSharedPreferences("downloads", Context.MODE_PRIVATE);
        for (String id : records.getAll().keySet()) {
            try {
                org.json.JSONObject saved = new org.json.JSONObject(records.getString(id, "{}"));
                if (!key.equals(saved.optString("key"))) continue;
                JSObject current = downloadSnapshot(context, id, saved);
                int status = current.getInteger("status", 0);
                if (status == DownloadManager.STATUS_PENDING || status == DownloadManager.STATUS_RUNNING
                        || status == DownloadManager.STATUS_PAUSED) return current;
            } catch (org.json.JSONException ignored) { }
        }
        return null;
    }

    private android.content.SharedPreferences downloadRecords() {
        return getContext().getSharedPreferences("downloads", Context.MODE_PRIVATE);
    }

    static JSObject downloadSnapshot(Context context, String id, org.json.JSONObject saved) {
        JSObject result = new JSObject();
        result.put("id", id);
        result.put("shellVersion", BuildConfig.VERSION_NAME);
        result.put("url", saved.optString("url"));
        result.put("fileName", saved.optString("fileName"));
        result.put("createdAt", saved.optLong("createdAt"));
        result.put("key", saved.optString("key"));
        DownloadManager manager = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        int status = 0;
        int reason = 0;
        long bytes = 0;
        long total = -1;
        try (android.database.Cursor cursor = manager.query(new DownloadManager.Query().setFilterById(Long.parseLong(id)))) {
            if (cursor != null && cursor.moveToFirst()) {
                status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                bytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
            }
        }
        result.put("status", status);
        result.put("reason", reason);
        result.put("bytes", bytes);
        result.put("total", total);
        android.net.ConnectivityManager connectivity = (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        android.net.NetworkCapabilities network = connectivity.getNetworkCapabilities(connectivity.getActiveNetwork());
        result.put("network", network == null ? "none" : network.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) ? "wifi" : network.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) ? "cellular" : "other");
        result.put("vpn", network != null && network.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN));
        result.put("validated", network != null && network.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED));
        result.put("metered", connectivity.isActiveNetworkMetered());
        result.put("restrictBackground", connectivity.getRestrictBackgroundStatus());
        return result;
    }

    @PluginMethod
    public synchronized void downloads(PluginCall call) {
        JSArray items = new JSArray();
        android.content.SharedPreferences records = downloadRecords();
        for (String id : records.getAll().keySet()) {
            try {
                org.json.JSONObject saved = new org.json.JSONObject(records.getString(id, "{}"));
                // Keep active downloads; age completed records out after a day.
                JSObject item = downloadSnapshot(getContext(), id, saved);
                int status = item.getInteger("status", 0);
                if (status == 0 || ((status == 8 || status == 16)
                        && System.currentTimeMillis() - saved.optLong("createdAt") > 86400000L)) {
                    records.edit().remove(id).apply();
                } else {
                    items.put(item);
                }
            } catch (org.json.JSONException | RuntimeException error) {
                call.reject("Could not read download status", error);
                return;
            }
        }
        JSObject result = new JSObject();
        result.put("items", items);
        call.resolve(result);
    }

    @PluginMethod
    public synchronized void cancelDownload(PluginCall call) {
        String id = call.getString("id", "");
        if (!downloadRecords().contains(id)) {
            call.reject("Unknown download");
            return;
        }
        DownloadManager manager = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        manager.remove(Long.parseLong(id));
        downloadRecords().edit().remove(id).apply();
        call.resolve();
    }

    @PluginMethod
    public void dismissDownload(PluginCall call) {
        String id = call.getString("id", "");
        try {
            org.json.JSONObject saved = new org.json.JSONObject(downloadRecords().getString(id, "{}"));
            int status = downloadSnapshot(getContext(), id, saved).getInteger("status", 0);
            if (status == 1 || status == 2 || status == 4) {
                call.reject("Active downloads cannot be dismissed");
                return;
            }
            downloadRecords().edit().remove(id).apply();
            call.resolve();
        } catch (org.json.JSONException | RuntimeException error) {
            call.reject("Could not dismiss download", error);
        }
    }

    /** A download route of the Server on screen, which alone may receive its session cookie. */
    static boolean isDownloadRoute(Uri uri, String serverOrigin) {
        if (serverOrigin == null) return false;
        Uri origin = Uri.parse(serverOrigin);
        String path = uri.getPath();
        return "https".equals(uri.getScheme())
            && origin.getHost().equals(uri.getHost())
            && uri.getPort() == origin.getPort()
            && uri.getQuery() == null
            && path != null
            // A Host file, or a release file the Server keeps (`/downloads/<product>/<platform>`).
            && (path.matches("/api/daemons/[0-9a-fA-F-]+/downloads/[0-9a-fA-F-]+")
                || path.matches("/downloads/[a-z0-9-]+/[a-z0-9-]+(/update)?"));
    }

    /** Saves the image bytes that the Server's page already loaded into the WebView. */
    @PluginMethod
    public void saveImage(PluginCall call) {
        String mimeType = call.getString("mimeType", "");
        String data = call.getString("data", "");
        if (serverOrigin() == null || !mimeType.matches("image/[a-z0-9][a-z0-9.+-]*")
                || data.isEmpty()) {
            call.reject("Invalid image download");
            return;
        }
        try {
            byte[] bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
            ImageDownloads.save(getContext(), safeFileName(call.getString("fileName")), mimeType, bytes);
            call.resolve();
        } catch (java.io.IOException | RuntimeException error) {
            call.reject("Could not save the image", error);
        }
    }

    static String safeFileName(String name) {
        String safe = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        return safe.isEmpty() || safe.equals(".") || safe.equals("..") ? "download" : safe;
    }

    // App update: the About settings page asks for the newer release (appUpdateCheck), then installs it
    // (appUpdateInstall), following `appUpdate` events: permission, progress, installing,
    // confirming. Android ends the app when it replaces it.

    private AppUpdate.Release updateFound;
    private PluginCall updateCall;
    private Intent pendingConfirmation;
    private final AppUpdate.Listener updateListener = this::onInstallStatus;

    @Override
    public void load() {
        AppUpdate.listen(updateListener);
    }

    @Override
    protected void handleOnDestroy() {
        AppUpdate.unlisten(updateListener);
    }

    /** Asks the Server on screen for a newer Android release; resolves `{ version }` or `{}`. */
    @PluginMethod
    public void appUpdateCheck(PluginCall call) {
        String origin = serverOrigin();
        if (origin == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.reject("This page cannot update the app", "unsupported");
            return;
        }
        AppUpdate.WORK.execute(() -> {
            try {
                AppUpdate.Release found = AppUpdate.check(origin, BuildConfig.VERSION_NAME);
                synchronized (this) {
                    updateFound = found;
                }
                JSObject result = new JSObject();
                if (found != null) result.put("version", found.version);
                call.resolve(result);
            } catch (java.io.IOException | org.json.JSONException error) {
                call.reject("Could not read the Server's releases", "network", error);
            }
        });
    }

    /**
     * Installs the release {@link #appUpdateCheck} found on the same Server. Without the "Install
     * unknown apps" access it first opens that system setting and goes on when the person returns
     * with it allowed.
     */
    @PluginMethod
    public void appUpdateInstall(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.reject("This app cannot update itself", "unsupported");
            return;
        }
        AppUpdate.Release release;
        synchronized (this) {
            if (updateCall != null) {
                call.reject("The update is already being installed", "busy");
                return;
            }
            release = updateFound;
            if (release == null || !release.version.equals(call.getString("version", ""))
                    || !release.origin.equals(serverOrigin())) {
                call.reject("No such update was found on this Server", "unavailable");
                return;
            }
            updateCall = call;
        }
        if (getContext().getPackageManager().canRequestPackageInstalls()) {
            download(release);
            return;
        }
        if (AppUpdate.restricted(getContext())) {
            finishUpdate("blocked", "A device policy forbids installing apps from unknown sources");
            return;
        }
        updateEvent("permission");
        Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + getContext().getPackageName()));
        try {
            startActivityForResult(call, settings, "installPermissionReturned");
        } catch (ActivityNotFoundException error) {
            finishUpdate("permission", "The install setting cannot be opened");
        }
    }

    /** The person is back from the "Install unknown apps" setting; its result says nothing. */
    @ActivityCallback
    @RequiresApi(Build.VERSION_CODES.O)
    private void installPermissionReturned(PluginCall call, ActivityResult result) {
        if (call != null) getBridge().releaseCall(call);
        AppUpdate.Release release;
        synchronized (this) {
            release = updateFound;
        }
        if (release != null && getContext().getPackageManager().canRequestPackageInstalls()) {
            download(release);
        } else {
            finishUpdate("permission", "Installing unknown apps is not allowed for Stoa");
        }
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private void download(AppUpdate.Release release) {
        Context context = getContext().getApplicationContext();
        AppUpdate.WORK.execute(() -> {
            int session;
            try {
                session = AppUpdate.session(context, release, (downloaded, total) -> {
                    JSObject event = new JSObject();
                    event.put("type", "progress");
                    event.put("downloaded", downloaded);
                    event.put("total", total > 0 ? total : null);
                    notifyListeners("appUpdate", event);
                });
            } catch (AppUpdate.Checksum error) {
                finishUpdate("checksum", error.getMessage());
                return;
            } catch (java.io.IOException error) {
                finishUpdate("network", error.getMessage());
                return;
            } catch (RuntimeException error) {
                finishUpdate("install", error.getMessage());
                return;
            }
            updateEvent("installing");
            try {
                AppUpdate.commit(context, session, release.version);
            } catch (java.io.IOException | RuntimeException error) {
                context.getPackageManager().getPackageInstaller().abandonSession(session);
                finishUpdate("install", error.getMessage());
            }
        });
    }

    private void onInstallStatus(int status, String message, Intent confirmation, boolean verification) {
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            if (confirmation == null) {
                finishUpdate("install", "The system asked for a confirmation it did not provide");
                return;
            }
            updateEvent("confirming");
            // Shown now while the person is in the app, or when they come back to it.
            getActivity().runOnUiThread(() -> {
                pendingConfirmation = confirmation;
                if (getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
                    showConfirmation();
                }
            });
            return;
        }
        if (status == PackageInstaller.STATUS_SUCCESS) {
            PluginCall call = takeUpdateCall();
            if (call != null) call.resolve();
            return;
        }
        finishUpdate(AppUpdate.failure(status, verification), message);
    }

    @Override
    protected void handleOnResume() {
        if (pendingConfirmation != null) showConfirmation();
    }

    private void showConfirmation() {
        Intent confirmation = pendingConfirmation;
        pendingConfirmation = null;
        try {
            getActivity().startActivity(confirmation);
        } catch (ActivityNotFoundException | SecurityException error) {
            finishUpdate("install", error.getMessage());
        }
    }

    private void updateEvent(String type) {
        JSObject event = new JSObject();
        event.put("type", type);
        notifyListeners("appUpdate", event);
    }

    private synchronized PluginCall takeUpdateCall() {
        PluginCall call = updateCall;
        updateCall = null;
        return call;
    }

    private void finishUpdate(String code, String message) {
        PluginCall call = takeUpdateCall();
        if (call != null) call.reject(message == null ? code : message, code);
    }
}
