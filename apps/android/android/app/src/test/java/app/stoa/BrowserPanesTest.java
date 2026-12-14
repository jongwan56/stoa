package app.stoa;

import android.net.Uri;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
public class BrowserPanesTest {
    @Test
    public void onlyWebUrlsEnterTheBrowser() {
        assertTrue(BrowserPanes.allowedWebUrl(Uri.parse("https://example.com/")));
        for (String url : new String[]{
            "file:///tmp/page.html", "javascript:alert(1)", "intent://example.com",
            "https://user:password@example.com", "http://localhost:5173",
            "http://127.1:5173", "http://2130706433:5173", "http://0x7f000001:5173",
            "http://[::ffff:7f00:1]:5173", "https://stoa-html.invalid/preview",
        }) {
            assertFalse(url, BrowserPanes.allowedWebUrl(Uri.parse(url)));
        }
    }
}
