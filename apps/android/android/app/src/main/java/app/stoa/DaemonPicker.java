package app.stoa;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** An app-owned list. A Server's hosted page cannot read the other Servers' results. */
final class DaemonPicker {
    private static final int TIMEOUT_MS = 5000;
    private static final int MAX_HOSTS = 10000;
    private static final Set<String> STATUSES = Set.of("online", "offline", "updateRequired", "reconnecting");
    private static final String ORIGIN = "https://host-picker.invalid";
    private WebView overlay;
    private OnBackPressedCallback back;
    private Consumer<String> closed;
    private List<Choice> choices = List.of();

    static final class Choice {
        final String origin;
        final String id;
        final String name;
        final String status;

        Choice(String origin, String id, String name, String status) {
            this.origin = origin;
            this.id = id;
            this.name = name;
            this.status = status;
        }

        JSONObject item(String currentOrigin, String currentDaemon) throws JSONException {
            return new JSONObject().put("origin", origin).put("name", name).put("status", status)
                .put("selected", origin.equals(currentOrigin) && id.equals(currentDaemon));
        }
    }

    static String page(MainActivity activity) throws java.io.IOException {
        try (java.io.Reader input = new java.io.InputStreamReader(
                activity.getAssets().open("daemon-picker.html"), java.nio.charset.StandardCharsets.UTF_8)) {
            StringBuilder html = new StringBuilder();
            char[] buffer = new char[4096];
            for (int read; (read = input.read(buffer)) != -1; ) html.append(buffer, 0, read);
            return html.toString();
        }
    }

    void dismiss() {
        close(null);
    }

    private void close(String error) {
        if (overlay == null) return;
        WebView view = overlay;
        overlay = null;
        choices = List.of();
        back.remove();
        back = null;
        ((FrameLayout) view.getParent()).removeView(view);
        view.destroy();
        Consumer<String> finish = closed;
        closed = null;
        finish.accept(error);
    }

