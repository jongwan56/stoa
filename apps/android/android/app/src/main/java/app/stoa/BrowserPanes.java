package app.stoa;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Outline;
import android.net.Uri;
import android.os.Message;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.function.Predicate;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Child WebViews are created independently of Capacitor and never get its JavaScript bridge. */
final class BrowserPanes {
    /** Every browser Pane shares this lasting profile, kept apart from Stoa's own WebView. */
    private static final String PROFILE = "stoa-browser";
    private static final String GEOLOCATION = "geolocation";
    /** What a site may ask for, as the prompt names it and the app permissions it needs. */
    private static final Map<String, Integer> LABELS = new LinkedHashMap<>();
    private static final Map<String, String[]> APP_PERMISSIONS = new HashMap<>();
    static {
        LABELS.put(PermissionRequest.RESOURCE_VIDEO_CAPTURE, R.string.permission_camera);
        LABELS.put(PermissionRequest.RESOURCE_AUDIO_CAPTURE, R.string.permission_microphone);
        LABELS.put(GEOLOCATION, R.string.permission_location);
        LABELS.put(PermissionRequest.RESOURCE_MIDI_SYSEX, R.string.permission_midi);
        LABELS.put(PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID, R.string.permission_protected_media);
        APP_PERMISSIONS.put(PermissionRequest.RESOURCE_VIDEO_CAPTURE, new String[] { Manifest.permission.CAMERA });
        APP_PERMISSIONS.put(PermissionRequest.RESOURCE_AUDIO_CAPTURE, new String[] { Manifest.permission.RECORD_AUDIO });
        APP_PERMISSIONS.put(GEOLOCATION, new String[] {
            Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION });
    }
    /** "origin resource" → the person's answer; it lasts until the app process ends. */
    private static final Map<String, Boolean> decisions = new HashMap<>();
    private static final String FILE_HOST = "stoa-html.invalid";
    private static final int MAX_DOCUMENT = 8 * 1024 * 1024;
    private static final String DOCUMENT_POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'";
    private final Map<UUID, Entry> entries = new HashMap<>();
    private final Set<UUID> failed = new HashSet<>();
    private final MainActivity activity;
    private final ArrayDeque<Ask> asks = new ArrayDeque<>();
    private final ActivityResultLauncher<String[]> appPermissions;
    private Ask asking;
    private AlertDialog dialog;
    private Consumer<Map<String, Boolean>> appPermissionResult;

    /** Built while the activity is constructed, so the permission launcher registers in time. */
    BrowserPanes(MainActivity activity) {
        this.activity = activity;
        appPermissions = activity.registerForActivityResult(
            new ActivityResultContracts.RequestMultiplePermissions(), result -> {
                Consumer<Map<String, Boolean>> done = appPermissionResult;
                appPermissionResult = null;
                done.accept(result);
            });
    }

