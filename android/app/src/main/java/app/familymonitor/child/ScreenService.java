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

import java.io.ByteArrayOutputStream;
import java.io.IOException;

/**
 * Holds Android's screen-capture permission once the child has tapped Allow, and keeps it until the
 * parent turns viewing off, the child stops it, or the phone restarts. While it is held the parent
 * can watch live or take a screenshot at any time without asking again. A notice stays up throughout.
 */
public final class ScreenService extends Service {
    private static final String ACTION_STOP = "stop";
    private static final long FRAME_MS = 250;      // up to 4 pictures a second while viewing
    private static final long REPEAT_MS = 5000;    // resend a still screen, so the parent knows it is live
    private static final int LIVE_LONG_SIDE = 1200;

    private static volatile ScreenService current;

    private final Object lock = new Object();
    private volatile boolean streaming;            // the parent is viewing live
    private volatile String shotId;                // a screenshot the parent asked for
    private volatile boolean stopped;
    private Api api;
    private int shots;

    private HandlerThread thread;
    private Handler handler;
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private Image latest;
    private int width, height, density;
    private Bitmap full;
    private int fullWidth, fullHeight;

    static void start(Context c, int result, Intent data) {
        c.startForegroundService(new Intent(c, ScreenService.class).putExtra("result", result).putExtra("data", data));
    }

    /** True while the phone holds the permission, so the parent needs no new tap. */
    static boolean isReady() {
        ScreenService s = current;
        return s != null && !s.stopped && s.projection != null;
    }

    static void setStreaming(boolean on) {
        ScreenService s = current;
        if (s != null) {
            s.streaming = on;
            synchronized (s.lock) {
                s.lock.notifyAll();
            }
        }
    }

    static void takeShot(String shotId) {
        ScreenService s = current;
        if (s == null) return;
        s.shotId = shotId;
        synchronized (s.lock) {
            s.lock.notifyAll();
        }
    }

    /** The parent turned viewing off, or the phone was removed. Give up the permission. */
    static void turnOff() {
        ScreenService s = current;
        if (s != null) s.stopNow();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            tellServerStopped();
            if (projection == null) stopSelf();
            else stopNow();
            return START_NOT_STICKY;
        }
        startForeground(SyncService.SHARING_ID, notice(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        if (projection != null) return START_NOT_STICKY;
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
        SyncService.refreshNow(); // tell the dashboard at once that viewing is ready
        return START_NOT_STICKY;
    }

    private void stopNow() {
        stopped = true;
        synchronized (lock) {
            lock.notifyAll();
        }
    }

    private void tellServerStopped() {
        final Api a = api != null ? api : Store.get(this).api();
        new Thread("screen-off") {
            @Override
            public void run() {
                try {
                    a.screen("", "stopped");
                } catch (IOException ignored) {
                    // the server notices the phone is no longer ready from its status
                }
            }
        }.start();
    }

    private Notification notice() {
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, ScreenService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, SyncService.CHANNEL_SHARING)
                .setSmallIcon(R.drawable.ic_notice)
                .setColor(getColor(R.color.brand))
                .setContentTitle("Screen sharing is on")
                .setContentText(shots == 0 ? "Your parent can see your screen. Tap Stop to turn it off."
                        : "Screenshots saved: " + shots + ". Tap Stop to turn it off.")
                .setContentIntent(open)
                .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                .setOnlyAlertOnce(true).setOngoing(true).setShowWhen(false)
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
                stopNow(); // the child stopped it from Android's own chip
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
                    if (stopped || from != reader) {
                        Image drop = from.acquireLatestImage();
                        if (drop != null) drop.close();
                        return;
                    }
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
        long lastSent = 0;
        byte[] live = null;
        try {
            while (!stopped) {
                long began = System.currentTimeMillis();
                boolean fresh = copyLatest();
                try {
                    if (streaming) {
                        if (fresh || live == null) live = full != null ? jpeg(LIVE_LONG_SIDE, 60) : live;
                        if (live != null && (fresh || began - lastSent >= REPEAT_MS)) {
                            api.frame("", live);
                            lastSent = began;
                        }
                    }
                    String wanted = shotId;
                    if (wanted != null && full != null) {
                        api.shot(wanted, jpeg(Integer.MAX_VALUE, 92));
                        if (wanted.equals(shotId)) shotId = null;
                        shots++;
                        getSystemService(NotificationManager.class).notify(SyncService.SHARING_ID, notice());
                    }
                } catch (Api.HttpException e) {
                    if (e.status == 401) break;        // the phone was removed
                    if (e.status == 409) streaming = false; // the parent is not viewing right now; keep the permission
                    else waitFor(1000);
                } catch (IOException e) {
                    waitFor(1000); // weak signal; keep the permission and retry
                }
                if (streaming && (fresh || shotId != null)) {
                    waitFor(FRAME_MS - (System.currentTimeMillis() - began));
                } else {
                    synchronized (lock) {
                        if (!stopped && shotId == null && !(streaming && latest != null)) lock.wait(streaming ? 1000 : 600000);
                    }
                }
            }
        } catch (Exception e) {
            Log.e(SyncService.TAG, "Screen sharing ended", e);
        } finally {
            release();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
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
