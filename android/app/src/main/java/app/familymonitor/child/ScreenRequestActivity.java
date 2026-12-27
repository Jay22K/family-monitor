package app.familymonitor.child;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;

import java.io.IOException;

/**
 * Opens Android's own "Allow screen capture" dialog. One tap by the child allows it, and the app then
 * keeps the permission (see ScreenService) until the parent turns it off or the phone restarts.
 */
public final class ScreenRequestActivity extends Activity {
    private static final int CONSENT = 1;

    static Intent intent(Context c) {
        return new Intent(c, ScreenRequestActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (ScreenService.isReady()) {
            finish();
            return;
        }
        try {
            MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
            startActivityForResult(m.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay()), CONSENT);
        } catch (RuntimeException e) {
            finish();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request != CONSENT) return;
        getSystemService(NotificationManager.class).cancel(SyncService.REQUEST_ID);
        if (result == RESULT_OK && data != null) {
            ScreenService.start(this, result, data);
        } else {
            declined();
        }
        finish();
    }

    private void declined() {
        final Api api = Store.get(this).api();
        new Thread("decline") {
            @Override
            public void run() {
                try {
                    api.screen("", "declined");
                } catch (IOException ignored) {
                    // the dashboard still shows it is waiting; the parent can cancel
                }
            }
        }.start();
    }
}
