package app.familymonitor.child;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.Locale;

/** Talks to the family's own server. Has no Android dependencies, so it is tested on a normal JVM. */
final class Api {
    static final class HttpException extends IOException {
        final int status;

        HttpException(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    private final String server;
    private final String token;
    private volatile HttpURLConnection polling;

    Api(String server, String token) {
        this.server = server;
        this.token = token;
    }

    /** Returns a clean base address, or throws with a message that can be shown to the person. */
    static String normalizeServer(String input) {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) throw new IllegalArgumentException("Enter the dashboard address.");
        boolean hasScheme = s.contains("://");
        URI u;
        try {
            u = URI.create(hasScheme ? s : "https://" + s);
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("That address is not valid.");
        }
        String host = u.getHost();
        if (host == null) throw new IllegalArgumentException("That address is not valid.");
        host = host.toLowerCase(Locale.ROOT);
        String scheme = hasScheme ? u.getScheme().toLowerCase(Locale.ROOT) : isHomeAddress(host) ? "http" : "https";
        if (!scheme.equals("https") && !scheme.equals("http")) throw new IllegalArgumentException("The address must start with https://");
        if (scheme.equals("http") && !isHomeAddress(host)) {
            throw new IllegalArgumentException("Use https:// for a server on the internet. Plain http only works on your home network.");
        }
        return scheme + "://" + host + (u.getPort() > 0 ? ":" + u.getPort() : "");
    }

    static boolean isHomeAddress(String host) {
        if (host.equals("localhost")) return true;
        String[] p = host.split("\\.");
        if (p.length != 4) return false;
        int[] n = new int[4];
        for (int i = 0; i < 4; i++) {
            if (!p[i].matches("\\d{1,3}")) return false;
            n[i] = Integer.parseInt(p[i]);
            if (n[i] > 255) return false;
        }
        return n[0] == 10 || n[0] == 127 || (n[0] == 192 && n[1] == 168)
                || (n[0] == 172 && n[1] >= 16 && n[1] <= 31) || (n[0] == 100 && n[1] >= 64 && n[1] <= 127);
    }

    static String pair(String server, String code, String model) throws IOException {
        try {
            JSONObject body = new JSONObject().put("code", code).put("model", model);
            return new Api(server, null).json("/device/pair", body, 20000).getString("token");
        } catch (JSONException e) {
            throw new IOException("That address is not a Family Monitor server.");
        }
    }

    /** Held open by the server until there is something to do, or about 45 seconds pass. */
    JSONObject poll(long version, JSONObject status) throws IOException {
        try {
            return json("/device/poll", new JSONObject().put("v", version).put("status", status), 65000);
        } catch (JSONException e) {
            throw new IOException(e);
        } finally {
            polling = null;
        }
    }

    /** Drops the open poll so that a new one starts at once, for example after switching networks. */
    void abortPoll() {
        HttpURLConnection c = polling;
        if (c != null) c.disconnect();
    }

    void events(JSONObject batch) throws IOException {
        json("/device/events", batch, 30000);
    }

    JSONObject screen(String id, String event) throws IOException {
        try {
            return json("/device/screen", new JSONObject().put("id", id).put("event", event), 15000);
        } catch (JSONException e) {
            throw new IOException(e);
        }
    }

    void frame(String id, byte[] jpeg) throws IOException {
        send("/device/frame?id=" + id, "image/jpeg", jpeg, 15000);
    }

    void audio(byte[] pcm) throws IOException {
        send("/device/audio", "application/octet-stream", pcm, 15000);
    }

    void listenStopped() throws IOException {
        try {
            json("/device/listen", new JSONObject().put("event", "stopped"), 15000);
        } catch (JSONException e) {
            throw new IOException(e);
        }
    }

    void shot(String shotId, byte[] jpeg) throws IOException {
        send("/device/shot?id=" + shotId, "image/jpeg", jpeg, 60000);
    }

    private JSONObject json(String path, JSONObject body, int readTimeout) throws IOException {
        byte[] out = send(path, "application/json", body.toString().getBytes("UTF-8"), readTimeout);
        try {
            return new JSONObject(new String(out, "UTF-8"));
        } catch (JSONException e) {
            throw new IOException("Unexpected answer from the server.");
        }
    }

    private byte[] send(String path, String type, byte[] body, int readTimeout) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(server + path).openConnection();
        if (path.equals("/device/poll")) polling = c;
        c.setRequestMethod("POST");
        c.setConnectTimeout(15000);
        c.setReadTimeout(readTimeout);
        c.setInstanceFollowRedirects(false); // the token must never follow a redirect elsewhere
        c.setUseCaches(false);
        c.setDoOutput(true);
        c.setFixedLengthStreamingMode(body.length);
        c.setRequestProperty("Content-Type", type);
        if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
        OutputStream os = c.getOutputStream();
        os.write(body);
        os.close();
        int status = c.getResponseCode();
        byte[] answer = readAll(status >= 400 ? c.getErrorStream() : c.getInputStream());
        if (status != 200) {
            String message = "The server answered with error " + status + ".";
            try {
                message = new JSONObject(new String(answer, "UTF-8")).getString("error");
            } catch (JSONException ignored) {
                // keep the generic message
            }
            throw new HttpException(status, message);
        }
        return answer;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        try {
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
        } finally {
            in.close();
        }
        return out.toByteArray();
    }
}
