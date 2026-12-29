package app.familymonitor.child;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.function.Consumer;

/** Reads the phone's location so a parent can find it if it is lost. Uses only the built-in LocationManager. */
final class Locator {
    interface Cb {
        void got(Location l);
    }

    static boolean canLocate(Context c) {
        return c.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || c.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    /** Needed to locate the phone while the screen is off; before Android 10 it is implied. */
    static boolean canLocateBackground(Context c) {
        return Build.VERSION.SDK_INT < 29
                || c.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    /** The most recent fix any provider already has, without turning on the GPS. */
    static Location lastKnown(Context c) {
        if (!canLocate(c)) return null;
        LocationManager lm = c.getSystemService(LocationManager.class);
        if (lm == null) return null;
        Location best = null;
        try {
            for (String p : lm.getProviders(true)) {
                Location l = lm.getLastKnownLocation(p);
                if (l != null && (best == null || l.getTime() > best.getTime())) best = l;
            }
        } catch (SecurityException e) {
            return null;
        }
        return best;
    }

    /** Asks for one fresh fix (turns on GPS briefly), then falls back to the last known one. */
    static void fresh(final Context c, final Cb cb) {
        if (!canLocate(c)) {
            cb.got(null);
            return;
        }
        final LocationManager lm = c.getSystemService(LocationManager.class);
        try {
            String provider = lm.isProviderEnabled(LocationManager.GPS_PROVIDER) ? LocationManager.GPS_PROVIDER
                    : lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER) ? LocationManager.NETWORK_PROVIDER : null;
            if (provider == null) {
                cb.got(lastKnown(c));
                return;
            }
            lm.getCurrentLocation(provider, null, c.getMainExecutor(), new Consumer<Location>() {
                @Override
                public void accept(Location l) {
                    cb.got(l != null ? l : lastKnown(c));
                }
            });
        } catch (SecurityException e) {
            cb.got(null);
        }
    }

    static JSONObject toJson(Location l) throws JSONException {
        JSONObject j = new JSONObject()
                .put("lat", l.getLatitude())
                .put("lng", l.getLongitude())
                .put("accuracy", l.hasAccuracy() ? Math.round(l.getAccuracy()) : 0)
                .put("time", l.getTime() > 0 ? l.getTime() : System.currentTimeMillis());
        if (l.hasBearing()) j.put("bearing", Math.round(l.getBearing()));
        return j;
    }

    private Locator() {}
}
