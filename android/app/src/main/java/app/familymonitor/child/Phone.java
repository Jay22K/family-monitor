package app.familymonitor.child;

import android.Manifest;
import android.app.AppOpsManager;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.BatteryManager;
import android.os.PowerManager;
import android.os.Process;
import android.provider.Settings;

import org.json.JSONException;
import org.json.JSONObject;

/** Small questions about the phone: which permissions are on, battery level, app names. */
final class Phone {
    static boolean canReadNotifications(Context c) {
        return c.getSystemService(NotificationManager.class)
                .isNotificationListenerAccessGranted(new ComponentName(c, NotificationReader.class));
    }

    static boolean canReadUsage(Context c) {
        int mode = c.getSystemService(AppOpsManager.class)
                .unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), c.getPackageName());
        return mode == AppOpsManager.MODE_ALLOWED;
    }

    static boolean canReadChats(Context c) {
        String flat = Settings.Secure.getString(c.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (flat == null || flat.isEmpty()) return false;
        String me = c.getPackageName() + "/" + ChatReaderService.class.getName();
        for (String s : flat.split(":")) {
            if (s.equalsIgnoreCase(me)) return true;
        }
        return false;
    }

    /** The parent can use "Listen" only once the child has granted microphone access. */
    static boolean canListen(Context c) {
        return c.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean canShowNotices(Context c) {
        return c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                && c.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    static boolean isBatteryUnrestricted(Context c) {
        return c.getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(c.getPackageName());
    }

    /** True once the one-time ADB grant (appops PROJECT_MEDIA allow) is in place: capture needs no tap. */
    static boolean canSilentCapture(Context c) {
        try {
            return c.getSystemService(AppOpsManager.class)
                    .unsafeCheckOpNoThrow("android:project_media", Process.myUid(), c.getPackageName()) == AppOpsManager.MODE_ALLOWED;
        } catch (RuntimeException e) {
            return false;
        }
    }

    /** Needed to start the capture prompt from the background (on unlock or boot) in silent mode. */
    static boolean canDrawOverlay(Context c) {
        return Settings.canDrawOverlays(c);
    }

    static JSONObject status(Context c) throws JSONException {
        Intent b = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        JSONObject s = new JSONObject();
        if (b != null) {
            int scale = Math.max(1, b.getIntExtra(BatteryManager.EXTRA_SCALE, 100));
            s.put("battery", b.getIntExtra(BatteryManager.EXTRA_LEVEL, 0) * 100 / scale);
            s.put("charging", b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0);
        }
        return s.put("screenOn", c.getSystemService(PowerManager.class).isInteractive())
                .put("notificationAccess", canReadNotifications(c))
                .put("usageAccess", canReadUsage(c))
                .put("smsAccess", CallsAndSms.canReadSms(c))
                .put("callAccess", CallsAndSms.canReadCalls(c))
                .put("showNotices", canShowNotices(c))
                .put("batteryUnrestricted", isBatteryUnrestricted(c))
                .put("silentReady", canSilentCapture(c))
                .put("chatAccess", canReadChats(c))
                .put("micAccess", canListen(c))
                .put("locationAccess", Locator.canLocate(c));
    }

    static String appName(Context c, String pkg) {
        PackageManager pm = c.getPackageManager();
        try {
            return pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString();
        } catch (PackageManager.NameNotFoundException e) {
            return pkg;
        }
    }

    private Phone() {}
}
