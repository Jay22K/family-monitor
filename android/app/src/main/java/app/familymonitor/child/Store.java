package app.familymonitor.child;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Pairing details, and a queue that holds records until the server has confirmed them. */
final class Store extends SQLiteOpenHelper {
    private static final int MAX_QUEUED = 10000;
    private static Store instance;

    static synchronized Store get(Context c) {
        if (instance == null) instance = new Store(c.getApplicationContext());
        return instance;
    }

    private final SharedPreferences prefs;

    private Store(Context c) {
        super(c, "queue.db", null, 1);
        prefs = c.getSharedPreferences("pairing", Context.MODE_PRIVATE);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, kind TEXT, body TEXT)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int from, int to) {}

    boolean isPaired() {
        return prefs.getString("token", null) != null;
    }

    String server() {
        return prefs.getString("server", "");
    }

    Api api() {
        return new Api(server(), prefs.getString("token", null));
    }

    void pair(String server, String token) {
        prefs.edit().putString("server", server).putString("token", token)
                .putLong("usageFrom", System.currentTimeMillis()).apply();
    }

    synchronized void unpair() {
        prefs.edit().clear().apply();
        getWritableDatabase().delete("queue", null, null);
    }

    long usageFrom() {
        return prefs.getLong("usageFrom", System.currentTimeMillis());
    }

    void setUsageFrom(long t) {
        prefs.edit().putLong("usageFrom", t).apply();
    }

    /** The last call or SMS already read. */
    long mark(String name) {
        return prefs.getLong("mark." + name, 0);
    }

    void setMark(String name, long id) {
        prefs.edit().putLong("mark." + name, id).apply();
    }

    /** The PIN the parent has set (empty if none). */
    String getPin() {
        return prefs.getString("pin", "");
    }

    void setPin(String pin) {
        prefs.edit().putString("pin", pin == null ? "" : pin).apply();
    }

    synchronized void enqueue(String kind, String id, JSONObject body) {
        if (!isPaired()) return;
        ContentValues v = new ContentValues();
        v.put("id", kind + ":" + id);
        v.put("kind", kind);
        v.put("body", body.toString());
        SQLiteDatabase db = getWritableDatabase();
        db.insertWithOnConflict("queue", null, v, SQLiteDatabase.CONFLICT_REPLACE);
        db.execSQL("DELETE FROM queue WHERE seq <= (SELECT max(seq) FROM queue) - " + MAX_QUEUED);
    }

    static final class Batch {
        final List<Long> rows = new ArrayList<Long>();
        final JSONObject body = new JSONObject();
    }

    synchronized Batch nextBatch() throws JSONException {
        Batch b = new Batch();
        JSONArray notifications = new JSONArray();
        JSONArray usage = new JSONArray();
        JSONArray sms = new JSONArray();
        JSONArray calls = new JSONArray();
        JSONArray locations = new JSONArray();
        Cursor c = getReadableDatabase().rawQuery("SELECT seq, kind, body FROM queue ORDER BY seq LIMIT 100", null);
        try {
            while (c.moveToNext()) {
                b.rows.add(c.getLong(0));
                String kind = c.getString(1);
                (kind.equals("usage") ? usage : kind.equals("sms") ? sms : kind.equals("call") ? calls : kind.equals("location") ? locations : notifications).put(new JSONObject(c.getString(2)));
            }
        } finally {
            c.close();
        }
        b.body.put("notifications", notifications).put("usage", usage).put("sms", sms).put("calls", calls).put("locations", locations);
        return b;
    }

    /** Deletes by row number, so a record that was replaced while uploading stays queued. */
    synchronized void confirm(Batch b) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            for (Long seq : b.rows) db.delete("queue", "seq = ?", new String[] {String.valueOf(seq)});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }
}
