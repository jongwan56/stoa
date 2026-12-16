package app.stoa;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.core.splashscreen.SplashScreen;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.CapConfig;
import com.getcapacitor.Logger;
import com.getcapacitor.WebViewListener;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    /** The longest the launch icon waits for the page; a slow network shows the page's own frame. */
    private static final long SPLASH_LIMIT_MS = 2_500;
    private static final long SPLASH_FADE_MS = 180;
    private volatile boolean pageShown = false;

    final DaemonPicker daemonPicker = new DaemonPicker();
    private final BrowserPanes browserPanes = new BrowserPanes(this);

    BrowserPanes browserPanes() {
        return browserPanes;
    }

    boolean supportsBrowserPane() {
        return previewFrameReady && BrowserPanes.supported();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        // The launch icon stays until the hosted page (or the offline screen) has drawn its first
        // frame, then fades into it, instead of leaving an empty window in between.
        splash.setKeepOnScreenCondition(() -> !pageShown);
        splash.setOnExitAnimationListener(view -> view.getView()
            .animate()
            .alpha(0f)
            .setDuration(SPLASH_FADE_MS)
            .withEndAction(view::remove)
            .start());
        new Handler(Looper.getMainLooper()).postDelayed(() -> pageShown = true, SPLASH_LIMIT_MS);
        registerPlugin(StoaNativePlugin.class);
        follow(getIntent());
        config = serverConfig();
        super.onCreate(savedInstanceState);
        bridge.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageStarted(WebView view) {
                daemonPicker.dismiss();
                browserPanes.closeAll();
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                pageShown = true;
                Servers.invitationCommitted(MainActivity.this, url);
            }

            @Override
            public void onPageLoaded(WebView view) {
                if (!java.util.Objects.equals(bridge.getErrorUrl(), view.getUrl())) return;
                String invitation = Servers.pendingInvitation(MainActivity.this);
                String target = invitation == null ? "null" : JSONObject.quote(invitation);
                view.evaluateJavascript("window.stoaRetryInvitation(" + target + ")", null);
            }
        });
        // Until the hosted page paints, the WebView shows the same window tone as the splash.
        bridge.getWebView().setBackgroundColor(getColor(R.color.window_tone));
        // Keep the native bridge restricted to the trusted main frame. Modern
        // WebMessageListener separately enforces the allowed origin and main-frame boundary.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                && !bridge.getConfig().isUsingLegacyBridge()) {
            bridge.getWebView().removeJavascriptInterface("androidBridge");
            bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    if (!request.isForMainFrame()) {
                        // Leave HTTPS frames to the hosted page's CSP. Subframes can't launch intents.
                        return !"https".equals(request.getUrl().getScheme());
                    }
                    return super.shouldOverrideUrlLoading(view, request);
                }
            });
            previewFrameReady = true;
        }
    }

    private boolean previewFrameReady;

    boolean supportsPreviewFrame() {
        return previewFrameReady;
    }

    /**
     * A notification or link of another registered Server, or the Server list's
     * `<appUrlScheme>://servers` (the offline screen's way back), moves the app there; the Server's
     * page then opens the link.
     */
    @Override
    protected void onNewIntent(Intent intent) {
        String before = Servers.last(this);
        Uri data = intent.getData();
        boolean invitation = data != null && (Servers.invitationTarget(data) != null
                || Servers.handedOverInvitation(data) != null);
        if (follow(intent) && (!java.util.Objects.equals(before, Servers.last(this)) || invitation)) {
            setIntent(intent);
            recreate();
            return;
        }
        super.onNewIntent(intent);
    }

    @Override
    public void onDestroy() {
        daemonPicker.dismiss();
        browserPanes.closeAll();
        super.onDestroy();
    }

    @Override
    public void onPause() {
        super.onPause();
        // A sign-in or registration just made survives the process being killed in the background.
        CookieManager.getInstance().flush();
    }

    /** Selects the Server an intent names; true when it named one. */
    private boolean follow(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data == null) return false;
        if (Servers.APP_URL_SCHEME.equals(data.getScheme()) && "servers".equals(data.getHost())) {
            Servers.showList(this);
            return true;
        }
        if (Servers.handedOverInvitation(data) != null) {
            // Offered once; recreating the activity must not offer it again.
            boolean offered = Servers.offerInvitation(this, data);
            if (offered) intent.setData(null);
            return offered;
        }
        if (Servers.APP_URL_SCHEME.equals(data.getScheme()) && "open".equals(data.getHost())) {
            Uri target = Servers.openPaneLink(this, data);
            if (target == null) {
                intent.setData(null);
                return false;
            }
            intent.setData(target);
        }
        return followServerLink(this, intent);
    }

    static boolean followServerLink(Context context, Intent intent) {
        Uri data = intent.getData();
        try {
            if (!Servers.selectLink(context, data)) return false;
        } catch (Servers.LimitReached error) {
            intent.setData(null);
            Toast.makeText(context, error.getMessage(), Toast.LENGTH_LONG).show();
            return false;
        }
        // The pending target owns retries now. Recreating after a successful load cannot replay it.
        if (Servers.invitationTarget(data) != null) intent.setData(null);
        return true;
    }

    /** An explicit choice supersedes the notification or link that previously opened the app. */
    void recreateForServerSelection() {
        Intent intent = new Intent(getIntent());
        intent.setData(null);
        setIntent(intent);
        recreate();
    }

    /**
     * The bundled configuration with the Server on screen as `server.url`, so the bridge serves
     * only that origin; without one, the bundled Server list.
     */
    private CapConfig serverConfig() {
        try (InputStream input = getAssets().open("capacitor.config.json")) {
            java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int read; (read = input.read(buffer)) != -1; ) bytes.write(buffer, 0, read);
            return webViewConfig(this, new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8)));
        } catch (Exception error) {
            Logger.error("Stoa", "Server configuration unavailable", error);
            return CapConfig.loadDefault(this);
        }
    }
    static CapConfig webViewConfig(Context context, JSONObject json) throws JSONException {
        JSONObject server = json.optJSONObject("server");
        if (server == null) {
            server = new JSONObject();
            json.put("server", server);
        }
        String origin = Servers.last(context);
        if (origin != null) {
            server.put("url", origin);
            String path = Servers.startPath(context);
            server.put("errorPath", Servers.offlinePage(origin, path));
            if (path != null) server.put("appStartPath", path);
            else server.remove("appStartPath");
        } else {
            server.remove("url");
            server.put("appStartPath", Servers.launcherPath(context));
        }
        return new CapConfig(context.getAssets(), json);
    }

}
