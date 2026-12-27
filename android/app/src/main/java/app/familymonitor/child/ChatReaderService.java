package app.familymonitor.child;

import android.accessibilityservice.AccessibilityService;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.Charset;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Reads the WhatsApp messages shown on screen (both sides) and sends them to the parent's dashboard.
 * It is limited to WhatsApp by the accessibility config, reads only message bubbles and the chat name,
 * and never the text being typed. It works only while a chat is open and on screen.
 */
public final class ChatReaderService extends AccessibilityService {
    private static final long MIN_GAP_MS = 400; // don't re-scan more often than this
    private static final int SEEN_MAX = 500;

    // Recently captured messages, so the same bubble is not stored again while scrolling.
    private final Map<String, Boolean> seen = new LinkedHashMap<String, Boolean>(16, 0.75f, false) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Boolean> e) {
            return size() > SEEN_MAX;
        }
    };
    private long lastScan;

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null || !Store.get(this).isPaired()) return;
        long now = System.currentTimeMillis();
        if (now - lastScan < MIN_GAP_MS) return;
        String pkg = String.valueOf(event.getPackageName());
        if (!pkg.equals("com.whatsapp") && !pkg.equals("com.whatsapp.w4b")) return;
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return;
        lastScan = now;
        try {
            String chat = firstText(root, pkg + ":id/conversation_contact_name");
            if (chat.isEmpty()) return; // not inside a conversation
            List<AccessibilityNodeInfo> bubbles = root.findAccessibilityNodeInfosByViewId(pkg + ":id/message_text");
            if (bubbles == null) return;
            String day = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date(now));
            boolean any = false;
            for (AccessibilityNodeInfo node : bubbles) {
                if (node == null) continue;
                CharSequence t = node.getText();
                node.recycle();
                if (t == null || t.length() == 0) continue;
                String text = t.toString();
                // Same message text in the same chat on the same day is stored once.
                if (seen.put(chat + "\u0001" + text + "\u0001" + day, Boolean.TRUE) == null) {
                    save(pkg, chat, text, now);
                    any = true;
                }
            }
            if (any) SyncService.uploadSoon();
        } catch (RuntimeException e) {
            // WhatsApp view ids change between versions; fail quietly and keep running
        } finally {
            root.recycle();
        }
    }

    private String firstText(AccessibilityNodeInfo root, String viewId) {
        List<AccessibilityNodeInfo> n = root.findAccessibilityNodeInfosByViewId(viewId);
        String out = "";
        if (n != null) {
            for (AccessibilityNodeInfo node : n) {
                if (node == null) continue;
                if (out.isEmpty() && node.getText() != null) out = node.getText().toString();
                node.recycle();
            }
        }
        return out;
    }

    private void save(String pkg, String chat, String text, long time) {
        // Stored like a messaging notification, so it shows in the dashboard's Chats tab.
        String id = UUID.nameUUIDFromBytes(("screen\n" + chat + "\n" + text + "\n" + time / 86400000)
                .getBytes(Charset.forName("UTF-8"))).toString();
        try {
            Store.get(this).enqueue("notification", id, new JSONObject()
                    .put("id", id).put("pkg", pkg).put("app", Phone.appName(this, pkg))
                    .put("title", chat.length() > 500 ? chat.substring(0, 500) : chat)
                    .put("text", text.length() > 4000 ? text.substring(0, 4000) : text)
                    .put("time", time).put("messaging", true));
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    @Override
    public void onInterrupt() {
    }
}
