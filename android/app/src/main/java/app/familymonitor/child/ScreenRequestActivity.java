package app.familymonitor.child;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.Toast;

import java.io.IOException;

/** Asks the child. Nothing is shared unless they accept here and again in Android's own dialog. */
public final class ScreenRequestActivity extends Activity {
    private static final String EXTRA_ID = "id";
    private static final int CONSENT = 1;
    private String id;

    static Intent intent(Context c, String id) {
        return new Intent(c, ScreenRequestActivity.class).putExtra(EXTRA_ID, id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        id = getIntent().getStringExtra(EXTRA_ID);
        if (expired()) return;
        LinearLayout box = Ui.column(this);
        box.addView(Ui.text(this, "Your parent asks to see your screen", 20, true));
        box.addView(Ui.text(this, "If you say yes, they see everything on your screen until sharing stops, and they can save screenshots. You can stop at any time from the notification.", 16, false));
        box.addView(Ui.button(this, "Share my screen", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (expired()) return;
                MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
                startActivityForResult(m.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay()), CONSENT);
            }
        }));
        box.addView(Ui.button(this, "Not now", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                decline();
            }
        }));
        setContentView(box);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        id = intent.getStringExtra(EXTRA_ID);
        expired();
    }

    private boolean expired() {
        if (id != null && id.equals(SyncService.pendingRequest)) return false;
        Toast.makeText(this, "This request has ended.", Toast.LENGTH_SHORT).show();
        finish();
        return true;
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request != CONSENT) return;
        if (result != RESULT_OK || data == null) {
            decline();
            return;
        }
        if (expired()) return;
        ScreenService.start(this, id, result, data);
        finish();
    }

    private void decline() {
        final Api api = Store.get(this).api();
        final String declined = id;
        getSystemService(NotificationManager.class).cancel(SyncService.REQUEST_ID);
        new Thread("decline") {
            @Override
            public void run() {
                try {
                    api.screen(declined, "declined");
                } catch (IOException ignored) {
                    // the request times out by itself
                }
            }
        }.start();
        finish();
    }
}