    @android.annotation.SuppressLint("SetJavaScriptEnabled")
    void show(MainActivity activity, String page, JSONObject anchor, String currentOrigin, String currentDaemon,
            List<Choice> current, Consumer<String> finish, Consumer<Choice> select) {
        if (activity.isFinishing() || activity.isDestroyed() || overlay != null) {
            finish.accept("Host chooser unavailable");
            return;
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            finish.accept("Host chooser unavailable");
            return;
        }
        FrameLayout root = activity.findViewById(android.R.id.content);
        WebView web = new WebView(activity);
        web.setBackgroundColor(android.graphics.Color.TRANSPARENT);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setBlockNetworkLoads(true);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }
        });
        // A failed first load must not leave an invisible layer intercepting every tap.
        Runnable timeout = () -> {
            if (overlay == web) close("Host chooser did not load");
        };
        WebViewCompat.addWebMessageListener(web, "ipc", Set.of(ORIGIN),
            (view, message, source, mainFrame, reply) -> {
                if (view != overlay || !mainFrame || !ORIGIN.equals(source.toString())) return;
                String action = message.getData();
                if ("load".equals(action)) {
                    view.removeCallbacks(timeout);
                    view.evaluateJavascript("showPicker(" + anchor + ")", null);
                    choices = List.of();
                    loadAll(activity, web, currentOrigin, currentDaemon, current);
                } else if ("close".equals(action)) {
                    dismiss();
                } else {
                    int index;
                    try {
                        index = Integer.parseInt(action);
                    } catch (NumberFormatException invalid) {
                        close("Invalid Host choice");
                        return;
                    }
                    if (index < 0 || index >= choices.size()) {
                        close("Invalid Host choice");
                        return;
                    }
                    Choice choice = choices.get(index);
                    dismiss();
                    if (Servers.isRegistered(activity, choice.origin)) select.accept(choice);
                }
            });
        overlay = web;
        closed = finish;
        back = new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { dismiss(); }
        };
        activity.getOnBackPressedDispatcher().addCallback(back);
        web.addOnLayoutChangeListener((view, l, t, r, b, oldL, oldT, oldR, oldB) -> {
            if (view == overlay && oldR > oldL && oldB > oldT && (r - l != oldR - oldL || b - t != oldB - oldT)) {
                view.post(() -> { if (overlay == view) dismiss(); });
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        web.requestFocus();
        web.postDelayed(timeout, TIMEOUT_MS);
        web.loadDataWithBaseURL(ORIGIN + "/", page, "text/html", "UTF-8", null);
    }

    private void loadAll(MainActivity activity, WebView web, String currentOrigin, String currentDaemon,
            List<Choice> current) {
        List<CompletableFuture<List<Choice>>> requests = new ArrayList<>();
        for (String origin : Servers.list(activity)) {
            requests.add(origin.equals(currentOrigin)
                ? CompletableFuture.completedFuture(current)
                : load(activity, origin));
        }
        CompletableFuture.allOf(requests.toArray(new CompletableFuture<?>[0])).thenRun(() -> {
            if (web != overlay) return;
            List<Choice> entries = new ArrayList<>();
            boolean incomplete = false;
            for (CompletableFuture<List<Choice>> request : requests) {
                List<Choice> result = request.join();
                if (result == null) incomplete = true;
                else entries.addAll(result);
            }
            choices = entries;
            JSONArray items = new JSONArray();
            try {
                for (Choice choice : choices) items.put(choice.item(currentOrigin, currentDaemon));
                JSONObject data = new JSONObject().put("choices", items).put("incomplete", incomplete);
                web.evaluateJavascript("showHosts(" + data + ")", null);
            } catch (JSONException error) {
                close("Invalid Host catalog");
            }
        });
    }

    /** A hidden WebView reads the same origin storage as that Server's hosted app. */
    private static CompletableFuture<List<Choice>> load(MainActivity activity, String origin) {
        CompletableFuture<List<Choice>> reply = new CompletableFuture<>();
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            reply.complete(null);
            return reply;
        }
        String target = origin + "/?stoa-native-catalog=1";
        WebView page = new WebView(activity);
        page.getSettings().setJavaScriptEnabled(true);
        page.getSettings().setDomStorageEnabled(true);
        page.getSettings().setAllowFileAccess(false);
        page.getSettings().setAllowContentAccess(false);
        page.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.isForMainFrame() || !request.getUrl().toString().equals(target);
            }
        });
        WebViewCompat.addWebMessageListener(page, "stoaDaemonCatalog", Set.of(origin),
            (view, message, sourceOrigin, isMainFrame, response) -> {
                if (!isMainFrame || !origin.equals(sourceOrigin.toString())) return;
                try {
                    String body = message.getData();
                    reply.complete(body == null || body.equals("null") ? null : parse(origin, new JSONArray(body)));
                } catch (JSONException | RuntimeException error) {
                    reply.complete(null);
                }
            });
        android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
        Runnable timeout = () -> reply.complete(null);
        handler.postDelayed(timeout, TIMEOUT_MS);
        reply.whenComplete((choices, failure) -> handler.post(() -> {
            handler.removeCallbacks(timeout);
            page.stopLoading();
            page.destroy();
        }));
        page.loadUrl(Uri.parse(target).toString());
        return reply;
    }

    static List<Choice> parse(String origin, JSONArray daemons) throws JSONException {
        if (daemons.length() > MAX_HOSTS) throw new JSONException("Daemon catalog exceeds its limit");
        List<Choice> choices = new ArrayList<>();
        for (int i = 0; i < daemons.length(); i++) {
            JSONObject daemon = daemons.getJSONObject(i);
            String id = daemon.getString("id");
            if (!Servers.daemonId(id)) continue;
            String status = daemon.getString("status");
            if (!STATUSES.contains(status))
                throw new JSONException("Invalid Daemon status");
            if (daemon.optBoolean("sleeping")) status = "sleeping";
            String name = daemon.getString("name");
            if (name.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 512
                    || name.codePoints().anyMatch(Character::isISOControl))
                throw new JSONException("Invalid Daemon name");
            choices.add(new Choice(origin, id, name, status));
        }
        return choices;
    }
}
