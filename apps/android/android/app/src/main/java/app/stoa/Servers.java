package app.stoa;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import java.util.ArrayList;
import java.util.List;

import org.json.JSONArray;
import org.json.JSONException;

/**
 * The Servers this app keeps and the one it shows. Only origins are stored; the WebView keeps each
 * Server's session cookie. Selecting a Server recreates the activity with that Server as the
 * Capacitor `server.url`, so the bridge only ever serves the Server on screen.
 */
final class Servers {
    /** The Server whose links this build opens as verified App Links: its own invitation links and
     * `/invite`, which carries another Server's invitation. */
    static final String APP_LINK_ORIGIN = BuildConfig.APP_LINK_ORIGIN;
    /** The distribution's own URL scheme, for links that carry no secret. */
    static final String APP_URL_SCHEME = BuildConfig.APP_URL_SCHEME;
    private static final String PREFERENCES = "stoa.servers";
    private static final String LIST = "servers";
    private static final String LAST = "last";
    private static final String PENDING_PATH = "pendingPath";
    private static final String OFFERED = "offeredInvitation";
    /** More than a person keeps; bounds the stored list. */
    private static final int MAX = 32;

    private Servers() {}

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    static synchronized List<String> list(Context context) {
        List<String> servers = new ArrayList<>();
        try {
            JSONArray stored = new JSONArray(preferences(context).getString(LIST, "[]"));
            for (int i = 0; i < stored.length() && servers.size() < MAX; i++) {
                String origin = origin(stored.optString(i));
                if (origin != null && !servers.contains(origin)) servers.add(origin);
            }
        } catch (JSONException ignored) {
            // A damaged list starts empty; the person adds Servers again.
        }
        return servers;
    }

    private static void store(Context context, List<String> servers) {
        preferences(context).edit().putString(LIST, new JSONArray(servers).toString()).commit();
    }

    /** The Server the app shows, or null to list them. */
    static synchronized String last(Context context) {
        String last = preferences(context).getString(LAST, null);
        return last != null && list(context).contains(last) ? last : null;
    }

    static boolean isRegistered(Context context, String origin) {
        return origin != null && list(context).contains(origin);
    }

    static final class LimitReached extends IllegalStateException {
        LimitReached(Context context) {
            super(context.getString(R.string.servers_limit_reached));
        }
    }

    static synchronized void add(Context context, String origin) {
        List<String> servers = list(context);
        if (servers.contains(origin)) return;
        if (servers.size() >= MAX) {
            throw new LimitReached(context);
        }
        servers.add(origin);
        store(context, servers);
    }

    static synchronized void remove(Context context, String origin) {
        List<String> servers = list(context);
        servers.remove(origin);
        store(context, servers);
        if (origin.equals(preferences(context).getString(LAST, null))) showList(context);
    }

    /** Shows `origin` from the next start, opening `path` there once when given. */
    static synchronized void select(Context context, String origin, String path) {
        if (!isRegistered(context, origin)) throw new IllegalArgumentException(context.getString(R.string.servers_unregistered));
        preferences(context).edit().putString(LAST, origin).putString(PENDING_PATH, path).commit();
    }

    /** Shows the Server list from the next start. */
    static synchronized void showList(Context context) {
        preferences(context).edit().remove(LAST).remove(PENDING_PATH).commit();
    }

    /**
     * The invitation link that a verified App Link `<appLinkOrigin>/invite#<invitation link>`
     * carries, which another Server's page hands over, or null for any other link. The fragment
     * never reaches a Server.
     */
    static String handedOverInvitation(Uri intent) {
        if (intent == null || !APP_LINK_ORIGIN.equals(originOf(intent))
                || !"/invite".equals(intent.getPath()) || intent.getEncodedQuery() != null) {
            return null;
        }
        String link = intent.getFragment();
        return link == null || link.isEmpty() ? null : link;
    }

