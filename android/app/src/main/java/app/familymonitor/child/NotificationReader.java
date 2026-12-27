package app.familymonitor.child;

import android.app.Notification;
import android.os.Bundle;
import android.os.Parcelable;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.Charset;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Records what notifications show. It never opens, answers, changes or dismisses them. */
public final class NotificationReader extends NotificationListenerService {
    /** Last content seen for each notification on screen, so that silent refreshes are not recorded twice. */
    private final Map<String, String> showing = new HashMap<String, String>();

    @Override
    public void onListenerConnected() {
        SyncService.start(this);
        try {
            StatusBarNotification[] active = getActiveNotifications();
            if (active != null) for (StatusBarNotification s : active) onNotificationPosted(s);
        } catch (RuntimeException ignored) {
            // The system can drop the connection at any time; new notifications still arrive later.
        }
    }

    @Override
    public void onNotificationRemoved(StatusBarNotification s) {
        if (s != null) showing.remove(s.getKey());
    }

    @Override
    public void onNotificationPosted(StatusBarNotification s) {
        if (s == null || s.getPackageName().equals(getPackageName()) || !Store.get(this).isPaired()) return;
        Notification n = s.getNotification();
        boolean call = Notification.CATEGORY_CALL.equals(n.category);
        if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;
        if ((n.flags & (Notification.FLAG_ONGOING_EVENT | Notification.FLAG_FOREGROUND_SERVICE)) != 0 && !call) return;
        Bundle x = n.extras;
        if (x.getInt(Notification.EXTRA_PROGRESS_MAX, 0) > 0) return;

        boolean saved = saveMessages(s, x);
        if (!saved) {
            String title = text(x, Notification.EXTRA_TITLE);
            String body = text(x, Notification.EXTRA_BIG_TEXT);
            if (body.isEmpty()) body = text(x, Notification.EXTRA_TEXT);
            if (body.isEmpty()) body = lines(x);
            String content = call ? "call" : title + "\n" + body;
            if (content.equals(showing.put(s.getKey(), content))) return;
            save(s, title, body, s.getPostTime(), s.getKey());
        }
        SyncService.uploadSoon();
    }

    /** Chat apps put the recent messages of a conversation inside one notification. Record each one once. */
    private boolean saveMessages(StatusBarNotification s, Bundle x) {
        Parcelable[] raw = x.getParcelableArray(Notification.EXTRA_MESSAGES, Parcelable.class);
        if (raw == null || raw.length == 0) return false;
        List<Notification.MessagingStyle.Message> messages =
                Notification.MessagingStyle.Message.getMessagesFromBundleArray(raw);
        String chat = MessagingApps.chatName(text(x, Notification.EXTRA_CONVERSATION_TITLE));
        boolean any = false;
        for (Notification.MessagingStyle.Message m : messages) {
            if (m.getSenderPerson() == null) { // the phone owner's own reply, not an incoming message
                any = true;
                continue;
            }
            CharSequence who = m.getSenderPerson().getName();
            String sender = who == null ? "" : who.toString();
            String title = chat.isEmpty() || chat.equals(sender) ? sender : sender.isEmpty() ? chat : chat + ": " + sender;
            if (title.isEmpty()) title = text(x, Notification.EXTRA_TITLE);
            String body = m.getText() == null ? "" : m.getText().toString();
            // Same message, same id: the server ignores repeats, even after a restart.
            save(s, title, body, m.getTimestamp() > 0 ? m.getTimestamp() : s.getPostTime(), s.getPackageName());
            any = true;
        }
        return any;
    }

    private void save(StatusBarNotification s, String title, String body, long time, String scope) {
        String pkg = s.getPackageName();
        if (MessagingApps.isSms(pkg) || !MessagingApps.isMessaging(pkg)) body = Codes.hide(body);
        boolean message = Notification.CATEGORY_MESSAGE.equals(s.getNotification().category);
        String id = UUID.nameUUIDFromBytes((scope + "\n" + time + "\n" + title + "\n" + body)
                .getBytes(Charset.forName("UTF-8"))).toString();
        try {
            Store.get(this).enqueue("notification", id, new JSONObject()
                    .put("id", id).put("pkg", pkg).put("app", Phone.appName(this, pkg))
                    .put("title", cut(title, 500)).put("text", cut(body, 4000)).put("time", time)
                    .put("messaging", MessagingApps.isMessaging(pkg, message)));
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String cut(String s, int max) {
        return s.length() > max ? s.substring(0, max) : s;
    }

    private static String text(Bundle x, String key) {
        CharSequence c = x.getCharSequence(key);
        return c == null ? "" : c.toString();
    }

    private static String lines(Bundle x) {
        CharSequence[] all = x.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
        if (all == null) return "";
        StringBuilder b = new StringBuilder();
        for (CharSequence c : all) b.append(b.length() > 0 ? "\n" : "").append(c);
        return b.toString();
    }
}
