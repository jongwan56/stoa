package app.stoa;

import static org.junit.Assert.*;

import android.content.pm.PackageInstaller;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class AppUpdateTest {
    private static final String SHA = "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f";
    private static final String ORIGIN = "https://stoa.example";

    private static JSONObject releases(String version, String url, String sha256, long size)
            throws Exception {
        return new JSONObject("{\"checkedAt\":1,\"downloads\":["
            + "{\"product\":\"daemon\",\"platform\":\"macos-arm64\",\"version\":\"9.0.0\","
            + "\"name\":\"stoa-daemon.tar.gz\",\"size\":1,\"sha256\":\"" + SHA + "\","
            + "\"url\":\"https://stoa.example/downloads/daemon/macos-arm64\"},"
            + "{\"product\":\"android\",\"platform\":\"android\",\"version\":\"" + version + "\","
            + "\"name\":\"stoa-android-" + version + ".apk\",\"size\":" + size + ","
            + "\"sha256\":\"" + sha256 + "\",\"url\":\"" + url + "\"}]}");
    }

    @Test public void findsOnlyANewerWellFormedAndroidRelease() throws Exception {
        String url = "https://stoa.example/downloads/android/android";
        AppUpdate.Release found = AppUpdate.newer(ORIGIN, "0.2.24", releases("0.2.25", url, SHA, 42));
        assertNotNull(found);
        assertEquals(ORIGIN, found.origin);
        assertEquals("0.2.25", found.version);
        assertEquals(url, found.url);
        assertEquals(SHA, found.sha256);
        assertEquals(42, found.size);
        // The same, an older or an unreadable version is no update; neither is a release this
        // app could not check or fetch over HTTPS.
        assertNull(AppUpdate.newer(ORIGIN, "0.2.25", releases("0.2.25", url, SHA, 42)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.26", releases("0.2.25", url, SHA, 42)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24", releases("latest", url, SHA, 42)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24", releases("0.2.25", url, SHA.toUpperCase(), 42)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24", releases("0.2.25", url, "abc", 42)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24", releases("0.2.25", url, SHA, 0)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24",
            releases("0.2.25", "http://stoa.example/downloads/android/android", SHA, 42)));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24", new JSONObject("{\"downloads\":[]}")));
        assertNull(AppUpdate.newer(ORIGIN, "0.2.24", new JSONObject("{}")));
    }

    @Test public void comparesVersionsBySemVerPrecedence() {
        assertEquals(Integer.valueOf(-1), AppUpdate.compareVersions("0.2.9", "0.2.10"));
        assertEquals(Integer.valueOf(1), AppUpdate.compareVersions("1.0.0", "0.99.99"));
        assertEquals(Integer.valueOf(0), AppUpdate.compareVersions("0.2.24", "0.2.24+build.7"));
        assertEquals(Integer.valueOf(-1), AppUpdate.compareVersions("0.3.0-rc.1", "0.3.0"));
        assertEquals(Integer.valueOf(-1), AppUpdate.compareVersions("0.3.0-rc.2", "0.3.0-rc.10"));
        assertEquals(Integer.valueOf(-1), AppUpdate.compareVersions("0.3.0-1", "0.3.0-alpha"));
        assertEquals(Integer.valueOf(-1), AppUpdate.compareVersions("0.3.0-alpha", "0.3.0-alpha.1"));
        assertNull(AppUpdate.compareVersions("0.2", "0.2.0"));
        assertNull(AppUpdate.compareVersions("0.2.01", "0.2.1"));
        assertNull(AppUpdate.compareVersions(null, "0.2.1"));
    }

    @Test public void copiesTheFileReportingProgressAndItsSha256() throws Exception {
        byte[] bytes = new byte[1000];
        for (int index = 0; index < bytes.length; index++) bytes[index] = (byte) index;
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        List<long[]> reports = new ArrayList<>();
        String sha256 = AppUpdate.copy(new ByteArrayInputStream(bytes), output, bytes.length,
            (downloaded, total) -> reports.add(new long[] {downloaded, total}));
        assertArrayEquals(bytes, output.toByteArray());
        assertEquals(
            java.util.HexFormat.of().formatHex(
                java.security.MessageDigest.getInstance("SHA-256").digest(bytes)),
            sha256);
        assertFalse(reports.isEmpty());
        assertTrue(reports.size() <= 102);
        assertArrayEquals(new long[] {1000, 1000}, reports.get(reports.size() - 1));

        String empty = AppUpdate.copy(
            new ByteArrayInputStream("".getBytes(StandardCharsets.UTF_8)), new ByteArrayOutputStream(),
            -1, (downloaded, total) -> {});
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", empty);
    }

    @Test public void namesEachInstallerResultThatEndsTheUpdate() {
        assertEquals("aborted", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_ABORTED, false));
        assertEquals("blocked", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_BLOCKED, false));
        assertEquals("signature", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_CONFLICT, false));
        assertEquals("storage", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_STORAGE, false));
        assertEquals("install", AppUpdate.failure(PackageInstaller.STATUS_FAILURE, false));
        assertEquals("install", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_INVALID, false));
        assertEquals("install", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_INCOMPATIBLE, false));
        assertEquals("install", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_TIMEOUT, false));
        // Developer verification stops an install as aborted, with its reason beside it.
        assertEquals("verification", AppUpdate.failure(PackageInstaller.STATUS_FAILURE_ABORTED, true));
    }
}
