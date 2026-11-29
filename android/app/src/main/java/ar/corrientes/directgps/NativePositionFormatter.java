package ar.corrientes.directgps;

import android.content.Context;
import android.location.Address;
import android.location.Geocoder;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Formateador nativo de ubicación actual para notificaciones en vivo de favoritos (v3.2.0).
 * Soporta los 3 modos configurables en Ajustes sin prefijos redundantes ("Últ. parada:", "Calle:", etc.):
 *  1) "last_stop"           -> Última parada donde se vio al colectivo (ej. "Sta. Fe y Junín", "Plaza Cabral")
 *  2) "street"              -> Nombre de la calle según última actualización GPS (ej. "Av. Pedro Ferré")
 *  3) "street_intersection" -> Nombre de la calle e intersección según último GPS (ej. "Av. Pedro Ferré y Brasil")
 */
public final class NativePositionFormatter {

    private static final String TAG = "NativePosFmt";

    public static final String MODE_LAST_STOP = "last_stop";
    public static final String MODE_STREET = "street";
    public static final String MODE_STREET_INTERSECTION = "street_intersection";

    private static final Pattern GENERIC_STOP_PATTERN = Pattern.compile("^(PARADA\\s+)?(CT|CH)\\d+[A-Z0-9º°]*$", Pattern.CASE_INSENSITIVE);
    private static final Pattern REDUNDANT_PREFIX_PATTERN = Pattern.compile("^(?:ULT\\.?\\s*PARADA|ÚLT\\.?\\s*PARADA|ULTIMA\\s+PARADA|ÚLTIMA\\s+PARADA|PARADA|CALLE|UBICACI[OÓ]N)\\s*[:\\-]?\\s*", Pattern.CASE_INSENSITIVE);
    private static final Pattern DIR_SUFFIX_PATTERN = Pattern.compile("(?:\\s*\\((?:IDA|VTA|VUELTA)\\)|\\s+(?:IDA|VTA|VUELTA))+$", Pattern.CASE_INSENSITIVE);
    private static final Pattern STREET_SPLIT_PATTERN = Pattern.compile("\\s+(?:Y|E)\\s+|\\s*-\\s*|-|\\s*/\\s*", Pattern.CASE_INSENSITIVE);

    private static final class StopRecord {
        final String id;
        final String rawName;
        final String cleanName;
        final String primaryStreet;
        final String secondaryStreet;
        final double lat;
        final double lng;

        StopRecord(String id, String rawName, String cleanName, String primaryStreet, String secondaryStreet, double lat, double lng) {
            this.id = id;
            this.rawName = rawName;
            this.cleanName = cleanName;
            this.primaryStreet = primaryStreet;
            this.secondaryStreet = secondaryStreet;
            this.lat = lat;
            this.lng = lng;
        }
    }

    public static final class ResolvedPositions {
        public final String lastStop;
        public final String street;
        public final String streetIntersection;
        public final String gridKey;

        ResolvedPositions(String lastStop, String street, String streetIntersection, String gridKey) {
            this.lastStop = lastStop;
            this.street = street;
            this.streetIntersection = streetIntersection;
            this.gridKey = gridKey;
        }

        public String pick(String mode) {
            if (MODE_LAST_STOP.equals(mode)) {
                return !lastStop.isEmpty() ? lastStop : (!streetIntersection.isEmpty() ? streetIntersection : street);
            }
            if (MODE_STREET.equals(mode)) {
                return !street.isEmpty() ? street : (!streetIntersection.isEmpty() ? streetIntersection : lastStop);
            }
            return !streetIntersection.isEmpty() ? streetIntersection : (!street.isEmpty() ? street : lastStop);
        }
    }

    private static volatile Map<String, StopRecord> stopById = null;
    private static volatile List<StopRecord> namedStops = null;
    private static final Map<String, String> GEOCODER_STREET_CACHE = new ConcurrentHashMap<>();

    private NativePositionFormatter() {}

