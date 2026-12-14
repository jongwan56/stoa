package app.stoa;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import androidx.annotation.RequiresApi;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

final class ImageDownloads {
    private ImageDownloads() {}

    static void save(Context context, String name, String type, byte[] bytes) throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            savePublic(context.getContentResolver(), name, type, bytes);
            return;
        }

        File downloads = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (downloads == null) throw new IOException("Downloads folder unavailable");
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String extension = dot > 0 ? name.substring(dot) : "";
        File file = new File(downloads, name);
        for (int suffix = 1; !file.createNewFile(); suffix++) {
            file = new File(downloads, base + " (" + suffix + ")" + extension);
        }
        try (OutputStream output = new FileOutputStream(file)) {
            output.write(bytes);
        } catch (IOException | RuntimeException error) {
            file.delete();
            throw error;
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private static void savePublic(ContentResolver resolver, String name, String type, byte[] bytes)
            throws IOException {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        values.put(MediaStore.Downloads.MIME_TYPE, type);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (item == null) throw new IOException("Could not create the download");

        try {
            try (OutputStream output = resolver.openOutputStream(item)) {
                if (output == null) throw new IOException("Could not open the download");
                output.write(bytes);
            }
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(item, values, null, null) != 1) {
                throw new IOException("Could not publish the download");
            }
        } catch (IOException | RuntimeException error) {
            resolver.delete(item, null, null);
            throw error;
        }
    }
}
