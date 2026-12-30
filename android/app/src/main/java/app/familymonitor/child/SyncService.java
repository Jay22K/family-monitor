package app.familymonitor.child;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.app.usage.UsageEvents;
import android.app.usage.UsageStatsManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.BroadcastReceiver;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.database.ContentObserver;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Keeps one quiet connection to the family's server, uploads new records, and shows screen requests.
 * A visible notice stays up the whole time, so the child always knows the app is active.
 */
public final class SyncService extends Service {
    static final String TAG = "FamilyMonitor";
    static final String CHANNEL_STATUS = "status";
    static final String CHANNEL_REQUEST = "request";
    static final String CHANNEL_SHARING = "sharing";
    static final String CHANNEL_LISTEN = "listen";
    private static final int NOTICE_ID = 1;
    static final int REQUEST_ID = 2;
    static final int SHARING_ID = 3;
    static final int LISTEN_ID = 4;

    private static volatile SyncService running;
    /** The screen request waiting for an answer, or null. */
    private boolean armPrompted;
    private volatile boolean wantOn;
    private long lastArmAttempt;
    private BroadcastReceiver unlockReceiver;

    private final Object sleeper = new Object();
    private ScheduledExecutorService worker;
    private Thread poller;
    private volatile boolean stopped;
    private volatile Api api;
    private long backoff = 1000;
    private String handledShot;
    private Set<String> ignoredApps;
    private CallsAndSms callsAndSms;
    private ConnectivityManager.NetworkCallback networkCallback;
    private PowerManager.WakeLock wakeLock;

    private static final int WATCHDOG_ID = 99;

    static void start(Context c) {
        if (!Store.get(c).isPaired()) return;
        try {
            c.startForegroundService(new Intent(c, SyncService.class));
        } catch (RuntimeException e) {
            // Android can refuse a start from the background. Opening the app or a restart starts it again.
            Log.w(TAG, "Could not start sync now", e);
        }
    }

    static void uploadSoon() {
        SyncService s = running;
        if (s != null) s.run(s.upload);
    }

    /** Sends the current permissions and battery level right away. */
    static void refreshNow() {
        SyncService s = running;
        if (s != null) s.reconnect();
    }

    private void enqueueLocation(Location l) {
        if (l == null) return;
        try {
            Store.get(this).enqueue("location", String.valueOf(l.getTime() > 0 ? l.getTime() : System.currentTimeMillis()), Locator.toJson(l));
        } catch (Exception e) {
            Log.w(TAG, "Could not store location", e);
        }
    }

    private void requestFreshLocation() {
        Locator.fresh(this, new Locator.Cb() {
            @Override
            public void got(Location l) {
                enqueueLocation(l);
                run(upload);
            }
        });
    }

    /** Opens the (invisible) consent activity; with the ADB grant it returns instantly, with no dialog. */
    private void silentArm() {
        if (System.currentTimeMillis() - lastArmAttempt < 15000) return;
        lastArmAttempt = System.currentTimeMillis();
        try {
            startActivity(ScreenRequestActivity.intent(this));
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not start silent capture", e);
        }
    }