    public static String normalizeMode(@Nullable String raw) {
        if (MODE_LAST_STOP.equals(raw)) return MODE_LAST_STOP;
        if (MODE_STREET.equals(raw)) return MODE_STREET;
        return MODE_STREET_INTERSECTION;
    }

    public static String computeGridKey(double lat, double lng) {
        if (!Double.isFinite(lat) || !Double.isFinite(lng) || (lat == 0 && lng == 0)) return "";
        long gx = Math.round(lat * 2500.0);
        long gy = Math.round(lng * 2500.0);
        return gx + "," + gy;
    }

    /**
     * Resuelve de una sola vez las 3 variantes (última parada, solo calle, calle e intersección).
     * Debe invocarse desde un hilo de fondo (pollExecutor) porque puede consultar Geocoder.
     */
    public static ResolvedPositions resolveAll(
        Context ctx,
        @Nullable String lastStopId,
        @Nullable String projectedStopName,
        double lat,
        double lng,
        boolean allowGeocoder
    ) {
        ensureCatalogLoaded(ctx);
        String gridKey = computeGridKey(lat, lng);
        boolean hasCoords = !gridKey.isEmpty();

        // 1) Última parada (sin prefijo "Últ. parada:")
        String lastStop = "";
        if (projectedStopName != null && !projectedStopName.trim().isEmpty() && !isGenericStopCode(projectedStopName)) {
            lastStop = cleanPureLabel(projectedStopName);
        }
        if (lastStop.isEmpty() && lastStopId != null && !lastStopId.trim().isEmpty()) {
            StopRecord rec = stopById != null ? stopById.get(lastStopId.trim().toUpperCase(Locale.ROOT)) : null;
            if (rec != null && !rec.cleanName.isEmpty()) {
                lastStop = rec.cleanName;
            }
        }

        // Buscar paradas nombradas más cercanas al GPS para intersección y respaldo offline
        StopRecord nearest = null;
        double nearestDist = Double.MAX_VALUE;
        StopRecord nearestWithCross = null;
        double nearestCrossDist = Double.MAX_VALUE;
        if (hasCoords && namedStops != null) {
            for (StopRecord s : namedStops) {
                double d = haversineMeters(lat, lng, s.lat, s.lng);
                if (d < nearestDist) {
                    nearestDist = d;
                    nearest = s;
                }
                if (!s.secondaryStreet.isEmpty() && d < nearestCrossDist) {
                    nearestCrossDist = d;
                    nearestWithCross = s;
                }
            }
        }

        if (lastStop.isEmpty() && nearest != null && nearestDist <= 380.0) {
            lastStop = nearest.cleanName;
        }
        if (lastStop.isEmpty() && lastStopId != null && !lastStopId.trim().isEmpty()) {
            lastStop = lastStopId.trim().toUpperCase(Locale.ROOT);
        }

        // 2) Nombre de calle según último GPS (Geocoder cacheado por celda de ~40 m + respaldo catálogo)
        String geoStreet = "";
        if (hasCoords) {
            String cached = GEOCODER_STREET_CACHE.get(gridKey);
            if (cached != null) {
                geoStreet = cached;
            } else if (allowGeocoder) {
                geoStreet = queryGeocoderStreet(ctx, lat, lng);
                if (GEOCODER_STREET_CACHE.size() > 600) {
                    GEOCODER_STREET_CACHE.clear();
                }
                GEOCODER_STREET_CACHE.put(gridKey, geoStreet);
            }
        }

        String street = geoStreet;
        if (street.isEmpty() && nearest != null && nearestDist <= 260.0) {
            street = !nearest.primaryStreet.isEmpty() ? nearest.primaryStreet : nearest.cleanName;
        }
        if (street.isEmpty() && !lastStop.isEmpty()) {
            String[] parts = splitStreets(lastStop);
            street = parts[0].isEmpty() ? lastStop : parts[0];
        }

        // 3) Calle e intersección según último GPS (sin prefijos redundantes)
        String intersection = buildStreetIntersection(street, nearest, nearestDist, nearestWithCross, nearestCrossDist, lat, lng);
        if (intersection.isEmpty()) {
            intersection = !street.isEmpty() ? street : lastStop;
        }

        return new ResolvedPositions(
            truncate(lastStop, 44),
            truncate(street, 44),
            truncate(intersection, 48),
            gridKey
        );
    }

