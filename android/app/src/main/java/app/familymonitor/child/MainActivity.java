package app.familymonitor.child;

import android.Manifest;
import android.app.Activity;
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

/** Pairing and permissions for the parent; a plain statement of what is shared for the child. */
public final class MainActivity extends Activity {
    private LinearLayout box;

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
            box.removeAllViews();
            drawStatus();
        } else if (box.getChildCount() == 0 || box.getTag() == null) {
            box.removeAllViews();
            drawPairing();
        }
    }

    private void drawPairing() {
        box.setTag("pairing");
        box.addView(Ui.text(this, "Connect to the parent dashboard", 22, true));
        box.addView(Ui.text(this, "For the parent: in the dashboard, open Phone setup and get a pairing code.", 16, false));
        final EditText server = Ui.input(this, "Dashboard address", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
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
                            box.setTag(null);
                            SyncService.start(MainActivity.this);
                            box.removeAllViews();
                            drawStatus();
                        }
                    }
                });
            }
        }.start();
    }

    private void drawStatus() {
        box.setTag(null);
        final String request = SyncService.pendingRequest;
        if (request != null) {
            box.addView(Ui.text(this, "Your parent asks to see your screen", 20, true));
            box.addView(Ui.button(this, "Answer the request", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    startActivity(ScreenRequestActivity.intent(MainActivity.this, request));
                }
            }));
        }
        box.addView(Ui.text(this, "Family Monitor is on", 22, true));
        addDisclosure("Your parent can see:");

        boolean notices = Phone.canShowNotices(this);
        boolean reader = Phone.canReadNotifications(this);
        boolean usage = Phone.canReadUsage(this);
        boolean battery = Phone.isBatteryUnrestricted(this);
        final Uri self = Uri.parse("package:" + getPackageName());

        box.addView(Ui.text(this, notices && reader && usage && battery ? "Setup is complete" : "Setup: turn these on", 18, true));
        step(notices, "Show notices", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED
                        || getPreferences(MODE_PRIVATE).getInt("asked", 0) >= 2) {
                    open(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
                } else {
                    getPreferences(MODE_PRIVATE).edit().putInt("asked", getPreferences(MODE_PRIVATE).getInt("asked", 0) + 1).apply();
                    requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 1);
                }
            }
        });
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
        if (!reader || !usage) {
            box.addView(Ui.text(this, "If Android says a setting is restricted: open App info below, tap the three dots at the top right, choose “Allow restricted settings”, then try again.", 14, false));
            box.addView(Ui.button(this, "Open App info", new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self));
                }
            }));
        }
        box.addView(Ui.text(this, "Connected to " + Store.get(this).server(), 14, false));
    }

    private void addDisclosure(String heading) {
        box.addView(Ui.text(this, heading, 16, true));
        box.addView(Ui.text(this, "•  Notifications that arrive, including message previews\n"
                + "•  Which apps are used, and when\n"
                + "•  Your screen, only after you say yes each time", 16, false));
        box.addView(Ui.text(this, "This app does not open your chats, listen to calls, or read what you type.", 16, false));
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

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        SyncService.start(this);
        box.removeAllViews();
        drawStatus();
    }
}
