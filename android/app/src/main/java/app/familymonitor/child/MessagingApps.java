package app.familymonitor.child;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** Apps shown in the dashboard's Messaging section. Add a package name here to support another one. */
final class MessagingApps {
    private static final Set<String> KNOWN = new HashSet<String>(Arrays.asList(
            "com.whatsapp", "com.whatsapp.w4b",
            "org.telegram.messenger", "org.telegram.messenger.web", "org.thunderdog.challegram",
            "org.thoughtcrime.securesms",
            "com.google.android.apps.messaging", "com.samsung.android.messaging",
            "com.google.android.apps.dynamite", "com.google.android.apps.tachyon",
            "com.facebook.orca", "com.facebook.mlite", "com.instagram.android",
            "com.snapchat.android", "com.discord", "com.viber.voip", "jp.naver.line.android",
            "com.tencent.mm", "com.kakao.talk", "com.imo.android.imoim", "com.skype.raider",
            "com.microsoft.teams", "com.Slack", "kik.android", "com.facebook.kids",
            "com.arattai.android", "com.bsb.hike"));

    static boolean isMessaging(String pkg, boolean messageCategory) {
        return KNOWN.contains(pkg) || messageCategory;
    }

    static boolean isSms(String pkg) {
        return pkg.equals("com.samsung.android.messaging") || pkg.equals("com.google.android.apps.messaging");
    }

    static boolean isMessaging(String pkg) {
        return KNOWN.contains(pkg);
    }

    /**
     * WhatsApp adds a changing count to group names, as in "Class 3B (4 messages)". Without this the same
     * message would be stored again under each new count.
     */
    static String chatName(String title) {
        return title.replaceFirst("\\s*\\(\\d+[^()]*\\)\\s*$", "").trim();
    }

    private MessagingApps() {}
}
