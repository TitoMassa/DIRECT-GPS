package ar.corrientes.directgps;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Log;
import android.widget.RemoteViews;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Android Foreground Service nativo de DIRECT GPS (v3.0.1).
 * Funciona de forma autónoma con la app minimizada, pantalla apagada o COMPLETAMENTE CERRADA:
 *  - Notificaciones en tiempo real que se ACTUALIZAN EN EL LUGAR (nunca duplican tarjetas)
 *    con barra de progreso recta estilo Uber EXCLUSIVA para arribos (izquierda -> derecha)
 *    impulsada por simulación EN VIVO continua cada 2 s (sin saltos del último GPS).
 *  - Soporta múltiples campanitas de parada simultáneas persistidas en SharedPreferences
 *    (no se apagan ni dejan de leer TTS al salir o cerrar la app).
 *  - Timbre real elegido del celular + vibración + motor nativo TextToSpeech (es-AR) auto-reparador.
 *  - Modo A Bordo (Subir/Bajar) limpio sin barra recta, con LocationManager nativo anunciando
 *    "Arribando, <parada>." en cada próxima parada.
 */
public class DirectGpsTripService extends Service implements TextToSpeech.OnInitListener, LocationListener {

    private static final String TAG = "DirectGpsTripService";
    private static final String PREFS_NAME = "directgps_fg_prefs_v1";
    private static final String KEY_WATCHES_JSON = "watches_json";
    private static final String KEY_FAV_WATCHES_JSON = "fav_watches_json";
    private static final String KEY_PREFS_JSON = "user_prefs_json";
    private static final String KEY_PRIMARY_JSON = "primary_trip_json";
    private static final String KEY_RINGTONE_URI = "custom_ringtone_uri";
    private static final String KEY_RINGTONE_TITLE = "custom_ringtone_title";

    public static final String CHANNEL_LIVE_SILENT = "direct_gps_trip_live_v1";
    public static final String CHANNEL_ALERTS_SOUND = "direct_gps_alerts_sound_v1";

    public static final int NOTIF_ID_GROUP_SUMMARY = 4100;
    public static final int NOTIF_ID_LIVE_TRIP = 4101;
    public static final int NOTIF_ID_ALERT_BASE = 4200;
    public static final int NOTIF_ID_WATCH_BASE = 4300;
    public static final int NOTIF_ID_FAV_BASE = 4900;
    private static final String GROUP_LIVE_ARRIVALS = "ar.corrientes.directgps.LIVE_ARRIVALS";
    private static final String PRIMARY_ORDER_KEY = "__PRIMARY__";
    private static final double ORDER_HYSTERESIS_METERS = 120.0;

    public static final String FAV_PROG_HALF_LAP = "half_lap";
    public static final String FAV_PROG_FULL_LAP = "full_lap";
    public static final String FAV_PROG_FULL_SHIFT = "full_shift";

    public static final String ACTION_START_WAITING = "ar.corrientes.directgps.ACTION_START_WAITING";
    public static final String ACTION_UPDATE_WAITING = "ar.corrientes.directgps.ACTION_UPDATE_WAITING";
    public static final String ACTION_BOARD = "ar.corrientes.directgps.ACTION_BOARD";
    public static final String ACTION_BOARD_NOW = "ar.corrientes.directgps.ACTION_BOARD_NOW";
    public static final String ACTION_ALIGHT = "ar.corrientes.directgps.ACTION_ALIGHT";
    public static final String ACTION_STOP = "ar.corrientes.directgps.ACTION_STOP";
    public static final String ACTION_SYNC_PREFS = "ar.corrientes.directgps.ACTION_SYNC_PREFS";
    public static final String ACTION_SEND_ALERT = "ar.corrientes.directgps.ACTION_SEND_ALERT";
    public static final String ACTION_SPEAK_ONLY = "ar.corrientes.directgps.ACTION_SPEAK_ONLY";
    public static final String ACTION_UPSERT_WATCH = "ar.corrientes.directgps.ACTION_UPSERT_WATCH";
    public static final String ACTION_REMOVE_WATCH = "ar.corrientes.directgps.ACTION_REMOVE_WATCH";
    public static final String ACTION_CLEAR_WATCHES = "ar.corrientes.directgps.ACTION_CLEAR_WATCHES";
    public static final String ACTION_UPSERT_FAV_WATCH = "ar.corrientes.directgps.ACTION_UPSERT_FAV_WATCH";
    public static final String ACTION_REMOVE_FAV_WATCH = "ar.corrientes.directgps.ACTION_REMOVE_FAV_WATCH";
    public static final String ACTION_CLEAR_FAV_WATCHES = "ar.corrientes.directgps.ACTION_CLEAR_FAV_WATCHES";
    public static final String ACTION_ENSURE_ALIVE = "ar.corrientes.directgps.ACTION_ENSURE_ALIVE";
    public static final String ACTION_RESTORE_WATCHDOG = "ar.corrientes.directgps.ACTION_RESTORE_WATCHDOG";
    public static final String ACTION_HEARTBEAT_POLL = "ar.corrientes.directgps.ACTION_HEARTBEAT_POLL";
    public static final String ACTION_TOGGLE_MIN_BY_MIN = "ar.corrientes.directgps.ACTION_TOGGLE_MIN_BY_MIN";
    public static final String ACTION_BOARD_FROM_WATCH = "ar.corrientes.directgps.ACTION_BOARD_FROM_WATCH";

    public static final String EXTRA_PAYLOAD = "payload";
    public static final String EXTRA_WATCH_KEY = "watch_key";
    public static final String EXTRA_FAV_KEY = "fav_key";

    private static final Pattern ETA_MIN_PATTERN = Pattern.compile("(\\d+)");
    private static final Pattern GPS_STAMP_PATTERN = Pattern.compile(
        "^(\\d{1,2})/(\\d{1,2})/(\\d{4})\\s+(\\d{1,2}):(\\d{2}):(\\d{2})$"
    );

    public interface StateListener {
        void onTripStateChanged(JSONObject snapshot);
        void onWatchedAlertsChanged(JSONArray alerts);
        void onFavWatchesChanged(JSONArray favWatches);
    }

    private static volatile StateListener stateListener = null;
    private static volatile JSONObject lastKnownSnapshot = null;
    private static volatile boolean serviceRunning = false;

    public static void setStateListener(@Nullable StateListener listener) {
        stateListener = listener;
    }

    public static boolean isServiceRunning() {
        return serviceRunning;
    }

    @Nullable
    public static JSONObject getLastKnownSnapshot() {
        return lastKnownSnapshot;
    }