    /**
     * Opens the invitation a handed-over invitation link carries (`handedOverInvitation`). On a
     * Server the app keeps, its page asks the person once. On another Server the Server list asks
     * first, since a browser link may come from anywhere and never adds a Server by itself.
     */
    static synchronized boolean offerInvitation(Context context, Uri intent) {
        String link = handedOverInvitation(intent);
        Uri uri = link == null ? null : Uri.parse(link);
        String target = uri == null ? null : invitationTarget(uri);
        if (target == null) return false;
        String origin = originOf(uri);
        if (isRegistered(context, origin)) {
            select(context, origin, target);
            return true;
        }
        preferences(context).edit().remove(LAST).remove(PENDING_PATH).putString(OFFERED, link).commit();
        return true;
    }

    /** How long a confirmation waits for its page: the Server list opens it at once. */
    static final long CONFIRMATION_LIFETIME_MS = 120_000;
    /** The exact invitation link the person just confirmed, in memory only, and when. */
    private static String confirmedLink;
    private static long confirmedAt;

    /** Records the invitation link (with its secret) the person just confirmed in the Server list,
     * which its page then completes without asking again. */
    static synchronized void confirmInvitation(String origin, String path) {
        confirmedLink = path.startsWith("/pair/") && path.contains("#") ? origin + path : null;
        confirmedAt = android.os.SystemClock.elapsedRealtime();
    }

    /** Whether `url` is the invitation link just confirmed in the Server list; answers once. */
    static synchronized boolean takeConfirmedInvitation(String url) {
        String confirmed = confirmedLink;
        confirmedLink = null;
        return confirmed != null && confirmed.equals(url)
            && android.os.SystemClock.elapsedRealtime() - confirmedAt < CONFIRMATION_LIFETIME_MS;
    }

    /**
     * Validates a `<appUrlScheme>://open?link=<https://.../open?paneId=uuid>` browser handoff and
     * returns its canonical HTTPS URI when the target Server is already registered. Never adds a
     * Server.
     */
    static synchronized Uri openPaneLink(Context context, Uri intent) {
        if (intent == null || !APP_URL_SCHEME.equals(intent.getScheme())
                || !"open".equalsIgnoreCase(intent.getEncodedAuthority())) {
            return null;
        }
        String intentPath = intent.getPath();
        if ((intentPath != null && !intentPath.isEmpty() && !"/".equals(intentPath))
                || intent.getEncodedFragment() != null) {
            return null;
        }
        if (intent.getQueryParameterNames().size() != 1) return null;
        List<String> links = intent.getQueryParameters("link");
        if (links.size() != 1) return null;
        String rawLink = links.get(0);
        if (rawLink == null || rawLink.isEmpty()) return null;

        Uri target = Uri.parse(rawLink);
        String origin = originOf(target);
        if (origin == null || !isRegistered(context, origin)) return null;
        if (!"/open".equals(target.getPath()) || target.getEncodedFragment() != null) return null;
        if (target.getQueryParameterNames().size() != 1) return null;
        List<String> paneIds = target.getQueryParameters("paneId");
        if (paneIds.size() != 1) return null;
        String paneId = paneIds.get(0);
        if (!uuid(paneId)) return null;
        return Uri.parse(origin + "/open?paneId=" + paneId);
    }

    /** The Server list's start path, with the offered invitation once. */
    static synchronized String launcherPath(Context context) {
        String offered = preferences(context).getString(OFFERED, null);
        if (offered == null) return "/launcher.html";
        preferences(context).edit().remove(OFFERED).commit();
        return "/launcher.html?invitation=" + Uri.encode(offered);
    }

    /** Invitations remain pending until their hosted page commits. Other app targets are one-shot. */
    static synchronized String startPath(Context context) {
        String path = preferences(context).getString(PENDING_PATH, null);
        if (invitationPath(path)) return path;
        if (path != null) preferences(context).edit().remove(PENDING_PATH).commit();
        return path != null && path.startsWith("/#daemon=") && daemonId(path.substring(9))
            ? path : null;
    }

