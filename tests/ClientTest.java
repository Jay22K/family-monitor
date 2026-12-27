package app.familymonitor.child;

import org.json.*;
import java.util.*;

/** Runs the app's own network and session code on a normal JVM against a real server. Args: server url, pairing code. */
public class ClientTest {
    static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); System.out.println("ok   " + what); }
    static String bad(String s) { try { return "accepted " + Api.normalizeServer(s); } catch (IllegalArgumentException e) { return "refused"; } }
    static String show(UsageSessions u, long now) { StringBuilder b = new StringBuilder(); for (UsageSessions.Session s : u.result(now)) b.append(s.pkg + ":" + s.start + "-" + s.end + " "); return b.toString().trim(); }

    public static void main(String[] a) throws Exception {
        check(Api.normalizeServer(" Family.Example.com/ ").equals("https://family.example.com"), "address gets https by default");
        check(Api.normalizeServer("192.168.1.5:8080").equals("http://192.168.1.5:8080"), "home address may use http");
        check(bad("http://example.com").equals("refused"), "http on the internet is refused");
        check(bad("http://192.168.1.5.evil.com").equals("refused"), "look-alike home address is refused");
        check(bad("http://172.32.0.1").equals("refused") && bad("http://11.0.0.1").equals("refused"), "public IPs are refused over http");
        check(bad("ftp://x.com").equals("refused") && bad("").equals("refused") && bad("a b").equals("refused"), "nonsense is refused");

        check(MessagingApps.chatName("Class 3B (4 messages)").equals("Class 3B") && MessagingApps.chatName("क्लास (4 नए मैसेज)").equals("क्लास")
                && MessagingApps.chatName("Mum (home)").equals("Mum (home)"), "changing message counts are removed from group names");

        check(Codes.hide("123456 is your OTP for Rs 2,500.00. Do not share").equals("•••• is your OTP for Rs 2,500.00. Do not share")
                && Codes.hide("G-482913 is your Google verification code").equals("G-•••• is your Google verification code")
                && Codes.hide("आपका ओटीपी 4821 है").equals("आपका ओटीपी •••• है"), "one-time codes are hidden");
        check(Codes.hide("Meet at 1600, call 9876543210").equals("Meet at 1600, call 9876543210"), "ordinary messages are unchanged");

        UsageSessions u = new UsageSessions();
        u.resumed("wa", "Home", 1000); u.paused("wa", "Home", 5000); u.resumed("wa", "Chat", 5100); u.paused("wa", "Home", 5200);
        u.paused("wa", "Chat", 9000); u.resumed("yt", "Main", 9050);
        check(show(u, 20000).equals("wa:1000-9000 yt:9050-20000"), "moving inside an app is one session");
        check(u.nextFrom(9050) == 9050, "next read starts at the open session");
        u.allStopped(30000);
        check(show(u, 99000).equals("wa:1000-9000 yt:9050-30000"), "screen off closes the session");
        u.resumed("wa", "Home", 40000); u.paused("wa", "Home", 41500); u.resumed("wa", "Home", 60000); u.allStopped(60400);
        check(show(u, 99000).endsWith("yt:9050-30000 wa:40000-41500"), "a long gap splits sessions; blips are dropped");

        String server = Api.normalizeServer(a[0]);
        try { Api.pair(server, "WRONG123", "x"); check(false, "wrong code"); } catch (Api.HttpException e) { check(e.status == 403, "wrong pairing code: " + e.getMessage()); }
        final Api api = new Api(server, Api.pair(server, a[1], "samsung SM-S921B"));
        final JSONObject st = new JSONObject("{battery:76,charging:false,screenOn:true,notificationAccess:true,usageAccess:true,showNotices:true,batteryUnrestricted:true}");
        final long v = api.poll(0, st).getLong("v");
        final long[] took = {0};
        Thread t = new Thread() { public void run() { long s = System.currentTimeMillis(); try { api.poll(v, st); } catch (java.io.IOException e) { took[0] = System.currentTimeMillis() - s; } } };
        t.start(); Thread.sleep(700); api.abortPoll(); t.join(5000);
        check(took[0] > 600 && took[0] < 1500, "an open poll can be dropped (" + took[0] + " ms)");
        JSONObject n = new JSONObject().put("id", "j1").put("pkg", "com.whatsapp").put("app", "WhatsApp").put("title", "अम्मा").put("text", "घर कब आओगे? 🙂").put("time", System.currentTimeMillis()).put("messaging", true);
        api.events(new JSONObject().put("notifications", new JSONArray().put(n)).put("usage", new JSONArray()));
        check(true, "records upload");
        try { new Api(server, "bad-token-bad-token-bad").poll(0, st); check(false, "bad token"); } catch (Api.HttpException e) { check(e.status == 401, "a removed phone is told so"); }
        System.out.println("ALL OK");
    }
}
