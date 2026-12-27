package app.familymonitor.child;

import java.util.regex.Pattern;

/** Hides one-time codes, so that bank and login codes never leave the phone. Pure Java, tested on a JVM. */
final class Codes {
    private static final Pattern ABOUT_CODES = Pattern.compile(
            "\\b(otp|one[ -]?time|verification|verify|passcode|password|pin|cvv|(security|login|access|confirmation|auth\\w*) code|code is|is your \\S* ?\\S* ?code)\\b|ओटीपी|सत्यापन",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern CODE = Pattern.compile("(?<![\\d.,])(\\d{4,8}|\\d{3}[ -]\\d{3})(?![\\d]|[.,]\\d)");

    static String hide(String text) {
        return ABOUT_CODES.matcher(text).find() ? CODE.matcher(text).replaceAll("••••") : text;
    }

    private Codes() {}
}
