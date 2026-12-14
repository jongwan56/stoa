package app.stoa;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.appcompat.app.AlertDialog;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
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
    private AlertDialog dialog;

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
    }

    void show(MainActivity activity, String currentOrigin, String currentDaemon, List<Choice> current, Consumer<Choice> select) {
        if (activity.isFinishing() || activity.isDestroyed() || (dialog != null && dialog.isShowing())) return;
        AlertDialog loading = new AlertDialog.Builder(activity)
            .setTitle(R.string.host_picker_title)
            .setMessage(R.string.host_picker_loading)
            .setNegativeButton(R.string.host_picker_close, null)
            .show();
        dialog = loading;
        List<CompletableFuture<List<Choice>>> requests = new ArrayList<>();
        for (String origin : Servers.list(activity)) {
            requests.add(origin.equals(currentOrigin)
                ? CompletableFuture.completedFuture(current)
                : load(activity, origin));
        }
        CompletableFuture.allOf(requests.toArray(new CompletableFuture<?>[0])).thenRun(() -> {
            List<Choice> choices = new ArrayList<>();
            boolean complete = true;
            for (CompletableFuture<List<Choice>> request : requests) {
                List<Choice> result = request.join();
                if (result == null) complete = false;
                else choices.addAll(result);
            }
            boolean incomplete = !complete;
            activity.runOnUiThread(() -> {
                if (!loading.isShowing() || activity.isFinishing() || activity.isDestroyed()) return;
                loading.dismiss();
                showChoices(activity, currentOrigin, currentDaemon, current, select, choices, incomplete);
            });
        });
    }

    private void showChoices(MainActivity activity, String currentOrigin, String currentDaemon,
            List<Choice> currentChoices, Consumer<Choice> select, List<Choice> choices, boolean incomplete) {
        AlertDialog.Builder builder = new AlertDialog.Builder(activity)
            .setTitle(R.string.host_picker_title)
            .setNegativeButton(R.string.host_picker_close, null);
        if (incomplete) {
            builder.setNeutralButton(R.string.host_picker_reload, (current, which) -> {
                current.dismiss();
                show(activity, currentOrigin, currentDaemon, currentChoices, select);
            });
        }
        if (choices.isEmpty()) {
            builder.setMessage(incomplete ? R.string.host_picker_failed : R.string.host_picker_empty);
        } else {
            choices.sort(Comparator.comparing((Choice choice) -> choice.name, String.CASE_INSENSITIVE_ORDER)
                .thenComparing(choice -> choice.origin).thenComparing(choice -> choice.id));
            CharSequence[] labels = new CharSequence[choices.size()];
            Map<String, Integer> names = new HashMap<>();
            for (Choice choice : choices) names.merge(choice.name, 1, Integer::sum);
            int selected = -1;
            for (int i = 0; i < choices.size(); i++) {
                Choice choice = choices.get(i);
                String name = names.get(choice.name) > 1
                    ? choice.name + " · " + choice.origin.substring("https://".length()) : choice.name;
                labels[i] = choice.status.isEmpty() ? name : name + " · " + choice.status;
                if (choice.origin.equals(currentOrigin) && choice.id.equals(currentDaemon)) selected = i;
            }
            builder.setSingleChoiceItems(labels, selected, (current, which) -> {
                current.dismiss();
                Choice choice = choices.get(which);
                if (Servers.isRegistered(activity, choice.origin)) select.accept(choice);
            });
        }
        dialog = builder.show();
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
                    reply.complete(body == null || body.equals("null") ? null : parse(activity, origin, new JSONArray(body)));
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

    static List<Choice> parse(Context context, String origin, JSONArray daemons) throws JSONException {
        if (daemons.length() > MAX_HOSTS) throw new JSONException("Daemon catalog exceeds its limit");
        List<Choice> choices = new ArrayList<>();
        for (int i = 0; i < daemons.length(); i++) {
            JSONObject daemon = daemons.getJSONObject(i);
            String id = daemon.getString("id");
            if (!Servers.daemonId(id)) continue;
            String status = daemon.optBoolean("sleeping")
                ? context.getString(R.string.host_status_sleeping)
                : switch (daemon.optString("status")) {
                    case "online" -> "";
                    case "reconnecting" -> context.getString(R.string.host_status_reconnecting);
                    case "updateRequired" -> context.getString(R.string.host_status_update_required);
                    default -> context.getString(R.string.host_status_offline);
                };
            String name = daemon.getString("name");
            if (name.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 512
                    || name.codePoints().anyMatch(Character::isISOControl))
                throw new JSONException("Invalid Daemon name");
            choices.add(new Choice(origin, id, name, status));
        }
        return choices;
    }
}
