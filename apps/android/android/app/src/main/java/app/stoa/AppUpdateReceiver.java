package app.stoa;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * The system's answer to an update committed from the About settings page, and the broadcast Android sends the new
 * version once it has replaced this app.
 */
public final class AppUpdateReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (AppUpdate.STATUS_ACTION.equals(action)) {
            AppUpdate.delivered(context, intent);
        } else if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            AppUpdate.replaced(context);
        }
    }
}