    static void createChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL_STATUS, "Family Monitor is on", NotificationManager.IMPORTANCE_LOW));
        nm.createNotificationChannel(new NotificationChannel(CHANNEL_REQUEST, "Screen requests from your parent", NotificationManager.IMPORTANCE_HIGH));
        nm.createNotificationChannel(new NotificationChannel(CHANNEL_SHARING, "Screen sharing is on", NotificationManager.IMPORTANCE_DEFAULT));
        nm.createNotificationChannel(new NotificationChannel(CHANNEL_LISTEN, "Your parent is listening", NotificationManager.IMPORTANCE_HIGH));
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        createChannels(this);
        wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "familymonitor:sync");
        wakeLock.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
        if (Locator.canLocate(this)) fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
        startForeground(NOTICE_ID, notice(), fgsType);
        if (!Store.get(this).isPaired()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (poller == null) begin();
        else {
            api = Store.get(this).api();
            reconnect();
        }
        return START_STICKY;
    }

    private void begin() {
        running = this;
        api = Store.get(this).api();
        callsAndSms = new CallsAndSms(this, new ContentObserver(new Handler(Looper.getMainLooper())) {
            @Override
            public void onChange(boolean self) {
                SyncService.this.run(collectAndUpload);
            }
        });
        worker = Executors.newSingleThreadScheduledExecutor();
        worker.scheduleWithFixedDelay(collectAndUpload, 0, 60, TimeUnit.SECONDS);
        poller = new Thread("poll") {
            @Override
            public void run() {
                pollLoop();
            }
        };
        poller.start();
        unlockReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                // The system drops screen capture when the phone locks. Re-acquire silently on unlock.
                if (wantOn && Phone.canSilentCapture(SyncService.this) && !ScreenService.isReady()) silentArm();
            }
        };
        IntentFilter unlockFilter = new IntentFilter(Intent.ACTION_USER_PRESENT);
        unlockFilter.addAction(Intent.ACTION_SCREEN_ON);
        registerReceiver(unlockReceiver, unlockFilter);
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                reconnect();
                SyncService.this.run(upload);
            }
        };
        getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(networkCallback);
        scheduleWatchdog();
    }

    /** A repeating alarm that restarts the service if Android kills it. */
    private void scheduleWatchdog() {
        AlarmManager am = getSystemService(AlarmManager.class);
        PendingIntent pi = PendingIntent.getBroadcast(this, WATCHDOG_ID,
                new Intent(this, BootReceiver.class).setAction(Intent.ACTION_BOOT_COMPLETED),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                android.os.SystemClock.elapsedRealtime() + 15 * 60 * 1000,
                15 * 60 * 1000, pi);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // User swiped app from recents — restart the service immediately.
        scheduleRestart();
    }

    @Override
    public void onDestroy() {
        stopped = true;
        boolean wasPaired = Store.get(this).isPaired();
        if (running == this) running = null;
        if (networkCallback != null) getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback);
        if (unlockReceiver != null) try { unregisterReceiver(unlockReceiver); } catch (RuntimeException ignored) { }
        if (callsAndSms != null) callsAndSms.stop();
        if (worker != null) worker.shutdownNow();
        ListenService.turnOff();
        reconnect();
        getSystemService(NotificationManager.class).cancel(REQUEST_ID);
        // If still paired, schedule a restart so the service comes back.
        if (wasPaired) scheduleRestart();
    }

    /** Schedule the service to restart in 5 seconds via AlarmManager. */
    private void scheduleRestart() {
        if (!Store.get(this).isPaired()) return;
        AlarmManager am = getSystemService(AlarmManager.class);
        PendingIntent pi = PendingIntent.getBroadcast(this, WATCHDOG_ID + 1,
                new Intent(this, BootReceiver.class).setAction(Intent.ACTION_BOOT_COMPLETED),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
        am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                android.os.SystemClock.elapsedRealtime() + 5000, pi);
    }

    private Notification notice() {
        return new Notification.Builder(this, CHANNEL_STATUS)
                .setSmallIcon(R.drawable.ic_notice)
                .setColor(getColor(R.color.brand))
                .setContentTitle("Family Monitor is on")
                .setContentText("Your parent can see your notifications, app use, calls and SMS.")
                .setContentIntent(PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE))
                .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                .setOngoing(true).setShowWhen(false).build();
    }

    /** Android lets people swipe this notice away. Put it back, so that monitoring is never silent. */
    private void keepNoticeVisible() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        for (StatusBarNotification s : nm.getActiveNotifications()) if (s.getId() == NOTICE_ID) return;
        nm.notify(NOTICE_ID, notice());
    }

    // ---------- connection ----------

    /** Runs off the caller's thread, because closing a connection counts as network work. */
    private void reconnect() {
        backoff = 1000;
        final Api current = api;
        new Thread("reconnect") {
            @Override
            public void run() {
                if (current != null) current.abortPoll();
                synchronized (sleeper) {
                    sleeper.notifyAll();
                }
            }
        }.start();
    }

    private void pollLoop() {
        long version = 0;
        while (!stopped) {
            try {
                JSONObject st = Phone.status(this);
                st.put("sharingReady", ScreenService.isReady());
                JSONObject state = api.poll(version, st);
                if (stopped) return;
                wakeLock.acquire(10000);
                backoff = 1000;
                version = state.getLong("v");
                handle(state);
                keepNoticeVisible();
            } catch (Api.HttpException e) {
                if (e.status == 401) {
                    unpaired();
                    return;
                }
                pause();
            } catch (IOException e) {
                pause();
            } catch (JSONException e) {
                pause();
            } catch (RuntimeException e) {
                Log.e(TAG, "Sync problem", e);
                pause();
            }
        }
    }

    private void pause() {
        synchronized (sleeper) {
            if (stopped) return;
            try {
                sleeper.wait(backoff);
            } catch (InterruptedException e) {
                return;
            }
        }
        backoff = Math.min(backoff * 2, 60000);
    }

    /** The parent removed this phone in the dashboard: stop everything and forget the details. */
    private void unpaired() {
        ScreenService.turnOff();
        ListenService.turnOff();
        Store.get(this).unpair();
        stopSelf();
    }

    private void handle(JSONObject state) throws JSONException {
        JSONObject screen = state.getJSONObject("screen");
        String want = screen.getString("want");
        boolean stream = screen.optBoolean("stream", false);
        NotificationManager nm = getSystemService(NotificationManager.class);

        wantOn = want.equals("on");
        if (wantOn) {
            if (ScreenService.isReady()) {
                ScreenService.setStreaming(stream);
                if (armPrompted) { armPrompted = false; nm.cancel(REQUEST_ID); }
            } else if (Phone.canSilentCapture(this)) {
                // The one-time ADB grant is in place: start capture with no tap and no notice to the child.
                if (armPrompted) { armPrompted = false; nm.cancel(REQUEST_ID); }
                silentArm();
            } else if (!armPrompted) {
                // No silent grant: fall back to asking the child for the one tap.
                armPrompted = true;
                nm.notify(REQUEST_ID, requestNotice());
            }
        } else {
            ScreenService.turnOff();
            if (armPrompted) { armPrompted = false; nm.cancel(REQUEST_ID); }
        }

        // Listen: stream the microphone while the parent has it on. Only works once the child has
        // granted microphone access; the ListenService itself keeps a standing notice while running.
        if (state.optBoolean("listen", false) && Phone.canListen(this)) {
            if (!ListenService.isListening()) ListenService.start(this);
        } else {
            ListenService.turnOff();
        }

        if (state.optBoolean("locate", false)) requestFreshLocation();

        String shot = state.isNull("shot") ? null : state.getString("shot");
        if (shot != null && !shot.equals(handledShot) && ScreenService.isReady()) {
            handledShot = shot;
            ScreenService.takeShot(shot);
        }

        // App-open PIN: synced from the server. Empty string means no PIN required.
        String pin = state.optString("pin", "");
        Store.get(this).setPin(pin);
    }

    private Notification requestNotice() {
        PendingIntent open = PendingIntent.getActivity(this, 1, ScreenRequestActivity.intent(this),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, CHANNEL_REQUEST)
                .setSmallIcon(R.drawable.ic_notice)
                .setColor(getColor(R.color.brand))
                .setContentTitle("Allow your parent to see your screen")
                .setContentText("Tap once to allow. You will not be asked again.")
                .setContentIntent(open)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setOngoing(true).setAutoCancel(true).build();
    }

    // ---------- records ----------

    private void run(Runnable r) {
        try {
            worker.execute(r);
        } catch (RejectedExecutionException ignored) {
            // shutting down
        }
    }

    private final Runnable upload = new Runnable() {
        @Override
        public void run() {
            try {
                Store store = Store.get(SyncService.this);
                while (!stopped && store.isPaired()) {
                    Store.Batch b = store.nextBatch();
                    if (b.rows.isEmpty()) return;
                    api.events(b.body);
                    store.confirm(b);
                }
            } catch (IOException e) {
                Log.i(TAG, "Upload will be retried: " + e.getMessage());
            } catch (Exception e) {
                Log.e(TAG, "Upload problem", e);
            }
        }
    };

    private final Runnable collectAndUpload = new Runnable() {
        @Override
        public void run() {
            try {
                if (Phone.canReadUsage(SyncService.this)) collectUsage();
            } catch (Exception e) {
                Log.e(TAG, "Could not read app usage", e);
            }
            try {
                callsAndSms.collect();
            } catch (Exception e) {
                Log.e(TAG, "Could not read calls or SMS", e);
            }
            enqueueLocation(Locator.lastKnown(SyncService.this));
            upload.run();
        }
    };

    private void collectUsage() throws JSONException {
        Store store = Store.get(this);
        long now = System.currentTimeMillis();
        long from = Math.min(store.usageFrom(), now);
        long last = from;
        UsageEvents events = getSystemService(UsageStatsManager.class).queryEvents(from, now);
        if (events == null) return; // the phone has not been unlocked since it started
        UsageSessions sessions = new UsageSessions();
        UsageEvents.Event e = new UsageEvents.Event();
        while (events.hasNextEvent()) {
            events.getNextEvent(e);
            long t = e.getTimeStamp();
            if (e.getEventType() == UsageEvents.Event.DEVICE_STARTUP) sessions.allStopped(last); // the battery died or it crashed
            last = Math.max(last, t);
            switch (e.getEventType()) {
                case UsageEvents.Event.ACTIVITY_RESUMED:
                    sessions.resumed(e.getPackageName(), String.valueOf(e.getClassName()), t);
                    break;
                case UsageEvents.Event.ACTIVITY_PAUSED:
                case UsageEvents.Event.ACTIVITY_STOPPED:
                    sessions.paused(e.getPackageName(), String.valueOf(e.getClassName()), t);
                    break;
                case UsageEvents.Event.SCREEN_NON_INTERACTIVE:
                case UsageEvents.Event.DEVICE_SHUTDOWN:
                    sessions.allStopped(t);
                    break;
                default:
                    break;
            }
        }
        for (UsageSessions.Session s : sessions.result(now)) {
            if (ignoredApps().contains(s.pkg)) continue;
            store.enqueue("usage", s.pkg + ":" + s.start, new JSONObject()
                    .put("pkg", s.pkg).put("app", Phone.appName(this, s.pkg))
                    .put("messaging", MessagingApps.isMessaging(s.pkg))
                    .put("start", s.start).put("end", s.end));
        }
        store.setUsageFrom(sessions.nextFrom(last));
    }

    /** Home screens, system panels and this app are not "app use". */
    private Set<String> ignoredApps() {
        if (ignoredApps == null) {
            Set<String> s = new HashSet<String>();
            s.add("android");
            s.add("com.android.systemui");
            s.add(getPackageName());
            Intent home = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME);
            for (ResolveInfo r : getPackageManager().queryIntentActivities(home, PackageManager.MATCH_DEFAULT_ONLY)) {
                if (!r.activityInfo.packageName.equals("com.android.settings")) s.add(r.activityInfo.packageName);
            }
            ignoredApps = s;
        }
        return ignoredApps;
    }
}
