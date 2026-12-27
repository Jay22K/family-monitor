package app.familymonitor.child;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;

/** Sends the screen while the child has allowed it, with a notice and a Stop button the whole time. */
public final class ScreenService extends Service {
    private static final String ACTION_STOP = "stop";
    private static final long FRAME_MS = 250;      // up to 4 pictures a second
    private static final long REPEAT_MS = 5000;    // resend a still screen, so the parent knows it is live
    private static final int LIVE_LONG_SIDE = 1200;

    private static volatile ScreenService current;

    private final Object lock = new Object();
    private volatile String id;
    private volatile String shotId;
    private volatile boolean stopped;
    private Api api;
    private int shots;

    private HandlerThread thread;
    private Handler handler;
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private Image latest;                          // newest picture, not yet copied
    private int width, height, density;
    private Bitmap full;                           // last copied picture, with row padding
    private int fullWidth, fullHeight;

    static void start(Context c, String id, int result, Intent data) {
        c.startForegroundService(new Intent(c, ScreenService.class).putExtra("id", id).putExtra("result", result).putExtra("data", data));
    }

    static boolean isSharing(String id) {
        ScreenService s = current;
        return s != null && !s.stopped && id.equals(s.id);
    }

    /** Stops sharing unless it belongs to the given request. */
    static void stopSharing(String exceptId) {
        ScreenService s = current;
        if (s != null && s.id != null && !s.id.equals(exceptId)) s.stopNow();
    }