    static synchronized void invitationCommitted(Context context, String url) {
        String path = preferences(context).getString(PENDING_PATH, null);
        String origin = last(context);
        if (invitationPath(path) && origin != null && (origin + path).equals(url)) {
            preferences(context).edit().remove(PENDING_PATH).commit();
        }
    }

    static synchronized String pendingInvitation(Context context) {
        String path = preferences(context).getString(PENDING_PATH, null);
        return invitationPath(path) ? path : null;
    }

    /** The local error URL contains only the Server, whether a pending invitation exists, and the
     * scheme of the page's way back to the Server list. */
    static String offlinePage(String origin, String path) {
        return "native-offline.html?origin=" + Uri.encode(origin)
            + (invitationPath(path) ? "&invitation=1" : "")
            + "&scheme=" + Uri.encode(APP_URL_SCHEME);
    }

    static synchronized boolean selectLink(Context context, Uri link) {
        String origin = originOf(link);
        String target = invitationTarget(link);
        if (!isRegistered(context, origin)) {
            // This is the only origin the app's verified invitation App Links admit.
            if (target == null || !APP_LINK_ORIGIN.equals(origin)) {
                return false;
            }
            add(context, origin);
        }
        select(context, origin, target);
        return true;
    }

    /** A Server origin: `https` with only host and port, normalized, or null. */
    static String origin(String value) {
        if (value == null) return null;
        Uri uri = Uri.parse(value.trim());
        String path = uri.getPath();
        if (!"https".equals(uri.getScheme()) || uri.getQuery() != null || uri.getFragment() != null
                || (path != null && !path.isEmpty() && !path.equals("/"))) {
            return null;
        }
        return originOf(uri);
    }

    /**
     * The origin of an `https` URL as the Web's `URL` parser serializes it, or null where that
     * parser fails. Android's `Uri` parses leniently, so the authority must be exactly a host and an
     * optional port number up to 65535, without user info, and the host one `WebHost` reads: a URL
     * the Server list could not read (`https://:443`, `https://host:99999`, `https://1.2.3.999`,
     * `https://[:::]`) names no Server.
     */
    static String originOf(Uri uri) {
        if (uri == null || !"https".equals(uri.getScheme())) return null;
        String host = uri.getHost();
        int port = uri.getPort();
        if (host == null || port > 65535
                || !(port == -1 ? host : host + ":" + port).equals(uri.getEncodedAuthority())) {
            return null;
        }
        String webHost = WebHost.parse(host);
        if (webHost == null) return null;
        return "https://" + webHost + (port == -1 || port == 443 ? "" : ":" + port);
    }

    /** A Server address or a registration link, including its client-side fragment. */
    static String[] invitation(String value) {
        if (value == null) return null;
        Uri uri = Uri.parse(value.trim());
        String path = invitationTarget(uri);
        if (path != null) return new String[] {originOf(uri), path};
        String origin = origin(value);
        return origin == null ? null : new String[] {origin, null};
    }

    /** An invitation target from pasted text or an App Link intent. */
    static String invitationTarget(Uri uri) {
        if (originOf(uri) == null || uri.getEncodedQuery() != null) return null;
        String path = uri.getPath();
        if (path == null) return null;
        if (path.endsWith("/")) path = path.substring(0, path.length() - 1);
        if (!invitationPathname(path)) return null;
        String fragment = uri.getEncodedFragment();
        return fragment == null ? path : path + "#" + fragment;
    }

    /** An invitation's registration page, the only path a selection may open besides the app. */
    static boolean invitationPath(String path) {
        if (path == null) return false;
        int hash = path.indexOf('#');
        String pathname = hash < 0 ? path : path.substring(0, hash);
        return invitationPathname(pathname);
    }

    private static boolean invitationPathname(String path) {
        return path.matches("/(?:pair|install/approve)/[A-Za-z0-9-]{1,32}");
    }

    static boolean daemonId(String id) {
        return uuid(id);
    }

    private static boolean uuid(String id) {
        return id != null && id.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    }
}
