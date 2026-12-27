package app.familymonitor.child;

import java.util.ArrayList;
import java.util.List;

/** Turns Android's raw "screen opened / screen left" events into sessions. Pure Java, tested on a JVM. */
final class UsageSessions {
    static final class Session {
        final String pkg;
        final long start;
        final long end;

        Session(String pkg, long start, long end) {
            this.pkg = pkg;
            this.start = start;
            this.end = end;
        }
    }

    /** Moving between two screens of one app pauses it briefly; shorter gaps than this are not a new session. */
    private static final long GAP_MS = 2000;
    private static final long MIN_MS = 1000;

    private final List<Session> done = new ArrayList<Session>();
    private String pkg;
    private String activity;
    private long start;
    private long pausedAt;

    void resumed(String p, String cls, long t) {
        if (p.equals(pkg) && (pausedAt == 0 || t - pausedAt <= GAP_MS)) {
            pausedAt = 0;
            activity = cls;
            return;
        }
        close(t);
        pkg = p;
        activity = cls;
        start = t;
        pausedAt = 0;
    }

    void paused(String p, String cls, long t) {
        if (p.equals(pkg) && (activity == null || activity.equals(cls)) && pausedAt == 0) pausedAt = t;
    }

    /** Screen off or shutdown. */
    void allStopped(long t) {
        close(t);
    }

    private void close(long t) {
        if (pkg != null) {
            long end = pausedAt != 0 ? pausedAt : t;
            if (end - start >= MIN_MS) done.add(new Session(pkg, start, end));
        }
        pkg = null;
        activity = null;
        pausedAt = 0;
    }

    /** Finished sessions, plus the one in progress as it stands at {@code now}. */
    List<Session> result(long now) {
        List<Session> all = new ArrayList<Session>(done);
        if (pkg != null) {
            long end = pausedAt != 0 ? pausedAt : now;
            if (end - start >= MIN_MS) all.add(new Session(pkg, start, end));
        }
        return all;
    }

    /** Where the next read should begin so that an unfinished session is seen from its start. */
    long nextFrom(long lastEvent) {
        return pkg != null ? start : lastEvent;
    }
}
