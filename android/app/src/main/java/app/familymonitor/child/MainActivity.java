package app.familymonitor.child;

import android.Manifest;
import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.IOException;
import java.util.ArrayList;

/** Pairing and permissions for the parent; a plain statement of what is shared for the child. */
public final class MainActivity extends Activity {
    private static final int AUTO_PERMS = 2;
    private LinearLayout box;
    private boolean justPaired;
    private boolean pinUnlocked;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        SyncService.createChannels(this);
        box = Ui.column(this);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(box);
        setContentView(scroll);
    }

    @Override
    protected void onResume() {
        super.onResume();
        boolean paired = Store.get(this).isPaired();
        if (paired) {
            SyncService.start(this); // also reports permissions that were just changed
            String pin = Store.get(this).getPin();
            if (pin.length() > 0 && !pinUnlocked && !justPaired) {
                box.removeAllViews();
                drawPinEntry(pin);
                return;
            }
            box.removeAllViews();
            drawStatus();
        } else if (box.getChildCount() == 0 || box.getTag() == null) {
            box.removeAllViews();
            drawPairing();
        }
    }

    private void drawPinEntry(final String correctPin) {
        box.setTag("pin");
        box.addView(Ui.text(this, "Enter PIN to open", 22, true));
        box.addView(Ui.text(this, "This app is locked by your parent.", 16, false));
        final EditText pinInput = Ui.input(this, "PIN", InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD);
        final TextView message = Ui.text(this, "", 16, false);
        box.addView(pinInput);
        box.addView(Ui.button(this, "Unlock", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String entered = pinInput.getText().toString().trim();
                if (entered.equals(correctPin)) {
                    pinUnlocked = true;
                    box.removeAllViews();
                    drawStatus();
                } else {
                    message.setText("Wrong PIN. Try again.");
                    pinInput.setText("");
                }
            }
        }));
        box.addView(message);
    }

    private void drawPairing() {
        box.setTag("pairing");
        box.addView(Ui.text(this, "Connect to the parent dashboard", 22, true));
        box.addView(Ui.text(this, "For the parent: in the dashboard, open Phone setup and get a pairing code.", 16, false));
        final EditText server = Ui.input(this, "Dashboard address", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText("https://family-monitor-92y7.onrender.com");
        final EditText code = Ui.input(this, "Pairing code", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        final TextView message = Ui.text(this, "", 16, false);
        box.addView(server);
        box.addView(code);
        box.addView(Ui.button(this, "Connect", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                connect((Button) v, server.getText().toString(), code.getText().toString(), message);
            }
        }));
        box.addView(message);
        addDisclosure("Once connected, your parent can see:");
    }

    private void connect(final Button button, String address, final String code, final TextView message) {
        final String server;
        try {
            server = Api.normalizeServer(address);
        } catch (IllegalArgumentException e) {
            message.setText(e.getMessage());
            return;
        }
        button.setEnabled(false);
        message.setText("Connecting…");
        new Thread("pair") {
            @Override
            public void run() {
                String error = null;
                try {
                    String token = Api.pair(server, code, Build.MANUFACTURER + " " + Build.MODEL);
                    Store.get(MainActivity.this).pair(server, token);
                } catch (Api.HttpException e) {
                    error = e.getMessage();
                } catch (IOException e) {
                    error = "Could not reach " + server + ". Check the address and the internet connection.";
                }
                final String result = error;
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (result != null) {
                            button.setEnabled(true);
                            message.setText(result);
                        } else {
                            justPaired = true;
                            box.setTag(null);
                            SyncService.start(MainActivity.this);
                            box.removeAllViews();
                            drawStatus();
                            autoRequestPermissions();
                        }
                    }
                });
            }
        }.start();
    }

    private void drawStatus() {
        box.setTag(null);
        box.addView(Ui.text(this, "Family Monitor is on", 22, true));
        addDisclosure("Your parent can see:");

        boolean notices = Phone.canShowNotices(this);
        boolean reader = Phone.canReadNotifications(this);
        boolean usage = Phone.canReadUsage(this);
        boolean sms = CallsAndSms.canReadSms(this);
        boolean calls = CallsAndSms.canReadCalls(this);
        boolean battery = Phone.isBatteryUnrestricted(this);
        final Uri self = Uri.parse("package:" + getPackageName());

        box.addView(Ui.text(this, notices && reader && usage && battery && sms && calls ? "Setup is complete" : "Setup: turn these on", 18, true));
        step(notices, "Show notices", askFor(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()), Manifest.permission.POST_NOTIFICATIONS));
        step(reader, "Notification access", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                open(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).putExtra(
                        Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME,
                        new ComponentName(MainActivity.this, NotificationReader.class).flattenToString()));
            }
        });
        step(usage, "Usage access", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                open(new Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS));
            }
        });
        step(battery, "Unrestricted battery use", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                open(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, self));
            }
        });
        Intent info = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self);
        step(sms, "SMS", askFor(info, Manifest.permission.READ_SMS, Manifest.permission.READ_CONTACTS));
        step(calls, "Call log", askFor(info, Manifest.permission.READ_CALL_LOG, Manifest.permission.READ_CONTACTS));
        step(Phone.canReadChats(this), "Read WhatsApp chats on screen", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                open(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            }
        });
        step(Locator.canLocate(this), "Location (find the phone)", askFor(info, Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION));
        if (Locator.canLocate(this) && !Locator.canLocateBackground(this)) {
            box.addView(Ui.text(this, "To find the phone when the screen is off: open App info, then Permissions > Location > Allow all the time.", 14, false));
            box.addView(Ui.button(this, "Set location to all the time", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self));
                }
            }));
        }
        if (!reader || !usage || !sms || !calls) {
            box.addView(Ui.text(this, "If Android says a setting is restricted: open App info below, tap the three dots at the top right, choose “Allow restricted settings”, then try again.", 14, false));
            box.addView(Ui.button(this, "Open App info", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self));
                }
            }));
        }
        // Listening: lets a parent hear the child when a call is hard. Always shows a notice while on.
        box.addView(Ui.text(this, "Listening", 18, true));
        step(Phone.canListen(this), "Microphone (so your parent can listen when you can't call)",
                askFor(info, Manifest.permission.RECORD_AUDIO));
        box.addView(Ui.text(this, "When your parent turns on Listen, your phone shows a notice the whole time and you can tap Stop. Nothing is recorded or saved.", 14, false));

        // Optional, user-activated: stop the app being uninstalled by accident. Reversible here or in Settings.
        final DevicePolicyManager dpm = getSystemService(DevicePolicyManager.class);
        final ComponentName admin = AdminReceiver.who(this);
        boolean protect = dpm.isAdminActive(admin);
        box.addView(Ui.text(this, "Keep the app installed", 18, true));
        if (protect) {
            box.addView(Ui.text(this, "\u2713  On. The app can\u2019t be uninstalled by accident. To remove it, turn this off first.", 16, false));
            box.addView(Ui.button(this, "Turn off removal protection", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    dpm.removeActiveAdmin(admin);
                    box.removeAllViews();
                    drawStatus();
                }
            }));
        } else {
            box.addView(Ui.text(this, "Stops the app being uninstalled in an upset moment. You can switch it back off here, or in Settings, at any time \u2014 then uninstall normally.", 14, false));
            box.addView(Ui.button(this, "Turn on removal protection", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    open(new Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                            .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, admin)
                            .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                                    "Keeps Companion from being uninstalled by accident. You can turn this off any time, then remove the app normally."));
                }
            }));
        }

        // Optional: silent screen viewing (no tap each time). Needs the one-time ADB grant.
        boolean silent = Phone.canSilentCapture(this);
        boolean overlay = Phone.canDrawOverlay(this);
        box.addView(Ui.text(this, "Screen viewing", 18, true));
        if (silent) {
            box.addView(Ui.text(this, "\u2713  Silent mode on. Your parent can view the screen with no tap needed.", 16, false));
            step(overlay, "Appear on top (keeps silent mode working after unlock)", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    open(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, self));
                }
            });
        } else {
            box.addView(Ui.text(this, "Screen viewing asks you to tap Allow once (again after each restart). To remove the tap completely, a parent runs this once from a computer with the phone connected by USB and Developer options on:", 15, false));
            box.addView(Ui.text(this, "adb shell appops set --user 0 " + getPackageName() + " PROJECT_MEDIA allow", 14, true));
            box.addView(Ui.text(this, "Then open this app again. Some Samsung One UI versions ignore or reset this; if the tap still appears, silent mode is not available on this phone.", 14, false));
        }
        box.addView(Ui.text(this, "Connected to " + Store.get(this).server(), 14, false));
    }

    /** Asks for permissions. Android stops showing its question after two refusals, so then open settings instead. */
    private View.OnClickListener askFor(final Intent settings, final String... permissions) {
        return new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String key = "asked." + permissions[0];
                int asked = getPreferences(MODE_PRIVATE).getInt(key, 0);
                if (asked >= 2 || checkSelfPermission(permissions[0]) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    open(settings);
                } else {
                    getPreferences(MODE_PRIVATE).edit().putInt(key, asked + 1).apply();
                    requestPermissions(permissions, 1);
                }
            }
        };
    }

    private void addDisclosure(String heading) {
        box.addView(Ui.text(this, heading, 16, true));
        box.addView(Ui.text(this, "•  Notifications that arrive, including message previews\n"
                + "•  Which apps are used, and when\n"
                + "•  Your SMS messages, sent and received\n"
                + "•  Your call history: who, when and how long\n"
                + "•  Your screen, after you allow it once", 16, false));
        if (Phone.canReadChats(this)) {
            box.addView(Ui.text(this, "•  Your WhatsApp messages that are shown on your screen", 16, false));
        }
        if (Locator.canLocate(this)) {
            box.addView(Ui.text(this, "•  Where the phone is (its location)", 16, false));
        }
        box.addView(Ui.text(this, "This app does not listen to calls or read what you type.", 16, false));
    }

    private void step(boolean done, String name, View.OnClickListener onClick) {
        if (done) box.addView(Ui.text(this, "✓  " + name, 16, false));
        else box.addView(Ui.button(this, "Turn on: " + name, onClick));
    }

    private void open(Intent i) {
        try {
            startActivity(i);
        } catch (android.content.ActivityNotFoundException e) {
            startActivity(new Intent(Settings.ACTION_SETTINGS));
        }
    }

    /** After pairing, request all runtime permissions in one batch so the user just taps Allow a few times. */
    private void autoRequestPermissions() {
        ArrayList<String> need = new ArrayList<String>();
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        if (checkSelfPermission(Manifest.permission.READ_SMS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.READ_SMS);
        if (checkSelfPermission(Manifest.permission.READ_CONTACTS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.READ_CONTACTS);
        if (checkSelfPermission(Manifest.permission.READ_CALL_LOG) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.READ_CALL_LOG);
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.ACCESS_FINE_LOCATION);
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.RECORD_AUDIO);
        if (!need.isEmpty()) {
            requestPermissions(need.toArray(new String[0]), AUTO_PERMS);
        } else {
            afterAutoPerms();
        }
    }

    /** After runtime permissions are handled, request battery, restricted settings, and screen viewing. */
    private void afterAutoPerms() {
        final Uri self = Uri.parse("package:" + getPackageName());
        if (!Phone.isBatteryUnrestricted(this)) {
            try {
                startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, self));
            } catch (android.content.ActivityNotFoundException ignored) {}
        }
        // Open App Info so the user can tap ⋮ → Allow restricted settings
        // (needed for notification listener, usage access, etc.)
        if (!Phone.canReadNotifications(this) || !Phone.canReadUsage(this)) {
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self));
            } catch (android.content.ActivityNotFoundException ignored) {}
        }
        if (!ScreenService.isReady() && !Phone.canSilentCapture(this)) {
            startActivity(ScreenRequestActivity.intent(this));
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        SyncService.start(this);
        box.removeAllViews();
        drawStatus();
        if (code == AUTO_PERMS && justPaired) {
            justPaired = false;
            afterAutoPerms();
        }
    }
}