    public static void saveCustomRingtone(Context ctx, @Nullable String uriStr, @Nullable String title) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            sp.edit()
                .putString(KEY_RINGTONE_URI, uriStr != null ? uriStr : "")
                .putString(KEY_RINGTONE_TITLE, title != null ? title : "")
                .apply();
        } catch (Exception ignored) {}
    }

    public static String getCustomRingtoneUri(Context ctx) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            return sp.getString(KEY_RINGTONE_URI, "");
        } catch (Exception e) {
            return "";
        }
    }

    public static String getCustomRingtoneTitle(Context ctx) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String t = sp.getString(KEY_RINGTONE_TITLE, "");
            if (t != null && !t.isEmpty()) return t;
            Uri defUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            Ringtone r = defUri != null ? RingtoneManager.getRingtone(ctx, defUri) : null;
            String sysTitle = r != null ? r.getTitle(ctx) : "";
            return (sysTitle != null && !sysTitle.isEmpty()) ? sysTitle + " (predeterminado)" : "Timbre predeterminado del teléfono";
        } catch (Exception e) {
            return "Timbre predeterminado del teléfono";
        }
    }

    /**
     * Lee las campanitas activas directamente desde SharedPreferences (útil incluso si el servicio
     * aún no recibió un intent en esta sesión).
     */
    public static JSONArray loadPersistedWatchesArray(Context ctx) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = sp.getString(KEY_WATCHES_JSON, "[]");
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    /**
     * Lee los choferes y coches favoritos con notificación en tiempo real activa desde SharedPreferences.
     */
    public static JSONArray loadPersistedFavWatchesArray(Context ctx) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = sp.getString(KEY_FAV_WATCHES_JSON, "[]");
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    /**
     * Indica si existen campanitas, favoritos en vivo o un viaje activo persistido que deba sobrevivir al minimizar/cerrar.
     */
    public static boolean hasPersistedActiveWork(Context ctx) {
        try {
            if (loadPersistedWatchesArray(ctx).length() > 0) return true;
            if (loadPersistedFavWatchesArray(ctx).length() > 0) return true;
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            JSONObject primary = new JSONObject(sp.getString(KEY_PRIMARY_JSON, "{}"));
            String p = primary.optString("phase", "idle");
            return !"idle".equals(p) && !p.isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    private static final class RouteStop {
        final String id;
        final String nombre;
        final String cleanName;
        final double lat;
        final double lng;
        final double along;

        RouteStop(String id, String nombre, double lat, double lng, double along) {
            this.id = id;
            this.nombre = nombre;
            this.cleanName = SpanishTtsFormatter.formatStopName(nombre);
            this.lat = lat;
            this.lng = lng;
            this.along = along;
        }
    }

    private static final class WatchAlert {
        String key;
        String stopId;
        String stopName;
        double stopLat;
        double stopLng;
        String lineName;
        int codLinea;
        String coche;
        boolean lockCar;
        String choferNombre;
        String bandera = "";
        String desvioHorario = "";
        String scheduledHHMM;
        double distM = -1;
        double initialDistM = 2600;
        int etaMin = -1;
        double simEtaSec = -1;
        double simSpeedMps = 5.5;
        long simLastTickMs = 0;
        long lastRawGpsMs = 0;
        double lastRawDistM = -1;
        long lastJsSimMs = 0;
        double progress01 = 0.08;
        double lastRenderedProgress01 = -1;
        double lastRenderedDistM = -999;
        int lastRenderedEtaMin = -999;
        int leadMin = 3;
        boolean triggered = false;
        Integer lastSpokenEtaMin = null;
        boolean wasClose = false;
        int missingPolls = 0;
        int notifId;

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("key", key);
                o.put("stopId", stopId);
                o.put("stopName", stopName);
                o.put("stopLat", stopLat);
                o.put("stopLng", stopLng);
                o.put("lineName", lineName);
                o.put("codLinea", codLinea);
                o.put("coche", coche);
                o.put("lockCar", lockCar);
                o.put("choferNombre", choferNombre);
                o.put("scheduledHHMM", scheduledHHMM);
                o.put("distM", distM);
                o.put("initialDistM", initialDistM);
                o.put("etaMin", etaMin);
                o.put("simEtaSec", simEtaSec);
                o.put("simSpeedMps", simSpeedMps);
                o.put("progress01", progress01);
                o.put("leadMin", leadMin);
                o.put("triggered", triggered);
                o.put("lastSpokenEtaMin", lastSpokenEtaMin != null ? lastSpokenEtaMin : JSONObject.NULL);
                o.put("wasClose", wasClose);
                o.put("notifId", notifId);
            } catch (Exception ignored) {}
            return o;
        }

        static WatchAlert fromJson(JSONObject o) {
            WatchAlert w = new WatchAlert();
            w.key = o.optString("key", "").trim();
            w.stopId = o.optString("stopId", "").trim().toUpperCase(Locale.ROOT);
            w.stopName = o.optString("stopName", w.stopId);
            w.stopLat = o.optDouble("stopLat", 0);
            w.stopLng = o.optDouble("stopLng", 0);
            w.lineName = o.optString("lineName", "").trim();
            w.codLinea = o.optInt("codLinea", 0);
            w.coche = o.optString("coche", "").trim();
            w.lockCar = o.optBoolean("lockCar", false);
            w.choferNombre = o.optString("choferNombre", "").trim();
            w.scheduledHHMM = sanitizeScheduledHHMM(o.optString("scheduledHHMM", ""));
            w.distM = o.optDouble("distM", -1);
            w.initialDistM = Math.max(900, o.optDouble("initialDistM", 2600));
            w.etaMin = o.optInt("etaMin", -1);
            w.simEtaSec = o.optDouble("simEtaSec", w.etaMin >= 0 ? w.etaMin * 60.0 : -1);
            w.simSpeedMps = Math.max(1.5, Math.min(14.0, o.optDouble("simSpeedMps", 5.5)));
            w.simLastTickMs = System.currentTimeMillis();
            w.progress01 = o.optDouble("progress01", 0.08);
            w.leadMin = Math.max(1, o.optInt("leadMin", 3));
            w.triggered = o.optBoolean("triggered", false);
            if (!o.isNull("lastSpokenEtaMin") && o.has("lastSpokenEtaMin")) {
                w.lastSpokenEtaMin = o.optInt("lastSpokenEtaMin");
            }
            w.wasClose = o.optBoolean("wasClose", false);
            w.notifId = o.optInt("notifId", NOTIF_ID_WATCH_BASE + Math.abs(w.key.hashCode() % 600));
            return w;
        }
    }

    private static final class FavEntityWatch {
        String key;              // "coche::2976" | "chofer::19058"
        String entityType;       // "coche" | "chofer"
        String entityId;         // uppercase ID (coche number or legajo/name)
        String label = "";       // display label fallback
        String lineName = "";
        int codLinea = 0;
        String coche = "";
        String choferNombre = "";
        String choferLegajo = "";
        String bandera = "";
        String desvioRaw = "";
        int desvioSec = 0;
        int serviceNum = 0;
        int turnoIdx = 0;
        String turnoStart = "";
        String turnoEnd = "";
        double lapNum = 0;
        double shiftLaps = 0;
        String shiftLegsJson = "";
        double lat = 0;
        double lng = 0;
        double prevTrailLat = 0;
        double prevTrailLng = 0;
        String lastStopId = "";
        String lastGps = "";
        long lastGpsMs = 0;
        boolean enLineaAhora = false;
        int branchIndex = 0;
        int totalBranches = 2;
        double branchAlong = 0;
        double branchTotalLen = 0;
        double simBranchAlong = 0;
        double simSpeedMps = 5.2;
        long simLastTickMs = 0;
        boolean isSecondHalfOfLap = false;
        int curLegIdxInShift = -1;
        int totalLegsInShift = 0;
        double progress01 = 0.08;
        double lastRenderedProgress01 = -1;
        String lastRenderedSig = "";
        String posLastStop = "";
        String posStreet = "";
        String posStreetIntersection = "";
        String lastGeocodedGridKey = "";
        long lastFallbackSearchMs = 0;
        int notifId;

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("key", key);
                o.put("entityType", entityType);
                o.put("entityId", entityId);
                o.put("label", label);
                o.put("lineName", lineName);
                o.put("codLinea", codLinea);
                o.put("coche", coche);
                o.put("choferNombre", choferNombre);
                o.put("choferLegajo", choferLegajo);
                o.put("bandera", bandera);
                o.put("desvioRaw", desvioRaw);
                o.put("desvioSec", desvioSec);
                o.put("serviceNum", serviceNum);
                o.put("turnoIdx", turnoIdx);
                o.put("turnoStart", turnoStart);
                o.put("turnoEnd", turnoEnd);
                o.put("lapNum", lapNum);
                o.put("shiftLaps", shiftLaps);
                o.put("shiftLegsJson", shiftLegsJson);
                o.put("lat", lat);
                o.put("lng", lng);
                o.put("lastStopId", lastStopId);
                o.put("lastGps", lastGps);
                o.put("lastGpsMs", lastGpsMs);
                o.put("enLineaAhora", enLineaAhora);
                o.put("branchIndex", branchIndex);
                o.put("totalBranches", totalBranches);
                o.put("branchAlong", branchAlong);
                o.put("branchTotalLen", branchTotalLen);
                o.put("isSecondHalfOfLap", isSecondHalfOfLap);
                o.put("curLegIdxInShift", curLegIdxInShift);
                o.put("totalLegsInShift", totalLegsInShift);
                o.put("progress01", progress01);
                o.put("posLastStop", posLastStop);
                o.put("posStreet", posStreet);
                o.put("posStreetIntersection", posStreetIntersection);
                o.put("notifId", notifId);
            } catch (Exception ignored) {}
            return o;
        }

        static FavEntityWatch fromJson(JSONObject o) {
            FavEntityWatch fw = new FavEntityWatch();
            fw.entityType = "chofer".equalsIgnoreCase(o.optString("entityType", o.optString("type", "coche")))
                ? "chofer" : "coche";
            fw.entityId = o.optString("entityId", o.optString("id", "")).trim().toUpperCase(Locale.ROOT);
            fw.key = o.optString("key", "").trim();
            if (fw.key.isEmpty() && !fw.entityId.isEmpty()) {
                fw.key = fw.entityType + "::" + fw.entityId;
            }
            fw.label = o.optString("label", fw.entityId).trim();
            fw.lineName = o.optString("lineName", "").trim();
            fw.codLinea = o.optInt("codLinea", 0);
            fw.coche = o.optString("coche", "coche".equals(fw.entityType) ? fw.entityId : "").trim();
            fw.choferNombre = o.optString("choferNombre", "").trim();
            fw.choferLegajo = o.optString("choferLegajo", "").trim();
            fw.bandera = o.optString("bandera", "").trim();
            fw.desvioRaw = o.optString("desvioRaw", "").trim();
            fw.desvioSec = o.optInt("desvioSec", NativeScheduleLookup.parseDesvioSec(fw.desvioRaw));
            fw.serviceNum = o.optInt("serviceNum", 0);
            fw.turnoIdx = o.optInt("turnoIdx", 0);
            fw.turnoStart = sanitizeScheduledHHMM(o.optString("turnoStart", ""));
            fw.turnoEnd = sanitizeScheduledHHMM(o.optString("turnoEnd", ""));
            fw.lapNum = o.optDouble("lapNum", 0);
            fw.shiftLaps = o.optDouble("shiftLaps", 0);
            fw.shiftLegsJson = o.optString("shiftLegsJson", "");
            fw.lat = o.optDouble("lat", 0);
            fw.lng = o.optDouble("lng", 0);
            fw.lastStopId = o.optString("lastStopId", "").trim().toUpperCase(Locale.ROOT);
            fw.lastGps = o.optString("lastGps", "").trim();
            fw.lastGpsMs = o.optLong("lastGpsMs", parseGpsTimestampMs(fw.lastGps));
            fw.enLineaAhora = o.optBoolean("enLineaAhora", false);
            fw.branchIndex = o.optInt("branchIndex", 0);
            fw.totalBranches = Math.max(1, o.optInt("totalBranches", 2));
            fw.branchAlong = o.optDouble("branchAlong", 0);
            fw.branchTotalLen = o.optDouble("branchTotalLen", 0);
            fw.simBranchAlong = fw.branchAlong;
            fw.simLastTickMs = System.currentTimeMillis();
            fw.isSecondHalfOfLap = o.optBoolean("isSecondHalfOfLap", false);
            fw.curLegIdxInShift = o.optInt("curLegIdxInShift", -1);
            fw.totalLegsInShift = o.optInt("totalLegsInShift", 0);
            fw.progress01 = o.optDouble("progress01", 0.08);
            fw.posLastStop = o.optString("posLastStop", "").trim();
            fw.posStreet = o.optString("posStreet", "").trim();
            fw.posStreetIntersection = o.optString("posStreetIntersection", "").trim();
            fw.notifId = o.optInt("notifId", NOTIF_ID_FAV_BASE + Math.abs(fw.key.hashCode() % 300));
            return fw;
        }
    }

    private NotificationManager notifManager;
    private LocationManager locationManager;
    private AudioManager audioManager;
    private PowerManager.WakeLock wakeLock;
    private PowerManager.WakeLock ttsWakeLock;
    private AudioFocusRequest audioFocusRequest;
    private TextToSpeech tts;
    private volatile boolean ttsReady = false;
    private volatile boolean ttsInitializing = false;
    private final List<String> pendingInitSpeeches = java.util.Collections.synchronizedList(new ArrayList<>());
    private final Map<String, ScheduledFuture<?>> utteranceWatchdogs = new java.util.concurrent.ConcurrentHashMap<>();
    private final Map<String, String> activeUtteranceTexts = new java.util.concurrent.ConcurrentHashMap<>();
    private final Set<String> retriedUtterances = java.util.Collections.synchronizedSet(new HashSet<>());

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final List<ScheduledFuture<?>> scheduledSpeechFutures = java.util.Collections.synchronizedList(new ArrayList<>());
    private ScheduledExecutorService speechExecutor;
    private long lastChimeMs = 0;
    private volatile long lastPollCompletedMs = 0;
    private volatile long lastFavPollMs = 0;

    private ScheduledExecutorService pollExecutor;
    private ScheduledFuture<?> pollFuture;
    private ScheduledFuture<?> simTickerFuture;

    private int activeForegroundNotifId = 0;
    private final long sortBaseEpochMs = System.currentTimeMillis();
    private final List<String> stableArrivalOrder = new ArrayList<>();
    private final Map<String, Integer> stableRankByKey = new HashMap<>();

    // ── Persisted Stop Bells (campanitas en vivo que se actualizan en el lugar) ──
    private final Map<String, WatchAlert> watchedAlerts = java.util.Collections.synchronizedMap(new LinkedHashMap<>());

    // ── Persisted Favorite Cars / Drivers Live Notifications (v3.2.0) ─────────
    private final Map<String, FavEntityWatch> favEntityWatches = java.util.Collections.synchronizedMap(new LinkedHashMap<>());

    // ── Primary Trip State (selected line tracking / Subir / A Bordo) ─────────
    private String phase = "idle"; // idle | waiting | boarding_armed | onboard
    private String apiBase = "https://direct-gps-proxy.tecladotropical.workers.dev";
    private String lineName = "";
    private int codLinea = 0;
    private String coche = "";
    private boolean lockCar = false;
    private String choferNombre = "";
    private String choferLegajo = "";
    private String bandera = "";
    private String desvioHorario = "";
    private String scheduledHHMM = ""; // Hora programada REAL (nunca estimada)

    private String stopId = "";
    private String stopName = "";
    private double stopLat = 0;
    private double stopLng = 0;

    private double initialDistM = 2600;
    private double distM = -1;
    private int etaMin = -1;
    private double primarySimEtaSec = -1;
    private double primarySimSpeedMps = 5.5;
    private long primarySimLastTickMs = 0;
    private long primaryLastRawGpsMs = 0;
    private double primaryLastRawDistM = -1;
    private long primaryLastJsSimMs = 0;
    private Integer lastSpokenEtaMin = null;
    private boolean wasCloseToStop = false;
    private double progress01 = 0.08;
    private double primaryLastRenderedProgress01 = -1;
    private double primaryLastRenderedDistM = -999;
    private int primaryLastRenderedEtaMin = -999;

    private final List<RouteStop> orderedStops = new ArrayList<>();
    private final Set<String> announcedStopIds = new HashSet<>();
    private String rideRole = "passenger"; // "passenger" | "driver"
    private int onboardBranchIdx = 0;
    private boolean onboardHasExplicitBranchIdx = false;
    private double onboardCurrentAlong = 0;
    private int onboardBanderaRollovers = 0;
    private double onboardPhoneLat = 0;
    private double onboardPhoneLng = 0;
    private double onboardPhoneSpeedMps = -1;
    private float onboardPhoneBearing = -1f;
    private float onboardPhoneAccuracyM = -1f;
    private long onboardPhoneGpsMs = 0;
    private double onboardDirAnchorLat = Double.NaN;
    private double onboardDirAnchorLng = Double.NaN;
    private double onboardMoveBearingDeg = Double.NaN;
    private int wrongDirCandIdx = -1;
    private int wrongDirStreak = 0;
    private double wrongDirStartAlong = 0;
    private double wrongDirLastAlong = 0;
    private String driverTripLegsJson = "";
    private int driverActiveLegIdx = 0;
    private String driverLiveDesvioRaw = "";
    private int driverLiveDesvioSec = 0;
    private int nextStopIdx = 0;
    private double prevStopDistRef = 350;
    private double distToNextM = -1;
    private boolean arrivingNow = false;
    private boolean gpsListening = false;

    private boolean minuteByMinute = false;
    private boolean ttsEnabled = false;
    private boolean soundEnabled = true;
    private int leadMin = 3;
    private float ttsSpeechRate = 1.02f;
    private boolean ttsSpeakInDnd = true;
    private String favPosMode = NativePositionFormatter.MODE_STREET_INTERSECTION;
    private String favProgressMode = FAV_PROG_HALF_LAP;

    @Override
    public void onCreate() {
        super.onCreate();
        serviceRunning = true;
        notifManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createNotificationChannels();
        pollExecutor = Executors.newSingleThreadScheduledExecutor();
        speechExecutor = Executors.newSingleThreadScheduledExecutor();
        restorePersistedState();
        initTts();
    }

    private synchronized void ensureWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            if (wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "directgps:LiveBackgroundWakeLock");
                wakeLock.setReferenceCounted(false);
            }
            // Renovar 15 minutos en cada ciclo de sondeo; se libera apenas queda sin tareas activas
            wakeLock.acquire(15 * 60 * 1000L);
        } catch (Exception e) {
            Log.w(TAG, "WakeLock acquire skipped", e);
        }
    }

    private synchronized void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {}
    }

    private synchronized void acquireTtsWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            if (ttsWakeLock == null) {
                ttsWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "directgps:TtsSpeechWakeLock");
                ttsWakeLock.setReferenceCounted(false);
            }
            ttsWakeLock.acquire(25_000L);
        } catch (Exception ignored) {}
    }

    private synchronized void releaseTtsWakeLock() {
        try {
            if (ttsWakeLock != null && ttsWakeLock.isHeld()) {
                ttsWakeLock.release();
            }
        } catch (Exception ignored) {}
    }

    private void restorePersistedState() {
        try {
            SharedPreferences sp = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            JSONObject prefs = new JSONObject(sp.getString(KEY_PREFS_JSON, "{}"));
            if (prefs.has("minuteByMinute")) minuteByMinute = prefs.optBoolean("minuteByMinute", minuteByMinute);
            if (prefs.has("ttsEnabled")) ttsEnabled = prefs.optBoolean("ttsEnabled", ttsEnabled);
            if (prefs.has("soundEnabled")) soundEnabled = prefs.optBoolean("soundEnabled", soundEnabled);
            if (prefs.has("leadMin")) leadMin = Math.max(1, prefs.optInt("leadMin", leadMin));
            if (prefs.has("ttsSpeechRate")) {
                ttsSpeechRate = (float) Math.max(0.75, Math.min(1.35, prefs.optDouble("ttsSpeechRate", 1.02)));
            }
            if (prefs.has("ttsSpeakInDnd")) ttsSpeakInDnd = prefs.optBoolean("ttsSpeakInDnd", true);
            if (prefs.has("favPosMode")) favPosMode = NativePositionFormatter.normalizeMode(prefs.optString("favPosMode", favPosMode));
            if (prefs.has("favProgressMode")) favProgressMode = normalizeFavProgressMode(prefs.optString("favProgressMode", favProgressMode));
            String savedBase = prefs.optString("apiBase", "").trim();
            if (!savedBase.isEmpty()) apiBase = savedBase.replaceAll("/+$", "");

            JSONArray arr = new JSONArray(sp.getString(KEY_WATCHES_JSON, "[]"));
            synchronized (watchedAlerts) {
                watchedAlerts.clear();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    WatchAlert w = WatchAlert.fromJson(o);
                    if (!w.key.isEmpty() && !w.stopId.isEmpty() && !w.lineName.isEmpty()) {
                        watchedAlerts.put(w.key, w);
                    }
                }
            }

            JSONArray favArr = new JSONArray(sp.getString(KEY_FAV_WATCHES_JSON, "[]"));
            synchronized (favEntityWatches) {
                favEntityWatches.clear();
                for (int i = 0; i < favArr.length(); i++) {
                    JSONObject o = favArr.optJSONObject(i);
                    if (o == null) continue;
                    FavEntityWatch fw = FavEntityWatch.fromJson(o);
                    if (!fw.key.isEmpty() && !fw.entityId.isEmpty()) {
                        favEntityWatches.put(fw.key, fw);
                    }
                }
            }

            // Restaurar también el viaje principal (waiting / boarding_armed / onboard)
            JSONObject primary = new JSONObject(sp.getString(KEY_PRIMARY_JSON, "{}"));
            String savedPhase = primary.optString("phase", "idle");
            if (!"idle".equals(savedPhase) && !savedPhase.isEmpty()) {
                phase = savedPhase;
                lineName = primary.optString("lineName", "");
                codLinea = primary.optInt("codLinea", 0);
                coche = primary.optString("coche", "");
                lockCar = primary.optBoolean("lockCar", false);
                choferNombre = primary.optString("choferNombre", "");
                choferLegajo = primary.optString("choferLegajo", "");
                bandera = primary.optString("bandera", "");
                scheduledHHMM = sanitizeScheduledHHMM(primary.optString("scheduledHHMM", ""));
                stopId = primary.optString("stopId", "");
                stopName = primary.optString("stopName", "");
                stopLat = primary.optDouble("stopLat", 0);
                stopLng = primary.optDouble("stopLng", 0);
                initialDistM = Math.max(900, primary.optDouble("initialDistM", 2600));
                distM = primary.optDouble("distM", -1);
                etaMin = primary.optInt("etaMin", -1);
                progress01 = primary.optDouble("progress01", 0.08);
                wasCloseToStop = primary.optBoolean("wasCloseToStop", false);
                if (!primary.isNull("lastSpokenEtaMin") && primary.has("lastSpokenEtaMin")) {
                    lastSpokenEtaMin = primary.optInt("lastSpokenEtaMin");
                }
                nextStopIdx = Math.max(0, primary.optInt("nextStopIdx", 0));
                rideRole = "driver".equalsIgnoreCase(primary.optString("rideRole", "passenger")) ? "driver" : "passenger";
                onboardBranchIdx = Math.max(0, primary.optInt("onboardBranchIdx", 0));
                onboardBanderaRollovers = Math.max(0, primary.optInt("onboardBanderaRollovers", 0));
                driverTripLegsJson = primary.optString("driverTripLegsJson", "");
                driverActiveLegIdx = Math.max(0, primary.optInt("driverActiveLegIdx", 0));
                driverLiveDesvioRaw = primary.optString("driverLiveDesvioRaw", "");
                driverLiveDesvioSec = primary.optInt("driverLiveDesvioSec", 0);
                loadOrderedStopsFromJson(primary.optJSONArray("orderedStops"));
                announcedStopIds.clear();
                JSONArray ann = primary.optJSONArray("announcedStopIds");
                if (ann != null) {
                    for (int i = 0; i < ann.length(); i++) {
                        String id = ann.optString(i, "");
                        if (!id.isEmpty()) announcedStopIds.add(id);
                    }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed restoring persisted state", e);
        }
    }

    private void persistState() {
        try {
            SharedPreferences sp = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            JSONObject prefs = new JSONObject();
            prefs.put("minuteByMinute", minuteByMinute);
            prefs.put("ttsEnabled", ttsEnabled);
            prefs.put("soundEnabled", soundEnabled);
            prefs.put("leadMin", leadMin);
            prefs.put("ttsSpeechRate", ttsSpeechRate);
            prefs.put("ttsSpeakInDnd", ttsSpeakInDnd);
            prefs.put("favPosMode", favPosMode);
            prefs.put("favProgressMode", favProgressMode);
            prefs.put("apiBase", apiBase);

            JSONArray arr = new JSONArray();
            synchronized (watchedAlerts) {
                for (WatchAlert w : watchedAlerts.values()) {
                    arr.put(w.toJson());
                }
            }

            JSONArray favArr = new JSONArray();
            synchronized (favEntityWatches) {
                for (FavEntityWatch fw : favEntityWatches.values()) {
                    favArr.put(fw.toJson());
                }
            }

            JSONObject primary = new JSONObject();
            primary.put("phase", phase);
            if (!"idle".equals(phase)) {
                primary.put("lineName", lineName);
                primary.put("codLinea", codLinea);
                primary.put("coche", coche);
                primary.put("lockCar", lockCar);
                primary.put("choferNombre", choferNombre);
                primary.put("choferLegajo", choferLegajo);
                primary.put("bandera", bandera);
                primary.put("scheduledHHMM", scheduledHHMM);
                primary.put("stopId", stopId);
                primary.put("stopName", stopName);
                primary.put("stopLat", stopLat);
                primary.put("stopLng", stopLng);
                primary.put("initialDistM", initialDistM);
                primary.put("distM", distM);
                primary.put("etaMin", etaMin);
                primary.put("progress01", progress01);
                primary.put("wasCloseToStop", wasCloseToStop);
                primary.put("lastSpokenEtaMin", lastSpokenEtaMin != null ? lastSpokenEtaMin : JSONObject.NULL);
                primary.put("nextStopIdx", nextStopIdx);
                primary.put("rideRole", rideRole);
                primary.put("onboardBranchIdx", onboardBranchIdx);
                primary.put("onboardBanderaRollovers", onboardBanderaRollovers);
                primary.put("driverTripLegsJson", driverTripLegsJson);
                primary.put("driverActiveLegIdx", driverActiveLegIdx);
                primary.put("driverLiveDesvioRaw", driverLiveDesvioRaw);
                primary.put("driverLiveDesvioSec", driverLiveDesvioSec);
                JSONArray stopsArr = new JSONArray();
                for (RouteStop rs : orderedStops) {
                    JSONObject so = new JSONObject();
                    so.put("id", rs.id);
                    so.put("nombre", rs.nombre);
                    so.put("lat", rs.lat);
                    so.put("lng", rs.lng);
                    so.put("along", rs.along);
                    stopsArr.put(so);
                }
                primary.put("orderedStops", stopsArr);
                JSONArray annArr = new JSONArray();
                for (String aid : announcedStopIds) annArr.put(aid);
                primary.put("announcedStopIds", annArr);
            }

            sp.edit()
                .putString(KEY_PREFS_JSON, prefs.toString())
                .putString(KEY_WATCHES_JSON, arr.toString())
                .putString(KEY_FAV_WATCHES_JSON, favArr.toString())
                .putString(KEY_PRIMARY_JSON, primary.toString())
                .apply();

            DirectGpsWidgetProvider.updateAllWidgets(getApplicationContext());
        } catch (Exception e) {
            Log.w(TAG, "Failed persisting state", e);
        }
    }

    private synchronized void initTts() {
        if (ttsInitializing) return;
        ttsInitializing = true;
        ttsReady = false;
        try {
            tts = new TextToSpeech(getApplicationContext(), this);
        } catch (Exception e) {
            ttsInitializing = false;
            Log.w(TAG, "TTS init failed", e);
        }
    }

    private synchronized void reinitTtsEngine() {
        ttsReady = false;
        ttsInitializing = false;
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {}
            tts = null;
        }
        initTts();
    }

    private AudioAttributes buildTtsAudioAttributes() {
        return new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build();
    }

    @Override
    public void onInit(int status) {
        ttsInitializing = false;
        if (status == TextToSpeech.SUCCESS && tts != null) {
            int res = tts.setLanguage(new Locale("es", "AR"));
            if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                res = tts.setLanguage(new Locale("es", "ES"));
            }
            if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                tts.setLanguage(new Locale("es"));
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                try {
                    tts.setAudioAttributes(buildTtsAudioAttributes());
                } catch (Exception ignored) {}
            }
            tts.setSpeechRate(ttsSpeechRate);
            tts.setPitch(1.0f);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override
                public void onStart(String utteranceId) {
                    ScheduledFuture<?> wd = utteranceWatchdogs.remove(utteranceId);
                    if (wd != null) wd.cancel(false);
                }

                @Override
                public void onDone(String utteranceId) {
                    ScheduledFuture<?> wd = utteranceWatchdogs.remove(utteranceId);
                    if (wd != null) wd.cancel(false);
                    activeUtteranceTexts.remove(utteranceId);
                    retriedUtterances.remove(utteranceId);
                    if (activeUtteranceTexts.isEmpty()) {
                        abandonAudioFocus();
                        releaseTtsWakeLock();
                    }
                }

                @Override
                public void onError(String utteranceId) {
                    ScheduledFuture<?> wd = utteranceWatchdogs.remove(utteranceId);
                    if (wd != null) wd.cancel(false);
                    String failedText = activeUtteranceTexts.remove(utteranceId);
                    if (failedText != null && retriedUtterances.add(utteranceId)) {
                        // El motor TTS del SO se había dormido/desvinculado: reinicializar y reintentar 1 vez
                        Log.w(TAG, "TTS utterance error -> recreating engine & retrying");
                        pendingInitSpeeches.add(failedText);
                        reinitTtsEngine();
                        return;
                    }
                    retriedUtterances.remove(utteranceId);
                    if (activeUtteranceTexts.isEmpty()) {
                        abandonAudioFocus();
                        releaseTtsWakeLock();
                    }
                }
            });
            ttsReady = true;
            List<String> copy;
            synchronized (pendingInitSpeeches) {
                copy = new ArrayList<>(pendingInitSpeeches);
                pendingInitSpeeches.clear();
            }
            for (String txt : copy) {
                speakNow(txt, true);
            }
        } else {
            ttsReady = false;
            releaseTtsWakeLock();
        }
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notifManager == null) return;

        NotificationChannel liveChannel = new NotificationChannel(
            CHANNEL_LIVE_SILENT,
            "Seguimiento en vivo (actualización en tiempo real)",
            NotificationManager.IMPORTANCE_LOW
        );
        liveChannel.setDescription("Actualiza en el lugar el avance y los minutos de tus colectivos sin duplicar notificaciones.");
        liveChannel.setSound(null, null);
        liveChannel.enableVibration(false);
        liveChannel.setShowBadge(false);
        notifManager.createNotificationChannel(liveChannel);

        NotificationChannel alertChannel = new NotificationChannel(
            CHANNEL_ALERTS_SOUND,
            "Alertas de arribo y paradas (timbre)",
            NotificationManager.IMPORTANCE_HIGH
        );
        alertChannel.setDescription("Suena con el timbre de tu celular al acercarse un colectivo o llegar a una parada.");
        Uri defaultSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
        alertChannel.setSound(defaultSound, attrs);
        alertChannel.enableVibration(true);
        alertChannel.setVibrationPattern(new long[]{0, 160, 80, 160});
        notifManager.createNotificationChannel(alertChannel);
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean hasAnyActiveWork() {
        return !"idle".equals(phase) || !watchedAlerts.isEmpty() || !favEntityWatches.isEmpty();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Mantener el servicio activo aunque el usuario deslice la app desde recientes (Samsung One UI, MIUI, Android)
        if (hasAnyActiveWork()) {
            persistState();
            ensureWakeLock();
            ensurePollingRunning();
            scheduleWatchdogRestart();
        }
        super.onTaskRemoved(rootIntent);
    }

    private void scheduleWatchdogRestart() {
        try {
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            Intent restartIntent = new Intent(getApplicationContext(), DirectGpsTripService.class);
            restartIntent.setAction(ACTION_RESTORE_WATCHDOG);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? PendingIntent.getForegroundService(getApplicationContext(), 901, restartIntent, flags)
                : PendingIntent.getService(getApplicationContext(), 901, restartIntent, flags);
            long triggerAt = SystemClock.elapsedRealtime() + 1200L;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            }
        } catch (Exception e) {
            Log.w(TAG, "Watchdog restart schedule skipped", e);
        }
    }

    private void scheduleDozeHeartbeat() {
        try {
            if (!hasAnyActiveWork()) return;
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            Intent hbIntent = new Intent(getApplicationContext(), DirectGpsTripService.class);
            hbIntent.setAction(ACTION_HEARTBEAT_POLL);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? PendingIntent.getForegroundService(getApplicationContext(), 902, hbIntent, flags)
                : PendingIntent.getService(getApplicationContext(), 902, hbIntent, flags);
            long triggerAt = SystemClock.elapsedRealtime() + 30_000L;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            }
        } catch (Exception e) {
            Log.d(TAG, "Doze heartbeat schedule skipped: " + e.getMessage());
        }
    }

    private void cancelDozeHeartbeat() {
        try {
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            Intent hbIntent = new Intent(getApplicationContext(), DirectGpsTripService.class);
            hbIntent.setAction(ACTION_HEARTBEAT_POLL);
            int flags = PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? PendingIntent.getForegroundService(getApplicationContext(), 902, hbIntent, flags)
                : PendingIntent.getService(getApplicationContext(), 902, hbIntent, flags);
            if (pi != null) {
                am.cancel(pi);
                pi.cancel();
            }
        } catch (Exception ignored) {}
    }

    private void resumeActiveWorkNow() {
        if (!hasAnyActiveWork()) return;
        ensureWakeLock();
        refreshAllNotificationsAndForeground();
        if ("onboard".equals(phase)) {
            startGpsUpdates();
        }
        ensurePollingRunning();
        scheduleDozeHeartbeat();
        broadcastSnapshot();
        broadcastWatches();
        broadcastFavWatches();
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        if (intent == null) {
            // Reinicio automático del SO (START_STICKY): reanudar campanitas, favoritos y/o viaje activo persistidos
            if (hasAnyActiveWork()) {
                resumeActiveWorkNow();
                return START_STICKY;
            }
            return START_NOT_STICKY;
        }

        String action = intent.getAction();
        JSONObject payload = parsePayload(intent.getStringExtra(EXTRA_PAYLOAD));

        if (ACTION_HEARTBEAT_POLL.equals(action)) {
            if (!hasAnyActiveWork()) restorePersistedState();
            if (hasAnyActiveWork()) {
                ensureWakeLock();
                ensurePollingRunning();
                scheduleDozeHeartbeat();
                // Si el SO durmió el executor por > 18s, disparar un sondeo inmediato despertado por AlarmManager
                if (System.currentTimeMillis() - lastPollCompletedMs > 18_000L && pollExecutor != null && !pollExecutor.isShutdown()) {
                    pollExecutor.execute(this::pollAllTargetsSafe);
                }
                return START_STICKY;
            }
            stopForegroundAndIdle();
            return START_NOT_STICKY;
        } else if (ACTION_ENSURE_ALIVE.equals(action) || ACTION_RESTORE_WATCHDOG.equals(action)) {
            if (!hasAnyActiveWork()) {
                restorePersistedState();
            }
            if (hasAnyActiveWork()) {
                resumeActiveWorkNow();
                return START_STICKY;
            }
            stopForegroundAndIdle();
            return START_NOT_STICKY;
        } else if (ACTION_UPSERT_WATCH.equals(action)) {
            handleUpsertWatch(payload);
        } else if (ACTION_REMOVE_WATCH.equals(action)) {
            String key = intent.getStringExtra(EXTRA_WATCH_KEY);
            if (key == null || key.isEmpty()) key = payload.optString("key", "");
            handleRemoveWatch(key);
        } else if (ACTION_CLEAR_WATCHES.equals(action)) {
            handleClearWatches();
        } else if (ACTION_UPSERT_FAV_WATCH.equals(action)) {
            handleUpsertFavWatch(payload);
        } else if (ACTION_REMOVE_FAV_WATCH.equals(action)) {
            String key = intent.getStringExtra(EXTRA_FAV_KEY);
            if (key == null || key.isEmpty()) key = payload.optString("key", "");
            handleRemoveFavWatch(key);
        } else if (ACTION_CLEAR_FAV_WATCHES.equals(action)) {
            handleClearFavWatches();
        } else if (ACTION_START_WAITING.equals(action)) {
            handleStartWaiting(payload);
        } else if (ACTION_UPDATE_WAITING.equals(action)) {
            handleUpdateWaitingFromJs(payload);
        } else if (ACTION_BOARD.equals(action)) {
            handleRequestBoard(payload, false);
        } else if (ACTION_BOARD_NOW.equals(action)) {
            handleRequestBoard(payload, true);
        } else if (ACTION_BOARD_FROM_WATCH.equals(action)) {
            String key = intent.getStringExtra(EXTRA_WATCH_KEY);
            if (key == null || key.isEmpty()) key = payload.optString("key", "");
            handleBoardFromWatch(key);
        } else if (ACTION_TOGGLE_MIN_BY_MIN.equals(action)) {
            handleToggleMinuteByMinute();
        } else if (ACTION_ALIGHT.equals(action)) {
            handleAlight(false);
        } else if (ACTION_STOP.equals(action)) {
            handleAlight(payload != null && payload.optBoolean("silent", false));
        } else if (ACTION_SYNC_PREFS.equals(action)) {
            applyPrefs(payload);
            persistState();
            if (hasAnyActiveWork()) {
                // Recalcular barras de favoritos inmediatamente si cambió favProgressMode o favPosMode
                long nowMs = System.currentTimeMillis();
                synchronized (favEntityWatches) {
                    for (FavEntityWatch fw : favEntityWatches.values()) {
                        fw.progress01 = computeFavProgress01(fw, favProgressMode, nowMs);
                        fw.lastRenderedProgress01 = -1;
                        fw.lastRenderedSig = "";
                    }
                }
                ensureWakeLock();
                refreshAllNotificationsAndForeground();
                broadcastSnapshot();
            }
        } else if (ACTION_SEND_ALERT.equals(action)) {
            handleStandaloneAlert(payload);
            if (!hasAnyActiveWork()) {
                mainHandler.postDelayed(() -> {
                    if (!hasAnyActiveWork()) stopSelf();
                }, 9000);
                return START_NOT_STICKY;
            }
        } else if (ACTION_SPEAK_ONLY.equals(action)) {
            String txt = payload != null ? payload.optString("text", "") : "";
            long delayMs = payload != null ? payload.optLong("delayMs", 0) : 0;
            if (!txt.isEmpty()) {
                scheduleSpeech(txt, delayMs, false);
            }
            if (!hasAnyActiveWork()) {
                mainHandler.postDelayed(() -> {
                    if (!hasAnyActiveWork()) stopSelf();
                }, delayMs + 9000);
                return START_NOT_STICKY;
            }
        }

        if (!hasAnyActiveWork()) {
            stopForegroundAndIdle();
            return START_NOT_STICKY;
        }
        ensureWakeLock();
        return START_STICKY;
    }

    private void handleToggleMinuteByMinute() {
        minuteByMinute = !minuteByMinute;
        persistState();
        if (hasAnyActiveWork()) {
            ensureWakeLock();
            refreshAllNotificationsAndForeground();
            broadcastSnapshot();
        }
        if (ttsEnabled) {
            scheduleSpeech(
                minuteByMinute ? "Avisos minuto a minuto activados." : "Avisos minuto a minuto desactivados.",
                120,
                false
            );
        }
    }

    private void ensureOrderedStopsLoadedOffline() {
        if (!orderedStops.isEmpty()) return;
        List<RouteDistanceCalculator.StopItem> loaded = RouteDistanceCalculator.loadOrderedStopsForStop(
            this, codLinea, lineName, stopId, stopLat, stopLng
        );
        for (RouteDistanceCalculator.StopItem st : loaded) {
            orderedStops.add(new RouteStop(st.id, st.nombre, st.lat, st.lng, st.along));
        }
    }

    private void handleBoardFromWatch(String key) {
        if (key == null || key.isEmpty()) return;
        WatchAlert w = watchedAlerts.get(key);
        if (w == null) return;
        stopGpsUpdates();
        stopId = w.stopId;
        stopName = w.stopName;
        stopLat = w.stopLat;
        stopLng = w.stopLng;
        lineName = w.lineName;
        codLinea = w.codLinea;
        coche = w.coche != null ? w.coche : "";
        lockCar = w.lockCar;
        choferNombre = w.choferNombre != null ? w.choferNombre : "";
        bandera = w.bandera != null ? w.bandera : "";
        desvioHorario = w.desvioHorario != null ? w.desvioHorario : "";
        scheduledHHMM = w.scheduledHHMM != null ? w.scheduledHHMM : "";
        distM = w.distM;
        initialDistM = w.initialDistM;
        etaMin = w.etaMin;
        primarySimEtaSec = w.simEtaSec;
        primarySimSpeedMps = w.simSpeedMps;
        primarySimLastTickMs = System.currentTimeMillis();
        progress01 = w.progress01;
        wasCloseToStop = w.wasClose;
        orderedStops.clear();
        ensureOrderedStopsLoadedOffline();

        boolean immediate = (etaMin >= 0 && etaMin <= 1) || (distM >= 0 && distM <= 160);
        if (immediate) {
            enterOnboardMode(false);
        } else {
            phase = "boarding_armed";
            persistState();
            ensureWakeLock();
            refreshAllNotificationsAndForeground();
            ensurePollingRunning();
            broadcastSnapshot();
            if (ttsEnabled) {
                scheduleSpeech(
                    "Subir activado para línea " + SpanishTtsFormatter.formatLinea(lineName)
                        + ". Cuando llegue el colectivo te avisaré cada parada.",
                    200,
                    false
                );
            }
        }
    }

    private JSONObject parsePayload(@Nullable String raw) {
        if (raw == null || raw.isEmpty()) return new JSONObject();
        try {
            return new JSONObject(raw);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static String normalizeFavProgressMode(@Nullable String raw) {
        if (FAV_PROG_FULL_LAP.equals(raw)) return FAV_PROG_FULL_LAP;
        if (FAV_PROG_FULL_SHIFT.equals(raw)) return FAV_PROG_FULL_SHIFT;
        return FAV_PROG_HALF_LAP;
    }

    private void applyPrefs(JSONObject p) {
        if (p == null) return;
        if (p.has("minuteByMinute")) minuteByMinute = p.optBoolean("minuteByMinute", minuteByMinute);
        if (p.has("ttsEnabled")) ttsEnabled = p.optBoolean("ttsEnabled", ttsEnabled);
        if (p.has("soundEnabled")) soundEnabled = p.optBoolean("soundEnabled", soundEnabled);
        if (p.has("leadMin")) leadMin = Math.max(1, p.optInt("leadMin", leadMin));
        if (p.has("ttsSpeechRate")) {
            ttsSpeechRate = (float) Math.max(0.75, Math.min(1.35, p.optDouble("ttsSpeechRate", ttsSpeechRate)));
            if (tts != null && ttsReady) {
                try {
                    tts.setSpeechRate(ttsSpeechRate);
                } catch (Exception ignored) {}
            }
        }
        if (p.has("ttsSpeakInDnd")) ttsSpeakInDnd = p.optBoolean("ttsSpeakInDnd", ttsSpeakInDnd);
        if (p.has("favPosMode")) favPosMode = NativePositionFormatter.normalizeMode(p.optString("favPosMode", favPosMode));
        if (p.has("favProgressMode")) favProgressMode = normalizeFavProgressMode(p.optString("favProgressMode", favProgressMode));
        String base = p.optString("apiBase", "").trim();
        if (!base.isEmpty()) apiBase = base.replaceAll("/+$", "");
    }

    // ── Favorite Car / Driver Live Notifications (invencibles en 2° plano · v3.2.0) ──
    private int allocateFavNotifId(String key) {
        int base = NOTIF_ID_FAV_BASE + Math.abs(key.hashCode() % 300);
        while (true) {
            boolean collision = false;
            synchronized (favEntityWatches) {
                for (FavEntityWatch existing : favEntityWatches.values()) {
                    if (!existing.key.equals(key) && existing.notifId == base) {
                        collision = true;
                        break;
                    }
                }
            }
            if (!collision) return base;
            base++;
        }
    }

    private void handleUpsertFavWatch(JSONObject p) {
        if (p == null) return;
        applyPrefs(p);

        String type = "chofer".equalsIgnoreCase(p.optString("entityType", p.optString("type", "coche")))
            ? "chofer" : "coche";
        String id = p.optString("entityId", p.optString("id", "")).trim().toUpperCase(Locale.ROOT);
        if (id.isEmpty()) return;
        String key = p.optString("key", "").trim();
        if (key.isEmpty()) key = type + "::" + id;

        FavEntityWatch fw = favEntityWatches.get(key);
        boolean isNew = (fw == null);
        if (isNew) {
            fw = new FavEntityWatch();
            fw.key = key;
            fw.entityType = type;
            fw.entityId = id;
            fw.notifId = allocateFavNotifId(key);
            favEntityWatches.put(key, fw);
        }

        String lbl = p.optString("label", "").trim();
        if (!lbl.isEmpty()) fw.label = lbl;
        else if (fw.label.isEmpty()) fw.label = "coche".equals(type) ? ("#" + id) : id;

        String ln = p.optString("lineName", "").trim();
        if (!ln.isEmpty()) fw.lineName = ln;
        int cod = p.optInt("codLinea", 0);
        if (cod > 0) fw.codLinea = cod;

        String c = p.optString("coche", "").trim();
        if (!c.isEmpty()) fw.coche = c;
        else if ("coche".equals(type) && fw.coche.isEmpty()) fw.coche = id;

        String drv = p.optString("choferNombre", "").trim();
        if (!drv.isEmpty()) fw.choferNombre = drv;
        String leg = p.optString("choferLegajo", "").trim();
        if (!leg.isEmpty()) fw.choferLegajo = leg;

        String band = p.optString("bandera", "").trim();
        if (!band.isEmpty()) fw.bandera = band;

        String dRaw = p.optString("desvioRaw", "").trim();
        if (!dRaw.isEmpty()) {
            fw.desvioRaw = dRaw;
            fw.desvioSec = NativeScheduleLookup.parseDesvioSec(dRaw);
        }
        if (p.has("desvioSec") && !p.isNull("desvioSec")) {
            fw.desvioSec = p.optInt("desvioSec", fw.desvioSec);
        }

        int srv = p.optInt("serviceNum", 0);
        if (srv > 0) fw.serviceNum = srv;
        int tIdx = p.optInt("turnoIdx", 0);
        if (tIdx > 0) fw.turnoIdx = tIdx;
        String tStart = sanitizeScheduledHHMM(p.optString("turnoStart", ""));
        if (!tStart.isEmpty()) fw.turnoStart = tStart;
        String tEnd = sanitizeScheduledHHMM(p.optString("turnoEnd", ""));
        if (!tEnd.isEmpty()) fw.turnoEnd = tEnd;
        double lap = p.optDouble("lapNum", 0);
        if (Double.isFinite(lap) && lap > 0) fw.lapNum = lap;
        double sLaps = p.optDouble("shiftLaps", 0);
        if (Double.isFinite(sLaps) && sLaps > 0) fw.shiftLaps = sLaps;

        JSONArray legsArr = p.optJSONArray("shiftLegs");
        if (legsArr != null && legsArr.length() > 0) {
            fw.shiftLegsJson = legsArr.toString();
            fw.totalLegsInShift = legsArr.length();
        } else {
            String legsStr = p.optString("shiftLegsJson", "").trim();
            if (!legsStr.isEmpty()) {
                fw.shiftLegsJson = legsStr;
            }
        }
        if (p.has("isSecondHalfOfLap")) fw.isSecondHalfOfLap = p.optBoolean("isSecondHalfOfLap", fw.isSecondHalfOfLap);
        if (p.has("curLegIdxInShift")) fw.curLegIdxInShift = p.optInt("curLegIdxInShift", fw.curLegIdxInShift);
        if (p.has("totalLegsInShift")) {
            int tl = p.optInt("totalLegsInShift", 0);
            if (tl > 0) fw.totalLegsInShift = tl;
        }

        double la = parseDoubleSafe(p.opt("lat"));
        double lnCoord = parseDoubleSafe(p.opt("lng"));
        if (Double.isFinite(la) && Double.isFinite(lnCoord) && (la != 0 || lnCoord != 0)) {
            fw.lat = la;
            fw.lng = lnCoord;
        }
        String sid = p.optString("lastStopId", "").trim().toUpperCase(Locale.ROOT);
        if (!sid.isEmpty()) fw.lastStopId = sid;
        String lgps = p.optString("lastGps", "").trim();
        if (!lgps.isEmpty()) {
            fw.lastGps = lgps;
            long parsedMs = parseGpsTimestampMs(lgps);
            if (parsedMs > 0) fw.lastGpsMs = parsedMs;
        }
        if (p.has("enLineaAhora")) fw.enLineaAhora = p.optBoolean("enLineaAhora", fw.enLineaAhora);

        long nowMs = System.currentTimeMillis();
        // Proyección rápida offline sobre el trazado + horario programado activo + resolución inicial de posición
        RouteDistanceCalculator.UnitRouteProjection proj = null;
        if (fw.lat != 0 || fw.lng != 0) {
            String schedBand = resolveScheduledLegBanderaForTime(fw, nowMs, fw.desvioSec);
            double[] trailLats = (fw.prevTrailLat != 0 || fw.prevTrailLng != 0) ? new double[] { fw.prevTrailLat } : null;
            double[] trailLngs = (fw.prevTrailLat != 0 || fw.prevTrailLng != 0) ? new double[] { fw.prevTrailLng } : null;
            proj = RouteDistanceCalculator.projectUnitOnRouteWithContext(
                this, fw.codLinea, fw.lineName, fw.bandera, fw.bandera, schedBand, trailLats, trailLngs, fw.lat, fw.lng
            );
            if (proj != null) {
                fw.branchIndex = proj.branchIndex;
                fw.totalBranches = Math.max(1, proj.totalBranches);
                fw.branchAlong = proj.along;
                fw.branchTotalLen = proj.totalLen;
                fw.simBranchAlong = proj.along;
                if (!proj.bandera.isEmpty()) fw.bandera = proj.bandera;
            }
            NativePositionFormatter.ResolvedPositions rp = NativePositionFormatter.resolveAll(
                this,
                fw.lastStopId,
                proj != null ? proj.lastPassedStopName : "",
                fw.lat,
                fw.lng,
                false
            );
            if (!rp.lastStop.isEmpty()) fw.posLastStop = rp.lastStop;
            if (!rp.street.isEmpty() && fw.posStreet.isEmpty()) fw.posStreet = rp.street;
            if (!rp.streetIntersection.isEmpty() && fw.posStreetIntersection.isEmpty()) fw.posStreetIntersection = rp.streetIntersection;
        }

        syncFavWatchShiftLeg(fw, nowMs);
        fw.simLastTickMs = nowMs;
        fw.progress01 = computeFavProgress01(fw, favProgressMode, nowMs);
        fw.lastRenderedProgress01 = -1;
        fw.lastRenderedSig = "";

        persistState();
        refreshAllNotificationsAndForeground();
        ensurePollingRunning();
        if (isNew) {
            broadcastFavWatches();
            // Disparar sondeo inmediato (incluyendo Geocoder en segundo plano) para poblar calle exacta al instante
            if (pollExecutor != null && !pollExecutor.isShutdown()) {
                pollExecutor.execute(this::pollAllTargetsSafe);
            }
        }
    }

    private void handleRemoveFavWatch(String key) {
        if (key == null || key.isEmpty()) return;
        FavEntityWatch removed = favEntityWatches.remove(key);
        if (removed != null && notifManager != null) {
            if (removed.notifId == activeForegroundNotifId) {
                activeForegroundNotifId = 0;
            }
            notifManager.cancel(removed.notifId);
        }
        persistState();
        broadcastFavWatches();
        if (hasAnyActiveWork()) {
            refreshAllNotificationsAndForeground();
        } else {
            stopForegroundAndIdle();
        }
    }

    private void handleClearFavWatches() {
        synchronized (favEntityWatches) {
            for (FavEntityWatch fw : favEntityWatches.values()) {
                if (notifManager != null) notifManager.cancel(fw.notifId);
                if (fw.notifId == activeForegroundNotifId) activeForegroundNotifId = 0;
            }
            favEntityWatches.clear();
        }
        persistState();
        broadcastFavWatches();
        if (hasAnyActiveWork()) {
            refreshAllNotificationsAndForeground();
        } else {
            stopForegroundAndIdle();
        }
    }

    private static String normalizeBanderaCmp(@Nullable String raw) {
        if (raw == null) return "";
        return raw.toUpperCase(Locale.ROOT)
            .replace('Á', 'A').replace('É', 'E').replace('Í', 'I')
            .replace('Ó', 'O').replace('Ú', 'U').replace('Ñ', 'N')
            .replaceAll("[^A-Z0-9]+", " ")
            .trim();
    }

    /**
     * Deduce la bandera del tramo programado activo ESTRICTAMENTE por horario + desvío
     * (sin ningún sesgo de la bandera cruda de SmartMovePro).
     */
    private String resolveScheduledLegBanderaForTime(FavEntityWatch fw, long nowMs, int desvioSec) {
        if (fw == null || fw.shiftLegsJson == null || fw.shiftLegsJson.isEmpty()) return "";
        try {
            JSONArray legs = new JSONArray(fw.shiftLegsJson);
            int n = legs.length();
            if (n == 0) return "";
            int nowSec = NativeScheduleLookup.getCurrentArgentinaServiceSec(nowMs);
            int evalSec = nowSec + desvioSec;
            String bestBand = "";
            double bestDist = Double.POSITIVE_INFINITY;
            for (int i = 0; i < n; i++) {
                JSONObject leg = legs.optJSONObject(i);
                if (leg == null) continue;
                int sSec = leg.optInt("startSec", -1);
                int eSec = leg.optInt("endSec", -1);
                if (sSec < 0 || eSec < 0) continue;
                String b = leg.optString("bandera", "").trim();
                if (b.isEmpty()) continue;
                if (evalSec >= sSec && evalSec <= eSec) {
                    return b;
                }
                double d = evalSec < sSec ? (sSec - evalSec) : (evalSec - eSec);
                if (d < bestDist && d <= 480.0) {
                    bestDist = d;
                    bestBand = b;
                }
            }
            return bestBand;
        } catch (Exception ignored) {
            return "";
        }
    }

    /**
     * Sincroniza la vuelta y la media-vuelta (ida/vuelta) del turno activo usando `shiftLegsJson`
     * (si existe) para que la vuelta y la barra de vuelta entera / turno entero avancen de forma
     * 100 % autónoma incluso con la app cerrada.
     */
    private void syncFavWatchShiftLeg(FavEntityWatch fw, long nowMs) {
        if (fw.shiftLegsJson == null || fw.shiftLegsJson.isEmpty()) {
            // Respaldo geométrico: en líneas de 2 ramales, branchIndex impar = segunda media vuelta
            if (fw.totalBranches >= 2) {
                fw.isSecondHalfOfLap = (fw.branchIndex % 2 == 1);
            } else {
                fw.isSecondHalfOfLap = false;
            }
            return;
        }
        try {
            JSONArray legs = new JSONArray(fw.shiftLegsJson);
            int n = legs.length();
            if (n == 0) return;
            fw.totalLegsInShift = n;
            int nowSec = NativeScheduleLookup.getCurrentArgentinaServiceSec(nowMs);
            int evalSec = nowSec + fw.desvioSec;
            String curBand = normalizeBanderaCmp(fw.bandera);

            int bestIdx = -1;
            double bestScore = Double.POSITIVE_INFINITY;
            for (int i = 0; i < n; i++) {
                JSONObject leg = legs.optJSONObject(i);
                if (leg == null) continue;
                int sSec = leg.optInt("startSec", -1);
                int eSec = leg.optInt("endSec", -1);
                if (sSec < 0 || eSec < 0) continue;
                double distSec;
                if (evalSec >= sSec && evalSec <= eSec) {
                    distSec = 0.0;
                } else if (evalSec < sSec) {
                    distSec = sSec - evalSec;
                } else {
                    distSec = evalSec - eSec;
                }
                double bandPenalty = 0.0;
                String legBand = normalizeBanderaCmp(leg.optString("bandera", ""));
                if (!curBand.isEmpty() && !legBand.isEmpty()) {
                    if (curBand.equals(legBand)) {
                        bandPenalty = -90.0;
                    } else {
                        bandPenalty = 120.0;
                    }
                }
                double score = distSec + bandPenalty;
                if (score < bestScore) {
                    bestScore = score;
                    bestIdx = i;
                }
            }
            if (bestIdx >= 0) {
                JSONObject chosen = legs.optJSONObject(bestIdx);
                if (chosen != null) {
                    fw.curLegIdxInShift = bestIdx;
                    double lNum = chosen.optDouble("lapNum", 0);
                    if (Double.isFinite(lNum) && lNum > 0) fw.lapNum = lNum;
                    fw.isSecondHalfOfLap = chosen.optBoolean("isSecondHalf", (bestIdx % 2 == 1));
                }
            }
        } catch (Exception ignored) {}
    }

    /**
     * Calcula el avance (0.03 .. 1.0) de la barra estilo Uber del favorito según la opción elegida en Ajustes:
     *  - "half_lap"   (Media vuelta): avance 0–100 % a lo largo de la bandera actual.
     *  - "full_lap"   (Vuelta entera): 0–50 % ida + 50–100 % vuelta.
     *  - "full_shift" (Turno entero): avance 0–100 % a lo largo de todas las vueltas / horario del turno.
     */
    private static double computeFavProgress01(FavEntityWatch fw, String mode, long nowMs) {
        double halfFrac = (fw.branchTotalLen > 80.0)
            ? Math.max(0.0, Math.min(1.0, fw.simBranchAlong / fw.branchTotalLen))
            : (fw.enLineaAhora ? 0.15 : 0.05);

        // Si el turno ya finalizó y el colectivo no está en línea, marcar 100 % en modo turno entero
        int tStartSec = NativeScheduleLookup.parseHHMMToServiceSec(fw.turnoStart);
        int tEndSec = NativeScheduleLookup.parseHHMMToServiceSec(fw.turnoEnd);
        if (tStartSec >= 0 && tEndSec >= 0 && tEndSec <= tStartSec) {
            tEndSec += 86400;
        }
        int nowSec = NativeScheduleLookup.getCurrentArgentinaServiceSec(nowMs);
        boolean shiftFinished = !fw.enLineaAhora && tEndSec > 0 && nowSec >= tEndSec - 120 && nowSec <= tEndSec + 4 * 3600;

        if (FAV_PROG_FULL_SHIFT.equals(mode)) {
            if (shiftFinished) return 1.0;
            if (fw.totalLegsInShift > 0 && fw.curLegIdxInShift >= 0) {
                double p = (fw.curLegIdxInShift + halfFrac) / (double) fw.totalLegsInShift;
                return Math.max(0.03, Math.min(1.0, p));
            }
            if (fw.shiftLaps > 0.4 && fw.lapNum > 0.4) {
                double totalLegs = Math.max(1.0, fw.shiftLaps * 2.0);
                double fracPart = fw.lapNum - Math.floor(fw.lapNum);
                double legIdx = (fracPart >= 0.35 && fracPart <= 0.65)
                    ? Math.floor(fw.lapNum) * 2.0
                    : (Math.max(1.0, Math.floor(fw.lapNum)) - 1.0) * 2.0 + (fw.isSecondHalfOfLap ? 1.0 : 0.0);
                double p = (legIdx + halfFrac) / totalLegs;
                return Math.max(0.03, Math.min(1.0, p));
            }
            if (tStartSec >= 0 && tEndSec > tStartSec + 600) {
                double p = (double) (nowSec - tStartSec) / (double) (tEndSec - tStartSec);
                return Math.max(0.03, Math.min(1.0, p));
            }
            // Respaldo si aún no se conoce el turno completo: usar vuelta entera
            double fallbackFull = fw.totalBranches <= 1
                ? halfFrac
                : ((fw.isSecondHalfOfLap ? 0.5 : 0.0) + 0.5 * halfFrac);
            return Math.max(0.03, Math.min(1.0, fallbackFull));
        }

        if (FAV_PROG_FULL_LAP.equals(mode)) {
            if (shiftFinished) return 1.0;
            double fullFrac = fw.totalBranches <= 1
                ? halfFrac
                : ((fw.isSecondHalfOfLap ? 0.5 : 0.0) + 0.5 * halfFrac);
            return Math.max(0.03, Math.min(1.0, fullFrac));
        }

        // Modo predeterminado: "half_lap" (cada media vuelta / bandera actual)
        if (shiftFinished) return 1.0;
        return Math.max(0.03, Math.min(1.0, halfFrac));
    }

    // ── Multi-Watch Stop Bells (campanitas en vivo sin duplicados) ────────────
    private int allocateWatchNotifId(String key) {
        int base = NOTIF_ID_WATCH_BASE + Math.abs(key.hashCode() % 500);
        while (true) {
            boolean collision = (base == NOTIF_ID_LIVE_TRIP);
            if (!collision) {
                for (WatchAlert existing : watchedAlerts.values()) {
                    if (!existing.key.equals(key) && existing.notifId == base) {
                        collision = true;
                        break;
                    }
                }
            }
            if (!collision) return base;
            base++;
        }
    }

    private void handleUpsertWatch(JSONObject p) {
        if (p == null) return;
        applyPrefs(p);

        String wStopId = p.optString("stopId", "").trim().toUpperCase(Locale.ROOT);
        String wLine = p.optString("lineName", "").trim();
        String wCoche = p.optString("coche", "").trim();
        boolean wLockCar = p.optBoolean("lockCar", false);
        String key = p.optString("key", "").trim();
        if (key.isEmpty()) {
            key = wLockCar && !wCoche.isEmpty()
                ? (wStopId + "::" + wLine + "::" + wCoche)
                : (wStopId + "::" + wLine);
        }
        if (wStopId.isEmpty() || wLine.isEmpty()) return;

        WatchAlert w = watchedAlerts.get(key);
        boolean isNew = (w == null);
        if (isNew) {
            w = new WatchAlert();
            w.key = key;
            w.notifId = allocateWatchNotifId(key);
            watchedAlerts.put(key, w);
        }

        w.stopId = wStopId;
        String sn = p.optString("stopName", "").trim();
        if (!sn.isEmpty()) w.stopName = sn;
        else if (w.stopName == null || w.stopName.isEmpty()) w.stopName = wStopId;

        double sLat = p.optDouble("stopLat", Double.NaN);
        double sLng = p.optDouble("stopLng", Double.NaN);
        if (Double.isFinite(sLat) && sLat != 0) w.stopLat = sLat;
        if (Double.isFinite(sLng) && sLng != 0) w.stopLng = sLng;

        w.lineName = wLine;
        int wCod = p.optInt("codLinea", 0);
        if (wCod > 0) w.codLinea = wCod;
        w.lockCar = wLockCar;

        double incomingDist = p.optDouble("distM", -1);
        int incomingEta = p.optInt("etaMin", -1);
        double incomingEtaSec = p.optDouble("etaSec", -1);
        double incomingSpeed = p.optDouble("simSpeedMps", -1);
        boolean fromLiveSim = p.optBoolean("fromLiveSim", false);

        String prevCoche = w.coche != null ? w.coche : "";
        String prevDrv = w.choferNombre != null ? w.choferNombre : "";
        String wDrv = p.optString("choferNombre", "").trim();
        boolean cocheChanged = (!isNew && !prevCoche.isEmpty() && !wCoche.isEmpty() && !prevCoche.equals(wCoche));
        boolean driverChanged = (!isNew && !prevDrv.isEmpty() && !wDrv.isEmpty() && !prevDrv.equalsIgnoreCase(wDrv));
        boolean lapRolledOver = (!isNew && w.etaMin >= 0 && w.etaMin <= 3 && incomingEta >= 12);
        boolean unitChanged = cocheChanged || driverChanged || lapRolledOver;

        if (!wCoche.isEmpty()) w.coche = wCoche;
        if (!wDrv.isEmpty()) w.choferNombre = wDrv;
        String wBandera = p.optString("bandera", "").trim();
        String wDesvio = p.optString("desvioHorario", "").trim();
        if (unitChanged) {
            w.scheduledHHMM = "";
            w.desvioHorario = "";
            w.bandera = "";
            w.triggered = false;
            w.lastSpokenEtaMin = null;
            w.wasClose = false;
        }
        if (!wBandera.isEmpty()) w.bandera = wBandera;
        if (!wDesvio.isEmpty()) w.desvioHorario = wDesvio;
        String wSched = sanitizeScheduledHHMM(p.optString("scheduledHHMM", ""));
        if (!wSched.isEmpty()) {
            w.scheduledHHMM = wSched;
        } else if (w.scheduledHHMM == null || w.scheduledHHMM.isEmpty()
            || !NativeScheduleLookup.isScheduledHHMMPlausible(w.scheduledHHMM, incomingEta, w.desvioHorario)) {
            w.scheduledHHMM = NativeScheduleLookup.resolveRealScheduledHHMM(
                this, w.codLinea, w.lineName, w.stopId, w.bandera, incomingEta, w.desvioHorario
            );
        }
        w.leadMin = Math.max(1, p.optInt("leadMin", leadMin));
        w.missingPolls = 0;

        updateWatchMetricsAndMaybeAlert(
            w,
            incomingEta,
            incomingDist,
            incomingEtaSec,
            incomingSpeed,
            0L,
            fromLiveSim,
            isNew || unitChanged
        );

        if (isNew || unitChanged || !fromLiveSim) {
            persistState();
        }
        refreshAllNotificationsAndForeground();
        ensurePollingRunning();
        if (isNew || unitChanged) {
            broadcastWatches();
        }
    }

    private static boolean isDistanceCoherentWithEta(double distMeters, int etaMinutes) {
        if (distMeters < 0) return false;
        if (etaMinutes < 5) return true;
        // Velocidad implícita < 1.3 m/s (< 4.7 km/h) delata un cálculo erróneo en línea recta (parada de enfrente)
        double impliedSpeed = distMeters / (etaMinutes * 60.0);
        return impliedSpeed >= 1.3;
    }

    private static double computeInitialReferenceDist(double currentDist, int etaMinutes) {
        double etaRef = etaMinutes > 0 ? Math.max(1200.0, etaMinutes * 260.0) : 2600.0;
        double base = currentDist > 0 ? Math.max(currentDist * 1.12, etaRef) : etaRef;
        return Math.max(1000.0, Math.min(25000.0, base));
    }

    /**
     * Curva continua C1 basada en simulación EN VIVO (distancia simulada + ETA continuo en segundos).
     * Elimina 100 % los escalones bruscos y solo marca llegada 100 % cuando el SOAP oficial dice "Arribando" (etaMinutes == 0).
     */
    private static double computeSmoothLiveProgress01(double distMeters, double etaSec, int etaMinutes) {
        if (etaMinutes == 0) {
            return 1.0;
        }
        double effEtaSec = etaSec >= 0 ? etaSec : (etaMinutes >= 0 ? etaMinutes * 60.0 : -1);
        double etaProg = effEtaSec >= 0
            ? 1.0 / (1.0 + Math.pow(Math.max(0.0, effEtaSec / 60.0) / 14.0, 1.10))
            : 0.08;
        boolean distOk = distMeters >= 0 && isDistanceCoherentWithEta(distMeters, etaMinutes);
        double distProg = distOk
            ? 1.0 / (1.0 + Math.pow(Math.max(0.0, distMeters) / 3800.0, 1.05))
            : -1.0;
        double raw = distProg >= 0 ? (0.65 * distProg + 0.35 * etaProg) : etaProg;
        return Math.max(0.05, Math.min(0.96, raw));
    }

    private static double easeProgress01(double current, double target, boolean instant) {
        if (instant || !Double.isFinite(current) || current < 0 || Math.abs(target - current) > 0.28) {
            return target;
        }
        double delta = target - current;
        if (delta >= 0) {
            return Math.min(target, current + 0.016);
        }
        // Evitar retrocesos bruscos si el colectivo se detuvo en un semáforo
        return Math.max(target, current - 0.004);
    }

    private static long parseGpsTimestampMs(@Nullable String raw) {
        if (raw == null || raw.trim().isEmpty()) return 0L;
        Matcher m = GPS_STAMP_PATTERN.matcher(raw.trim());
        if (!m.matches()) return 0L;
        try {
            int dd = Integer.parseInt(m.group(1));
            int mm = Integer.parseInt(m.group(2));
            int yyyy = Integer.parseInt(m.group(3));
            int hh = Integer.parseInt(m.group(4));
            int mi = Integer.parseInt(m.group(5));
            int ss = Integer.parseInt(m.group(6));
            Calendar cal = Calendar.getInstance(TimeZone.getTimeZone("GMT-03:00"));
            cal.clear();
            cal.set(yyyy, mm - 1, dd, hh, mi, ss);
            return cal.getTimeInMillis();
        } catch (Exception ignored) {
            return 0L;
        }
    }

    private double resolveRouteDistanceMeters(
        int lineCod,
        String lineLabel,
        String targetStopId,
        double sLat,
        double sLng,
        double bLat,
        double bLng,
        int parsedEta
    ) {
        RouteDistanceCalculator.RouteResult rr = RouteDistanceCalculator.computeRouteDistance(
            this,
            lineCod,
            lineLabel,
            targetStopId,
            sLat,
            sLng,
            bLat,
            bLng,
            parsedEta
        );
        if (rr != null && Double.isFinite(rr.routeMeters) && rr.routeMeters >= 0) {
            return Math.round(rr.routeMeters);
        }
        if (Double.isFinite(bLat) && Double.isFinite(bLng) && Double.isFinite(sLat) && Double.isFinite(sLng) && sLat != 0) {
            double straight = haversineMeters(bLat, bLng, sLat, sLng);
            if (isDistanceCoherentWithEta(straight, parsedEta)) {
                return Math.round(straight);
            }
        }
        return -1;
    }

    private void updateWatchMetricsAndMaybeAlert(
        WatchAlert w,
        int nextEta,
        double nextDist,
        double incomingEtaSec,
        double incomingSpeedMps,
        long rawGpsMs,
        boolean fromLiveSim,
        boolean isInitialOrUnitChange
    ) {
        long now = System.currentTimeMillis();
        int prevEta = w.etaMin;
        int effEta = nextEta >= 0 ? nextEta : w.etaMin;

        if (isInitialOrUnitChange) {
            w.lastRawGpsMs = 0L;
            w.lastRawDistM = -1;
            w.lastRenderedProgress01 = -1;
        }

        if (fromLiveSim) {
            // La app abierta en modo EN VIVO alimenta la simulación exacta de BusSimulator
            w.lastJsSimMs = now;
            if (incomingSpeedMps >= 0.4 && incomingSpeedMps <= 18.0) {
                w.simSpeedMps = incomingSpeedMps;
            }
            if (incomingEtaSec >= 0) {
                w.simEtaSec = incomingEtaSec;
            } else if (nextEta >= 0) {
                w.simEtaSec = nextEta * 60.0;
            }
            if (nextDist >= 0 && isDistanceCoherentWithEta(nextDist, effEta)) {
                if (isInitialOrUnitChange || w.distM < 0 || Math.abs(nextDist - w.distM) > 650.0) {
                    w.distM = nextDist;
                } else {
                    // Seguimiento suave del valor EN VIVO sin micro-saltos
                    w.distM = w.distM * 0.45 + nextDist * 0.55;
                }
                if (isInitialOrUnitChange || w.initialDistM < w.distM) {
                    w.initialDistM = computeInitialReferenceDist(w.distM, effEta);
                }
            } else if (nextDist >= 0 && !isDistanceCoherentWithEta(nextDist, effEta)) {
                if (w.distM >= 0 && !isDistanceCoherentWithEta(w.distM, effEta)) w.distM = -1;
            }
            w.simLastTickMs = now;
        } else {
            // Sondeo autónomo en 2° plano (app minimizada/cerrada): extrapolación EN VIVO continua
            boolean jsSimDriving = (now - w.lastJsSimMs) < 12_000L && !isInitialOrUnitChange;
            if (!jsSimDriving) {
                boolean coherentDist = nextDist >= 0 && isDistanceCoherentWithEta(nextDist, effEta);
                long prevGpsMs = w.lastRawGpsMs;
                long effGpsAgeMs = rawGpsMs > 0 ? Math.max(0L, now - rawGpsMs) : 0L;
                boolean sameStaleFix = (rawGpsMs > 0 && rawGpsMs == prevGpsMs && w.distM >= 0 && !isInitialOrUnitChange);
                boolean silentOver3Min = (rawGpsMs > 0 && effGpsAgeMs >= 180_000L && !isInitialOrUnitChange);
                boolean gpsRecoveredFromGap = (rawGpsMs > 0 && prevGpsMs > 0 && rawGpsMs > prevGpsMs
                    && (rawGpsMs - prevGpsMs) >= 180_000L && effGpsAgeMs < 180_000L);

                if (silentOver3Min && w.scheduledHHMM != null && !w.scheduledHHMM.isEmpty()) {
                    // 3–5 min sin GPS: usar último desvío visto; >= 5 min: estrictamente puntual 00:00 según horario programado
                    boolean strictPunctual = effGpsAgeMs >= 300_000L;
                    double schedRemSec = NativeScheduleLookup.computeScheduleRemainingSec(
                        w.scheduledHHMM, w.desvioHorario, strictPunctual, now
                    );
                    if (schedRemSec >= 0) {
                        w.simEtaSec = w.simEtaSec < 0 ? schedRemSec : (w.simEtaSec * 0.45 + schedRemSec * 0.55);
                        double targetSchedDist = Math.max(effEta <= 0 ? 0.0 : 35.0, schedRemSec * Math.max(2.6, w.simSpeedMps));
                        if (w.distM < 0) {
                            w.distM = targetSchedDist;
                        } else {
                            w.distM = w.distM * 0.65 + targetSchedDist * 0.35;
                        }
                        if (w.initialDistM < w.distM) {
                            w.initialDistM = computeInitialReferenceDist(w.distM, effEta);
                        }
                    }
                } else if (coherentDist && !sameStaleFix) {
                    if (prevGpsMs > 0 && rawGpsMs > prevGpsMs && w.lastRawDistM > 0 && !isInitialOrUnitChange) {
                        double dtGps = (rawGpsMs - prevGpsMs) / 1000.0;
                        if (dtGps >= 8.0 && dtGps <= 220.0) {
                            double measuredSpd = (w.lastRawDistM - nextDist) / dtGps;
                            if (measuredSpd >= 1.2 && measuredSpd <= 15.0) {
                                w.simSpeedMps = w.simSpeedMps * 0.55 + measuredSpd * 0.45;
                            }
                        }
                    } else if (effEta > 0) {
                        double implied = Math.max(2.4, Math.min(10.5, nextDist / (effEta * 60.0)));
                        w.simSpeedMps = isInitialOrUnitChange ? implied : (w.simSpeedMps * 0.65 + implied * 0.35);
                    }
                    double gpsAgeSec = rawGpsMs > 0 ? Math.max(0.0, Math.min(110.0, (now - rawGpsMs) / 1000.0)) : 0.0;
                    double liveDistNow = Math.max(effEta <= 0 ? 0.0 : 35.0, nextDist - gpsAgeSec * w.simSpeedMps);
                    w.lastRawGpsMs = rawGpsMs;
                    w.lastRawDistM = nextDist;

                    if (isInitialOrUnitChange || w.distM < 0 || Math.abs(liveDistNow - w.distM) > 850.0) {
                        w.distM = liveDistNow;
                    } else if (gpsRecoveredFromGap) {
                        // Al volver señal GPS tras ≥ 3 min: corrección suave pero rápida y precisa hacia la posición real
                        w.distM = w.distM * 0.25 + liveDistNow * 0.75;
                    } else {
                        // Convergencia suave por velocidad (cero saltos bruscos!)
                        double errM = w.distM - liveDistNow;
                        double steered = Math.max(1.2, Math.min(14.0, w.simSpeedMps + errM / 18.0));
                        w.simSpeedMps = w.simSpeedMps * 0.4 + steered * 0.6;
                        if (errM > 0) {
                            w.distM = Math.max(effEta <= 0 ? 0.0 : 30.0, w.distM - Math.min(errM * 0.16, 55.0));
                        } else if (errM < -280.0) {
                            w.distM = w.distM - errM * 0.12;
                        }
                    }
                    if (isInitialOrUnitChange || w.initialDistM < w.distM) {
                        w.initialDistM = computeInitialReferenceDist(w.distM, effEta);
                    }
                } else if (nextDist >= 0 && !coherentDist) {
                    if (w.distM >= 0 && !isDistanceCoherentWithEta(w.distM, effEta)) {
                        w.distM = -1;
                    }
                }

                if (nextEta >= 0 && !(silentOver3Min && w.scheduledHHMM != null && !w.scheduledHHMM.isEmpty())) {
                    double targetEtaSec = nextEta == 0 ? 0.0 : Math.max(30.0, nextEta * 60.0 - 20.0);
                    if (isInitialOrUnitChange || w.simEtaSec < 0 || Math.abs(targetEtaSec - w.simEtaSec) > 180.0) {
                        w.simEtaSec = targetEtaSec;
                    } else {
                        w.simEtaSec = w.simEtaSec * 0.72 + targetEtaSec * 0.28;
                    }
                }
                w.simLastTickMs = now;
            }
        }

        if (nextEta >= 0) {
            w.etaMin = nextEta;
            if (w.etaMin <= 1 || (w.distM >= 0 && w.distM <= 250 && w.etaMin <= 3)) {
                w.wasClose = true;
            }
        }

        double targetProg = computeSmoothLiveProgress01(w.distM, w.simEtaSec, w.etaMin);
        w.progress01 = easeProgress01(w.progress01, targetProg, isInitialOrUnitChange);

        if (w.etaMin < 0) return;

        // Evaluar disparo de timbre + TTS sin crear notificación duplicada
        boolean shouldAlert = false;
        if (!w.triggered && w.etaMin <= w.leadMin) {
            w.triggered = true;
            w.lastSpokenEtaMin = w.etaMin;
            shouldAlert = true;
        } else if (minuteByMinute && w.etaMin <= Math.max(w.leadMin, 15)) {
            boolean isLower = (w.lastSpokenEtaMin == null) || (w.etaMin < w.lastSpokenEtaMin);
            boolean reachedNow = (w.etaMin == 0 && (w.lastSpokenEtaMin == null || w.lastSpokenEtaMin != 0));
            if (isLower || reachedNow) {
                w.triggered = true;
                w.lastSpokenEtaMin = w.etaMin;
                shouldAlert = true;
            }
        } else if (prevEta != 0 && w.etaMin == 0 && (w.lastSpokenEtaMin == null || w.lastSpokenEtaMin != 0)) {
            w.triggered = true;
            w.lastSpokenEtaMin = 0;
            shouldAlert = true;
        }

        if (shouldAlert) {
            String speechText = SpanishTtsFormatter.buildArrivalSpeech(
                w.lineName,
                w.coche,
                w.etaMin,
                (w.etaMin == 0 || !minuteByMinute) ? w.stopName : ""
            );
            triggerChimeAndSpeech(speechText);
        }
    }

    private void handleRemoveWatch(String key) {
        if (key == null || key.isEmpty()) return;
        WatchAlert removed = watchedAlerts.remove(key);
        if (removed != null && notifManager != null) {
            if (removed.notifId == activeForegroundNotifId) {
                activeForegroundNotifId = 0;
            }
            notifManager.cancel(removed.notifId);
        }
        persistState();
        broadcastWatches();
        if (hasAnyActiveWork()) {
            refreshAllNotificationsAndForeground();
        } else {
            stopForegroundAndIdle();
        }
    }

    private void handleClearWatches() {
        for (WatchAlert w : watchedAlerts.values()) {
            if (notifManager != null) notifManager.cancel(w.notifId);
        }
        watchedAlerts.clear();
        if (activeForegroundNotifId >= NOTIF_ID_WATCH_BASE) {
            activeForegroundNotifId = 0;
        }
        persistState();
        broadcastWatches();
        if (hasAnyActiveWork()) {
            refreshAllNotificationsAndForeground();
        } else {
            stopForegroundAndIdle();
        }
    }

    private boolean isDuplicateOfPrimaryWaiting(WatchAlert w) {
        if (!"waiting".equals(phase) && !"boarding_armed".equals(phase)) return false;
        return w.stopId.equals(stopId) && w.lineName.equalsIgnoreCase(lineName);
    }

    // ── Primary Trip Tracking (Selected Line / Subir / A Bordo) ───────────────
    private void loadOrderedStopsFromJson(@Nullable JSONArray arr) {
        if (arr == null || arr.length() == 0) return;
        orderedStops.clear();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            String id = o.optString("id", "").trim().toUpperCase(Locale.ROOT);
            String nom = o.optString("nombre", o.optString("cleanName", id));
            double la = o.optDouble("lat", Double.NaN);
            double ln = o.optDouble("lng", Double.NaN);
            double al = o.optDouble("along", 0);
            if (!id.isEmpty() && Double.isFinite(la) && Double.isFinite(ln)) {
                orderedStops.add(new RouteStop(id, nom, la, ln, al));
            }
        }
    }

    private void handleStartWaiting(JSONObject p) {
        stopGpsUpdates();
        applyPrefs(p);

        String newStopId = p.optString("stopId", stopId).trim().toUpperCase(Locale.ROOT);
        String newLine = p.optString("lineName", lineName).trim();
        boolean sameTarget = ("waiting".equals(phase) || "boarding_armed".equals(phase))
            && newStopId.equals(stopId)
            && newLine.equals(lineName);

        phase = sameTarget ? phase : "waiting";

        stopId = newStopId;
        stopName = p.optString("stopName", stopId);
        stopLat = p.optDouble("stopLat", stopLat);
        stopLng = p.optDouble("stopLng", stopLng);

        lineName = newLine;
        codLinea = p.optInt("codLinea", codLinea);
        lockCar = p.optBoolean("lockCar", false);
        String prevCoche = coche;
        coche = p.optString("coche", "").trim();
        boolean cocheChanged = sameTarget && !prevCoche.isEmpty() && !coche.isEmpty() && !prevCoche.equals(coche);
        choferNombre = p.optString("choferNombre", "").trim();
        choferLegajo = p.optString("choferLegajo", "").trim();
        bandera = p.optString("bandera", "").trim();
        desvioHorario = p.optString("desvioHorario", "").trim();
        scheduledHHMM = sanitizeScheduledHHMM(p.optString("scheduledHHMM", ""));

        loadOrderedStopsFromJson(p.optJSONArray("orderedStops"));

        if (!sameTarget || cocheChanged) {
            lastSpokenEtaMin = null;
            wasCloseToStop = false;
            initialDistM = 2600;
            etaMin = -1;
            distM = -1;
            primarySimEtaSec = -1;
            primarySimSpeedMps = 5.5;
            primaryLastRawGpsMs = 0L;
            primaryLastRawDistM = -1;
            primaryLastRenderedProgress01 = -1;
            progress01 = 0.08;
        }

        double incomingDist = p.optDouble("distM", -1);
        int incomingEta = p.optInt("etaMin", -1);
        double incomingEtaSec = p.optDouble("etaSec", -1);
        double incomingSpeed = p.optDouble("simSpeedMps", -1);
        boolean fromLiveSim = p.optBoolean("fromLiveSim", false);
        if (scheduledHHMM.isEmpty() && incomingEta >= 0) {
            scheduledHHMM = NativeScheduleLookup.resolveRealScheduledHHMM(
                this, codLinea, lineName, stopId, bandera, incomingEta, desvioHorario
            );
        }
        processWaitingUpdate(incomingEta, incomingDist, incomingEtaSec, incomingSpeed, 0L, fromLiveSim, !sameTarget || cocheChanged);

        persistState();
        ensurePollingRunning();
    }

    private void handleUpdateWaitingFromJs(JSONObject p) {
        if (!"waiting".equals(phase) && !"boarding_armed".equals(phase)) return;
        applyPrefs(p);

        double incomingDist = p.optDouble("distM", -1);
        int incomingEta = p.optInt("etaMin", -1);
        double incomingEtaSec = p.optDouble("etaSec", -1);
        double incomingSpeed = p.optDouble("simSpeedMps", -1);
        boolean fromLiveSim = p.optBoolean("fromLiveSim", false);

        String prevCoche = coche != null ? coche : "";
        String prevDrv = choferNombre != null ? choferNombre : "";
        String newCoche = p.optString("coche", "").trim();
        String newChofer = p.optString("choferNombre", "").trim();
        String newBandera = p.optString("bandera", "").trim();
        String newDesvio = p.optString("desvioHorario", "").trim();
        boolean cocheChanged = !prevCoche.isEmpty() && !newCoche.isEmpty() && !prevCoche.equals(newCoche);
        boolean driverChanged = !prevDrv.isEmpty() && !newChofer.isEmpty() && !prevDrv.equalsIgnoreCase(newChofer);
        boolean lapRolledOver = (etaMin >= 0 && etaMin <= 3 && incomingEta >= 12);
        boolean unitChanged = cocheChanged || driverChanged || lapRolledOver;

        if (!newCoche.isEmpty()) coche = newCoche;
        if (!newChofer.isEmpty()) choferNombre = newChofer;
        if (unitChanged) {
            scheduledHHMM = "";
            desvioHorario = "";
            lastSpokenEtaMin = null;
            wasCloseToStop = false;
        }
        if (!newBandera.isEmpty()) bandera = newBandera;
        if (!newDesvio.isEmpty()) desvioHorario = newDesvio;
        String newSched = sanitizeScheduledHHMM(p.optString("scheduledHHMM", ""));
        if (!newSched.isEmpty()) {
            scheduledHHMM = newSched;
        } else if (scheduledHHMM == null || scheduledHHMM.isEmpty()
            || !NativeScheduleLookup.isScheduledHHMMPlausible(scheduledHHMM, incomingEta, desvioHorario)) {
            scheduledHHMM = NativeScheduleLookup.resolveRealScheduledHHMM(
                this, codLinea, lineName, stopId, bandera, incomingEta, desvioHorario
            );
        }
        loadOrderedStopsFromJson(p.optJSONArray("orderedStops"));

        processWaitingUpdate(incomingEta, incomingDist, incomingEtaSec, incomingSpeed, 0L, fromLiveSim, unitChanged);
    }

    private void processWaitingUpdate(
        int nextEta,
        double nextDist,
        double incomingEtaSec,
        double incomingSpeedMps,
        long rawGpsMs,
        boolean fromLiveSim,
        boolean isInitialOrUnitChange
    ) {
        long now = System.currentTimeMillis();
        int prevEta = etaMin;
        int effEta = nextEta >= 0 ? nextEta : etaMin;

        if (isInitialOrUnitChange) {
            primaryLastRawGpsMs = 0L;
            primaryLastRawDistM = -1;
            primaryLastRenderedProgress01 = -1;
        }

        if (fromLiveSim) {
            primaryLastJsSimMs = now;
            if (incomingSpeedMps >= 0.4 && incomingSpeedMps <= 18.0) {
                primarySimSpeedMps = incomingSpeedMps;
            }
            if (incomingEtaSec >= 0) {
                primarySimEtaSec = incomingEtaSec;
            } else if (nextEta >= 0) {
                primarySimEtaSec = nextEta * 60.0;
            }
            if (nextDist >= 0 && isDistanceCoherentWithEta(nextDist, effEta)) {
                if (isInitialOrUnitChange || distM < 0 || Math.abs(nextDist - distM) > 650.0) {
                    distM = nextDist;
                } else {
                    distM = distM * 0.45 + nextDist * 0.55;
                }
                if (isInitialOrUnitChange || distM > initialDistM) {
                    initialDistM = computeInitialReferenceDist(distM, effEta);
                }
            } else if (nextDist >= 0 && !isDistanceCoherentWithEta(nextDist, effEta)) {
                if (distM >= 0 && !isDistanceCoherentWithEta(distM, effEta)) distM = -1;
            }
            primarySimLastTickMs = now;
        } else {
            boolean jsSimDriving = (now - primaryLastJsSimMs) < 12_000L && !isInitialOrUnitChange;
            if (!jsSimDriving) {
                boolean coherentDist = nextDist >= 0 && isDistanceCoherentWithEta(nextDist, effEta);
                long prevGpsMs = primaryLastRawGpsMs;
                long effGpsAgeMs = rawGpsMs > 0 ? Math.max(0L, now - rawGpsMs) : 0L;
                boolean sameStaleFix = (rawGpsMs > 0 && rawGpsMs == prevGpsMs && distM >= 0 && !isInitialOrUnitChange);
                boolean silentOver3Min = (rawGpsMs > 0 && effGpsAgeMs >= 180_000L && !isInitialOrUnitChange);
                boolean gpsRecoveredFromGap = (rawGpsMs > 0 && prevGpsMs > 0 && rawGpsMs > prevGpsMs
                    && (rawGpsMs - prevGpsMs) >= 180_000L && effGpsAgeMs < 180_000L);

                if (silentOver3Min && scheduledHHMM != null && !scheduledHHMM.isEmpty()) {
                    boolean strictPunctual = effGpsAgeMs >= 300_000L;
                    double schedRemSec = NativeScheduleLookup.computeScheduleRemainingSec(
                        scheduledHHMM, desvioHorario, strictPunctual, now
                    );
                    if (schedRemSec >= 0) {
                        primarySimEtaSec = primarySimEtaSec < 0 ? schedRemSec : (primarySimEtaSec * 0.45 + schedRemSec * 0.55);
                        double targetSchedDist = Math.max(effEta <= 0 ? 0.0 : 35.0, schedRemSec * Math.max(2.6, primarySimSpeedMps));
                        if (distM < 0) {
                            distM = targetSchedDist;
                        } else {
                            distM = distM * 0.65 + targetSchedDist * 0.35;
                        }
                        if (initialDistM < distM) {
                            initialDistM = computeInitialReferenceDist(distM, effEta);
                        }
                    }
                } else if (coherentDist && !sameStaleFix) {
                    if (prevGpsMs > 0 && rawGpsMs > prevGpsMs && primaryLastRawDistM > 0 && !isInitialOrUnitChange) {
                        double dtGps = (rawGpsMs - prevGpsMs) / 1000.0;
                        if (dtGps >= 8.0 && dtGps <= 220.0) {
                            double measuredSpd = (primaryLastRawDistM - nextDist) / dtGps;
                            if (measuredSpd >= 1.2 && measuredSpd <= 15.0) {
                                primarySimSpeedMps = primarySimSpeedMps * 0.55 + measuredSpd * 0.45;
                            }
                        }
                    } else if (effEta > 0) {
                        double implied = Math.max(2.4, Math.min(10.5, nextDist / (effEta * 60.0)));
                        primarySimSpeedMps = isInitialOrUnitChange ? implied : (primarySimSpeedMps * 0.65 + implied * 0.35);
                    }
                    double gpsAgeSec = rawGpsMs > 0 ? Math.max(0.0, Math.min(110.0, (now - rawGpsMs) / 1000.0)) : 0.0;
                    double liveDistNow = Math.max(effEta <= 0 ? 0.0 : 35.0, nextDist - gpsAgeSec * primarySimSpeedMps);
                    primaryLastRawGpsMs = rawGpsMs;
                    primaryLastRawDistM = nextDist;

                    if (isInitialOrUnitChange || distM < 0 || Math.abs(liveDistNow - distM) > 850.0) {
                        distM = liveDistNow;
                    } else if (gpsRecoveredFromGap) {
                        distM = distM * 0.25 + liveDistNow * 0.75;
                    } else {
                        double errM = distM - liveDistNow;
                        double steered = Math.max(1.2, Math.min(14.0, primarySimSpeedMps + errM / 18.0));
                        primarySimSpeedMps = primarySimSpeedMps * 0.4 + steered * 0.6;
                        if (errM > 0) {
                            distM = Math.max(effEta <= 0 ? 0.0 : 30.0, distM - Math.min(errM * 0.16, 55.0));
                        } else if (errM < -280.0) {
                            distM = distM - errM * 0.12;
                        }
                    }
                    if (isInitialOrUnitChange || distM > initialDistM) {
                        initialDistM = computeInitialReferenceDist(distM, effEta);
                    }
                } else if (nextDist >= 0 && !coherentDist) {
                    if (distM >= 0 && !isDistanceCoherentWithEta(distM, effEta)) distM = -1;
                }

                if (nextEta >= 0 && !(silentOver3Min && scheduledHHMM != null && !scheduledHHMM.isEmpty())) {
                    double targetEtaSec = nextEta == 0 ? 0.0 : Math.max(30.0, nextEta * 60.0 - 20.0);
                    if (isInitialOrUnitChange || primarySimEtaSec < 0 || Math.abs(targetEtaSec - primarySimEtaSec) > 180.0) {
                        primarySimEtaSec = targetEtaSec;
                    } else {
                        primarySimEtaSec = primarySimEtaSec * 0.72 + targetEtaSec * 0.28;
                    }
                }
                primarySimLastTickMs = now;
            }
        }

        if (nextEta >= 0) {
            etaMin = nextEta;
            if (etaMin <= 1 || (distM >= 0 && distM <= 250 && etaMin <= 3)) wasCloseToStop = true;
        }
        double targetProg = computeSmoothLiveProgress01(distM, primarySimEtaSec, etaMin);
        progress01 = easeProgress01(progress01, targetProg, isInitialOrUnitChange);

        // Auto-Subir al llegar el colectivo a la parada (nunca por un coche de la mano de enfrente)
        if ("boarding_armed".equals(phase)
            && ((etaMin >= 0 && etaMin <= 0) || (distM >= 0 && distM <= 95 && (etaMin < 0 || etaMin <= 2)))) {
            enterOnboardMode(true);
            return;
        }

        // Alerta minuto a minuto o llegada a 0 min — ACTUALIZANDO LA MISMA NOTIFICACIÓN EN EL LUGAR
        boolean shouldAlert = false;
        String speechText = "";
        if (minuteByMinute && etaMin >= 0 && etaMin <= 20) {
            boolean isLower = (lastSpokenEtaMin == null)
                ? (etaMin <= Math.max(leadMin, 10))
                : (etaMin < lastSpokenEtaMin);
            boolean reachedNow = (etaMin == 0 && (lastSpokenEtaMin == null || lastSpokenEtaMin != 0));
            if (isLower || reachedNow) {
                lastSpokenEtaMin = etaMin;
                shouldAlert = true;
                speechText = SpanishTtsFormatter.buildArrivalSpeech(
                    lineName, coche, etaMin, etaMin == 0 ? stopName : ""
                );
            }
        } else if (prevEta != 0 && etaMin == 0) {
            shouldAlert = true;
            speechText = SpanishTtsFormatter.buildArrivalSpeech(lineName, coche, 0, stopName);
        }

        refreshAllNotificationsAndForeground();
        if (shouldAlert) {
            triggerChimeAndSpeech(speechText);
        }
        broadcastSnapshot();
    }

    private void resolveInitialOnboardBranchIndex() {
        List<RouteDistanceCalculator.BranchStopsBundle> all = RouteDistanceCalculator.loadAllBranchesForLine(
            this, codLinea, lineName
        );
        if (all.isEmpty()) {
            onboardBranchIdx = 0;
            return;
        }
        // Si la app ya indicó explícitamente el índice exacto de ramal/bandera, respetarlo primero
        if (onboardHasExplicitBranchIdx && onboardBranchIdx >= 0 && onboardBranchIdx < all.size()) {
            RouteDistanceCalculator.BranchStopsBundle chosen = all.get(onboardBranchIdx);
            if (bandera.isEmpty()) bandera = chosen.bandera;
            if (orderedStops.isEmpty()) loadStopsFromBundle(chosen);
            return;
        }
        String normBand = normalizeBanderaCmp(bandera);
        if (!normBand.isEmpty()) {
            // 1) Coincidencia EXACTA primero (evita que "PUERTO" o un prefijo parcial agarre la bandera opuesta)
            for (RouteDistanceCalculator.BranchStopsBundle b : all) {
                String nb = normalizeBanderaCmp(b.bandera);
                if (!nb.isEmpty() && nb.equals(normBand)) {
                    onboardBranchIdx = b.branchIndex;
                    if (orderedStops.isEmpty()) loadStopsFromBundle(b);
                    return;
                }
            }
            // 2) Respaldo por inclusión solo si no hubo coincidencia exacta
            for (RouteDistanceCalculator.BranchStopsBundle b : all) {
                String nb = normalizeBanderaCmp(b.bandera);
                if (!nb.isEmpty() && (nb.contains(normBand) || normBand.contains(nb))) {
                    onboardBranchIdx = b.branchIndex;
                    if (orderedStops.isEmpty()) loadStopsFromBundle(b);
                    return;
                }
            }
        }
        if (!stopId.isEmpty()) {
            for (RouteDistanceCalculator.BranchStopsBundle b : all) {
                for (RouteDistanceCalculator.StopItem st : b.orderedStops) {
                    if (stopId.equalsIgnoreCase(st.id)) {
                        onboardBranchIdx = b.branchIndex;
                        if (bandera.isEmpty()) bandera = b.bandera;
                        if (orderedStops.isEmpty()) loadStopsFromBundle(b);
                        return;
                    }
                }
            }
        }
        onboardBranchIdx = 0;
        if (bandera.isEmpty()) bandera = all.get(0).bandera;
        if (orderedStops.isEmpty()) loadStopsFromBundle(all.get(0));
    }

    private void loadStopsFromBundle(RouteDistanceCalculator.BranchStopsBundle b) {
        orderedStops.clear();
        for (RouteDistanceCalculator.StopItem st : b.orderedStops) {
            orderedStops.add(new RouteStop(st.id, st.nombre, st.lat, st.lng, st.along));
        }
    }

    private void handleRequestBoard(JSONObject p, boolean immediate) {
        onboardHasExplicitBranchIdx = false;
        if (p != null) {
            applyPrefs(p);
            String l = p.optString("lineName", "").trim();
            if (!l.isEmpty()) lineName = l;
            if (p.has("codLinea") && p.optInt("codLinea", 0) > 0) codLinea = p.optInt("codLinea", codLinea);
            String c = p.optString("coche", "").trim();
            if (!c.isEmpty()) coche = c;
            String dr = p.optString("choferNombre", "").trim();
            if (!dr.isEmpty()) choferNombre = dr;
            String bd = p.optString("bandera", "").trim();
            if (!bd.isEmpty()) bandera = bd;
            String sc = sanitizeScheduledHHMM(p.optString("scheduledHHMM", ""));
            if (!sc.isEmpty()) scheduledHHMM = sc;
            String sId = p.optString("stopId", "").trim().toUpperCase(Locale.ROOT);
            if (!sId.isEmpty()) stopId = sId;
            String sNom = p.optString("stopName", "").trim();
            if (!sNom.isEmpty()) stopName = sNom;
            String role = p.optString("rideRole", "").trim().toLowerCase(Locale.ROOT);
            if ("driver".equals(role) || "passenger".equals(role)) {
                rideRole = role;
            }
            if (p.has("branchIdx") && !p.isNull("branchIdx")) {
                int parsedIdx = p.optInt("branchIdx", -1);
                if (parsedIdx >= 0) {
                    onboardBranchIdx = parsedIdx;
                    onboardHasExplicitBranchIdx = true;
                }
            }
            JSONArray legs = p.optJSONArray("driverTripLegs");
            if (legs != null && legs.length() > 0) {
                driverTripLegsJson = legs.toString();
                driverActiveLegIdx = 0;
            }
            String dRaw = p.optString("driverDesvioRaw", "").trim();
            if (!dRaw.isEmpty()) {
                driverLiveDesvioRaw = dRaw;
                driverLiveDesvioSec = p.optInt("driverDesvioSec", NativeScheduleLookup.parseDesvioSec(dRaw));
            }
            loadOrderedStopsFromJson(p.optJSONArray("orderedStops"));
        }
        ensureOrderedStopsLoadedOffline();

        boolean isDriver = "driver".equals(rideRole);
        boolean arrivingSoon = immediate
            || isDriver
            || "idle".equals(phase)
            || "boarding_armed".equals(phase)
            || (etaMin >= 0 && etaMin <= 1)
            || (distM >= 0 && distM <= 160);

        if (arrivingSoon) {
            enterOnboardMode(false);
            return;
        }

        phase = "boarding_armed";
        persistState();
        ensureWakeLock();
        refreshAllNotificationsAndForeground();
        broadcastSnapshot();
        if (ttsEnabled) {
            scheduleSpeech(
                "Subir activado para línea " + SpanishTtsFormatter.formatLinea(lineName)
                    + ". Cuando llegue el colectivo te avisaré cada parada.",
                200,
                false
            );
        }
    }

    private void enterOnboardMode(boolean auto) {
        phase = "onboard";
        announcedStopIds.clear();
        arrivingNow = false;
        distToNextM = -1;
        progress01 = 0;
        onboardCurrentAlong = 0;
        onboardBanderaRollovers = 0;
        onboardPhoneAccuracyM = -1f;
        onboardDirAnchorLat = Double.NaN;
        onboardDirAnchorLng = Double.NaN;
        onboardMoveBearingDeg = Double.NaN;
        wrongDirCandIdx = -1;
        wrongDirStreak = 0;
        wrongDirStartAlong = 0;
        wrongDirLastAlong = 0;
        resolveInitialOnboardBranchIndex();

        nextStopIdx = 0;
        if (!orderedStops.isEmpty()) {
            int foundIdx = -1;
            if (!stopId.isEmpty()) {
                for (int i = 0; i < orderedStops.size(); i++) {
                    if (stopId.equals(orderedStops.get(i).id)) {
                        foundIdx = i;
                        break;
                    }
                }
            }
            if (foundIdx >= 0) {
                announcedStopIds.add(orderedStops.get(foundIdx).id);
                onboardCurrentAlong = orderedStops.get(foundIdx).along;
                nextStopIdx = Math.min(orderedStops.size() - 1, foundIdx + 1);
                if (nextStopIdx > foundIdx) {
                    prevStopDistRef = Math.max(
                        120,
                        haversineMeters(
                            orderedStops.get(foundIdx).lat, orderedStops.get(foundIdx).lng,
                            orderedStops.get(nextStopIdx).lat, orderedStops.get(nextStopIdx).lng
                        )
                    );
                }
            } else {
                nextStopIdx = Math.min(orderedStops.size() - 1, 1);
            }
        }

        persistState();
        ensureWakeLock();
        refreshAllNotificationsAndForeground();
        startGpsUpdates();
        if ("driver".equals(rideRole)) {
            ensurePollingRunning();
        } else if (watchedAlerts.isEmpty() && favEntityWatches.isEmpty()) {
            stopWaitingPoller();
        }
        broadcastSnapshot();

        String nextClean = nextStopIdx < orderedStops.size() ? orderedStops.get(nextStopIdx).cleanName : "";
        boolean isDriver = "driver".equals(rideRole);
        String speech;
        if (isDriver) {
            speech = "Modo chofer activado en línea " + SpanishTtsFormatter.formatLinea(lineName)
                + (coche.isEmpty() ? "" : ", coche " + SpanishTtsFormatter.formatCoche(coche))
                + ". Guiando con el G P S del celular en tiempo real.";
        } else if (auto) {
            speech = "El colectivo llegó. Modo pasajero a bordo activado en línea " + SpanishTtsFormatter.formatLinea(lineName)
                + (nextClean.isEmpty() ? "." : ". Próxima parada, " + nextClean + ".");
        } else {
            speech = "Modo pasajero a bordo activado en línea " + SpanishTtsFormatter.formatLinea(lineName)
                + (coche.isEmpty() ? "" : ", coche " + SpanishTtsFormatter.formatCoche(coche))
                + (nextClean.isEmpty() ? "." : ". Próxima parada, " + nextClean + ".");
        }

        if (auto) {
            triggerChimeAndSpeech(speech);
        } else if (ttsEnabled) {
            scheduleSpeech(speech, 250, false);
        }
    }

    private void handleAlight(boolean silent) {
        boolean wasOnboard = "onboard".equals(phase);
        boolean wasDriver = "driver".equals(rideRole);
        stopGpsUpdates();
        phase = "idle";
        rideRole = "passenger";
        arrivingNow = false;
        announcedStopIds.clear();
        onboardCurrentAlong = 0;
        onboardBanderaRollovers = 0;
        onboardPhoneLat = 0;
        onboardPhoneLng = 0;
        onboardPhoneSpeedMps = -1;
        onboardPhoneBearing = -1f;
        onboardPhoneGpsMs = 0;
        driverTripLegsJson = "";
        driverActiveLegIdx = 0;
        driverLiveDesvioRaw = "";
        driverLiveDesvioSec = 0;
        lastKnownSnapshot = null;

        if (notifManager != null) {
            notifManager.cancel(NOTIF_ID_LIVE_TRIP);
        }
        if (activeForegroundNotifId == NOTIF_ID_LIVE_TRIP) {
            activeForegroundNotifId = 0;
        }
        persistState();
        broadcastSnapshot();

        if (!silent && ttsEnabled) {
            String msg = wasOnboard
                ? (wasDriver ? "Saliste del modo chofer." : "Bajaste del colectivo. Modo viaje finalizado.")
                : "Seguimiento detenido.";
            speakNow(msg, false);
        }

        if (hasAnyActiveWork()) {
            ensureWakeLock();
            refreshAllNotificationsAndForeground();
            ensurePollingRunning();
        } else {
            stopForegroundAndIdle();
        }
    }

    private void stopForegroundAndIdle() {
        stopWaitingPoller();
        stopGpsUpdates();
        cancelDozeHeartbeat();
        releaseWakeLock();
        releaseTtsWakeLock();
        activeForegroundNotifId = 0;
        stableArrivalOrder.clear();
        stableRankByKey.clear();
        if (notifManager != null) {
            notifManager.cancel(NOTIF_ID_GROUP_SUMMARY);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        mainHandler.postDelayed(() -> {
            if (!hasAnyActiveWork()) stopSelf();
        }, 4500);
    }

    private void handleStandaloneAlert(JSONObject p) {
        String title = p.optString("title", "DIRECT GPS");
        String body = p.optString("body", "");
        String speech = p.optString("speechText", "");
        boolean playSound = p.optBoolean("playSound", true);
        boolean speakAfter = p.optBoolean("speakAfterChime", ttsEnabled);
        int notifId = NOTIF_ID_ALERT_BASE + 10 + Math.abs(p.optString("tag", "alert").hashCode() % 40);

        if (notifManager != null) {
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_LIVE_SILENT)
                .setSmallIcon(R.drawable.ic_stat_bus)
                .setContentTitle(title)
                .setContentText(body.split("\n")[0])
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setSilent(true)
                .setContentIntent(buildOpenAppIntent(null));
            notifManager.notify(notifId, b.build());
        }
        if (playSound) {
            playDeviceNotificationChime();
        }
        if (speakAfter && !speech.isEmpty()) {
            scheduleSpeech(speech, playSound ? 950 : 0, true);
        }
    }

    // ── Grouped 10-Second Background Poller + 1.5-Second EN VIVO Continuous Simulation Ticker ──
    private void ensurePollingRunning() {
        boolean driverOnboard = "onboard".equals(phase) && "driver".equals(rideRole);
        boolean needPolling = !watchedAlerts.isEmpty()
            || !favEntityWatches.isEmpty()
            || driverOnboard
            || "waiting".equals(phase)
            || "boarding_armed".equals(phase);
        if (!needPolling) {
            stopWaitingPoller();
            return;
        }
        ensureWakeLock();
        scheduleDozeHeartbeat();
        if (pollExecutor == null || pollExecutor.isShutdown()) {
            pollExecutor = Executors.newSingleThreadScheduledExecutor();
        }
        if (pollFuture == null || pollFuture.isCancelled() || pollFuture.isDone()) {
            pollFuture = pollExecutor.scheduleWithFixedDelay(this::pollAllTargetsSafe, 2, 10, TimeUnit.SECONDS);
        }
        if (simTickerFuture == null || simTickerFuture.isCancelled() || simTickerFuture.isDone()) {
            simTickerFuture = pollExecutor.scheduleWithFixedDelay(
                () -> mainHandler.post(this::runLiveSimTickOnMain),
                1500,
                1500,
                TimeUnit.MILLISECONDS
            );
        }
    }

    private void stopWaitingPoller() {
        if (pollFuture != null) {
            pollFuture.cancel(false);
            pollFuture = null;
        }
        if (simTickerFuture != null) {
            simTickerFuture.cancel(false);
            simTickerFuture = null;
        }
    }

    /**
     * Devuelve siempre el ETA oficial exacto proveniente del SOAP de Cuando Llega (sin inventar
     * "Arribando" ni descontar minutos por cuenta propia).
     */
    private static int resolveLiveDisplayEtaMin(double simEtaSec, int fallbackEtaMin) {
        return fallbackEtaMin;
    }

    /**
     * Avance continuo cada 1,5 s en modo Simulación EN VIVO:
     * integra la velocidad sobre el trazado del recorrido, actualiza la cuenta regresiva en vivo
     * y desliza suavemente la cápsula del colectivo manteniendo el orden fijo por distancia (sin saltos).
     */
    private void runLiveSimTickOnMain() {
        try {
            if (notifManager == null) return;
            long now = System.currentTimeMillis();

            // 0) En Modo Chofer, recalcular el desvío horario en tiempo real cada 1,5 s incluso detenido en semáforo
            if ("onboard".equals(phase) && "driver".equals(rideRole) && onboardPhoneGpsMs > 0) {
                if (recomputeDriverDesvioFromAlong(onboardCurrentAlong, now, false)) {
                    notifManager.notify(NOTIF_ID_LIVE_TRIP, buildOnboardNotification());
                    broadcastSnapshot();
                }
            }

            // 1) Integrar simulación EN VIVO del seguimiento principal (waiting / boarding_armed)
            boolean primaryActive = "waiting".equals(phase) || "boarding_armed".equals(phase);
            int primaryLiveEta = etaMin;
            if (primaryActive) {
                if (primarySimLastTickMs <= 0) primarySimLastTickMs = now;
                double dt = Math.max(0.2, Math.min(4.0, (now - primarySimLastTickMs) / 1000.0));
                primarySimLastTickMs = now;

                if (distM > 0 && etaMin != 0) {
                    distM = Math.max(30.0, distM - primarySimSpeedMps * dt);
                }
                if (primarySimEtaSec > 0 && etaMin != 0) {
                    primarySimEtaSec = Math.max(25.0, primarySimEtaSec - dt);
                }
                primaryLiveEta = resolveLiveDisplayEtaMin(primarySimEtaSec, etaMin);
                double targetP = computeSmoothLiveProgress01(distM, primarySimEtaSec, primaryLiveEta);
                progress01 = easeProgress01(progress01, targetP, false);
            }

            // 2) Integrar simulación EN VIVO de todas las campanitas activas
            List<WatchAlert> snapshot;
            synchronized (watchedAlerts) {
                snapshot = new ArrayList<>(watchedAlerts.values());
            }
            for (WatchAlert w : snapshot) {
                if (isDuplicateOfPrimaryWaiting(w)) continue;
                if (w.simLastTickMs <= 0) w.simLastTickMs = now;
                double dt = Math.max(0.2, Math.min(4.0, (now - w.simLastTickMs) / 1000.0));
                w.simLastTickMs = now;

                if (w.distM > 0 && w.etaMin != 0) {
                    w.distM = Math.max(30.0, w.distM - w.simSpeedMps * dt);
                }
                if (w.simEtaSec > 0 && w.etaMin != 0) {
                    w.simEtaSec = Math.max(25.0, w.simEtaSec - dt);
                }
                int liveEta = resolveLiveDisplayEtaMin(w.simEtaSec, w.etaMin);
                double targetP = computeSmoothLiveProgress01(w.distM, w.simEtaSec, liveEta);
                w.progress01 = easeProgress01(w.progress01, targetP, false);
            }

            // 2B) Integrar simulación EN VIVO de los choferes/coches favoritos (media vuelta / vuelta entera / turno entero)
            List<FavEntityWatch> favSnapshot;
            synchronized (favEntityWatches) {
                favSnapshot = new ArrayList<>(favEntityWatches.values());
            }
            for (FavEntityWatch fw : favSnapshot) {
                if (fw.simLastTickMs <= 0) fw.simLastTickMs = now;
                double dt = Math.max(0.2, Math.min(4.0, (now - fw.simLastTickMs) / 1000.0));
                fw.simLastTickMs = now;
                if (fw.enLineaAhora && fw.branchTotalLen > 80.0) {
                    fw.simBranchAlong = Math.min(fw.branchTotalLen, fw.simBranchAlong + fw.simSpeedMps * dt);
                }
                double targetFavP = computeFavProgress01(fw, favProgressMode, now);
                fw.progress01 = easeProgress01(fw.progress01, targetFavP, false);
            }

            // 3) Si cambió el orden real por distancia (> 120 m de histéresis), actualizar en bloque
            if (recomputeStableArrivalRanks()) {
                refreshAllNotificationsAndForeground();
                return;
            }

            // 4) Si el orden NO cambió, repintar suavemente en el lugar con rank/when fijos (CERO saltos)
            if (primaryActive && shouldRepaintNotification(
                progress01, primaryLastRenderedProgress01,
                distM, primaryLastRenderedDistM,
                primaryLiveEta, primaryLastRenderedEtaMin
            )) {
                notifManager.notify(NOTIF_ID_LIVE_TRIP, buildPrimaryWaitingNotification());
                primaryLastRenderedProgress01 = progress01;
                primaryLastRenderedDistM = distM;
                primaryLastRenderedEtaMin = primaryLiveEta;
            }

            for (WatchAlert w : snapshot) {
                if (isDuplicateOfPrimaryWaiting(w)) continue;
                int liveEta = resolveLiveDisplayEtaMin(w.simEtaSec, w.etaMin);
                if (shouldRepaintNotification(
                    w.progress01, w.lastRenderedProgress01,
                    w.distM, w.lastRenderedDistM,
                    liveEta, w.lastRenderedEtaMin
                )) {
                    notifManager.notify(w.notifId, buildWatchNotification(w));
                    w.lastRenderedProgress01 = w.progress01;
                    w.lastRenderedDistM = w.distM;
                    w.lastRenderedEtaMin = liveEta;
                }
            }

            for (int i = 0; i < favSnapshot.size(); i++) {
                FavEntityWatch fw = favSnapshot.get(i);
                String sig = buildFavRenderSig(fw);
                if (fw.lastRenderedProgress01 < 0
                    || !sig.equals(fw.lastRenderedSig)
                    || Math.abs(fw.progress01 - fw.lastRenderedProgress01) >= 0.002) {
                    notifManager.notify(fw.notifId, buildFavEntityNotification(fw, i));
                    fw.lastRenderedProgress01 = fw.progress01;
                    fw.lastRenderedSig = sig;
                }
            }
        } catch (Throwable t) {
            Log.d(TAG, "Sim tick skipped", t);
        }
    }

    private static boolean shouldRepaintNotification(
        double prog, double lastProg,
        double dist, double lastDist,
        int eta, int lastEta
    ) {
        if (lastProg < 0 || eta != lastEta) return true;
        if (Math.abs(prog - lastProg) >= 0.0018) return true;
        if (dist >= 0 && lastDist >= 0) {
            double thresh = dist < 1000.0 ? 15.0 : 40.0;
            if (Math.abs(dist - lastDist) >= thresh) return true;
        }
        return false;
    }

    private void pollAllTargetsSafe() {
        try {
            if (hasAnyActiveWork()) {
                ensureWakeLock();
                scheduleDozeHeartbeat();
            }
            pollAllTargetsOnce();
            lastPollCompletedMs = System.currentTimeMillis();
        } catch (Throwable t) {
            // Nunca dejar que una excepción inesperada mate el ScheduledExecutorService
            Log.e(TAG, "Recovered from background poll error", t);
        }
    }

    private void pollAllTargetsOnce() {
        if (apiBase == null || apiBase.isEmpty()) return;

        // 0) Actualizar notificaciones en tiempo real de coches y choferes favoritos (1 sola llamada HTTP global;
        //    de madrugada 01:30–04:20 ART sin colectivos se consulta cada 60s para ahorrar batería y cuota de servidor)
        if (!favEntityWatches.isEmpty()) {
            long favNowMs = System.currentTimeMillis();
            long artMinOfDay = (((favNowMs - 3L * 3600_000L) % 86_400_000L + 86_400_000L) % 86_400_000L) / 60_000L;
            boolean isDeadNight = artMinOfDay >= 90L && artMinOfDay < 260L;
            if (!isDeadNight || lastFavPollMs == 0L || favNowMs - lastFavPollMs >= 60_000L) {
                lastFavPollMs = favNowMs;
                pollFavEntitiesOnce();
            }
        }

        // Recopilar todas las paradas únicas a consultar (1 sola llamada HTTP por parada)
        final Set<String> stopsToQuery = new HashSet<>();
        if (("waiting".equals(phase) || "boarding_armed".equals(phase)) && !stopId.isEmpty()) {
            stopsToQuery.add(stopId);
        }
        final List<String> watchKeysSnapshot;
        synchronized (watchedAlerts) {
            watchKeysSnapshot = new ArrayList<>(watchedAlerts.keySet());
            for (WatchAlert w : watchedAlerts.values()) {
                if (w.stopId != null && !w.stopId.isEmpty()) {
                    stopsToQuery.add(w.stopId);
                }
            }
        }
        if (stopsToQuery.isEmpty()) return;

        final Map<String, JSONArray> arribosByStop = new HashMap<>();
        for (String sid : stopsToQuery) {
            JSONArray arr = fetchStopArribos(sid);
            if (arr != null) {
                arribosByStop.put(sid, arr);
            }
        }
        if (arribosByStop.isEmpty()) return;

        mainHandler.post(() -> {
            // 1) Actualizar seguimiento principal (waiting / boarding_armed)
            if (("waiting".equals(phase) || "boarding_armed".equals(phase)) && arribosByStop.containsKey(stopId)) {
                JSONArray list = arribosByStop.get(stopId);
                JSONObject matched = findMatchingBus(list, lineName, codLinea, coche, lockCar);
                if (matched == null) {
                    if ("boarding_armed".equals(phase) && wasCloseToStop) {
                        enterOnboardMode(true);
                    }
                } else {
                    String prevCoche = coche != null ? coche : "";
                    String prevDrv = choferNombre != null ? choferNombre : "";
                    String bc = matched.optString("identificadorCoche", "").trim();
                    String bDrv = matched.optString("choferNombre", "").trim();
                    int parsedEta = parseEtaMinutes(matched.optString("tiempoRestanteArribo", matched.optString("tiempoRaw", "")));
                    boolean cocheChanged = !prevCoche.isEmpty() && !bc.isEmpty() && !prevCoche.equals(bc);
                    boolean driverChanged = !prevDrv.isEmpty() && !bDrv.isEmpty() && !prevDrv.equalsIgnoreCase(bDrv);
                    boolean lapRolledOver = (etaMin >= 0 && etaMin <= 3 && parsedEta >= 12);
                    boolean unitChanged = cocheChanged || driverChanged || lapRolledOver;

                    int bCod = matched.optInt("codigoLinea", codLinea);
                    if (bCod > 0) codLinea = bCod;
                    double bLat = parseDoubleSafe(matched.opt("latitud"));
                    double bLng = parseDoubleSafe(matched.opt("longitud"));
                    double sLat = stopLat != 0 ? stopLat : parseDoubleSafe(matched.opt("latitudParada"));
                    double sLng = stopLng != 0 ? stopLng : parseDoubleSafe(matched.opt("longitudParada"));
                    long gpsMs = parseGpsTimestampMs(matched.optString("fechaHoraGps", matched.optString("ultimaActualizacion", "")));
                    String desvioRaw = matched.optString("desvioHorario", "").trim();
                    String bBandera = matched.optString("descripcionBandera", matched.optString("descripcionCortaBandera", "")).trim();
                    double calcDist = resolveRouteDistanceMeters(codLinea, lineName, stopId, sLat, sLng, bLat, bLng, parsedEta);

                    if (!bc.isEmpty()) coche = bc;
                    if (!bDrv.isEmpty()) choferNombre = bDrv;
                    if (unitChanged) {
                        scheduledHHMM = "";
                        desvioHorario = "";
                        lastSpokenEtaMin = null;
                        wasCloseToStop = false;
                    }
                    if (!bBandera.isEmpty()) bandera = bBandera;
                    if (!desvioRaw.isEmpty()) desvioHorario = desvioRaw;
                    if (unitChanged || scheduledHHMM == null || scheduledHHMM.isEmpty()
                        || !NativeScheduleLookup.isScheduledHHMMPlausible(scheduledHHMM, parsedEta, desvioHorario)) {
                        scheduledHHMM = NativeScheduleLookup.resolveRealScheduledHHMM(
                            this, codLinea, lineName, stopId, bandera, parsedEta, desvioHorario
                        );
                    }
                    processWaitingUpdate(parsedEta, calcDist, -1, -1, gpsMs, false, unitChanged);
                }
            }

            // 2) Actualizar todas las campanitas activas en el lugar
            boolean watchesChanged = false;
            List<String> toRemove = new ArrayList<>();
            for (String wk : watchKeysSnapshot) {
                WatchAlert w = watchedAlerts.get(wk);
                if (w == null) continue;
                JSONArray list = arribosByStop.get(w.stopId);
                if (list == null) continue;

                JSONObject matched = findMatchingBus(list, w.lineName, w.codLinea, w.coche, w.lockCar);
                if (matched == null) {
                    w.missingPolls++;
                    if (w.wasClose && w.missingPolls >= 2) {
                        toRemove.add(wk);
                    }
                    continue;
                }
                w.missingPolls = 0;
                String prevCoche = w.coche != null ? w.coche : "";
                String prevDrv = w.choferNombre != null ? w.choferNombre : "";
                String bc = matched.optString("identificadorCoche", "").trim();
                String bDrv = matched.optString("choferNombre", "").trim();
                int parsedEta = parseEtaMinutes(matched.optString("tiempoRestanteArribo", matched.optString("tiempoRaw", "")));
                boolean cocheChanged = !prevCoche.isEmpty() && !bc.isEmpty() && !prevCoche.equals(bc);
                boolean driverChanged = !prevDrv.isEmpty() && !bDrv.isEmpty() && !prevDrv.equalsIgnoreCase(bDrv);
                boolean lapRolledOver = (w.etaMin >= 0 && w.etaMin <= 3 && parsedEta >= 12);
                boolean unitChanged = cocheChanged || driverChanged || lapRolledOver;

                int bCod = matched.optInt("codigoLinea", w.codLinea);
                if (bCod > 0) w.codLinea = bCod;
                if (!bc.isEmpty()) w.coche = bc;
                if (!bDrv.isEmpty()) w.choferNombre = bDrv;

                double bLat = parseDoubleSafe(matched.opt("latitud"));
                double bLng = parseDoubleSafe(matched.opt("longitud"));
                double sLat = w.stopLat != 0 ? w.stopLat : parseDoubleSafe(matched.opt("latitudParada"));
                double sLng = w.stopLng != 0 ? w.stopLng : parseDoubleSafe(matched.opt("longitudParada"));
                long gpsMs = parseGpsTimestampMs(matched.optString("fechaHoraGps", matched.optString("ultimaActualizacion", "")));
                String desvioRaw = matched.optString("desvioHorario", "").trim();
                String bBandera = matched.optString("descripcionBandera", matched.optString("descripcionCortaBandera", "")).trim();
                double calcDist = resolveRouteDistanceMeters(w.codLinea, w.lineName, w.stopId, sLat, sLng, bLat, bLng, parsedEta);

                if (unitChanged) {
                    w.scheduledHHMM = "";
                    w.desvioHorario = "";
                    w.bandera = "";
                    w.triggered = false;
                    w.lastSpokenEtaMin = null;
                    w.wasClose = false;
                }
                if (!bBandera.isEmpty()) w.bandera = bBandera;
                if (!desvioRaw.isEmpty()) w.desvioHorario = desvioRaw;
                if (unitChanged || w.scheduledHHMM == null || w.scheduledHHMM.isEmpty()
                    || !NativeScheduleLookup.isScheduledHHMMPlausible(w.scheduledHHMM, parsedEta, w.desvioHorario)) {
                    w.scheduledHHMM = NativeScheduleLookup.resolveRealScheduledHHMM(
                        this, w.codLinea, w.lineName, w.stopId, w.bandera, parsedEta, w.desvioHorario
                    );
                }

                updateWatchMetricsAndMaybeAlert(w, parsedEta, calcDist, -1, -1, gpsMs, false, unitChanged);
                watchesChanged = true;
            }

            for (String rmKey : toRemove) {
                WatchAlert rem = watchedAlerts.remove(rmKey);
                if (rem != null && notifManager != null) {
                    if (rem.notifId == activeForegroundNotifId) activeForegroundNotifId = 0;
                    notifManager.cancel(rem.notifId);
                    watchesChanged = true;
                }
            }

            if (watchesChanged) {
                persistState();
                broadcastWatches();
            }
            if (hasAnyActiveWork()) {
                refreshAllNotificationsAndForeground();
            } else {
                stopForegroundAndIdle();
            }
        });
    }

    @Nullable
    private JSONArray fetchStopArribos(String sid) {
        HttpURLConnection conn = null;
        try {
            String qStop = URLEncoder.encode(sid, "UTF-8");
            URL url = new URL(apiBase + "/api/arribos?idParada=" + qStop + "&codLinea=000");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(7000);
            conn.setReadTimeout(7000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return null;

            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            JSONObject root = new JSONObject(sb.toString());
            JSONObject data = root.optJSONObject("data");
            if (data != null && data.has("arribos")) return data.optJSONArray("arribos");
            if (root.has("arribos")) return root.optJSONArray("arribos");
            return new JSONArray();
        } catch (Exception e) {
            Log.d(TAG, "Background poll failed for " + sid + ": " + e.getMessage());
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static final class FavPollResult {
        final String key;
        final JSONObject matchedUnit;
        final boolean isLiveNow;
        final RouteDistanceCalculator.UnitRouteProjection projection;
        final NativePositionFormatter.ResolvedPositions positions;

        FavPollResult(
            String key,
            @Nullable JSONObject matchedUnit,
            boolean isLiveNow,
            @Nullable RouteDistanceCalculator.UnitRouteProjection projection,
            @Nullable NativePositionFormatter.ResolvedPositions positions
        ) {
            this.key = key;
            this.matchedUnit = matchedUnit;
            this.isLiveNow = isLiveNow;
            this.projection = projection;
            this.positions = positions;
        }
    }

    private void pollFavEntitiesOnce() {
        List<FavEntityWatch> snapshot;
        synchronized (favEntityWatches) {
            if (favEntityWatches.isEmpty()) return;
            snapshot = new ArrayList<>(favEntityWatches.values());
        }

        JSONArray liveUnits = fetchFlotaActivaUnits();
        long nowMs = System.currentTimeMillis();
        final List<FavPollResult> results = new ArrayList<>(snapshot.size());

        for (FavEntityWatch fw : snapshot) {
            JSONObject matched = findMatchingFavUnit(liveUnits, fw);
            boolean isLiveNow = matched != null && matched.optBoolean("enLineaAhora", true);

            if (matched == null && (fw.lastFallbackSearchMs == 0L || nowMs - fw.lastFallbackSearchMs >= 180_000L)) {
                fw.lastFallbackSearchMs = nowMs;
                String q = !fw.entityId.isEmpty() ? fw.entityId : fw.label;
                JSONArray searchRes = fetchFlotaBuscarResults(q);
                matched = findMatchingFavUnit(searchRes, fw);
                if (matched != null) {
                    isLiveNow = matched.optBoolean("enLineaAhora", false);
                }
            }

            int cod = matched != null ? matched.optInt("codigoLinea", fw.codLinea) : fw.codLinea;
            String ln = matched != null
                ? matched.optString("descripcionLinea", fw.lineName).trim()
                : fw.lineName;
            String dirBand = matched != null
                ? matched.optString("dirBandera", "").trim()
                : "";
            String rawBand = matched != null
                ? matched.optString("bandera", matched.optString("lastBandera", fw.bandera)).trim()
                : fw.bandera;
            double la = matched != null
                ? parseDoubleSafe(matched.has("lat") ? matched.opt("lat") : matched.opt("lastLat"))
                : fw.lat;
            double lnCoord = matched != null
                ? parseDoubleSafe(matched.has("lng") ? matched.opt("lng") : matched.opt("lastLng"))
                : fw.lng;
            if (!Double.isFinite(la) || !Double.isFinite(lnCoord) || (la == 0 && lnCoord == 0)) {
                la = fw.lat;
                lnCoord = fw.lng;
            }
            String stopIdHint = matched != null
                ? matched.optString("lastStopId", matched.optString("stopId", fw.lastStopId)).trim().toUpperCase(Locale.ROOT)
                : fw.lastStopId;

            int effDesvSec = fw.desvioSec;
            if (matched != null) {
                String dRawTmp = matched.optString("desvioRaw", matched.optString("lastDesvioRaw", "")).trim();
                if (!dRawTmp.isEmpty()) {
                    effDesvSec = NativeScheduleLookup.parseDesvioSec(dRawTmp);
                } else if (matched.has("desvioSec") || matched.has("lastDesvioSec")) {
                    effDesvSec = matched.optInt("desvioSec", matched.optInt("lastDesvioSec", fw.desvioSec));
                }
            }

            // Construir estela de posiciones GPS recientes (gpsTrail del servidor + posición previa local del servicio)
            List<double[]> trailPts = new ArrayList<>();
            if (fw.prevTrailLat != 0 || fw.prevTrailLng != 0) {
                trailPts.add(new double[] { fw.prevTrailLat, fw.prevTrailLng });
            }
            if (fw.lat != 0 || fw.lng != 0) {
                trailPts.add(new double[] { fw.lat, fw.lng });
            }
            if (matched != null) {
                JSONArray trArr = matched.optJSONArray("gpsTrail");
                if (trArr != null) {
                    for (int ti = 0; ti < trArr.length(); ti++) {
                        JSONObject tp = trArr.optJSONObject(ti);
                        if (tp == null) continue;
                        double tla = parseDoubleSafe(tp.opt("lat"));
                        double tln = parseDoubleSafe(tp.opt("lng"));
                        if (Double.isFinite(tla) && Double.isFinite(tln) && (tla != 0 || tln != 0)) {
                            trailPts.add(new double[] { tla, tln });
                        }
                    }
                }
            }
            double[] trailLats = null;
            double[] trailLngs = null;
            if (!trailPts.isEmpty()) {
                trailLats = new double[trailPts.size()];
                trailLngs = new double[trailPts.size()];
                for (int ti = 0; ti < trailPts.size(); ti++) {
                    trailLats[ti] = trailPts.get(ti)[0];
                    trailLngs[ti] = trailPts.get(ti)[1];
                }
            }

            String schedBand = resolveScheduledLegBanderaForTime(fw, System.currentTimeMillis(), effDesvSec);

            RouteDistanceCalculator.UnitRouteProjection proj = null;
            if (la != 0 || lnCoord != 0) {
                proj = RouteDistanceCalculator.projectUnitOnRouteWithContext(
                    this, cod, ln, dirBand, rawBand, schedBand, trailLats, trailLngs, la, lnCoord
                );
            }

            String gridKey = NativePositionFormatter.computeGridKey(la, lnCoord);
            boolean needGeocode = !gridKey.isEmpty()
                && (!gridKey.equals(fw.lastGeocodedGridKey) || fw.posStreet.isEmpty() || fw.posStreetIntersection.isEmpty());
            NativePositionFormatter.ResolvedPositions positions = NativePositionFormatter.resolveAll(
                this,
                stopIdHint,
                proj != null ? proj.lastPassedStopName : "",
                la,
                lnCoord,
                needGeocode
            );

            results.add(new FavPollResult(fw.key, matched, isLiveNow, proj, positions));
        }

        mainHandler.post(() -> applyFavPollResultsOnMain(results));
    }

    private void applyFavPollResultsOnMain(List<FavPollResult> results) {
        if (results == null || results.isEmpty()) return;
        long nowMs = System.currentTimeMillis();
        boolean anyChanged = false;

        for (FavPollResult r : results) {
            FavEntityWatch fw = favEntityWatches.get(r.key);
            if (fw == null) continue;

            if (r.matchedUnit != null) {
                JSONObject u = r.matchedUnit;
                int cod = u.optInt("codigoLinea", 0);
                if (cod > 0) fw.codLinea = cod;
                String ln = u.optString("descripcionLinea", "").trim();
                if (!ln.isEmpty()) fw.lineName = ln;
                String c = u.optString("coche", "").trim();
                if (!c.isEmpty()) fw.coche = c;
                String drv = u.optString("choferNombre", "").trim();
                if (!drv.isEmpty()) fw.choferNombre = drv;
                String leg = u.optString("choferLegajo", "").trim();
                if (!leg.isEmpty()) fw.choferLegajo = leg;

                String prevBand = fw.bandera;
                String resolvedProjBand = (r.projection != null && r.projection.bandera != null)
                    ? r.projection.bandera.trim()
                    : "";
                String dirBand = u.optString("dirBandera", "").trim();
                String rawBand = u.optString("bandera", u.optString("lastBandera", "")).trim();
                // Priorizar SIEMPRE la bandera deducida por trazado + estela GPS + horario programado
                if (!resolvedProjBand.isEmpty()) {
                    fw.bandera = resolvedProjBand;
                } else if (!dirBand.isEmpty()) {
                    fw.bandera = dirBand;
                } else if (!rawBand.isEmpty()) {
                    fw.bandera = rawBand;
                }

                String dRaw = u.optString("desvioRaw", u.optString("lastDesvioRaw", "")).trim();
                if (!dRaw.isEmpty()) {
                    fw.desvioRaw = dRaw;
                    fw.desvioSec = NativeScheduleLookup.parseDesvioSec(dRaw);
                } else if (u.has("desvioSec") || u.has("lastDesvioSec")) {
                    fw.desvioSec = u.optInt("desvioSec", u.optInt("lastDesvioSec", fw.desvioSec));
                }

                int srv = u.optInt("lastServiceNum", 0);
                if (srv > 0) {
                    fw.serviceNum = srv;
                    int tIdx = u.optInt("lastTurnoIdx", 0);
                    if (tIdx > 0) fw.turnoIdx = tIdx;
                    String tStart = sanitizeScheduledHHMM(u.optString("lastTurnoStart", ""));
                    if (!tStart.isEmpty()) fw.turnoStart = tStart;
                    String tEnd = sanitizeScheduledHHMM(u.optString("lastTurnoEnd", ""));
                    if (!tEnd.isEmpty()) fw.turnoEnd = tEnd;
                    double lap = u.optDouble("lastLapNum", 0);
                    if (Double.isFinite(lap) && lap > 0) fw.lapNum = lap;
                    double sLaps = u.optDouble("lastShiftLaps", 0);
                    if (Double.isFinite(sLaps) && sLaps > 0) fw.shiftLaps = sLaps;
                }

                double la = parseDoubleSafe(u.has("lat") ? u.opt("lat") : u.opt("lastLat"));
                double lnCoord = parseDoubleSafe(u.has("lng") ? u.opt("lng") : u.opt("lastLng"));
                if (Double.isFinite(la) && Double.isFinite(lnCoord) && (la != 0 || lnCoord != 0)) {
                    if ((fw.lat != 0 || fw.lng != 0) && haversineMeters(fw.lat, fw.lng, la, lnCoord) >= 25.0) {
                        fw.prevTrailLat = fw.lat;
                        fw.prevTrailLng = fw.lng;
                    }
                    fw.lat = la;
                    fw.lng = lnCoord;
                }
                String sid = u.optString("lastStopId", u.optString("stopId", "")).trim().toUpperCase(Locale.ROOT);
                if (!sid.isEmpty()) fw.lastStopId = sid;

                String lgps = u.optString("ultimaGps", u.optString("lastGps", "")).trim();
                long prevGpsMs = fw.lastGpsMs;
                if (!lgps.isEmpty()) {
                    fw.lastGps = lgps;
                    long pMs = parseGpsTimestampMs(lgps);
                    if (pMs > 0) fw.lastGpsMs = pMs;
                }
                fw.enLineaAhora = r.isLiveNow;

                boolean banderaChanged = !prevBand.isEmpty() && !fw.bandera.isEmpty()
                    && !normalizeBanderaCmp(prevBand).equals(normalizeBanderaCmp(fw.bandera));

                if (r.projection != null) {
                    double prevAlong = fw.branchAlong;
                    fw.branchIndex = r.projection.branchIndex;
                    fw.totalBranches = Math.max(1, r.projection.totalBranches);
                    fw.branchAlong = r.projection.along;
                    fw.branchTotalLen = r.projection.totalLen;
                    if (!r.projection.bandera.isEmpty()) {
                        fw.bandera = r.projection.bandera;
                    }
                    if (banderaChanged || fw.simBranchAlong <= 0 || Math.abs(r.projection.along - fw.simBranchAlong) > 900.0) {
                        fw.simBranchAlong = r.projection.along;
                    } else {
                        if (prevGpsMs > 0 && fw.lastGpsMs > prevGpsMs) {
                            double dtGps = (fw.lastGpsMs - prevGpsMs) / 1000.0;
                            double dAlong = r.projection.along - prevAlong;
                            if (dtGps >= 8.0 && dtGps <= 180.0 && dAlong > 15.0) {
                                double spd = dAlong / dtGps;
                                if (spd >= 1.2 && spd <= 15.0) {
                                    fw.simSpeedMps = fw.simSpeedMps * 0.55 + spd * 0.45;
                                }
                            }
                        }
                        fw.simBranchAlong = fw.simBranchAlong * 0.35 + r.projection.along * 0.65;
                    }
                }
                anyChanged = true;
            } else {
                if (fw.enLineaAhora) {
                    fw.enLineaAhora = false;
                    anyChanged = true;
                }
            }

            if (r.positions != null) {
                if (!r.positions.lastStop.isEmpty()) fw.posLastStop = r.positions.lastStop;
                if (!r.positions.street.isEmpty()) fw.posStreet = r.positions.street;
                if (!r.positions.streetIntersection.isEmpty()) fw.posStreetIntersection = r.positions.streetIntersection;
                if (!r.positions.gridKey.isEmpty()) fw.lastGeocodedGridKey = r.positions.gridKey;
            }

            syncFavWatchShiftLeg(fw, nowMs);
            fw.simLastTickMs = nowMs;
            double targetProg = computeFavProgress01(fw, favProgressMode, nowMs);
            fw.progress01 = easeProgress01(fw.progress01, targetProg, fw.lastRenderedProgress01 < 0);
        }

        if (anyChanged) {
            persistState();
        }
        if (hasAnyActiveWork()) {
            refreshAllNotificationsAndForeground();
        }
    }

    @Nullable
    private JSONArray fetchFlotaActivaUnits() {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(apiBase + "/api/flota-activa?live=1");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(7000);
            conn.setReadTimeout(7000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return null;

            StringBuilder sb = new StringBuilder(8192);
            try (BufferedReader br = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            JSONObject root = new JSONObject(sb.toString());
            JSONObject data = root.optJSONObject("data");
            if (data != null && data.has("units")) return data.optJSONArray("units");
            if (root.has("units")) return root.optJSONArray("units");
            return new JSONArray();
        } catch (Exception e) {
            Log.d(TAG, "flota-activa poll failed: " + e.getMessage());
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @Nullable
    private JSONArray fetchFlotaBuscarResults(String query) {
        if (query == null || query.trim().isEmpty()) return null;
        HttpURLConnection conn = null;
        try {
            String q = URLEncoder.encode(query.trim(), "UTF-8");
            URL url = new URL(apiBase + "/api/flota-buscar?q=" + q);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(7000);
            conn.setReadTimeout(7000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return null;

            StringBuilder sb = new StringBuilder(4096);
            try (BufferedReader br = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            JSONObject root = new JSONObject(sb.toString());
            JSONObject data = root.optJSONObject("data");
            if (data != null && data.has("results")) return data.optJSONArray("results");
            return new JSONArray();
        } catch (Exception e) {
            Log.d(TAG, "flota-buscar fallback failed: " + e.getMessage());
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @Nullable
    private static JSONObject findMatchingFavUnit(@Nullable JSONArray arr, FavEntityWatch fw) {
        if (arr == null || arr.length() == 0) return null;
        String targetId = fw.entityId != null ? fw.entityId.trim().toUpperCase(Locale.ROOT).replace("#", "") : "";
        String targetLabel = normalizeBanderaCmp(fw.label);
        if (targetId.isEmpty() && targetLabel.isEmpty()) return null;

        JSONObject best = null;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject u = arr.optJSONObject(i);
            if (u == null) continue;
            if ("coche".equals(fw.entityType)) {
                String c = u.optString("coche", u.optString("identificadorCoche", "")).trim().toUpperCase(Locale.ROOT).replace("#", "");
                if (!c.isEmpty() && c.equals(targetId)) {
                    if (best == null || u.optBoolean("enLineaAhora", false)) {
                        best = u;
                        if (u.optBoolean("enLineaAhora", false)) break;
                    }
                }
            } else {
                String leg = u.optString("choferLegajo", "").trim().toUpperCase(Locale.ROOT);
                String nom = normalizeBanderaCmp(u.optString("choferNombre", ""));
                boolean match = (!leg.isEmpty() && leg.equals(targetId))
                    || (!nom.isEmpty() && (nom.equals(normalizeBanderaCmp(targetId)) || (!targetLabel.isEmpty() && nom.equals(targetLabel))));
                if (match) {
                    if (best == null || u.optBoolean("enLineaAhora", false)) {
                        best = u;
                        if (u.optBoolean("enLineaAhora", false)) break;
                    }
                }
            }
        }
        return best;
    }

    @Nullable
    private JSONObject findMatchingBus(JSONArray arribos, String targetLine, int targetCod, String targetCoche, boolean carLocked) {
        if (arribos == null || arribos.length() == 0) return null;
        if (carLocked && targetCoche != null && !targetCoche.isEmpty()) {
            for (int i = 0; i < arribos.length(); i++) {
                JSONObject b = arribos.optJSONObject(i);
                if (b == null || b.optBoolean("esSiguienteVuelta", false)) continue;
                String bc = b.optString("identificadorCoche", "").trim();
                if (targetCoche.equals(bc)) return b;
            }
            return null;
        }
        JSONObject best = null;
        int bestEta = Integer.MAX_VALUE;
        for (int i = 0; i < arribos.length(); i++) {
            JSONObject b = arribos.optJSONObject(i);
            if (b == null || b.optBoolean("esSiguienteVuelta", false)) continue;
            int bCod = b.optInt("codigoLinea", 0);
            String bLine = b.optString("descripcionLinea", "").trim();
            boolean matchLine = (targetCod > 0 && bCod == targetCod)
                || (targetLine != null && !targetLine.isEmpty() && targetLine.equalsIgnoreCase(bLine));
            if (!matchLine) continue;
            int e = parseEtaMinutes(b.optString("tiempoRestanteArribo", b.optString("tiempoRaw", "")));
            int rank = e >= 0 ? e : 999;
            if (best == null || rank < bestEta) {
                best = b;
                bestEta = rank;
            }
        }
        return best;
    }

    private int parseEtaMinutes(String raw) {
        if (raw == null || raw.trim().isEmpty()) return -1;
        String up = raw.toUpperCase(Locale.ROOT);
        if (up.contains("ARRIB") || up.contains("LLEG") || up.contains("AHORA")) return 0;
        Matcher m = ETA_MIN_PATTERN.matcher(up);
        if (m.find()) {
            try {
                return Integer.parseInt(m.group(1));
            } catch (Exception ignored) {
                return -1;
            }
        }
        return -1;
    }

    private static double parseDoubleSafe(@Nullable Object raw) {
        if (raw == null) return Double.NaN;
        if (raw instanceof Number) return ((Number) raw).doubleValue();
        try {
            String s = String.valueOf(raw).trim().replace(',', '.');
            if (s.isEmpty() || "null".equalsIgnoreCase(s)) return Double.NaN;
            return Double.parseDouble(s);
        } catch (Exception e) {
            return Double.NaN;
        }
    }

    // ── Native Android LocationManager for A Bordo Mode (works with app closed!) ──
    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
            == PackageManager.PERMISSION_GRANTED
            || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
    }

    private void startGpsUpdates() {
        stopGpsUpdates();
        if (locationManager == null || !hasLocationPermission()) return;
        boolean isDriver = "driver".equals(rideRole);
        long gpsIntervalMs = isDriver ? 1000L : 2000L;
        float gpsMinDistM = isDriver ? 2f : 6f;
        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, gpsIntervalMs, gpsMinDistM, this, Looper.getMainLooper());
                gpsListening = true;
            }
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, isDriver ? 3000L : 5000L, 12f, this, Looper.getMainLooper());
                gpsListening = true;
            }
        } catch (SecurityException se) {
            Log.w(TAG, "Location permission missing", se);
        }
    }

    private void stopGpsUpdates() {
        if (locationManager != null && gpsListening) {
            try {
                locationManager.removeUpdates(this);
            } catch (Exception ignored) {}
        }
        gpsListening = false;
    }

    private static String formatExactDesvioSec(int sec) {
        int s = Math.max(-5400, Math.min(3600, sec));
        if (s == 0) return "00:00";
        String sign = s > 0 ? "+" : "-";
        int abs = Math.abs(s);
        int mm = abs / 60;
        int ss = abs % 60;
        return String.format(Locale.US, "%s%02d:%02d", sign, mm, ss);
    }

    private static double interpolateLegSchedSec(JSONArray pts, double along, double fallbackSec) {
        if (pts == null || pts.length() == 0) return Double.NaN;
        JSONArray firstPt = pts.optJSONArray(0);
        JSONArray lastPt = pts.optJSONArray(pts.length() - 1);
        if (firstPt == null || lastPt == null) return Double.NaN;
        double firstAlong = firstPt.optDouble(0, 0);
        double lastAlong = lastPt.optDouble(0, 0);
        if (along <= firstAlong) {
            return firstPt.optDouble(1, fallbackSec);
        }
        if (along >= lastAlong) {
            return lastPt.optDouble(1, fallbackSec);
        }
        int lo = 0;
        int hi = pts.length() - 2;
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            JSONArray pNext = pts.optJSONArray(mid + 1);
            if (pNext != null && pNext.optDouble(0, 0) < along) lo = mid + 1;
            else hi = mid;
        }
        JSONArray pa = pts.optJSONArray(lo);
        JSONArray pb = pts.optJSONArray(lo + 1);
        if (pa == null || pb == null) return Double.NaN;
        double aAlong = pa.optDouble(0, 0);
        double bAlong = pb.optDouble(0, aAlong + 1);
        double aSec = pa.optDouble(1, fallbackSec);
        double bSec = pb.optDouble(1, aSec);
        double frac = Math.max(0.0, Math.min(1.0, (along - aAlong) / Math.max(1.0, bAlong - aAlong)));
        return aSec + frac * (bSec - aSec);
    }

    /**
     * Interpola el segundo programado en `along` desde `driverTripLegsJson` y calcula el desvío
     * horario real al segundo exacto para Modo Chofer (incluso con pantalla apagada).
     * Siempre evalúa TODOS los tramos que coinciden con la bandera actual para evitar quedarse
     * trabado en una vuelta futura (bug +60:00 pegado).
     */
    private boolean recomputeDriverDesvioFromAlong(double along, long nowMs, boolean rolledOver) {
        if (driverTripLegsJson == null || driverTripLegsJson.isEmpty()) return false;
        try {
            JSONArray legs = new JSONArray(driverTripLegsJson);
            int n = legs.length();
            if (n == 0) return false;
            String curBand = normalizeBanderaCmp(bandera);
            int nowSec = NativeScheduleLookup.getCurrentArgentinaServiceSec(nowMs);
            int preferredIdx = rolledOver ? (driverActiveLegIdx + 1) : driverActiveLegIdx;
            if (preferredIdx < 0 || preferredIdx >= n) preferredIdx = 0;

            // Evaluar primero coincidencias exactas de bandera, luego subcadenas, y por último todos los tramos
            int bestIdx = -1;
            double bestScore = Double.POSITIVE_INFINITY;
            int bestDiffSec = 0;

            for (int pass = 0; pass < 3 && bestIdx < 0; pass++) {
                if (pass < 2 && curBand.isEmpty()) continue;
                for (int i = 0; i < n; i++) {
                    JSONObject cand = legs.optJSONObject(i);
                    if (cand == null) continue;
                    String cb = normalizeBanderaCmp(cand.optString("bandera", ""));
                    if (pass == 0) {
                        if (cb.isEmpty() || !cb.equals(curBand)) continue;
                    } else if (pass == 1) {
                        if (cb.isEmpty() || (!cb.contains(curBand) && !curBand.contains(cb))) continue;
                    }
                    JSONArray pts = cand.optJSONArray("points");
                    double candSched = interpolateLegSchedSec(pts, along, nowSec);
                    if (!Double.isFinite(candSched)) continue;
                    int d = (int) Math.round(candSched - nowSec);
                    if (d < -43200) d += 86400;
                    if (d > 43200) d -= 86400;
                    // Bonus suave (120 s) al tramo activo/siguiente esperado para evitar saltos por ruido,
                    // pero jamás permite quedarse trabado 60 min adelante en otra vuelta!
                    double continuityBonus = (i == preferredIdx) ? 120.0 : 0.0;
                    double score = Math.abs(d) - continuityBonus;
                    if (score < bestScore) {
                        bestScore = score;
                        bestIdx = i;
                        bestDiffSec = d;
                    }
                }
            }

            if (bestIdx < 0) return false;
            driverActiveLegIdx = bestIdx;

            int diff = Math.max(-5400, Math.min(3600, bestDiffSec));
            String nextRaw = formatExactDesvioSec(diff);
            boolean changed = !nextRaw.equals(driverLiveDesvioRaw);
            driverLiveDesvioSec = diff;
            driverLiveDesvioRaw = nextRaw;
            return changed;
        } catch (Exception e) {
            return false;
        }
    }

    private double computePassengerStopAlertDistanceM(double speedMps, double segLenM) {
        double effSpeed = (Double.isFinite(speedMps) && speedMps >= 1.5) ? speedMps : 7.5;
        double baseM = Math.max(240.0, Math.min(340.0, Math.round(effSpeed * 24.0 + 80.0)));
        if (Double.isFinite(segLenM) && segLenM > 120.0) {
            return Math.max(175.0, Math.min(baseM, Math.round(segLenM * 0.82)));
        }
        return baseM;
    }

    private void switchOnboardBranch(
        List<RouteDistanceCalculator.BranchStopsBundle> all,
        int nextIdx,
        double nextAlong,
        boolean isDirectionCorrection
    ) {
        RouteDistanceCalculator.BranchStopsBundle nextBundle = all.get(nextIdx);
        onboardBranchIdx = nextIdx;
        onboardHasExplicitBranchIdx = true;
        bandera = nextBundle.bandera;
        loadStopsFromBundle(nextBundle);
        announcedStopIds.clear();
        arrivingNow = false;
        onboardCurrentAlong = nextAlong;
        wrongDirCandIdx = -1;
        wrongDirStreak = 0;
        wrongDirStartAlong = 0;
        wrongDirLastAlong = 0;
        if (!isDirectionCorrection) {
            onboardBanderaRollovers++;
        }
        nextStopIdx = 0;
        double aheadPad = isDirectionCorrection ? 15.0 : 25.0;
        for (int i = 0; i < orderedStops.size(); i++) {
            if (orderedStops.get(i).along > nextAlong + aheadPad) {
                nextStopIdx = i;
                break;
            }
        }
        persistState();
        if (!isDirectionCorrection && ttsEnabled && !bandera.isEmpty()) {
            scheduleSpeech("Cambio de bandera, " + bandera + ".", 150, true);
        }
    }

    /**
     * Cambio automático e ILIMITADO de bandera SOLO al finalizar la bandera actual en Modo A Bordo
     * (tanto Pasajero como Chofer), con verificación de rumbo para no cambiar antes de la punta de línea.
     */
    private boolean tryRolloverToNextBandera(
        double lat,
        double lng,
        double curAlong,
        double curTotalLen,
        double curDistToLine,
        double curHeadingDeg,
        double moveBearingDeg
    ) {
        List<RouteDistanceCalculator.BranchStopsBundle> all = RouteDistanceCalculator.loadAllBranchesForLine(
            this, codLinea, lineName
        );
        if (all.isEmpty()) return false;

        boolean lastStopReached = orderedStops.isEmpty()
            || (nextStopIdx >= orderedStops.size() - 1 && announcedStopIds.contains(orderedStops.get(orderedStops.size() - 1).id));
        boolean nearEnd = (curTotalLen > 120.0 && (curAlong >= curTotalLen - 190.0 || onboardCurrentAlong >= curTotalLen - 230.0))
            || lastStopReached;
        if (!nearEnd) return false;

        if (all.size() >= 2) {
            int nextIdx = RouteDistanceCalculator.findNextBranchIndex(this, codLinea, lineName, onboardBranchIdx);
            double nextCap = all.get(nextIdx).totalLen > 100.0 ? Math.max(500.0, all.get(nextIdx).totalLen * 0.55) : 1200.0;
            RouteDistanceCalculator.UnitRouteProjection nextProj = RouteDistanceCalculator.projectOnSpecificBranch(
                this, codLinea, lineName, nextIdx, lat, lng, 0.0, nextCap
            );
            if (nextProj == null) return false;
            boolean enteredNext = nextProj.distToLine <= 135.0
                && nextProj.along >= 35.0
                && nextProj.along <= nextProj.totalLen * 0.55;
            boolean movedAwayFromLast = lastStopReached
                && !orderedStops.isEmpty()
                && haversineMeters(lat, lng, orderedStops.get(orderedStops.size() - 1).lat, orderedStops.get(orderedStops.size() - 1).lng) > 95.0
                && nextProj.distToLine <= 155.0
                && nextProj.along <= nextProj.totalLen * 0.55;

            if (!enteredNext && !movedAwayFromLast) return false;

            // Resguardo de rumbo: si todavía avanza claramente en el sentido actual y opuesto al siguiente antes de la punta, esperar giro
            if (Double.isFinite(moveBearingDeg) && curAlong < curTotalLen - 35.0) {
                double curAng = RouteDistanceCalculator.angleDiffDeg(moveBearingDeg, curHeadingDeg);
                double nextAng = RouteDistanceCalculator.angleDiffDeg(moveBearingDeg, nextProj.headingDeg);
                if (Double.isFinite(curAng) && Double.isFinite(nextAng) && curAng <= 50.0 && nextAng >= 120.0) {
                    return false;
                }
            }

            switchOnboardBranch(all, nextIdx, nextProj.along, false);
            return true;
        }

        // Línea circular de 1 solo ramal: reiniciar vuelta automáticamente de forma ilimitada
        if (curTotalLen > 250.0 && curAlong <= curTotalLen * 0.25) {
            announcedStopIds.clear();
            arrivingNow = false;
            onboardCurrentAlong = curAlong;
            onboardBanderaRollovers++;
            nextStopIdx = 0;
            for (int i = 0; i < orderedStops.size(); i++) {
                if (orderedStops.get(i).along > curAlong + 25.0) {
                    nextStopIdx = i;
                    break;
                }
            }
            persistState();
            return true;
        }
        return false;
    }

    /**
     * Autocorrección anti-contramano verificada por movimiento real (>= 3 fixes móviles seguidos
     * y >= 65 m de avance sobre el otro ramal). Jamás cambia por un pico GPS puntual ni desvío corto.
     */
    private boolean tryRecoverWrongDirection(
        double lat,
        double lng,
        double curDistToLine,
        double curHeadingDeg,
        double moveBearingDeg,
        double stepMovedM,
        float accuracyM
    ) {
        if (!Double.isFinite(moveBearingDeg)) return false;
        if (accuracyM > 0f && accuracyM > 55f) return false;
        if (stepMovedM < 16.0) return false;
        if (onboardPhoneSpeedMps >= 0.0 && onboardPhoneSpeedMps < 1.5) return false;

        List<RouteDistanceCalculator.BranchStopsBundle> all = RouteDistanceCalculator.loadAllBranchesForLine(
            this, codLinea, lineName
        );
        if (all.size() < 2) return false;

        double curAng = RouteDistanceCalculator.angleDiffDeg(moveBearingDeg, curHeadingDeg);
        int bestCandIdx = -1;
        RouteDistanceCalculator.UnitRouteProjection bestCandProj = null;

        for (int ci = 0; ci < all.size(); ci++) {
            if (ci == onboardBranchIdx) continue;
            RouteDistanceCalculator.UnitRouteProjection cp = RouteDistanceCalculator.projectOnSpecificBranch(
                this, codLinea, lineName, ci, lat, lng
            );
            if (cp == null || !Double.isFinite(cp.distToLine) || cp.distToLine > 85.0) continue;
            double cAng = RouteDistanceCalculator.angleDiffDeg(moveBearingDeg, cp.headingDeg);
            if (!Double.isFinite(cAng) || cAng > 55.0) continue;
            boolean curIsOpposite = Double.isFinite(curAng) && curAng >= 120.0;
            boolean curIsFarOff = curDistToLine > 165.0 && cp.distToLine + 60.0 < curDistToLine;
            if (!curIsOpposite && !curIsFarOff) continue;
            if (bestCandProj == null || cp.distToLine < bestCandProj.distToLine) {
                bestCandIdx = ci;
                bestCandProj = cp;
            }
        }

        if (bestCandIdx < 0 || bestCandProj == null) {
            wrongDirCandIdx = -1;
            wrongDirStreak = 0;
            return false;
        }

        if (wrongDirCandIdx == bestCandIdx) {
            double deltaAlong = bestCandProj.along - wrongDirLastAlong;
            if (deltaAlong >= 10.0 && deltaAlong <= 900.0) {
                wrongDirStreak += 1;
                wrongDirLastAlong = bestCandProj.along;
            } else {
                wrongDirCandIdx = bestCandIdx;
                wrongDirStreak = 1;
                wrongDirStartAlong = bestCandProj.along;
                wrongDirLastAlong = bestCandProj.along;
            }
        } else {
            wrongDirCandIdx = bestCandIdx;
            wrongDirStreak = 1;
            wrongDirStartAlong = bestCandProj.along;
            wrongDirLastAlong = bestCandProj.along;
        }

        double totalAdv = wrongDirLastAlong - wrongDirStartAlong;
        if (wrongDirStreak >= 3 && totalAdv >= 65.0) {
            switchOnboardBranch(all, bestCandIdx, bestCandProj.along, true);
            return true;
        }
        return false;
    }

    @Override
    public void onLocationChanged(@NonNull Location location) {
        if (!"onboard".equals(phase)) return;
        double lat = location.getLatitude();
        double lng = location.getLongitude();
        long nowMs = System.currentTimeMillis();

        onboardPhoneLat = lat;
        onboardPhoneLng = lng;
        onboardPhoneGpsMs = nowMs;
        if (location.hasSpeed()) {
            onboardPhoneSpeedMps = Math.max(0.0, location.getSpeed());
        }
        if (location.hasBearing()) {
            onboardPhoneBearing = location.getBearing();
        }
        float accM = location.hasAccuracy() ? location.getAccuracy() : -1f;
        onboardPhoneAccuracyM = accM;

        // Calcular rumbo real de desplazamiento entre fixes precisos (>= 20 m)
        double anchorMovedM = 0.0;
        if (accM <= 0f || accM <= 60f) {
            if (!Double.isFinite(onboardDirAnchorLat) || !Double.isFinite(onboardDirAnchorLng)) {
                onboardDirAnchorLat = lat;
                onboardDirAnchorLng = lng;
            } else {
                double dAnchor = haversineMeters(onboardDirAnchorLat, onboardDirAnchorLng, lat, lng);
                if (Double.isFinite(dAnchor) && dAnchor >= 20.0) {
                    double brg = RouteDistanceCalculator.computeBearingDeg(onboardDirAnchorLat, onboardDirAnchorLng, lat, lng);
                    if (Double.isFinite(brg)) onboardMoveBearingDeg = brg;
                    anchorMovedM = dAnchor;
                    onboardDirAnchorLat = lat;
                    onboardDirAnchorLng = lng;
                }
            }
        }
        double effectiveBearing = Double.isFinite(onboardMoveBearingDeg)
            ? onboardMoveBearingDeg
            : (onboardPhoneBearing >= 0f && onboardPhoneSpeedMps >= 2.2 ? onboardPhoneBearing : Double.NaN);

        if (orderedStops.isEmpty()) {
            resolveInitialOnboardBranchIndex();
        }

        RouteDistanceCalculator.UnitRouteProjection proj = onboardCurrentAlong > 0.0
            ? RouteDistanceCalculator.projectOnSpecificBranch(
                this, codLinea, lineName, onboardBranchIdx, lat, lng,
                Math.max(0.0, onboardCurrentAlong - 280.0), onboardCurrentAlong + 1600.0
            )
            : RouteDistanceCalculator.projectOnSpecificBranch(
                this, codLinea, lineName, onboardBranchIdx, lat, lng
            );
        boolean rolledOver = false;
        boolean goodFixForDir = accM <= 0f || accM <= 65f;
        if (proj != null) {
            if (goodFixForDir) {
                rolledOver = tryRolloverToNextBandera(
                    lat, lng, proj.along, proj.totalLen, proj.distToLine, proj.headingDeg, effectiveBearing
                );
                if (!rolledOver) {
                    rolledOver = tryRecoverWrongDirection(
                        lat, lng, proj.distToLine, proj.headingDeg, effectiveBearing, anchorMovedM, accM
                    );
                }
            }
            if (rolledOver) {
                proj = RouteDistanceCalculator.projectOnSpecificBranch(this, codLinea, lineName, onboardBranchIdx, lat, lng);
            }
            if (proj != null && proj.distToLine <= 450.0) {
                if (rolledOver || proj.along + 80.0 >= onboardCurrentAlong) {
                    onboardCurrentAlong = rolledOver ? proj.along : Math.max(onboardCurrentAlong, proj.along);
                }
            }
        }

        if ("driver".equals(rideRole)) {
            recomputeDriverDesvioFromAlong(onboardCurrentAlong, nowMs, rolledOver);
        }

        if (orderedStops.isEmpty()) {
            refreshAllNotificationsAndForeground();
            broadcastSnapshot();
            return;
        }

        boolean onPolyline = proj != null && proj.distToLine <= 450.0;

        // Avanzar monotónicamente sobre el trazado (y por cercanía si no hubo proyección)
        if (onPolyline) {
            while (nextStopIdx < orderedStops.size() - 1 && onboardCurrentAlong > orderedStops.get(nextStopIdx).along + 45.0) {
                nextStopIdx += 1;
                arrivingNow = false;
            }
        } else {
            int bestFutureIdx = nextStopIdx;
            double bestFutureDist = haversineMeters(lat, lng, orderedStops.get(nextStopIdx).lat, orderedStops.get(nextStopIdx).lng);
            int lookAheadLimit = Math.min(orderedStops.size() - 1, nextStopIdx + 4);
            for (int i = nextStopIdx + 1; i <= lookAheadLimit; i++) {
                double d = haversineMeters(lat, lng, orderedStops.get(i).lat, orderedStops.get(i).lng);
                if (d < bestFutureDist && bestFutureDist > 180) {
                    bestFutureDist = d;
                    bestFutureIdx = i;
                }
            }
            if (bestFutureIdx > nextStopIdx) {
                nextStopIdx = bestFutureIdx;
                arrivingNow = false;
                prevStopDistRef = Math.max(150, bestFutureDist);
            }
        }

        RouteStop target = orderedStops.get(nextStopIdx);
        // Distancia estrictamente por el TRAZADO de la bandera cuando estamos sobre la polilínea (nunca línea recta)
        double dist = onPolyline
            ? Math.max(0.0, target.along - onboardCurrentAlong)
            : haversineMeters(lat, lng, target.lat, target.lng);
        distToNextM = dist;

        // Solo usar avance por alejamiento cuando NO estamos proyectados sobre la polilínea
        // (sobre polilínea el paso de parada ya se detecta con precisión en `onboardCurrentAlong > target.along + 45`)
        if (!onPolyline && announcedStopIds.contains(target.id) && dist > 140.0 && nextStopIdx < orderedStops.size() - 1) {
            RouteStop prev = target;
            nextStopIdx += 1;
            target = orderedStops.get(nextStopIdx);
            arrivingNow = false;
            prevStopDistRef = Math.max(120, haversineMeters(prev.lat, prev.lng, target.lat, target.lng));
            dist = haversineMeters(lat, lng, target.lat, target.lng);
            distToNextM = dist;
        }

        // Zona de arribo anticipada a parada (~240–340 m según velocidad, con resguardo de cuadras cortas)
        double segLenM = (onPolyline && nextStopIdx > 0)
            ? Math.max(120.0, target.along - orderedStops.get(nextStopIdx - 1).along)
            : Double.NaN;
        double alertTriggerM = computePassengerStopAlertDistanceM(onboardPhoneSpeedMps, segLenM);
        if (dist <= alertTriggerM && !announcedStopIds.contains(target.id)) {
            announcedStopIds.add(target.id);
            arrivingNow = true;

            boolean isBanderaEnd = nextStopIdx >= orderedStops.size() - 1;
            String speech = isBanderaEnd
                ? "Arribando, " + target.cleanName + ". Fin de bandera."
                : "Arribando, " + target.cleanName + ".";

            refreshAllNotificationsAndForeground();
            if (!"driver".equals(rideRole) || ttsEnabled) {
                triggerChimeAndSpeech(speech);
            }
            broadcastSnapshot();
            return;
        }

        refreshAllNotificationsAndForeground();
        broadcastSnapshot();
    }

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(@NonNull String provider) {}

    @Override
    public void onProviderDisabled(@NonNull String provider) {}

    // ── In-Place Notification Rendering (ZERO Duplicates!) ────────────────────
    private void startForegroundCompat(int notifId, Notification notification) {
        activeForegroundNotifId = notifId;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
                if (hasLocationPermission()) {
                    fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION | ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
                }
                try {
                    startForeground(notifId, notification, fgsType);
                } catch (SecurityException se) {
                    startForeground(notifId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
                }
            } else {
                startForeground(notifId, notification);
            }
        } catch (Exception e) {
            // Respaldo seguro en Android 12+ si el SO bloqueó startForeground desde 2° plano
            Log.w(TAG, "startForeground fallback to notify", e);
            if (notifManager != null) {
                try {
                    notifManager.notify(notifId, notification);
                } catch (Exception ignored) {}
            }
        }
    }

    private static double computeEffectiveSortDistanceM(double distMeters, double simEtaSec, int etaMinutes) {
        if (distMeters >= 0 && isDistanceCoherentWithEta(distMeters, etaMinutes)) {
            return distMeters;
        }
        if (simEtaSec >= 0) {
            return simEtaSec * 5.2;
        }
        if (etaMinutes >= 0) {
            return etaMinutes * 310.0;
        }
        return 999_999.0;
    }

    /**
     * Ordena los arribos estrictamente por distancia en m/km (más cercano arriba -> más lejano abajo)
     * con histéresis de 120 m para eliminar cualquier salto o intercambio molesto al actualizar.
     * Devuelve true únicamente si cambió alguna posición real.
     */
    private boolean recomputeStableArrivalRanks() {
        Map<String, Double> activeDistances = new LinkedHashMap<>();

        if ("waiting".equals(phase) || "boarding_armed".equals(phase)) {
            int liveEta = resolveLiveDisplayEtaMin(primarySimEtaSec, etaMin);
            activeDistances.put(PRIMARY_ORDER_KEY, computeEffectiveSortDistanceM(distM, primarySimEtaSec, liveEta));
        }

        List<WatchAlert> snapshot;
        synchronized (watchedAlerts) {
            snapshot = new ArrayList<>(watchedAlerts.values());
        }
        for (WatchAlert w : snapshot) {
            if (isDuplicateOfPrimaryWaiting(w)) continue;
            int liveEta = resolveLiveDisplayEtaMin(w.simEtaSec, w.etaMin);
            activeDistances.put(w.key, computeEffectiveSortDistanceM(w.distM, w.simEtaSec, liveEta));
        }

        List<String> prevOrder = new ArrayList<>(stableArrivalOrder);

        // 1) Quitar los que ya no están activos
        Iterator<String> it = stableArrivalOrder.iterator();
        while (it.hasNext()) {
            if (!activeDistances.containsKey(it.next())) {
                it.remove();
            }
        }

        // 2) Insertar los nuevos en su posición exacta por distancia (menor distancia arriba)
        for (Map.Entry<String, Double> e : activeDistances.entrySet()) {
            String k = e.getKey();
            if (stableArrivalOrder.contains(k)) continue;
            double d = e.getValue();
            int insertIdx = stableArrivalOrder.size();
            for (int i = 0; i < stableArrivalOrder.size(); i++) {
                Double existingDist = activeDistances.get(stableArrivalOrder.get(i));
                if (existingDist == null || d < existingDist) {
                    insertIdx = i;
                    break;
                }
            }
            stableArrivalOrder.add(insertIdx, k);
        }

        // 3) Reordenar solo si un colectivo supera realmente a otro por más de 120 m (histéresis anti-salto)
        boolean swapped = true;
        int guard = 0;
        while (swapped && guard < 32) {
            swapped = false;
            guard++;
            for (int i = 0; i < stableArrivalOrder.size() - 1; i++) {
                String kAbove = stableArrivalOrder.get(i);
                String kBelow = stableArrivalOrder.get(i + 1);
                Double dAbove = activeDistances.get(kAbove);
                Double dBelow = activeDistances.get(kBelow);
                if (dAbove != null && dBelow != null && (dBelow + ORDER_HYSTERESIS_METERS) < dAbove) {
                    stableArrivalOrder.set(i, kBelow);
                    stableArrivalOrder.set(i + 1, kAbove);
                    swapped = true;
                }
            }
        }

        stableRankByKey.clear();
        for (int i = 0; i < stableArrivalOrder.size(); i++) {
            stableRankByKey.put(stableArrivalOrder.get(i), i);
        }

        return !prevOrder.equals(stableArrivalOrder);
    }

    private int getStableRank(String key) {
        Integer r = stableRankByKey.get(key);
        return r != null ? r : Math.max(0, stableArrivalOrder.size());
    }

    private Notification buildGroupSummaryNotification(int count) {
        return new NotificationCompat.Builder(this, CHANNEL_LIVE_SILENT)
            .setSmallIcon(R.drawable.ic_stat_bus)
            .setGroup(GROUP_LIVE_ARRIVALS)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setWhen(sortBaseEpochMs + 120_000L)
            .setShowWhen(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setContentTitle("DIRECT GPS · " + count + " colectivos en vivo")
            .setContentText("Ordenados por cercanía (m/km)")
            .setContentIntent(buildOpenAppIntent(null))
            .build();
    }

    private void refreshAllNotificationsAndForeground() {
        if (notifManager == null) return;

        recomputeStableArrivalRanks();

        boolean hasPrimary = !"idle".equals(phase);
        boolean isOnboard = "onboard".equals(phase);

        List<WatchAlert> snapshot;
        synchronized (watchedAlerts) {
            snapshot = new ArrayList<>(watchedAlerts.values());
        }
        List<WatchAlert> visibleWatches = new ArrayList<>();
        for (WatchAlert w : snapshot) {
            if (isDuplicateOfPrimaryWaiting(w)) {
                notifManager.cancel(w.notifId);
            } else {
                visibleWatches.add(w);
            }
        }

        List<FavEntityWatch> visibleFavs;
        synchronized (favEntityWatches) {
            visibleFavs = new ArrayList<>(favEntityWatches.values());
        }

        int totalVisible = (hasPrimary ? 1 : 0) + visibleWatches.size() + visibleFavs.size();
        if (totalVisible == 0) {
            notifManager.cancel(NOTIF_ID_GROUP_SUMMARY);
            return;
        }

        // Con 2+ notificaciones activas, anclamos el Foreground Service en el resumen de grupo
        // para que One UI / Android nunca "pegue" arriba una notificación lejana solo por ser foreground.
        boolean useGroupSummaryAnchor = totalVisible >= 2;
        if (useGroupSummaryAnchor) {
            Notification summary = buildGroupSummaryNotification(totalVisible);
            if (activeForegroundNotifId != NOTIF_ID_GROUP_SUMMARY) {
                startForegroundCompat(NOTIF_ID_GROUP_SUMMARY, summary);
            } else {
                notifManager.notify(NOTIF_ID_GROUP_SUMMARY, summary);
            }
        } else {
            if (activeForegroundNotifId == NOTIF_ID_GROUP_SUMMARY) {
                activeForegroundNotifId = 0;
            }
            notifManager.cancel(NOTIF_ID_GROUP_SUMMARY);
        }

        if (hasPrimary) {
            Notification primaryNotif = isOnboard
                ? buildOnboardNotification()
                : buildPrimaryWaitingNotification();
            if (!useGroupSummaryAnchor && activeForegroundNotifId != NOTIF_ID_LIVE_TRIP) {
                startForegroundCompat(NOTIF_ID_LIVE_TRIP, primaryNotif);
            } else {
                notifManager.notify(NOTIF_ID_LIVE_TRIP, primaryNotif);
            }
            primaryLastRenderedProgress01 = progress01;
            primaryLastRenderedDistM = distM;
            primaryLastRenderedEtaMin = resolveLiveDisplayEtaMin(primarySimEtaSec, etaMin);
        }

        // Ordenar las campanitas por su rank estable (0 = más cercano arriba -> N = más lejano abajo)
        visibleWatches.sort((a, b) -> Integer.compare(getStableRank(a.key), getStableRank(b.key)));

        for (WatchAlert w : visibleWatches) {
            Notification n = buildWatchNotification(w);
            if (!useGroupSummaryAnchor && !hasPrimary && activeForegroundNotifId != w.notifId) {
                startForegroundCompat(w.notifId, n);
            } else {
                notifManager.notify(w.notifId, n);
            }
            w.lastRenderedProgress01 = w.progress01;
            w.lastRenderedDistM = w.distM;
            w.lastRenderedEtaMin = resolveLiveDisplayEtaMin(w.simEtaSec, w.etaMin);
        }

        // Notificaciones en tiempo real de choferes / coches favoritos (siempre estables, sin saltos)
        for (int i = 0; i < visibleFavs.size(); i++) {
            FavEntityWatch fw = visibleFavs.get(i);
            Notification n = buildFavEntityNotification(fw, i);
            if (!useGroupSummaryAnchor && !hasPrimary && visibleWatches.isEmpty() && activeForegroundNotifId != fw.notifId) {
                startForegroundCompat(fw.notifId, n);
            } else {
                notifManager.notify(fw.notifId, n);
            }
            fw.lastRenderedProgress01 = fw.progress01;
            fw.lastRenderedSig = buildFavRenderSig(fw);
        }
    }

    private PendingIntent buildOpenAppIntent(@Nullable String targetStopId) {
        Intent i = new Intent(this, MainActivity.class);
        i.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int reqCode = 100;
        if (targetStopId != null && !targetStopId.isEmpty()) {
            i.putExtra("dgps_stop_id", targetStopId);
            reqCode = 101 + Math.abs(targetStopId.hashCode() % 400);
        }
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, reqCode, i, flags);
    }

    private PendingIntent buildOpenFavOnMapIntent(FavEntityWatch fw) {
        Intent i = new Intent(this, MainActivity.class);
        i.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        i.putExtra("dgps_action", "locate_fav");
        i.putExtra("dgps_fav_type", fw.entityType);
        i.putExtra("dgps_fav_id", fw.entityId);
        i.putExtra("dgps_cod_linea", fw.codLinea);
        int reqCode = 1200 + Math.abs(fw.key.hashCode() % 250);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, reqCode, i, flags);
    }

    private PendingIntent buildServiceActionIntent(String action, int reqCode, @Nullable String watchKey) {
        Intent i = new Intent(this, DirectGpsTripService.class);
        i.setAction(action);
        if (watchKey != null) i.putExtra(EXTRA_WATCH_KEY, watchKey);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return PendingIntent.getForegroundService(this, reqCode, i, flags);
        }
        return PendingIntent.getService(this, reqCode, i, flags);
    }

    private PendingIntent buildFavServiceActionIntent(String action, int reqCode, @Nullable String favKey) {
        Intent i = new Intent(this, DirectGpsTripService.class);
        i.setAction(action);
        if (favKey != null) i.putExtra(EXTRA_FAV_KEY, favKey);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return PendingIntent.getForegroundService(this, reqCode, i, flags);
        }
        return PendingIntent.getService(this, reqCode, i, flags);
    }

    private static String formatLapValue(double v) {
        if (!Double.isFinite(v) || v <= 0) return "";
        double frac = v - Math.floor(v);
        int whole = (int) Math.floor(v);
        if (frac >= 0.35 && frac <= 0.65) {
            return whole > 0 ? (whole + "½") : "½";
        }
        return String.valueOf((int) Math.round(v));
    }

    private static int resolveDesvioTextColor(@Nullable String desvioRaw, int desvioSec, boolean dark) {
        if (desvioRaw == null || desvioRaw.trim().isEmpty()) {
            return dark ? Color.parseColor("#94A3B8") : Color.parseColor("#475569");
        }
        if (desvioSec <= -300) return dark ? Color.parseColor("#F87171") : Color.parseColor("#DC2626");
        if (desvioSec < -60) return dark ? Color.parseColor("#FBBF24") : Color.parseColor("#D97706");
        if (desvioSec > 60) return dark ? Color.parseColor("#38BDF8") : Color.parseColor("#0284C7");
        return dark ? Color.parseColor("#34D399") : Color.parseColor("#059669");
    }

    private String pickFavPositionText(FavEntityWatch fw) {
        String out = "";
        if (NativePositionFormatter.MODE_LAST_STOP.equals(favPosMode)) {
            out = !fw.posLastStop.isEmpty()
                ? fw.posLastStop
                : (!fw.posStreetIntersection.isEmpty() ? fw.posStreetIntersection : fw.posStreet);
        } else if (NativePositionFormatter.MODE_STREET.equals(favPosMode)) {
            out = !fw.posStreet.isEmpty()
                ? fw.posStreet
                : (!fw.posStreetIntersection.isEmpty() ? fw.posStreetIntersection : fw.posLastStop);
        } else {
            out = !fw.posStreetIntersection.isEmpty()
                ? fw.posStreetIntersection
                : (!fw.posStreet.isEmpty() ? fw.posStreet : fw.posLastStop);
        }
        if (!out.isEmpty()) return out;
        return fw.enLineaAhora ? "En recorrido" : "Sin señal GPS";
    }

    private String buildFavRenderSig(FavEntityWatch fw) {
        return favPosMode + "|" + favProgressMode + "|" + fw.lineName + "|" + fw.coche + "|"
            + fw.choferNombre + "|" + fw.serviceNum + "|" + fw.turnoIdx + "|" + fw.lapNum + "|"
            + fw.shiftLaps + "|" + fw.bandera + "|" + fw.desvioRaw + "|" + fw.enLineaAhora + "|"
            + pickFavPositionText(fw);
    }

    /**
     * Notificación push en tiempo real para Chofer / Coche Favorito (v3.2.0):
     *  - Muestra línea, chofer, coche, servicio y turno, número de vuelta, bandera actual, desvío horario
     *    y posición actual según la preferencia elegida en Ajustes (última parada / calle / calle e intersección).
     *  - Cero textos redundantes (jamás escribe "Últ. parada:" ni "Calle:" ni "Chofer:" -> datos puros sin desborde).
     *  - Barra estilo Uber única configurable en Ajustes: media vuelta / vuelta entera / turno entero.
     */
    private Notification buildFavEntityNotification(FavEntityWatch fw, int favIdx) {
        String lineLabel = !fw.lineName.isEmpty() ? fw.lineName : (fw.codLinea > 0 ? ("L" + fw.codLinea) : "BUS");
        String cocheTxt = !fw.coche.isEmpty()
            ? ("#" + fw.coche.replace("#", ""))
            : ("coche".equals(fw.entityType) ? ("#" + fw.entityId.replace("#", "")) : "s/d");
        String driverTxt = !fw.choferNombre.isEmpty()
            ? fw.choferNombre
            : ("chofer".equals(fw.entityType) && !fw.label.isEmpty() ? fw.label : "Sin chofer");

        StringBuilder srvMeta = new StringBuilder();
        if (fw.serviceNum > 0) {
            srvMeta.append("S").append(fw.serviceNum);
            if (fw.turnoIdx > 0) srvMeta.append(" · T").append(fw.turnoIdx);
        }
        String lapStr = formatLapValue(fw.lapNum);
        String shiftStr = formatLapValue(fw.shiftLaps);
        if (!lapStr.isEmpty()) {
            if (srvMeta.length() > 0) srvMeta.append(" · ");
            srvMeta.append("V").append(lapStr);
            if (!shiftStr.isEmpty()) srvMeta.append("/").append(shiftStr);
        }

        int tEndSec = NativeScheduleLookup.parseHHMMToServiceSec(fw.turnoEnd);
        int tStartSec = NativeScheduleLookup.parseHHMMToServiceSec(fw.turnoStart);
        if (tStartSec >= 0 && tEndSec >= 0 && tEndSec <= tStartSec) tEndSec += 86400;
        int nowSec = NativeScheduleLookup.getCurrentArgentinaServiceSec(System.currentTimeMillis());
        boolean shiftFinished = !fw.enLineaAhora && tEndSec > 0 && nowSec >= tEndSec - 120 && nowSec <= tEndSec + 4 * 3600;

        String expandedTitle = srvMeta.length() > 0
            ? (lineLabel + " · " + srvMeta)
            : (lineLabel + " · " + (fw.enLineaAhora ? "En línea" : (shiftFinished ? "Fin de turno" : "Fuera de línea")));

        String prettyBandera = NativePositionFormatter.formatPrettyBandera(fw.bandera);
        String banderaClean = !prettyBandera.isEmpty()
            ? prettyBandera
            : (shiftFinished ? "Fin de turno" : (fw.enLineaAhora ? "En recorrido" : "Fuera de línea"));
        if (!fw.enLineaAhora && !prettyBandera.isEmpty()) {
            banderaClean = prettyBandera + (shiftFinished ? " · Fin de turno" : " · Sin señal");
        }

        String desvioTxt = !fw.desvioRaw.isEmpty() ? fw.desvioRaw : (fw.enLineaAhora ? "00:00" : "");
        boolean dark = UberProgressBitmapRenderer.isDarkMode(this);
        int desvioColor = resolveDesvioTextColor(desvioTxt, fw.desvioSec, dark);

        String turnoWindow = (!fw.turnoStart.isEmpty() && !fw.turnoEnd.isEmpty())
            ? (fw.turnoStart + "–" + fw.turnoEnd)
            : "";

        // Posición actual pura (CERO prefijos como "Últ. parada:" o "Calle:")
        String posPure = pickFavPositionText(fw);

        int lineColor = UberProgressBitmapRenderer.resolveLineColor(lineLabel);
        boolean nearEnd = fw.progress01 >= 0.90;
        Bitmap compactTrack = UberProgressBitmapRenderer.renderTrack(this, fw.progress01, lineColor, true, nearEnd);
        Bitmap expandedTrack = UberProgressBitmapRenderer.renderTrack(this, fw.progress01, lineColor, false, nearEnd);
        Bitmap badgeBmp = UberProgressBitmapRenderer.renderLineBadge(this, lineLabel, lineColor);

        // Vista compacta limpia sin desborde
        String compactTitle = "chofer".equals(fw.entityType)
            ? (lineLabel + " · " + driverTxt)
            : (lineLabel + " · " + cocheTxt + (srvMeta.length() > 0 ? " · " + srvMeta : ""));
        StringBuilder compactSub = new StringBuilder();
        if ("chofer".equals(fw.entityType)) {
            if (!"s/d".equals(cocheTxt)) compactSub.append(cocheTxt);
            if (srvMeta.length() > 0) {
                if (compactSub.length() > 0) compactSub.append(" · ");
                compactSub.append(srvMeta);
            }
            if (!posPure.isEmpty()) {
                if (compactSub.length() > 0) compactSub.append(" · ");
                compactSub.append(posPure);
            }
        } else {
            if (!"Sin chofer".equals(driverTxt)) compactSub.append(driverTxt);
            if (!posPure.isEmpty()) {
                if (compactSub.length() > 0) compactSub.append(" · ");
                compactSub.append(posPure);
            }
        }

        RemoteViews compactView = new RemoteViews(getPackageName(), R.layout.notif_uber_compact);
        compactView.setTextViewText(R.id.notif_title, compactTitle);
        compactView.setTextViewText(R.id.notif_sched_pill, desvioTxt);
        compactView.setTextColor(R.id.notif_sched_pill, desvioColor);
        compactView.setTextViewText(R.id.notif_subtitle, compactSub.toString());
        compactView.setImageViewBitmap(R.id.notif_progress_track, compactTrack);

        RemoteViews expandedView = new RemoteViews(getPackageName(), R.layout.notif_fav_expanded);
        expandedView.setTextViewText(R.id.notif_title, expandedTitle);
        expandedView.setTextViewText(R.id.notif_desvio_pill, desvioTxt);
        expandedView.setTextColor(R.id.notif_desvio_pill, desvioColor);
        expandedView.setTextViewText(R.id.notif_subtitle, banderaClean);
        expandedView.setImageViewBitmap(R.id.notif_progress_track, expandedTrack);
        expandedView.setImageViewBitmap(R.id.notif_line_badge, badgeBmp);
        expandedView.setTextViewText(R.id.notif_fav_car, cocheTxt);
        expandedView.setTextViewText(R.id.notif_fav_turno, turnoWindow);
        expandedView.setTextViewText(R.id.notif_fav_driver, driverTxt);
        expandedView.setTextViewText(R.id.notif_fav_pos, posPure);

        int safeIdx = Math.max(0, Math.min(299, favIdx));
        String sortKey = String.format(Locale.US, "500_%03d_%s", safeIdx, fw.entityId);
        long fixedWhenMs = sortBaseEpochMs - ((500L + safeIdx) * 60_000L);
        int reqSlot = Math.abs(fw.notifId % 300);

        return new NotificationCompat.Builder(this, CHANNEL_LIVE_SILENT)
            .setSmallIcon(R.drawable.ic_stat_bus)
            .setColor(lineColor)
            .setGroup(GROUP_LIVE_ARRIVALS)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY)
            .setSortKey(sortKey)
            .setWhen(fixedWhenMs)
            .setShowWhen(false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setContentIntent(buildOpenFavOnMapIntent(fw))
            .setContentTitle(expandedTitle + (desvioTxt.isEmpty() ? "" : " · " + desvioTxt))
            .setContentText(cocheTxt + " · " + driverTxt + " · " + posPure)
            .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
            .setCustomContentView(compactView)
            .setCustomBigContentView(expandedView)
            .addAction(0, "📍 Mapa", buildOpenFavOnMapIntent(fw))
            .addAction(0, "✕ Detener", buildFavServiceActionIntent(ACTION_REMOVE_FAV_WATCH, 1500 + reqSlot, fw.key))
            .build();
    }

    /**
     * Construye la notificación push en tiempo real estilo Uber (v3.1.1):
     *  - UNA sola barra gráfica con gradiente del color real de la línea, micro-hitos y faro esmeralda
     *  - Orden fijo y estable por distancia en m/km (más cercano arriba, más lejano abajo) usando
     *    setGroup + setSortKey + setWhen fijo por posición (CERO saltos al actualizar en One UI/Android)
     *  - Vista compacta enriquecida con distancia real y vista expandida sin textos redundantes:
     *      #4150            Prog. real: 23:03
     *      GARCIA J.
     *      2,5 km (25 c.)
     */
    private NotificationCompat.Builder buildUberArrivalBuilder(
        String targetStopId,
        String targetLine,
        String targetCoche,
        String targetDriver,
        String targetSched,
        String targetStopName,
        int targetEtaMin,
        double targetDistM,
        double targetProgress01,
        int stableRank,
        @Nullable String extraStatusLine
    ) {
        String cocheTxt = (targetCoche == null || targetCoche.isEmpty()) ? "s/d" : "#" + targetCoche;
        String driverTxt = (targetDriver == null || targetDriver.isEmpty()) ? "Sin datos" : targetDriver;
        String schedTxt = (targetSched == null || targetSched.isEmpty()) ? "s/d" : targetSched;
        String stopClean = SpanishTtsFormatter.shortLabel(targetStopName, 30);
        boolean imminent = targetEtaMin >= 0 && targetEtaMin <= 3;

        String etaHeadline;
        if (targetEtaMin < 0) {
            etaHeadline = targetLine + " · En camino";
        } else if (targetEtaMin <= 0) {
            etaHeadline = targetLine + " · Arribando ahora";
        } else if (targetEtaMin == 1) {
            etaHeadline = targetLine + " · Llega en 1 min";
        } else {
            etaHeadline = targetLine + " · Llega en " + targetEtaMin + " min";
        }
        String schedPill = "s/d".equals(schedTxt) ? "" : "Prog. " + schedTxt;

        boolean hasCoherentDist = targetDistM > 0 && isDistanceCoherentWithEta(targetDistM, targetEtaMin);
        String compactDistShort = hasCoherentDist ? SpanishTtsFormatter.formatDistance(targetDistM) : "";
        String distLine;
        if (extraStatusLine != null && !extraStatusLine.isEmpty()) {
            distLine = extraStatusLine;
        } else if (hasCoherentDist) {
            distLine = SpanishTtsFormatter.formatDistance(targetDistM)
                + " (" + SpanishTtsFormatter.formatBlocks(targetDistM) + " c.)"
                + (minuteByMinute ? " · 🔊 Min a min" : "");
        } else {
            distLine = "En camino" + (minuteByMinute ? " · 🔊 Min a min" : "");
        }

        int lineColor = UberProgressBitmapRenderer.resolveLineColor(targetLine);
        Bitmap compactTrack = UberProgressBitmapRenderer.renderTrack(this, targetProgress01, lineColor, true, imminent);
        Bitmap expandedTrack = UberProgressBitmapRenderer.renderTrack(this, targetProgress01, lineColor, false, imminent);
        Bitmap badgeBmp = UberProgressBitmapRenderer.renderLineBadge(this, targetLine, lineColor);

        StringBuilder compactSub = new StringBuilder(stopClean);
        if (!"s/d".equals(cocheTxt)) compactSub.append(" · ").append(cocheTxt);
        if (!compactDistShort.isEmpty()) compactSub.append(" · ").append(compactDistShort);

        RemoteViews compactView = new RemoteViews(getPackageName(), R.layout.notif_uber_compact);
        compactView.setTextViewText(R.id.notif_title, etaHeadline);
        compactView.setTextViewText(R.id.notif_sched_pill, schedPill);
        compactView.setTextViewText(R.id.notif_subtitle, compactSub.toString());
        compactView.setImageViewBitmap(R.id.notif_progress_track, compactTrack);

        RemoteViews expandedView = new RemoteViews(getPackageName(), R.layout.notif_uber_expanded);
        expandedView.setTextViewText(R.id.notif_title, etaHeadline);
        expandedView.setTextViewText(R.id.notif_subtitle, stopClean);
        expandedView.setImageViewBitmap(R.id.notif_progress_track, expandedTrack);
        expandedView.setImageViewBitmap(R.id.notif_line_badge, badgeBmp);
        expandedView.setTextViewText(R.id.notif_car_primary, cocheTxt);
        expandedView.setTextViewText(R.id.notif_sched_pill, "s/d".equals(schedTxt) ? "" : "Prog. real: " + schedTxt);
        expandedView.setTextViewText(R.id.notif_driver_line, driverTxt);
        expandedView.setTextViewText(R.id.notif_dist_line, distLine);

        int safeRank = Math.max(0, Math.min(999, stableRank));
        String sortKey = String.format(Locale.US, "%03d_%s", safeRank, targetLine);
        // Timestamp fijo por posición: el colectivo más cercano (rank 0) siempre tiene el timestamp
        // más alto y nunca cambia al repintar la barra -> One UI / Android nunca salta notificaciones.
        long fixedWhenMs = sortBaseEpochMs - (safeRank * 60_000L);

        return new NotificationCompat.Builder(this, CHANNEL_LIVE_SILENT)
            .setSmallIcon(R.drawable.ic_stat_bus)
            .setColor(lineColor)
            .setGroup(GROUP_LIVE_ARRIVALS)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY)
            .setSortKey(sortKey)
            .setWhen(fixedWhenMs)
            .setShowWhen(false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setContentIntent(buildOpenAppIntent(targetStopId))
            .setContentTitle(etaHeadline)
            .setContentText(cocheTxt + " · " + distLine + ("s/d".equals(schedTxt) ? "" : " · Prog. real: " + schedTxt))
            .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
            .setCustomContentView(compactView)
            .setCustomBigContentView(expandedView);
    }

    /**
     * Notificación push en vivo de ARRIBO (campanita de parada):
     * - Se ACTUALIZA EN EL LUGAR con avance EN VIVO continuo + orden estable por distancia + acciones rápidas.
     */
    private Notification buildWatchNotification(WatchAlert w) {
        int liveEta = resolveLiveDisplayEtaMin(w.simEtaSec, w.etaMin);
        int reqSlot = Math.abs(w.notifId % 500);
        int rank = getStableRank(w.key);
        return buildUberArrivalBuilder(
            w.stopId,
            w.lineName,
            w.coche,
            w.choferNombre,
            w.scheduledHHMM,
            w.stopName,
            liveEta,
            w.distM,
            w.progress01,
            rank,
            null
        )
            .addAction(0, "🚌 Subir", buildServiceActionIntent(ACTION_BOARD_FROM_WATCH, 900 + reqSlot, w.key))
            .addAction(
                0,
                minuteByMinute ? "✓ Min a min" : "🔊 Min a min",
                buildServiceActionIntent(ACTION_TOGGLE_MIN_BY_MIN, 205, null)
            )
            .addAction(0, "✕ Quitar", buildServiceActionIntent(ACTION_REMOVE_WATCH, 300 + reqSlot, w.key))
            .build();
    }

    /**
     * Notificación push en vivo de ARRIBO (línea seleccionada):
     * - Avance EN VIVO continuo + orden estable por distancia + acciones Subir / Min a min / Detener.
     */
    private Notification buildPrimaryWaitingNotification() {
        int liveEta = resolveLiveDisplayEtaMin(primarySimEtaSec, etaMin);
        int rank = getStableRank(PRIMARY_ORDER_KEY);
        String extraStatus = "boarding_armed".equals(phase)
            ? "✅ Subir activado · pasa a A Bordo al llegar"
            : null;
        NotificationCompat.Builder builder = buildUberArrivalBuilder(
            stopId,
            lineName,
            coche,
            choferNombre,
            scheduledHHMM,
            stopName.isEmpty() ? stopId : stopName,
            liveEta,
            distM,
            progress01,
            rank,
            extraStatus
        );

        if ("boarding_armed".equals(phase)) {
            builder.addAction(0, "🚌 Ya subí", buildServiceActionIntent(ACTION_BOARD_NOW, 202, null));
        } else {
            builder.addAction(0, "🚌 Subir", buildServiceActionIntent(ACTION_BOARD, 201, null));
        }
        builder.addAction(
            0,
            minuteByMinute ? "✓ Min a min" : "🔊 Min a min",
            buildServiceActionIntent(ACTION_TOGGLE_MIN_BY_MIN, 205, null)
        );
        builder.addAction(0, "✕ Detener", buildServiceActionIntent(ACTION_STOP, 204, null));
        return builder.build();
    }

    /**
     * Notificación de MODO A BORDO ilimitado (Pasajero / Chofer):
     * - SIN barra recta de progreso (la barra recta es exclusiva de arribos y favoritos).
     * - Pasajero: próxima parada, distancia, paradas restantes y cambio automático ilimitado de bandera.
     * - Chofer: GPS del celular en vivo, desvío horario en tiempo real coloreado, bandera y velocidad.
     */
    private Notification buildOnboardNotification() {
        boolean isDriver = "driver".equals(rideRole);
        String cocheTxt = coche.isEmpty() ? "" : "#" + coche;
        String driverTxt = choferNombre.isEmpty() ? "" : choferNombre;
        RouteStop next = nextStopIdx < orderedStops.size() ? orderedStops.get(nextStopIdx) : null;
        String prettyBandera = NativePositionFormatter.formatPrettyBandera(bandera);
        String nextCleanRaw = next != null ? next.cleanName : "";
        String nextClean = !nextCleanRaw.isEmpty()
            ? NativePositionFormatter.formatPrettyStopName(nextCleanRaw)
            : (!prettyBandera.isEmpty() ? prettyBandera : "En recorrido");
        int rem = Math.max(0, orderedStops.size() - nextStopIdx);
        String remLabel = isDriver
            ? (!driverLiveDesvioRaw.isEmpty() ? driverLiveDesvioRaw : "00:00")
            : (rem == 1 ? "1 parada restante" : (rem + " paradas restantes"));

        String kmhPart = (isDriver && onboardPhoneSpeedMps >= 0.3)
            ? (" · " + Math.round(onboardPhoneSpeedMps * 3.6) + " km/h")
            : "";
        String distText = distToNextM >= 0
            ? (SpanishTtsFormatter.formatDistance(distToNextM) + " (" + SpanishTtsFormatter.formatBlocks(distToNextM) + " c.)" + kmhPart)
            : (isDriver ? "GPS celular en vivo" + kmhPart : "En viaje · GPS activo");

        String title;
        if (isDriver) {
            title = "🎛️ Chofer · " + lineName + (cocheTxt.isEmpty() ? "" : " " + cocheTxt);
        } else {
            title = arrivingNow
                ? "🔔 ARRIBANDO · " + nextClean
                : "A bordo · " + lineName;
        }

        StringBuilder unitLine = new StringBuilder();
        if (!prettyBandera.isEmpty()) unitLine.append(prettyBandera);
        if (!isDriver && !cocheTxt.isEmpty()) {
            if (unitLine.length() > 0) unitLine.append(" · ");
            unitLine.append(cocheTxt);
        }
        if (!driverTxt.isEmpty()) {
            if (unitLine.length() > 0) unitLine.append(" · ");
            unitLine.append(driverTxt);
        }
        if (isDriver) {
            if (unitLine.length() > 0) unitLine.append(" · ");
            unitLine.append("GPS celular");
        }

        int lineColor = UberProgressBitmapRenderer.resolveLineColor(lineName);
        Bitmap badgeBmp = UberProgressBitmapRenderer.renderLineBadge(this, lineName, lineColor);
        boolean dark = UberProgressBitmapRenderer.isDarkMode(this);

        RemoteViews onboardView = new RemoteViews(getPackageName(), R.layout.notif_onboard_expanded);
        onboardView.setTextViewText(R.id.onboard_title, title);
        onboardView.setTextViewText(R.id.onboard_remaining, remLabel);
        if (isDriver) {
            onboardView.setTextColor(
                R.id.onboard_remaining,
                resolveDesvioTextColor(remLabel, driverLiveDesvioSec, dark)
            );
        }
        onboardView.setImageViewBitmap(R.id.onboard_line_badge, badgeBmp);
        onboardView.setTextViewText(R.id.onboard_next_stop, nextClean);
        onboardView.setTextViewText(R.id.onboard_dist_line, distText);
        onboardView.setTextViewText(R.id.onboard_unit_line, unitLine.toString());

        String compactBody = isDriver
            ? (remLabel + " · " + nextClean + " · " + distText)
            : (nextClean + " · " + distText);

        return new NotificationCompat.Builder(this, CHANNEL_LIVE_SILENT)
            .setSmallIcon(R.drawable.ic_stat_bus)
            .setColor(lineColor)
            .setGroup(GROUP_LIVE_ARRIVALS)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY)
            .setSortKey("000_ONBOARD")
            .setWhen(sortBaseEpochMs + 60_000L)
            .setShowWhen(false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setContentIntent(buildOpenAppIntent(stopId))
            .setContentTitle(title)
            .setContentText(compactBody)
            .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
            .setCustomBigContentView(onboardView)
            .addAction(0, "🚪 Bajar", buildServiceActionIntent(ACTION_ALIGHT, 203, null))
            .build();
    }

    // ── Custom Phone Notification Ringtone + Vibrate + Immortal Background TTS ──
    private void triggerChimeAndSpeech(String speechText) {
        acquireTtsWakeLock();
        boolean playedSound = false;
        if (soundEnabled) {
            playedSound = playDeviceNotificationChime();
        }
        if (ttsEnabled && speechText != null && !speechText.isEmpty()) {
            int ringerMode = audioManager != null ? audioManager.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;
            if (ttsSpeakInDnd || ringerMode == AudioManager.RINGER_MODE_NORMAL) {
                long delayMs = playedSound ? ("onboard".equals(phase) ? 600 : 900) : 100;
                scheduleSpeech(speechText, delayMs, true);
            } else {
                releaseTtsWakeLock();
            }
        } else {
            releaseTtsWakeLock();
        }
    }

    private boolean playDeviceNotificationChime() {
        long now = System.currentTimeMillis();
        // Si 2 colectivos disparan en el mismo tick de 10 s, sonar 1 solo timbre y encolar ambas voces
        if (now - lastChimeMs < 1400) return true;
        lastChimeMs = now;

        int ringerMode = audioManager != null ? audioManager.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;
        if (ringerMode == AudioManager.RINGER_MODE_SILENT && !ttsSpeakInDnd) return false;

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = (VibratorManager) getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                if (vm != null) {
                    vm.getDefaultVibrator().vibrate(VibrationEffect.createWaveform(new long[]{0, 150, 80, 150}, -1));
                }
            } else {
                Vibrator vib = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (vib != null && vib.hasVibrator()) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        vib.vibrate(VibrationEffect.createWaveform(new long[]{0, 150, 80, 150}, -1));
                    } else {
                        vib.vibrate(new long[]{0, 150, 80, 150}, -1);
                    }
                }
            }
        } catch (Exception ignored) {}

        if (ringerMode != AudioManager.RINGER_MODE_NORMAL && !ttsSpeakInDnd) return false;

        try {
            String customUriStr = getCustomRingtoneUri(getApplicationContext());
            Uri uri = (customUriStr != null && !customUriStr.isEmpty())
                ? Uri.parse(customUriStr)
                : RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            Ringtone ringtone = uri != null ? RingtoneManager.getRingtone(getApplicationContext(), uri) : null;
            if (ringtone == null) {
                Uri fallback = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                ringtone = fallback != null ? RingtoneManager.getRingtone(getApplicationContext(), fallback) : null;
            }
            if (ringtone != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    ringtone.setAudioAttributes(
                        new AudioAttributes.Builder()
                            .setUsage(ttsSpeakInDnd
                                ? AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE
                                : AudioAttributes.USAGE_NOTIFICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build()
                    );
                }
                ringtone.play();
                return true;
            }
        } catch (Exception e) {
            Log.w(TAG, "Ringtone play failed", e);
        }
        return false;
    }

    // ── Self-Healing Background TTS (never sleeps after minutes in Doze / One UI!) ──
    private void scheduleSpeech(String text, long delayMs, boolean queueAdd) {
        if (text == null || text.trim().isEmpty()) return;
        acquireTtsWakeLock();
        if (delayMs <= 0) {
            speakNow(text, queueAdd);
            return;
        }
        if (speechExecutor == null || speechExecutor.isShutdown()) {
            speechExecutor = Executors.newSingleThreadScheduledExecutor();
        }
        // Usar ScheduledExecutorService + WakeLock (a diferencia de Handler.postDelayed, no se congela en Doze)
        ScheduledFuture<?> fut = speechExecutor.schedule(() -> {
            speakNow(text, queueAdd);
        }, delayMs, TimeUnit.MILLISECONDS);
        scheduledSpeechFutures.add(fut);
    }

    private void cancelPendingSpeech() {
        synchronized (scheduledSpeechFutures) {
            for (ScheduledFuture<?> f : scheduledSpeechFutures) {
                try {
                    f.cancel(false);
                } catch (Exception ignored) {}
            }
            scheduledSpeechFutures.clear();
        }
        for (ScheduledFuture<?> wd : utteranceWatchdogs.values()) {
            try {
                wd.cancel(false);
            } catch (Exception ignored) {}
        }
        utteranceWatchdogs.clear();
        activeUtteranceTexts.clear();
        if (tts != null && ttsReady) {
            try {
                tts.stop();
            } catch (Exception ignored) {}
        }
        releaseTtsWakeLock();
    }

    private void speakNow(String text, boolean queueAdd) {
        if (text == null || text.trim().isEmpty()) return;
        acquireTtsWakeLock();

        if (!ttsReady || tts == null) {
            pendingInitSpeeches.add(text);
            if (!ttsInitializing) {
                reinitTtsEngine();
            }
            return;
        }

        requestAudioFocus();
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
        String uttId = "dgps-" + System.nanoTime();
        activeUtteranceTexts.put(uttId, text);

        try {
            tts.setSpeechRate(ttsSpeechRate);
            int res = tts.speak(
                text,
                queueAdd ? TextToSpeech.QUEUE_ADD : TextToSpeech.QUEUE_FLUSH,
                params,
                uttId
            );
            if (res != TextToSpeech.SUCCESS) {
                // El servicio Binder remoto de Google/Samsung TTS se durmió: recrear motor y reproducir!
                Log.w(TAG, "tts.speak returned ERROR (" + res + ") -> reinitializing TTS engine");
                activeUtteranceTexts.remove(uttId);
                pendingInitSpeeches.add(text);
                reinitTtsEngine();
                return;
            }

            // Watchdog de 2.8 s: si onStart(uttId) no arrancó, el motor TTS remoto quedó zombi -> reiniciar y reintentar
            if (speechExecutor != null && !speechExecutor.isShutdown()) {
                ScheduledFuture<?> wd = speechExecutor.schedule(() -> {
                    utteranceWatchdogs.remove(uttId);
                    String stuckText = activeUtteranceTexts.remove(uttId);
                    if (stuckText != null && retriedUtterances.add(uttId)) {
                        Log.w(TAG, "TTS watchdog triggered (silent binder) -> recreating TTS engine");
                        pendingInitSpeeches.add(stuckText);
                        reinitTtsEngine();
                    }
                }, 2800L, TimeUnit.MILLISECONDS);
                utteranceWatchdogs.put(uttId, wd);
            }
        } catch (Exception e) {
            Log.w(TAG, "TTS speak exception -> recreating engine", e);
            activeUtteranceTexts.remove(uttId);
            pendingInitSpeeches.add(text);
            reinitTtsEngine();
        }
    }

    private void requestAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(buildTtsAudioAttributes())
                    .setAcceptsDelayedFocusGain(false)
                    .build();
                audioManager.requestAudioFocus(audioFocusRequest);
            } else {
                audioManager.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
            }
        } catch (Exception ignored) {}
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            }
        } catch (Exception ignored) {}
    }

    // ── Snapshot Bridge back to Capacitor WebView ─────────────────────────────
    private void broadcastSnapshot() {
        JSONObject snap = buildSnapshotJson();
        lastKnownSnapshot = "idle".equals(phase) ? null : snap;
        StateListener listener = stateListener;
        if (listener != null) {
            mainHandler.post(() -> listener.onTripStateChanged(snap));
        }
    }

    private void broadcastWatches() {
        JSONArray arr = new JSONArray();
        synchronized (watchedAlerts) {
            for (WatchAlert w : watchedAlerts.values()) {
                arr.put(w.toJson());
            }
        }
        StateListener listener = stateListener;
        if (listener != null) {
            mainHandler.post(() -> listener.onWatchedAlertsChanged(arr));
        }
    }

    private void broadcastFavWatches() {
        JSONArray arr = new JSONArray();
        synchronized (favEntityWatches) {
            for (FavEntityWatch fw : favEntityWatches.values()) {
                arr.put(fw.toJson());
            }
        }
        StateListener listener = stateListener;
        if (listener != null) {
            mainHandler.post(() -> listener.onFavWatchesChanged(arr));
        }
    }

    private JSONObject buildSnapshotJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("phase", phase);
            o.put("rideRole", rideRole);
            o.put("lineName", lineName);
            o.put("codLinea", codLinea);
            o.put("coche", coche);
            o.put("choferNombre", choferNombre);
            o.put("choferLegajo", choferLegajo);
            o.put("bandera", bandera);
            o.put("scheduledHHMM", scheduledHHMM);
            o.put("stopId", stopId);
            o.put("stopName", stopName);
            o.put("distM", distM >= 0 ? Math.round(distM) : JSONObject.NULL);
            o.put("etaMin", etaMin >= 0 ? etaMin : JSONObject.NULL);
            o.put("progress01", progress01);
            o.put("minuteByMinute", minuteByMinute);
            o.put("ttsEnabled", ttsEnabled);
            o.put("arrivingNow", arrivingNow);
            o.put("usingPhoneGps", gpsListening);
            o.put("onboardBranchIdx", onboardBranchIdx);
            o.put("onboardBanderaRollovers", onboardBanderaRollovers);
            if (onboardPhoneGpsMs > 0 && (onboardPhoneLat != 0 || onboardPhoneLng != 0)) {
                o.put("phoneLat", onboardPhoneLat);
                o.put("phoneLng", onboardPhoneLng);
                o.put("phoneSpeedMps", onboardPhoneSpeedMps >= 0 ? onboardPhoneSpeedMps : JSONObject.NULL);
                o.put("phoneBearing", onboardPhoneBearing >= 0 ? onboardPhoneBearing : JSONObject.NULL);
                o.put("phoneAccuracyM", onboardPhoneAccuracyM > 0 ? onboardPhoneAccuracyM : JSONObject.NULL);
                o.put("phoneGpsMs", onboardPhoneGpsMs);
            }
            if ("driver".equals(rideRole) && !driverLiveDesvioRaw.isEmpty()) {
                o.put("driverDesvioRaw", driverLiveDesvioRaw);
                o.put("driverDesvioSec", driverLiveDesvioSec);
            }
            o.put("remainingStops", "onboard".equals(phase) ? Math.max(0, orderedStops.size() - nextStopIdx) : 0);
            if ("onboard".equals(phase) && nextStopIdx < orderedStops.size()) {
                RouteStop ns = orderedStops.get(nextStopIdx);
                JSONObject nsObj = new JSONObject();
                nsObj.put("id", ns.id);
                nsObj.put("nombre", ns.nombre);
                nsObj.put("cleanName", ns.cleanName);
                o.put("nextStop", nsObj);
                o.put("distToNextM", distToNextM >= 0 ? Math.round(distToNextM) : JSONObject.NULL);
            }
            if (!orderedStops.isEmpty()) {
                o.put("finalStopName", orderedStops.get(orderedStops.size() - 1).cleanName);
            }
        } catch (Exception ignored) {}
        return o;
    }

    private static String sanitizeScheduledHHMM(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.matches("^\\d{1,2}:\\d{2}.*$")) {
            return s.length() >= 5 ? s.substring(0, 5) : s;
        }
        return "";
    }

    private static double haversineMeters(double lat1, double lng1, double lat2, double lng2) {
        double R = 6371000.0;
        double dLat = Math.toRadians(lat2 - lat1);
        double dLng = Math.toRadians(lng2 - lng1);
        double a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
            + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2))
            * Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return R * 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1.0 - a));
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        // Android 15+ FGS timeout guard: guardar estado y detener ordenadamente sin crashear
        persistState();
        cancelDozeHeartbeat();
        releaseWakeLock();
        releaseTtsWakeLock();
        stopSelf(startId);
    }

    @Override
    public void onDestroy() {
        serviceRunning = false;
        stopWaitingPoller();
        stopGpsUpdates();
        cancelDozeHeartbeat();
        cancelPendingSpeech();
        releaseWakeLock();
        releaseTtsWakeLock();
        if (pollExecutor != null) pollExecutor.shutdownNow();
        if (speechExecutor != null) speechExecutor.shutdownNow();
        if (tts != null) {
            try {
                tts.shutdown();
            } catch (Exception ignored) {}
        }
        abandonAudioFocus();
        super.onDestroy();
    }
}
