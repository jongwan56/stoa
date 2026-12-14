package app.stoa;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;
import android.app.DownloadManager;
import android.content.Context;
import android.net.Uri;
import com.getcapacitor.JSObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DownloadStatusTest {
    @Test public void acceptsOnlyItsOwnServersHostFilesAndReleaseFiles() {
        String server = "https://stoa.example.com";
        String host = "/api/daemons/01a195a9-aa73-7e90-9045-22f817ed5289/downloads/01a1f7d9-364a-74b3-8269-dda8b1c2d3e4";
        assertTrue(StoaNativePlugin.isDownloadRoute(Uri.parse(server + host), server));
        assertTrue(StoaNativePlugin.isDownloadRoute(Uri.parse(server + "/downloads/android/android"), server));
        assertTrue(StoaNativePlugin.isDownloadRoute(Uri.parse(server + "/downloads/desktop/windows-x64/update"), server));
        assertFalse(StoaNativePlugin.isDownloadRoute(Uri.parse("https://elsewhere.example/downloads/android/android"), server));
        assertFalse(StoaNativePlugin.isDownloadRoute(Uri.parse("http://stoa.example.com/downloads/android/android"), server));
        assertFalse(StoaNativePlugin.isDownloadRoute(Uri.parse(server + "/downloads/android/android?x=1"), server));
        assertFalse(StoaNativePlugin.isDownloadRoute(Uri.parse(server + "/api/releases"), server));
        assertFalse(StoaNativePlugin.isDownloadRoute(Uri.parse(server + "/downloads/../api/session"), server));
    }

    @Test public void readsTheSystemQueueAndRecognizesRemovedRequests() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        DownloadManager manager = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        long id = manager.enqueue(new DownloadManager.Request(Uri.parse("https://stoa.example.com/test")));
        JSObject saved = new JSObject();
        saved.put("fileName", "test.apk");
        saved.put("createdAt", 1234L);
        saved.put("key", "stable-file-key");
        JSObject snapshot = StoaNativePlugin.downloadSnapshot(context, Long.toString(id), saved);
        assertEquals(Long.toString(id), snapshot.getString("id"));
        assertEquals("stable-file-key", snapshot.getString("key"));
        assertEquals("test.apk", snapshot.getString("fileName"));
        shadowOf(shadowOf(manager).getRequest(id)).setStatus(DownloadManager.STATUS_PENDING);
        context.getSharedPreferences("downloads", Context.MODE_PRIVATE).edit().putString(Long.toString(id), saved.toString()).commit();
        assertEquals(Long.toString(id), StoaNativePlugin.findActiveDownload(context, "stable-file-key").getString("id"));
        assertNull(StoaNativePlugin.findActiveDownload(context, "different-file"));
        shadowOf(shadowOf(manager).getRequest(id)).setStatus(DownloadManager.STATUS_FAILED);
        assertNull(StoaNativePlugin.findActiveDownload(context, "stable-file-key"));
        manager.remove(id);
        assertEquals(0, (int) StoaNativePlugin.downloadSnapshot(context, Long.toString(id), saved).getInteger("status"));
    }
}
