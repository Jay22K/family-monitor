package app.familymonitor.child;

import android.app.admin.DeviceAdminReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;

/**
 * Lets the app be registered as a device administrator. That alone stops the app being uninstalled
 * by accident (Android blocks "uninstall" while an admin is active). It requests NO policies — it
 * cannot lock, wipe, or change the phone — and the user can turn it off at any time (in the app or in
 * Settings > Security > Device admin apps), after which the app uninstalls normally.
 */
public final class AdminReceiver extends DeviceAdminReceiver {
    static ComponentName who(Context c) {
        return new ComponentName(c, AdminReceiver.class);
    }

    @Override
    public CharSequence onDisableRequested(Context c, Intent intent) {
        return "Turning this off lets the app be uninstalled again.";
    }
}