    static void takeShot(String shotId) {
        ScreenService s = current;
        if (s == null) return;
        s.shotId = shotId;
        synchronized (s.lock) {
            s.lock.notifyAll();
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            if (id == null) stopSelf();
            else stopNow();
            return START_NOT_STICKY;
        }
        startForeground(SyncService.SHARING_ID, notice(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        if (id != null) return START_NOT_STICKY;
        id = intent.getStringExtra("id");
        api = Store.get(this).api();
        current = this;
        try {
            projection = getSystemService(MediaProjectionManager.class).getMediaProjection(
                    intent.getIntExtra("result", Activity.RESULT_CANCELED), intent.getParcelableExtra("data", Intent.class));
            capture();
        } catch (RuntimeException e) {
            Log.e(SyncService.TAG, "Could not start sharing", e);
            stopped = true;
        }
        new Thread("frames") {
            @Override
            public void run() {
                sendLoop();
            }
        }.start();
        return START_NOT_STICKY;
    }

    private void stopNow() {
        stopped = true;
        synchronized (lock) {
            lock.notifyAll();
        }
    }

    private Notification notice() {
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, ScreenService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, SyncService.CHANNEL_SHARING)
                .setSmallIcon(R.drawable.ic_notice)
                .setColor(getColor(R.color.brand))
                .setContentTitle("Your parent is seeing your screen")
                .setContentText(shots == 0 ? "Tap Stop to end sharing." : "Screenshots saved: " + shots + ". Tap Stop to end sharing.")
                .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                .setOnlyAlertOnce(true).setOngoing(true).setUsesChronometer(true)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .build();
    }

    // ---------- capture ----------

    private void capture() {
        thread = new HandlerThread("capture");
        thread.start();
        handler = new Handler(thread.getLooper());
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                stopNow(); // stopped from Android's own status bar chip, or by locking the phone
            }

            @Override
            public void onCapturedContentResize(int w, int h) {
                resize(w, h);
            }
        }, handler);
        final Display screen = getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        DisplayMetrics m = new DisplayMetrics();
        screen.getRealMetrics(m);
        width = m.widthPixels;
        height = m.heightPixels;
        density = m.densityDpi;
        reader = newReader();
        display = projection.createVirtualDisplay("Family Monitor", width, height, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(), null, handler);
    }

    private ImageReader newReader() {
        ImageReader r = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        r.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
            @Override
            public void onImageAvailable(ImageReader from) {
                synchronized (lock) {
                    if (stopped || from != reader) return;
                    Image i = from.acquireLatestImage();
                    if (i == null) return;
                    if (latest != null) latest.close();
                    latest = i;
                    lock.notifyAll();
                }
            }
        }, handler);
        return r;
    }

    /** The phone was turned. Match the new shape so that the picture is not squeezed. */
    private void resize(int w, int h) {
        synchronized (lock) {
            if (stopped || w <= 0 || h <= 0 || display == null || (w == width && h == height)) return;
            width = w;
            height = h;
            ImageReader old = reader;
            if (latest != null) latest.close();
            latest = null;
            reader = newReader();
            display.resize(w, h, density);
            display.setSurface(reader.getSurface());
            old.close();
        }
    }

    /** Copies the newest picture if there is one. */
    private boolean copyLatest() {
        synchronized (lock) {
            if (latest == null) return false;
            Image.Plane p = latest.getPlanes()[0];
            int stride = p.getRowStride() / p.getPixelStride();
            fullWidth = latest.getWidth();
            fullHeight = latest.getHeight();
            if (full == null || full.getWidth() != stride || full.getHeight() != fullHeight) {
                full = Bitmap.createBitmap(stride, fullHeight, Bitmap.Config.ARGB_8888);
            }
            full.copyPixelsFromBuffer(p.getBuffer());
            latest.close();
            latest = null;
            return true;
        }
    }

    private byte[] jpeg(int longSide, int quality) {
        float scale = Math.min(1f, longSide / (float) Math.max(fullWidth, fullHeight));
        int w = Math.max(1, Math.round(fullWidth * scale));
        int h = Math.max(1, Math.round(fullHeight * scale));
        Bitmap out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        new Canvas(out).drawBitmap(full, new Rect(0, 0, fullWidth, fullHeight), new Rect(0, 0, w, h), new Paint(Paint.FILTER_BITMAP_FLAG));
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        out.compress(Bitmap.CompressFormat.JPEG, quality, b);
        out.recycle();
        return b.toByteArray();
    }

    // ---------- sending ----------

    private void sendLoop() {
        try {
            if (!stopped) {
                JSONObject screen = api.screen(id, "accepted").getJSONObject("screen");
                if (!screen.getString("want").equals("active") || !screen.optString("id").equals(id)) stopped = true;
            }
            long lastSent = 0;
            byte[] live = null;
            while (!stopped) {
                long began = System.currentTimeMillis();
                boolean fresh = copyLatest();
                try {
                    if (fresh) live = jpeg(LIVE_LONG_SIDE, 60);
                    if (live != null && (fresh || began - lastSent >= REPEAT_MS)) {
                        api.frame(id, live);
                        lastSent = began;
                    }
                    String wanted = shotId;
                    if (wanted != null && full != null) {
                        api.shot(wanted, jpeg(Integer.MAX_VALUE, 92));
                        if (wanted.equals(shotId)) shotId = null;
                        shots++;
                        getSystemService(NotificationManager.class).notify(SyncService.SHARING_ID, notice());
                    }
                } catch (Api.HttpException e) {
                    if (e.status == 401 || e.status == 409) break; // the parent ended it, or the phone was removed
                    waitFor(1000);
                } catch (IOException e) {
                    waitFor(1000); // weak signal; the server ends the session if this lasts
                }
                waitFor(FRAME_MS - (System.currentTimeMillis() - began));
                synchronized (lock) {
                    if (!stopped && latest == null && shotId == null) lock.wait(1000);
                }
            }
        } catch (Exception e) {
            Log.e(SyncService.TAG, "Sharing ended", e);
        } finally {
            release();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf(); // before the network call, so a new request never meets a half-finished session
            try {
                api.screen(id, "ended");
            } catch (IOException ignored) {
                // the server ends the session by itself when pictures stop
            }
        }
    }

    private void waitFor(long ms) throws InterruptedException {
        long until = System.currentTimeMillis() + ms;
        synchronized (lock) {
            for (long left; !stopped && (left = until - System.currentTimeMillis()) > 0; ) lock.wait(left);
        }
    }

    private void release() {
        synchronized (lock) {
            stopped = true;
            if (current == this) current = null;
            if (display != null) display.release();
            if (latest != null) latest.close();
            latest = null;
            if (reader != null) reader.close();
        }
        if (projection != null) projection.stop();
        if (thread != null) thread.quitSafely();
    }

    @Override
    public void onDestroy() {
        stopNow();
    }
}
