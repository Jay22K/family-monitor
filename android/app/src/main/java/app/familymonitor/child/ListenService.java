package app.familymonitor.child;

import android.Manifest;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.IBinder;
import android.util.Log;

import java.io.IOException;
import java.util.Arrays;

/**
 * Streams the microphone to the family's server while the parent has "Listen" on, so a child who
 * cannot make a call can still be heard. This is deliberately NOT silent: a standing, high-priority
 * notice stays on the phone the whole time (and Android shows its own microphone indicator), and the
 * child can stop it from that notice. Nothing is recorded to disk; audio is streamed and then dropped.
 */
public final class ListenService extends Service {
    private static final String ACTION_STOP = "stop";
    private static final int RATE = 16000;             // 16 kHz mono PCM16 — plenty for a voice
    private static final int CHUNK = 3200;             // ~100 ms per upload

    private static volatile ListenService current;
    private volatile boolean stopped;
    private Api api;

    static void start(Context c) {
        c.startForegroundService(new Intent(c, ListenService.class));
    }

    static boolean isListening() {
        ListenService s = current;
        return s != null && !s.stopped;
    }

    static void turnOff() {
        ListenService s = current;
        if (s != null) s.stopNow();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            tellServerStopped();   // the child stopped it from the notice
            stopNow();
            return START_NOT_STICKY;
        }
        startForeground(SyncService.LISTEN_ID, notice(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        if (current != null) return START_NOT_STICKY;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        current = this;
        api = Store.get(this).api();
        new Thread("listen") {
            @Override
            public void run() {
                captureLoop();
            }
        }.start();
        return START_NOT_STICKY;
    }

    private void stopNow() {
        stopped = true;
    }

    private Notification notice() {
        PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, ListenService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, SyncService.CHANNEL_LISTEN)
                .setSmallIcon(R.drawable.ic_notice)
                .setColor(getColor(R.color.brand))
                .setContentTitle("Your parent is listening")
                .setContentText("Your microphone is on so your parent can hear you. Tap Stop to turn it off.")
                .setContentIntent(open)
                .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                .setOnlyAlertOnce(true).setOngoing(true).setShowWhen(false)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .build();
    }

    private void tellServerStopped() {
        final Api a = api != null ? api : Store.get(this).api();
        new Thread("listen-off") {
            @Override
            public void run() {
                try {
                    a.listenStopped();
                } catch (IOException ignored) {
                    // the parent can turn it off from the dashboard; no harm if this does not reach the server
                }
            }
        }.start();
    }

    private void captureLoop() {
        AudioRecord rec = null;
        try {
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) min = RATE * 2;
            rec = new AudioRecord(MediaRecorder.AudioSource.MIC, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) { stopped = true; return; }
            rec.startRecording();
            byte[] buf = new byte[CHUNK];
            long backoff = 500;
            while (!stopped) {
                int n = rec.read(buf, 0, buf.length);
                if (n <= 0) continue;
                try {
                    api.audio(n == buf.length ? buf : Arrays.copyOf(buf, n));
                    backoff = 500;
                } catch (Api.HttpException e) {
                    if (e.status == 401 || e.status == 409) break; // removed, or the parent turned listening off
                    sleep(backoff); backoff = Math.min(backoff * 2, 5000);
                } catch (IOException e) {
                    sleep(backoff); backoff = Math.min(backoff * 2, 5000); // weak signal; retry
                }
            }
        } catch (SecurityException | IllegalStateException | IllegalArgumentException e) {
            Log.e(SyncService.TAG, "Listen could not start", e);
        } finally {
            if (rec != null) try { rec.stop(); } catch (IllegalStateException ignored) { }
            if (rec != null) rec.release();
            if (current == this) current = null;
            stopped = true;
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
        }
    }

    private void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }

    @Override
    public void onDestroy() {
        stopNow();
    }
}