    static boolean supported() {
        return WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE);
    }

    JSObject run(String id, JSONObject action, WebView anchor) throws JSONException {
        if (!supported()) throw new IllegalStateException(activity.getString(R.string.browser_profile_unsupported));
        UUID key = UUID.fromString(id);
        String type = action.getString("type");
        if ("close".equals(type)) {
            failed.remove(key);
            close(key);
            return new JSObject();
        }
        Entry entry = entries.get(key);
        boolean newlyCreated = entry == null && ("navigate".equals(type) || "html".equals(type));
        if (newlyCreated) {
            if (entries.size() >= 16) throw new IllegalStateException(activity.getString(R.string.browser_too_many_panes));
            entry = create(key);
            entries.put(key, entry);
            failed.remove(key);
        }
        if (entry == null) {
            JSObject value = new JSObject();
            if (failed.contains(key)) {
                value.put("failed", true);
                value.put("error", activity.getString(R.string.browser_stopped));
            }
            return value;
        }
        try {
            switch (type) {
                case "navigate" -> entry.navigate(action.getString("url"));
                case "html" -> entry.html(action.getString("html"));
                case "layout" -> entry.layout(action.optJSONObject("bounds"), anchor);
                case "status" -> { }
                default -> throw new IllegalArgumentException(activity.getString(R.string.browser_unknown_action));
            }
        } catch (RuntimeException | JSONException error) {
            if (newlyCreated) close(key);
            throw error;
        }
        return entry.status();
    }

    void closeAll() {
        for (UUID id : entries.keySet().toArray(new UUID[0])) close(id);
        failed.clear();
    }

    private void close(UUID key) {
        Entry entry = entries.remove(key);
        if (entry == null) return;
        withdraw(ask -> ask.entry == entry);
        entry.root.removeView(entry.web);
        entry.web.stopLoading();
        entry.web.destroy();
    }

    /**
     * A site's request, answered like an ordinary browser: the person allows or blocks what the site
     * has not asked for before, and Android then asks for the app permission it needs.
     */
    private record Ask(Entry entry, Object source, String site, List<String> resources, Consumer<List<String>> done) {}

    private void ask(Ask ask) {
        asks.add(ask);
        if (asking == null) next();
    }

    private void withdraw(Predicate<Ask> which) {
        asks.removeIf(which);
        if (asking == null || !which.test(asking)) return;
        // The page or Pane is gone; its answer would go nowhere.
        asking = null;
        if (dialog != null) {
            AlertDialog shown = dialog;
            dialog = null;
            shown.setOnDismissListener(null);
            shown.dismiss();
        }
        next();
    }

    private void next() {
        if (appPermissionResult != null) return;
        asking = asks.poll();
        if (asking == null) return;
        Ask current = asking;
        List<String> allowed = new ArrayList<>();
        List<String> undecided = new ArrayList<>();
        for (String resource : current.resources) {
            Boolean decision = decisions.get(current.site + " " + resource);
            if (decision == null) undecided.add(resource);
            else if (decision) allowed.add(resource);
        }
        if (activity.isFinishing()) {
            finish(current, List.of());
            return;
        }
        if (undecided.isEmpty()) {
            withAppPermissions(current, allowed);
            return;
        }
        List<String> names = new ArrayList<>();
        for (String resource : undecided) names.add(activity.getString(LABELS.get(resource)));
        dialog = new AlertDialog.Builder(activity)
            .setTitle(activity.getString(R.string.permission_request_title, Uri.parse(current.site).getHost()))
            .setMessage(String.join(" · ", names) + "\n\n" + activity.getString(R.string.permission_request_scope))
            .setPositiveButton(R.string.permission_allow, (shown, which) -> {
                for (String resource : undecided) decisions.put(current.site + " " + resource, true);
                allowed.addAll(undecided);
            })
            .setNegativeButton(R.string.permission_block, (shown, which) -> {
                for (String resource : undecided) decisions.put(current.site + " " + resource, false);
            })
            .create();
        // Dismissing without an answer refuses only this request.
        dialog.setOnDismissListener(shown -> {
            dialog = null;
            if (asking == current) withAppPermissions(current, allowed);
        });
        dialog.show();
    }

    private void withAppPermissions(Ask current, List<String> allowed) {
        List<String> missing = new ArrayList<>();
        for (String resource : allowed) {
            for (String permission : APP_PERMISSIONS.getOrDefault(resource, new String[0])) {
                if (activity.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) missing.add(permission);
            }
        }
        if (missing.isEmpty()) {
            finish(current, allowed);
            return;
        }
        appPermissionResult = result -> {
            List<String> granted = new ArrayList<>();
            for (String resource : allowed) {
                String[] needed = APP_PERMISSIONS.getOrDefault(resource, new String[0]);
                boolean any = needed.length == 0;
                for (String permission : needed) {
                    any |= activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
                }
                if (any) granted.add(resource);
            }
            finish(current, granted);
        };
        appPermissions.launch(missing.toArray(new String[0]));
    }

    private void finish(Ask current, List<String> granted) {
        if (asking == current) {
            asking = null;
            current.done.accept(granted);
        }
        next();
    }

    private static String site(Uri origin) {
        String site = origin.getScheme() + "://" + origin.getHost();
        return origin.getPort() == -1 ? site : site + ":" + origin.getPort();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private Entry create(UUID key) {
        FrameLayout root = activity.findViewById(android.R.id.content);
        WebView web = new WebView(activity);
        try {
            WebViewCompat.setProfile(web, PROFILE);
        } catch (RuntimeException error) {
            web.destroy();
            throw error;
        }
        Entry entry = new Entry(key, root, web);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setSupportMultipleWindows(true);
        web.getSettings().setJavaScriptCanOpenWindowsAutomatically(false);
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, Message result) {
                if (userGesture)
                    entry.error = activity.getString(R.string.browser_popup_needs_external_browser);
                return false;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                List<String> resources = new ArrayList<>();
                for (String resource : request.getResources()) {
                    if (LABELS.containsKey(resource)) resources.add(resource);
                }
                if (resources.isEmpty()) {
                    request.deny();
                    return;
                }
                ask(new Ask(entry, request, site(request.getOrigin()), resources, granted -> {
                    if (granted.isEmpty()) request.deny();
                    else request.grant(granted.toArray(new String[0]));
                }));
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                withdraw(ask -> ask.source == request);
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                ask(new Ask(entry, callback, site(Uri.parse(origin)), List.of(GEOLOCATION),
                    granted -> callback.invoke(origin, !granted.isEmpty(), false)));
            }

            @Override
            public void onGeolocationPermissionsHidePrompt() {
                withdraw(ask -> ask.entry == entry && ask.source instanceof GeolocationPermissions.Callback);
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (!request.isForMainFrame()) {
                    String scheme = url.getScheme();
                    return ("http".equals(scheme) || "https".equals(scheme)) && !allowedWebUrl(url);
                }
                boolean allowed = entry.page == null ? allowedWebUrl(url) : entry.page.matches(url);
                if (!allowed) {
                    entry.error = activity.getString(R.string.browser_address_blocked);
                    entry.loading = false;
                }
                return !allowed;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (!FILE_HOST.equals(url.getHost())) return null;
                Page page = entry.page;
                if (page == null || !page.matches(url)) {
                    return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                }
                Map<String, String> headers = new HashMap<>();
                headers.put("Content-Security-Policy", DOCUMENT_POLICY);
                headers.put("Cache-Control", "no-store");
                headers.put("X-Content-Type-Options", "nosniff");
                return new WebResourceResponse("text/html", "UTF-8", 200, "OK",
                    headers, new ByteArrayInputStream(page.bytes));
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                entry.loading = true;
                entry.failed = false;
                entry.error = null;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                entry.loading = false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    entry.loading = false;
                    entry.failed = true;
                    entry.error = activity.getString(R.string.browser_page_failed);
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                failed.add(entry.key);
                close(entry.key);
                return true;
            }
        });
        web.setVisibility(View.GONE);
        web.setClipToOutline(true);
        root.addView(web, new FrameLayout.LayoutParams(1, 1));
        return entry;
    }

    static boolean allowedWebUrl(Uri url) {
        String host = url.getHost();
        String scheme = url.getScheme();
        if (!("http".equals(scheme) || "https".equals(scheme)) || host == null ||
                url.getUserInfo() != null || FILE_HOST.equalsIgnoreCase(host) ||
                host.equalsIgnoreCase("localhost") || host.equalsIgnoreCase("localhost.")) return false;
        String domain = host.toLowerCase(java.util.Locale.ROOT).replaceFirst("\\.+$", "");
        if (domain.endsWith(".localhost") && !(BuildConfig.DEBUG && domain.endsWith(".stoa.localhost"))) return false;
        if (host.indexOf(':') >= 0) {
            try {
                // Only literal IPv6 addresses reach this branch. No DNS lookup is needed.
                InetAddress ip = InetAddress.getByName(host);
                return !ip.isLoopbackAddress() && !ip.isAnyLocalAddress();
            } catch (UnknownHostException invalid) {
                return false;
            }
        }
        // Reject alternate numeric spellings that Chromium would canonicalize after this check.
        if (host.matches("(?i)[0-9a-fx.]+") && host.matches("(?i).*\\b(?:0x[0-9a-f]+|[0-9]+)(?:\\.|$)")) {
            return host.matches("(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}") &&
                !host.startsWith("127.") && !"0.0.0.0".equals(host);
        }
        return true;
    }

    private record Page(String path, byte[] bytes) {
        boolean matches(Uri url) {
            return "https".equals(url.getScheme()) && FILE_HOST.equals(url.getHost()) &&
                url.getPort() == -1 && url.getUserInfo() == null && path.equals(url.getPath());
        }
    }

    private static final class Entry {
        final UUID key;
        final FrameLayout root;
        final WebView web;
        volatile Page page;
        boolean loading;
        boolean failed;
        String error;

        Entry(UUID key, FrameLayout root, WebView web) {
            this.key = key;
            this.root = root;
            this.web = web;
        }

        void navigate(String address) {
            if (!allowedWebUrl(Uri.parse(address))) throw new IllegalArgumentException(web.getContext().getString(R.string.browser_invalid_address));
            page = null;
            loading = true;
            failed = false;
            error = null;
            web.loadUrl(address);
        }

        void html(String html) {
            byte[] bytes = html.getBytes(StandardCharsets.UTF_8);
            if (bytes.length > MAX_DOCUMENT) throw new IllegalArgumentException(web.getContext().getString(R.string.browser_html_too_large));
            page = new Page("/" + UUID.randomUUID(), bytes);
            loading = true;
            failed = false;
            error = null;
            web.loadUrl("https://" + FILE_HOST + page.path);
        }

        void layout(JSONObject bounds, WebView anchor) throws JSONException {
            if (bounds == null) {
                web.setVisibility(View.GONE);
                return;
            }
            double scale = anchor.getResources().getDisplayMetrics().density;
            int[] mainCoordinates = new int[2];
            int[] rootCoordinates = new int[2];
            anchor.getLocationInWindow(mainCoordinates);
            root.getLocationInWindow(rootCoordinates);
            int width = (int) Math.round(bounds.getDouble("width") * scale);
            int height = (int) Math.round(bounds.getDouble("height") * scale);
            int x = (int) Math.round(bounds.getDouble("x") * scale) + mainCoordinates[0] - rootCoordinates[0];
            int y = (int) Math.round(bounds.getDouble("y") * scale) + mainCoordinates[1] - rootCoordinates[1];
            if (width <= 0 || height <= 0 || width > 32768 || height > 32768 ||
                    Math.abs((long) x) > 32768 || Math.abs((long) y) > 32768) {
                throw new IllegalArgumentException(web.getContext().getString(R.string.browser_invalid_bounds));
            }
            web.setOutlineProvider(corners(web.getContext(), bounds.getJSONArray("radii"), scale));
            FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(width, height);
            params.leftMargin = x;
            params.topMargin = y;
            web.setLayoutParams(params);
            web.setVisibility(View.VISIBLE);
        }

        /**
         * The Pane's rounded CSS clip cannot reach this view above the page, so it clips to the same
         * corners. Radii run top-left, top-right, bottom-right, bottom-left, as in CSS. Before API 33
         * only a round rectangle clips, so the rounded corners share one radius and the outline
         * reaches past each side whose corners are both square, on every API level alike.
         */
        private static ViewOutlineProvider corners(Context context, JSONArray values, double scale) throws JSONException {
            if (values.length() != 4) throw new IllegalArgumentException(context.getString(R.string.browser_invalid_corners));
            boolean[] round = new boolean[4];
            float radius = 0;
            for (int index = 0; index < 4; index++) {
                double value = values.getDouble(index);
                if (!Double.isFinite(value) || value < 0 || value > 32768) {
                    throw new IllegalArgumentException(context.getString(R.string.browser_invalid_corners));
                }
                float corner = Math.round(value * scale);
                if (corner == 0) continue;
                if (radius != 0 && corner != radius) {
                    throw new IllegalArgumentException(context.getString(R.string.browser_uneven_corners));
                }
                radius = corner;
                round[index] = true;
            }
            boolean squareLeft = !round[0] && !round[3];
            boolean squareTop = !round[0] && !round[1];
            boolean squareRight = !round[1] && !round[2];
            boolean squareBottom = !round[2] && !round[3];
            int extended = (squareLeft ? 1 : 0) + (squareTop ? 1 : 0) + (squareRight ? 1 : 0) + (squareBottom ? 1 : 0);
            int rounded = (round[0] ? 1 : 0) + (round[1] ? 1 : 0) + (round[2] ? 1 : 0) + (round[3] ? 1 : 0);
            // One corner, two corners on a side or all four can be cut from one round rectangle.
            if (rounded != 0 && rounded != 4 && (rounded > 2 || extended + rounded != 3)) {
                throw new IllegalArgumentException(context.getString(R.string.browser_corners_unsupported));
            }
            int reach = Math.round(radius);
            float cornerRadius = radius;
            return new ViewOutlineProvider() {
                @Override
                public void getOutline(View view, Outline outline) {
                    outline.setRoundRect(
                        squareLeft ? -reach : 0,
                        squareTop ? -reach : 0,
                        view.getWidth() + (squareRight ? reach : 0),
                        view.getHeight() + (squareBottom ? reach : 0),
                        Math.min(cornerRadius, Math.min(view.getWidth(), view.getHeight()) / 2f));
                }
            };
        }

        JSObject status() {
            JSObject value = new JSObject();
            String url = web.getUrl();
            if (!failed && page == null && url != null && allowedWebUrl(Uri.parse(url))) value.put("url", url);
            value.put("loading", loading);
            value.put("focused", web.hasFocus());
            value.put("failed", failed);
            value.put("error", error);
            return value;
        }
    }
}