    private static String buildStreetIntersection(
        String gpsStreet,
        @Nullable StopRecord nearest,
        double nearestDist,
        @Nullable StopRecord nearestWithCross,
        double nearestCrossDist,
        double lat,
        double lng
    ) {
        String normGps = normalizeForCompare(gpsStreet);

        // A) Si hay una parada cercana con intersección (<= 170 m) que coincide con la calle del GPS
        if (!normGps.isEmpty() && namedStops != null) {
            StopRecord bestMatching = null;
            double bestDist = 185.0;
            String bestCross = "";

            for (StopRecord s : namedStops) {
                double d = haversineMeters(lat, lng, s.lat, s.lng);
                if (d > bestDist) continue;
                String pNorm = normalizeForCompare(s.primaryStreet);
                String sNorm = normalizeForCompare(s.secondaryStreet);
                if (streetsMatch(normGps, pNorm) && !s.secondaryStreet.isEmpty() && !streetsMatch(normGps, sNorm)) {
                    bestDist = d;
                    bestMatching = s;
                    bestCross = s.secondaryStreet;
                } else if (!sNorm.isEmpty() && streetsMatch(normGps, sNorm) && !s.primaryStreet.isEmpty() && !streetsMatch(normGps, pNorm)) {
                    bestDist = d;
                    bestMatching = s;
                    bestCross = s.primaryStreet;
                }
            }
            if (bestMatching != null && !bestCross.isEmpty()) {
                return joinIntersection(gpsStreet, bestCross);
            }

            // B) Si ninguna parada tiene explícitamente gpsStreet, buscar la calle transversal más cercana (<= 135 m)
            String crossCandidate = "";
            double crossBestDist = 140.0;
            for (StopRecord s : namedStops) {
                double d = haversineMeters(lat, lng, s.lat, s.lng);
                if (d > crossBestDist) continue;
                if (!s.secondaryStreet.isEmpty() && !streetsMatch(normGps, normalizeForCompare(s.secondaryStreet))) {
                    crossBestDist = d;
                    crossCandidate = s.secondaryStreet;
                } else if (!s.primaryStreet.isEmpty() && !streetsMatch(normGps, normalizeForCompare(s.primaryStreet))) {
                    crossBestDist = d;
                    crossCandidate = s.primaryStreet;
                }
            }
            if (!crossCandidate.isEmpty()) {
                return joinIntersection(gpsStreet, crossCandidate);
            }
        }

        // C) Si Geocoder no devolvió calle, usar directamente la intersección de la parada más cercana (<= 220 m)
        if (normGps.isEmpty()) {
            if (nearestWithCross != null && nearestCrossDist <= 220.0) {
                return joinIntersection(nearestWithCross.primaryStreet, nearestWithCross.secondaryStreet);
            }
            if (nearest != null && nearestDist <= 220.0) {
                return nearest.cleanName;
            }
        }

        return gpsStreet;
    }

    private static String joinIntersection(String a, String b) {
        String ca = cleanStreetToken(a);
        String cb = cleanStreetToken(b);
        if (ca.isEmpty()) return cb;
        if (cb.isEmpty()) return ca;
        if (streetsMatch(normalizeForCompare(ca), normalizeForCompare(cb))) return ca;
        String conj = cb.toLowerCase(Locale.ROOT).startsWith("i") || cb.toLowerCase(Locale.ROOT).startsWith("hi")
            ? " e "
            : " y ";
        return ca + conj + cb;
    }

