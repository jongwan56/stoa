package app.stoa;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.CapConfig;
import org.json.JSONArray;
import org.json.JSONObject;
import org.robolectric.RuntimeEnvironment;
import java.util.List;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowToast;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ServersTest {
    private Context context;

    /** An invitation as another Server's page hands it over: a verified App Link of the
     * distribution's App Link origin, carrying the link in its fragment. */
    private static Uri handedOver(String invitation) {
        return Uri.parse(Servers.APP_LINK_ORIGIN + "/invite#" + Uri.encode(invitation));
    }

    @Before
    public void clear() {
        context = RuntimeEnvironment.getApplication();
        context.getSharedPreferences("stoa.servers", Context.MODE_PRIVATE).edit().clear().commit();
    }

    @Test
    public void originsAreHttpsOriginsOnly() {
        assertEquals("https://stoa.team.example", Servers.origin("https://Stoa.Team.Example/"));
        assertEquals("https://stoa.team.example:8443", Servers.origin(" https://stoa.team.example:8443 "));
        assertEquals("https://stoa.team.example", Servers.origin("https://stoa.team.example:443"));
        for (String value : new String[] {
            null, "", "http://stoa.team.example", "stoa.team.example", "https://user@stoa.team.example",
            "https://stoa.team.example/app", "https://stoa.team.example/?x", "https://stoa.team.example/#x",
            "https://:443", "https://stoa.team.example:99999", "https://stoa.team.example:x",
            "https://stoa.team.example:", "https://stoa team.example", "https://stoa.team.example\\"
        }) {
            assertNull(value, Servers.origin(value));
        }
    }

    @Test
    public void aBrowserInvitationOfAKnownServerOpensItsPageAndOnlyTheListConfirms() {
        Servers.add(context, "https://stoa.team.example");
        String invitation = "https://stoa.team.example/pair/ABCDE-FGHJK#secret";
        assertTrue(Servers.offerInvitation(context, handedOver(invitation)));
        // Its page asks; the Server list is skipped.
        assertEquals("https://stoa.team.example", Servers.last(context));
        assertEquals("/pair/ABCDE-FGHJK#secret", Servers.pendingInvitation(context));
        assertEquals("/launcher.html", Servers.launcherPath(context));
        // Nothing confirmed it, so the page asks.
        String page = "https://stoa.team.example/pair/ABCDE-FGHJK#secret";
        assertFalse(Servers.takeConfirmedInvitation(page));
        // Confirmed in the Server list: the page with that exact link completes it, once.
        Servers.confirmInvitation("https://stoa.team.example", "/pair/ABCDE-FGHJK#secret");
        assertFalse(Servers.takeConfirmedInvitation("https://stoa.team.example/pair/ABCDE-FGHJK"));
        Servers.confirmInvitation("https://stoa.team.example", "/pair/ABCDE-FGHJK#secret");
        assertTrue(Servers.takeConfirmedInvitation(page));
        assertFalse(Servers.takeConfirmedInvitation(page));
        // A link without its secret confirms nothing.
        Servers.confirmInvitation("https://stoa.team.example", "/pair/ABCDE-FGHJK");
        assertFalse(Servers.takeConfirmedInvitation("https://stoa.team.example/pair/ABCDE-FGHJK"));
        // Nor does a confirmation that waited too long.
        Servers.confirmInvitation("https://stoa.team.example", "/pair/ABCDE-FGHJK#secret");
        org.robolectric.shadows.ShadowSystemClock.advanceBy(
            java.time.Duration.ofMillis(Servers.CONFIRMATION_LIFETIME_MS));
        assertFalse(Servers.takeConfirmedInvitation(page));
    }

    @Test
    public void aBrowserInvitationIsOfferedOnceInTheServerListAndNeverAdded() throws Exception {
        Servers.add(context, "https://stoa.team.example");
        Servers.select(context, "https://stoa.team.example", null);
        String invitation = "https://other.example/pair/ABCDE-FGHJK#secret";
        Uri intent = handedOver(invitation);
        assertTrue(Servers.offerInvitation(context, intent));
        // The Server list opens with the invitation filled in; nothing was added.
        assertNull(Servers.last(context));
        assertEquals(List.of("https://stoa.team.example"), Servers.list(context));
        assertEquals("/launcher.html?invitation=" + Uri.encode(invitation), Servers.launcherPath(context));
        assertEquals("/launcher.html", Servers.launcherPath(context));
        JSONObject config = new JSONObject().put("server", new JSONObject());
        assertTrue(Servers.offerInvitation(context, intent));
        MainActivity.webViewConfig(context, config);
        assertEquals("/launcher.html?invitation=" + Uri.encode(invitation),
            config.getJSONObject("server").getString("appStartPath"));
        // Only an invitation link is offered.
        // The Server list's `URL` parser could not read the rest.
        for (String link : new String[] {
            "https://other.example", "http://other.example/pair/ABCDE-FGHJK", "javascript:alert(1)",
            "https://:443/pair/ABCDE-FGHJK", "https://other.example:99999/pair/ABCDE-FGHJK",
            "https://other.example:x/pair/ABCDE-FGHJK", "https://user@other.example/pair/ABCDE-FGHJK",
            "https://[.]/pair/ABCDE", "https://[:::]/pair/ABCDE", "https://1.2.3.999/pair/ABCDE",
            "https://xn--/pair/ABCDE", "https://a\u0080.example/pair/ABCDE",
            "https://a\uFF0F.example/pair/ABCDE"
        }) {
            assertFalse(link, Servers.offerInvitation(context, handedOver(link)));
        }
        assertFalse(Servers.offerInvitation(context, Uri.parse(Servers.APP_LINK_ORIGIN + "/invite")));
        // Only the verified App Link of this distribution's origin carries one: never another
        // origin, a query, or a custom scheme any app could claim.
        assertFalse(Servers.offerInvitation(context,
            Uri.parse("https://other.example/invite#" + Uri.encode(invitation))));
        assertFalse(Servers.offerInvitation(context,
            Uri.parse(Servers.APP_LINK_ORIGIN + "/invite?x=1#" + Uri.encode(invitation))));
        assertFalse(Servers.offerInvitation(context,
            Uri.parse(Servers.APP_URL_SCHEME + "://invite?link=" + Uri.encode(invitation))));
    }

    @Test
    public void anInvitationLinkNamesItsServerAndPage() {
        for (String path : List.of("/pair/ABCDE-FGHJK", "/install/approve/ABCDE-FGHJK")) {
            String origin = "https://stoa.team.example";
            String target = path + "#a%2Fb?x=1";
            assertArrayEquals(new String[] {origin, target}, Servers.invitation(origin + target));
            assertEquals(target, Servers.invitationTarget(Uri.parse(origin + target)));
            Uri navigation = Uri.parse(origin + target);
            assertEquals(path, navigation.getEncodedPath());
            assertNull(navigation.getEncodedQuery());
            assertEquals("a%2Fb?x=1", navigation.getEncodedFragment());
        }
        assertArrayEquals(new String[] {"https://stoa.team.example", "/pair/ABCDE-FGHJK"},
            Servers.invitation("https://stoa.team.example/pair/ABCDE-FGHJK"));
        assertArrayEquals(new String[] {"https://stoa.team.example", null},
            Servers.invitation("https://stoa.team.example"));
        assertNull(Servers.invitation("ABCDE-FGHJK"));
        assertNull(Servers.invitation("http://stoa.team.example/pair/ABCDE-FGHJK"));
        assertNull(Servers.invitation("https://stoa.team.example/pair/AB%2F.."));
        assertNull(Servers.invitation("https://stoa.team.example/pair/AB%23fake#real"));
        assertNull(Servers.invitation("https://stoa.team.example/install/approve/AB%23fake#real"));
        assertNull(Servers.invitation("https://stoa.team.example/other"));
    }

    @Test
    public void anOfflineRetryKeepsTheInvitationUntilItsHostedPageCommits() {
        Servers.add(context, "https://stoa.team.example");
        Servers.select(context, "https://stoa.team.example", "/pair/ABCDE-FGHJK#secret%2Ffragment");
        assertEquals("https://stoa.team.example", Servers.last(context));
        String target = "/pair/ABCDE-FGHJK#secret%2Ffragment";
        assertEquals(target, Servers.startPath(context));
        Uri offline = Uri.parse("https://localhost/" + Servers.offlinePage(Servers.last(context), target));
        assertEquals("1", offline.getQueryParameter("invitation"));
        assertEquals(Servers.APP_URL_SCHEME, offline.getQueryParameter("scheme"));
        assertNull(offline.getEncodedFragment());
        assertFalse(offline.toString().contains("secret"));
        assertFalse(offline.toString().contains("ABCDE"));
        Servers.invitationCommitted(context, offline.toString());
        assertEquals(target, Servers.pendingInvitation(context));
        assertEquals(target, Servers.startPath(context));
        Servers.invitationCommitted(context, Servers.last(context) + target);
        assertNull(Servers.startPath(context));
        assertThrows(IllegalArgumentException.class,
            () -> Servers.select(context, "https://evil.example", null));
        Servers.remove(context, "https://stoa.team.example");
        assertNull(Servers.last(context));
    }

    @Test
    public void verifiedInvitationLinksSelectTheWebViewsFullNavigationTarget() throws Exception {
        for (String path : List.of("/pair/ABCDE-FGHJK", "/install/approve/ABCDE-FGHJK")) {
            String target = path + "#proof%2Fhere?part=2";
            Uri link = Uri.parse(Servers.APP_LINK_ORIGIN + target);
            Intent intent = new Intent(Intent.ACTION_VIEW, link).addCategory(Intent.CATEGORY_BROWSABLE);
            assertTrue(context.getPackageManager().queryIntentActivities(intent, 0).stream()
                .anyMatch(activity -> activity.activityInfo.name.equals(MainActivity.class.getName())));
            assertTrue(Servers.selectLink(context, intent.getData()));
            CapConfig webView = MainActivity.webViewConfig(context, new JSONObject());
            assertEquals(Servers.APP_LINK_ORIGIN, webView.getServerUrl());
            assertEquals(link.toString(), webView.getServerUrl() + webView.getStartPath());
            assertEquals(target, Servers.startPath(context));
            assertNull(link.getEncodedQuery());
        }
        assertFalse(Servers.selectLink(context, Uri.parse("https://unregistered.example/pair/ABCDE-FGHJK#proof")));
    }

    @Test
    public void aHostedInvitationAtTheSavedServerLimitShowsAnExplanation() {
        for (int i = 0; i < 32; i++) {
            Servers.add(context, "https://saved-" + i + ".example");
        }
        String current = "https://saved-0.example";
        Servers.select(context, current, null);
        Intent link = new Intent(Intent.ACTION_VIEW,
            Uri.parse(Servers.APP_LINK_ORIGIN + "/pair/ABCDE-FGHJK#local-proof"));
        assertFalse(MainActivity.followServerLink(context, link));
        assertEquals("Can't add more Servers. Remove one you don't use first.",
            ShadowToast.getTextOfLatestToast());
        assertEquals(current, Servers.last(context));
        assertEquals(32, Servers.list(context).size());
        assertNull(Servers.pendingInvitation(context));
        assertNull(link.getData());
    }

    @Test
    public void originOfMatchesOnlyHttpsUrls() {
        assertEquals("https://stoa.team.example", Servers.originOf(Uri.parse("https://stoa.team.example/open?paneId=1")));
        assertNull(Servers.originOf(Uri.parse(Servers.APP_URL_SCHEME + "://servers")));
        assertNull(Servers.originOf(Uri.parse("http://stoa.team.example/")));
        assertEquals("https://stoa.team.example:65535", Servers.originOf(Uri.parse("https://stoa.team.example:65535/open")));
        assertEquals("https://[::1]:8443", Servers.originOf(Uri.parse("https://[::1]:8443/open")));
        assertNull(Servers.originOf(Uri.parse("https://stoa.team.example:65536/open")));
        assertNull(Servers.originOf(Uri.parse("https:///open")));
    }

    /** The origin the Server list's `URL` gives the same address, so the two compare equal. */
    @Test
    public void originOfSerializesHostsAsTheWebsUrlParser() {
        String[][] origins = {
            {"https://Stoa.Team.Example/open", "https://stoa.team.example"},
            {"https://stoa_dev.example.com/", "https://stoa_dev.example.com"},
            {"https://B\u00fccher.Example/", "https://xn--bcher-kva.example"},
            {"https://xn--bcher-kva.example/", "https://xn--bcher-kva.example"},
            {"https://\u00df.de/", "https://xn--zca.de"},
            {"https://a.b\u3002c/", "https://a.b.c"},
            {"https://-a-.example/", "https://-a-.example"},
            {"https://example.com./", "https://example.com."},
            {"https://999/", "https://0.0.3.231"},
            {"https://0x7f.1/", "https://127.0.0.1"},
            {"https://01.2.3/", "https://1.2.0.3"},
            {"https://\uff11\uff12\uff17.0.0.1/", "https://127.0.0.1"},
            {"https://[0:0::1]:8443/", "https://[::1]:8443"},
            {"https://[::FFFF:1.2.3.4]/", "https://[::ffff:102:304]"},
            {"https://[1:0:0:2:0:0:0:3]/", "https://[1:0:0:2::3]"},
            {"https://[1:0:0:2:0:0:3:4]/", "https://[1::2:0:0:3:4]"},
            {"https://[1:2:3:4:5:6:7:8]/", "https://[1:2:3:4:5:6:7:8]"},
            {"https://[::]/", "https://[::]"},
        };
        for (String[] origin : origins) {
            assertEquals(origin[0], origin[1], Servers.originOf(Uri.parse(origin[0])));
        }
        for (String url : new String[] {
            "https://[.]/", "https://[:::]/", "https://[1:2:3:4:5:6:7:8:9]/", "https://[::1.2.3]/",
            "https://[::01.2.3.4]/", "https://[\uff11::]/", "https://1.2.3.999/",
            "https://1.2.3.4.5/", "https://a.1/", "https://a.0x/", "https://a.09/", "https://xn--/",
            "https://xn--abc-/", "https://xn--a/", "https://a\u0080.example/",
            "https://a\uFF0F.example/", "https://a\u200Db.example/", "https://\u0661.example/",
            "https://a^b.example/"
        }) {
            assertNull(url, Servers.originOf(Uri.parse(url)));
        }
        // The Web's parser would decode it first; no Server address is written so.
        assertNull(Servers.originOf(Uri.parse("https://a%41.example/")));
    }

    @Test
    public void opensTheChosenDaemonOnlyOnce() {
        String path = "/#daemon=00000000-0000-7000-8000-000000000002";
        Servers.add(context, Servers.APP_LINK_ORIGIN);
        Servers.select(context, Servers.APP_LINK_ORIGIN, path);
        assertEquals(path, Servers.startPath(context));
        assertNull(Servers.startPath(context));
        Servers.select(context, Servers.APP_LINK_ORIGIN, path + "&anything");
        assertNull(Servers.startPath(context));
    }

    @Test
    public void thePickerParsesLocallyOpenedDaemonNamesAndStatus() throws Exception {
        List<DaemonPicker.Choice> entries = DaemonPicker.parse(Servers.APP_LINK_ORIGIN, new JSONArray("""
            [{"id":"00000000-0000-7000-8000-000000000002","name":"Work Mac",
            "status":"offline","sleeping":true}]
            """));
        assertEquals(1, entries.size());
        assertEquals("Work Mac", entries.get(0).name);
        DaemonPicker.Choice host = entries.get(0);
        assertEquals("sleeping", host.status);
        assertTrue(host.item(host.origin, host.id).getBoolean("selected"));
        assertFalse(host.item("https://other.example", host.id).getBoolean("selected"));
        assertFalse(host.item(host.origin, host.id).has("id"));
        try (var input = context.getAssets().open("daemon-picker.html")) {
            assertTrue(input.read() != -1);
        }
    }

    @Test
    public void aBrowserOpenPaneLinkResolvesOnlyForRegisteredServers() {
        String paneId = "019c1234-5678-7abc-8def-0123456789ab";
        String origin = "https://stoa.team.example";
        Servers.add(context, origin);

        String target = "https://Stoa.Team.Example:443/open?paneId=" + paneId;
        Uri handoff = Uri.parse(Servers.APP_URL_SCHEME + "://open?link=" + Uri.encode(target));
        Intent intent = new Intent(Intent.ACTION_VIEW, handoff).addCategory(Intent.CATEGORY_BROWSABLE);
        assertTrue(context.getPackageManager().queryIntentActivities(intent, 0).stream()
            .anyMatch(activity -> activity.activityInfo.name.equals(MainActivity.class.getName())));

        Uri resolved = Servers.openPaneLink(context, handoff);
        assertEquals(Uri.parse(origin + "/open?paneId=" + paneId), resolved);

        // Unregistered Server must never be added or opened.
        Uri unregistered = Uri.parse(Servers.APP_URL_SCHEME + "://open?link=" + Uri.encode("https://other.example/open?paneId=" + paneId));
        assertNull(Servers.openPaneLink(context, unregistered));
        assertEquals(List.of(origin), Servers.list(context));

        // Malformed or non-canonical targets are rejected.
        for (String bad : new String[] {
            "http://stoa.team.example/open?paneId=" + paneId,
            "https://user@stoa.team.example/open?paneId=" + paneId,
            "https://stoa.team.example/other?paneId=" + paneId,
            "https://stoa.team.example/open?paneId=not-a-uuid",
            "https://stoa.team.example/open?paneId=" + paneId + "&extra=1",
            "https://stoa.team.example/open?paneId=" + paneId + "#frag",
            "https://stoa.team.example/open",
        }) {
            assertNull(bad, Servers.openPaneLink(context, Uri.parse(Servers.APP_URL_SCHEME + "://open?link=" + Uri.encode(bad))));
        }
        assertNull(Servers.openPaneLink(context, Uri.parse(Servers.APP_URL_SCHEME + "://open")));
        assertNull(Servers.openPaneLink(context, Uri.parse(Servers.APP_URL_SCHEME + "://open/extra?link=" + Uri.encode(target))));
        assertNull(Servers.openPaneLink(context, Uri.parse(Servers.APP_URL_SCHEME + "://open?link=" + Uri.encode(target) + "&x=1")));
    }

    @Test public void deviceLinksOnlyRequestBrowsableAppsOrComposition() {
        org.junit.Assert.assertEquals(Intent.ACTION_DIAL, StoaNativePlugin.appIntent("tel:123").getAction());
        org.junit.Assert.assertEquals(Intent.ACTION_SENDTO, StoaNativePlugin.appIntent("sms:123").getAction());
        org.junit.Assert.assertTrue(StoaNativePlugin.appIntent("slack://open").hasCategory(Intent.CATEGORY_BROWSABLE));
        for (String url : new String[]{"smb://server/share", "afp://server/share", "nfs://server/share", "cifs://server/share", "intent://open", "javascript:alert(1)", "content://files", "file:///tmp/test", "data:text/html,x"})
            org.junit.Assert.assertNull(StoaNativePlugin.appIntent(url));
    }
}
