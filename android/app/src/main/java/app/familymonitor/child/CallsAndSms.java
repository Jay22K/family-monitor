package app.familymonitor.child;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.CallLog;
import android.provider.ContactsContract;
import android.provider.Telephony;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.Charset;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/** Reads new entries from the phone's call log and SMS list. It cannot send, change or delete anything. */
final class CallsAndSms {
    private static final long FIRST_LOOK_BACK_MS = 30L * 86400000;
    private static final int MAX_PER_RUN = 300;

    private final Context c;
    private final Store store;
    private final ContentObserver observer;
    private final Map<String, String> names = new HashMap<String, String>();
    private boolean watchingSms, watchingCalls;

    CallsAndSms(Context c, ContentObserver observer) {
        this.c = c;
        this.store = Store.get(c);
        this.observer = observer;
    }

    private static boolean has(Context c, String permission) {
        return c.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean canReadSms(Context c) {
        return has(c, Manifest.permission.READ_SMS);
    }

    static boolean canReadCalls(Context c) {
        return has(c, Manifest.permission.READ_CALL_LOG);
    }

    void stop() {
        c.getContentResolver().unregisterContentObserver(observer);
    }

    void collect() throws JSONException {
        names.clear();
        if (canReadSms(c)) {
            if (!watchingSms) {
                c.getContentResolver().registerContentObserver(Telephony.Sms.CONTENT_URI, true, observer);
                watchingSms = true;
            }
            collectSms();
        }
        if (canReadCalls(c)) {
            if (!watchingCalls) {
                c.getContentResolver().registerContentObserver(CallLog.Calls.CONTENT_URI, true, observer);
                watchingCalls = true;
            }
            collectCalls();
        }
    }

    private Cursor query(Uri uri, String[] columns, String markName) {
        long mark = store.mark(markName);
        String where = mark > 0 ? "_id > ?" : "date > ?";
        long value = mark > 0 ? mark : System.currentTimeMillis() - FIRST_LOOK_BACK_MS;
        return c.getContentResolver().query(uri, columns, where, new String[] {String.valueOf(value)}, "_id ASC");
    }

    private void collectSms() throws JSONException {
        Cursor r = query(Telephony.Sms.CONTENT_URI, new String[] {"_id", "address", "body", "date", "type"}, "sms");
        if (r == null) return;
        try {
            for (int n = 0; n < MAX_PER_RUN && r.moveToNext(); n++) {
                int type = r.getInt(4);
                if (type != Telephony.Sms.MESSAGE_TYPE_DRAFT && type != Telephony.Sms.MESSAGE_TYPE_FAILED) {
                    String number = text(r, 1);
                    String body = text(r, 2);
                    boolean sent = type != Telephony.Sms.MESSAGE_TYPE_INBOX;
                    String id = id(number, r.getLong(3), sent + body);
                    store.enqueue("sms", id, new JSONObject().put("id", id).put("number", number).put("name", contact(number))
                            .put("text", Codes.hide(body)).put("sent", sent).put("time", r.getLong(3)));
                }
                store.setMark("sms", r.getLong(0));
            }
        } finally {
            r.close();
        }
    }

    private void collectCalls() throws JSONException {
        Cursor r = query(CallLog.Calls.CONTENT_URI, new String[] {"_id", CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME,
                CallLog.Calls.DATE, CallLog.Calls.TYPE, CallLog.Calls.DURATION}, "calls");
        if (r == null) return;
        try {
            for (int n = 0; n < MAX_PER_RUN && r.moveToNext(); n++) {
                String number = text(r, 1);
                String name = text(r, 2);
                String kind = kind(r.getInt(4));
                String id = id(number, r.getLong(3), kind);
                store.enqueue("call", id, new JSONObject().put("id", id).put("number", number)
                        .put("name", name.isEmpty() ? contact(number) : name)
                        .put("kind", kind).put("seconds", r.getLong(5)).put("time", r.getLong(3)));
                store.setMark("calls", r.getLong(0));
            }
        } finally {
            r.close();
        }
    }

    private static String kind(int type) {
        switch (type) {
            case CallLog.Calls.INCOMING_TYPE:
            case CallLog.Calls.ANSWERED_EXTERNALLY_TYPE:
                return "incoming";
            case CallLog.Calls.OUTGOING_TYPE:
                return "outgoing";
            case CallLog.Calls.REJECTED_TYPE:
                return "rejected";
            case CallLog.Calls.BLOCKED_TYPE:
                return "blocked";
            default:
                return "missed";
        }
    }

    /** Looks up one name. The contact list itself is never copied. */
    private String contact(String number) {
        if (number.isEmpty() || !has(c, Manifest.permission.READ_CONTACTS)) return "";
        String known = names.get(number);
        if (known != null) return known;
        String name = "";
        try {
            Cursor r = c.getContentResolver().query(Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number)),
                    new String[] {ContactsContract.PhoneLookup.DISPLAY_NAME}, null, null, null);
            if (r != null) {
                try {
                    if (r.moveToFirst()) name = text(r, 0);
                } finally {
                    r.close();
                }
            }
        } catch (RuntimeException ignored) {
            // business senders such as "VM-HDFCBK" are not phone numbers
        }
        names.put(number, name);
        return name;
    }

    private static String text(Cursor r, int column) {
        String s = r.getString(column);
        return s == null ? "" : s;
    }

    private static String id(String number, long time, String rest) {
        return UUID.nameUUIDFromBytes((number + "\n" + time + "\n" + rest).getBytes(Charset.forName("UTF-8"))).toString();
    }
}