    private static String queryGeocoderStreet(Context ctx, double lat, double lng) {
        try {
            if (!Geocoder.isPresent()) return "";
            Geocoder geocoder = new Geocoder(ctx.getApplicationContext(), new Locale("es", "AR"));
            @SuppressWarnings("deprecation")
            List<Address> list = geocoder.getFromLocation(lat, lng, 2);
            if (list == null || list.isEmpty()) return "";
            for (Address addr : list) {
                if (addr == null) continue;
                String th = addr.getThoroughfare();
                if (th != null && !th.trim().isEmpty() && !th.trim().matches("^\\d+$")) {
                    return cleanStreetToken(th);
                }
                String feat = addr.getFeatureName();
                if (feat != null && !feat.trim().isEmpty() && !feat.trim().matches("^\\d+[\\s\\-\\d]*$")
                    && !feat.contains("+")) {
                    return cleanStreetToken(feat);
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "Geocoder lookup skipped: " + e.getMessage());
        }
        return "";
    }

    private static synchronized void ensureCatalogLoaded(Context ctx) {
        if (stopById != null && namedStops != null) return;
        Map<String, StopRecord> map = new HashMap<>(1200);
        List<StopRecord> list = new ArrayList<>(1000);
        try {
            String raw = readAssetText(ctx, "public/data/catalogo.json");
            if (raw != null && !raw.isEmpty()) {
                JSONObject root = new JSONObject(raw);
                JSONArray paradas = root.optJSONArray("paradas");
                if (paradas != null) {
                    for (int i = 0; i < paradas.length(); i++) {
                        JSONObject p = paradas.optJSONObject(i);
                        if (p == null) continue;
                        String id = p.optString("id", "").trim().toUpperCase(Locale.ROOT);
                        String nom = p.optString("nombre", "").trim();
                        double la = p.optDouble("lat", Double.NaN);
                        double ln = p.optDouble("lng", Double.NaN);
                        if (id.isEmpty() || nom.isEmpty() || isGenericStopCode(nom)) continue;
                        String clean = cleanPureLabel(nom);
                        if (clean.isEmpty()) continue;
                        String[] pair = splitStreets(clean);
                        StopRecord rec = new StopRecord(
                            id,
                            nom,
                            clean,
                            pair[0],
                            pair[1],
                            Double.isFinite(la) ? la : 0.0,
                            Double.isFinite(ln) ? ln : 0.0
                        );
                        map.put(id, rec);
                        if (Double.isFinite(la) && Double.isFinite(ln) && la != 0.0 && ln != 0.0) {
                            list.add(rec);
                        }
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "catalogo.json stop index skipped: " + e.getMessage());
        }
        stopById = map;
        namedStops = list;
    }

    public static boolean isGenericStopCode(@Nullable String raw) {
        if (raw == null) return true;
        String s = raw.trim();
        return s.isEmpty() || GENERIC_STOP_PATTERN.matcher(s).matches();
    }

    /**
     * Limpia el nombre de una parada o calle quitando cualquier prefijo redundante ("Últ. parada:",
     * "Parada ", "Calle:") y sufijos "IDA"/"VTA"/"VUELTA", devolviendo solo el dato puro.
     */
    public static String cleanPureLabel(@Nullable String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.isEmpty()) return "";
        s = REDUNDANT_PREFIX_PATTERN.matcher(s).replaceFirst("").trim();
        s = DIR_SUFFIX_PATTERN.matcher(s).replaceAll("").trim();
        s = s.replaceAll("\\s+", " ");
        if (s.isEmpty()) return "";

        String[] parts = splitStreets(s);
        if (!parts[0].isEmpty() && !parts[1].isEmpty()) {
            return joinIntersection(parts[0], parts[1]);
        }
        return cleanStreetToken(s);
    }

    private static String[] splitStreets(String s) {
        String cleaned = DIR_SUFFIX_PATTERN.matcher(s.trim()).replaceAll("").trim();
        String[] tokens = STREET_SPLIT_PATTERN.split(cleaned, 2);
        if (tokens.length >= 2) {
            String a = cleanStreetToken(tokens[0]);
            String b = cleanStreetToken(tokens[1]);
            if (!a.isEmpty() && !b.isEmpty()) {
                return new String[]{a, b};
            }
        }
        return new String[]{cleanStreetToken(cleaned), ""};
    }

    private static String cleanStreetToken(@Nullable String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        s = REDUNDANT_PREFIX_PATTERN.matcher(s).replaceFirst("").trim();
        s = DIR_SUFFIX_PATTERN.matcher(s).replaceAll("").trim();
        s = s.replaceAll("^[\\-–—·•,]+|[\\-–—·•,]+$", "").trim();
        s = s.replaceAll("\\s+", " ");
        if (s.isEmpty()) return "";
        return smartTitleCase(s);
    }

    private static String smartTitleCase(String input) {
        // Si ya viene en formato mixto (ej. de Geocoder: "Av. Pedro Ferré"), respetarlo con ajustes mínimos
        boolean hasLower = false;
        boolean hasUpper = false;
        for (int i = 0; i < input.length(); i++) {
            char ch = input.charAt(i);
            if (Character.isLowerCase(ch)) hasLower = true;
            if (Character.isUpperCase(ch)) hasUpper = true;
        }
        if (hasLower && hasUpper) {
            return input.replaceAll("\\bAvenida\\b", "Av.").replaceAll("\\s+", " ").trim();
        }

        String[] words = input.toLowerCase(new Locale("es", "AR")).split("\\s+");
        StringBuilder out = new StringBuilder(input.length());
        for (int i = 0; i < words.length; i++) {
            String w = words[i];
            if (w.isEmpty()) continue;
            if (out.length() > 0) out.append(' ');
            if ("av.".equals(w) || "av".equals(w) || "avenida".equals(w)) {
                out.append("Av.");
            } else if ("b°".equals(w) || "bº".equals(w) || "bo".equals(w) || "barrio".equals(w)) {
                out.append("B°");
            } else if ("gral.".equals(w) || "gral".equals(w)) {
                out.append("Gral.");
            } else if ("dr.".equals(w) || "dr".equals(w)) {
                out.append("Dr.");
            } else if ("pte.".equals(w) || "pte".equals(w) || "pres.".equals(w) || "prest.".equals(w)) {
                out.append("Pte.");
            } else if ("sta.".equals(w) || "sta".equals(w)) {
                out.append("Sta.");
            } else if ("pje.".equals(w) || "pje".equals(w)) {
                out.append("Pje.");
            } else if (i > 0 && ("de".equals(w) || "del".equals(w) || "la".equals(w) || "las".equals(w)
                || "los".equals(w) || "y".equals(w) || "e".equals(w) || "el".equals(w) || "al".equals(w))) {
                out.append(w);
            } else {
                out.append(Character.toUpperCase(w.charAt(0)));
                if (w.length() > 1) out.append(w.substring(1));
            }
        }
        return out.toString();
    }

    private static String normalizeForCompare(@Nullable String raw) {
        if (raw == null) return "";
        String s = raw.toLowerCase(Locale.ROOT)
            .replace('á', 'a').replace('é', 'e').replace('í', 'i')
            .replace('ó', 'o').replace('ú', 'u').replace('ñ', 'n')
            .replaceAll("\\b(av|avenida|calle|gral|general|dr|doctor|pte|presidente|cnel|coronel|sta|santa|b°|bº|barrio)\\.?\\b", " ")
            .replaceAll("[^a-z0-9]+", " ")
            .trim();
        return s;
    }

    private static boolean streetsMatch(String normA, String normB) {
        if (normA.isEmpty() || normB.isEmpty()) return false;
        if (normA.equals(normB)) return true;
        if (normA.length() >= 4 && normB.contains(normA)) return true;
        if (normB.length() >= 4 && normA.contains(normB)) return true;
        return false;
    }

    private static String truncate(String s, int maxLen) {
        if (s == null) return "";
        String t = s.trim();
        if (t.length() <= maxLen) return t;
        return t.substring(0, maxLen - 1).trim() + "…";
    }

    @Nullable
    private static String readAssetText(Context ctx, String assetPath) {
        try (InputStream is = ctx.getAssets().open(assetPath);
             BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder(16384);
            char[] buf = new char[4096];
            int n;
            while ((n = br.read(buf)) != -1) {
                sb.append(buf, 0, n);
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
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
}
