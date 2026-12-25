package com.DartsCounter.DartsCounter_backend;

import java.util.HashMap;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import jakarta.annotation.PreDestroy;

/**
 * Sammelt die Meldungen der Kamera-Threads zu Würfen. Mehrere Würfe dürfen gleichzeitig offen sein, damit schnell
 * hintereinander geworfene Pfeile nicht vermischt werden:
 * - Jede Kamera sieht die Pfeile in derselben Reihenfolge. Eine Meldung gehört deshalb zum ältesten offenen Wurf,
 *   dem diese Kamera noch fehlt.
 * - Ist die Kalibrierung fertig, wird zusätzlich geprüft, ob die Sichtlinie zum Wurf passt (hat eine Kamera einen
 *   Pfeil verpasst, landet ihr nächster Pfeil so nicht im falschen Wurf).
 * - Ein Wurf ist fertig, sobald alle Kameras ihn gemeldet haben, spätestens nach dem Zeitfenster.
 * Danach geht er an die Kalibrierung (wenn sie läuft) oder wird trianguliert und als Treffer gespeichert.
 */
@Service
public class ThrowCollector {

    public record Hit(long id, String field, int score, double x, double y, boolean calibrated, long timestamp) {}

    static final double MATCH_MM = 20;  // so weit darf eine Sichtlinie am bisher berechneten Punkt vorbeigehen
    private static final int MAX_HITS = 50;
    // Meldet nur eine Kamera, wird so lange auf eine zweite gewartet: eine Kamera, vor der der Werfer steht,
    // meldet den Pfeil erst, wenn er aus dem Bild ist, oft erst nach dem Zeitfenster
    long orphanMs = 4000; // in Tests kürzer
    private record Single(long time, int camera, Map<Integer, Double> pixels) {}
    private final List<Single> singles = new ArrayList<>();
    // Spalten der Pfeile, die jede Kamera gerade sieht (auch alte): für Pfeile, die in einer Kamera hinter
    // einem anderen stecken und deshalb nicht neu gemeldet werden
    private final Map<Integer, List<Double>> present = new HashMap<>();
    private final Map<Integer, Long> presentAt = new HashMap<>();
    static final double OCCLUDED_MATCH_PX = 15; // so genau muss die dritte Kamera zur Vermutung passen
    private record Recent(long time, Map<Integer, Double> pixels, Triangulator.Point point, String field) {}
    private final java.util.Deque<Recent> recent = new java.util.ArrayDeque<>();
    private final Map<Long, Map<Integer, Double>> hitPixels = new HashMap<>(); // was die Kameras gesehen haben, für Korrekturen

    private static final class Group {
        final long id;
        final Map<Integer, Double> pixels = new TreeMap<>();

        Group(long id) {
            this.id = id;
        }
    }

    private final CalibrationService calibration;
    private final long windowMs;
    private final int cameraCount;
    private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "throw-collector");
        t.setDaemon(true);
        return t;
    });

    private final List<Group> open = new ArrayList<>(); // älteste zuerst
    private long nextGroupId = 1;
    private long nextId = 1;
    private final Deque<Hit> hits = new ArrayDeque<>();  // neueste zuerst

    public ThrowCollector(CalibrationService calibration,
                          @Value("${dartscounter.detection.window-ms:1200}") long windowMs,
                          @Value("${dartscounter.cameras}") String[] cameras) {
        this.calibration = calibration;
        this.windowMs = windowMs;
        this.cameraCount = cameras.length;
    }

    /** Von jedem Kamera-Thread nach jedem ruhigen Bild: Spalten aller Pfeile, die die Kamera gerade sieht. */
    public synchronized void present(int camera, List<Double> columns) {
        present.put(camera, List.copyOf(columns));
        presentAt.put(camera, System.currentTimeMillis());
    }

    // von jedem Kamera-Thread aufgerufen
    public void report(int camera, double pixelX) {
        Group complete = null;
        synchronized (this) {
            Group target = null;
            for (Group g : open) {
                if (!g.pixels.containsKey(camera) && fits(g, camera, pixelX)) {
                    target = g;
                    break;
                }
            }
            if (target == null) {
                target = new Group(nextGroupId++);
                open.add(target);
                long id = target.id;
                timer.schedule(() -> flush(id), windowMs, TimeUnit.MILLISECONDS);
            }
            target.pixels.put(camera, pixelX);
            if (target.pixels.size() >= cameraCount) { // alle Kameras da: nicht auf das Zeitfenster warten
                open.remove(target);
                complete = target;
            }
        }
        if (complete != null) finish(complete.pixels);
    }

    // passt die Sichtlinie dieser Kamera zu dem, was die anderen Kameras für diesen Wurf gemeldet haben?
    private boolean fits(Group g, int camera, double pixelX) {
        if (g.pixels.size() < 2 || !calibration.isCalibrated()) return true; // nicht prüfbar: Reihenfolge entscheidet
        Map<Integer, CameraModel> models = calibration.models();
        CameraModel model = models.get(camera);
        Triangulator.Point p = Triangulator.locate(g.pixels, models);
        if (model == null || p == null) return true;
        double[] line = model.lineFor(pixelX); // normiert: A·x + B·y + C = Abstand in mm
        return Math.abs(line[0] * p.x() + line[1] * p.y() + line[2]) <= MATCH_MM;
    }

    /** Alle offenen Würfe sofort abschließen (sonst nach Ablauf des Zeitfensters automatisch). */
    public void flush() {
        List<Group> all;
        synchronized (this) {
            all = new ArrayList<>(open);
            open.clear();
        }
        for (Group g : all) finish(g.pixels);
    }

    private void flush(long groupId) {
        Group done = null;
        synchronized (this) {
            for (Group g : open) {
                if (g.id == groupId) {
                    done = g;
                    break;
                }
            }
            if (done == null) return; // schon fertig
            open.remove(done);
        }
        finish(done.pixels);
    }

    private void finish(Map<Integer, Double> pixels) {
        String time = java.time.LocalTime.now().format(ArrowDetection.CLOCK);
        String cams = pixels.keySet().stream().map(c -> String.valueOf(c + 1)).collect(java.util.stream.Collectors.joining(","));
        if (calibration.offerThrow(pixels)) {
            System.out.println(time + " Kalibrierwurf von Kamera " + cams);
            return;
        }

        if (pixels.size() == 1) {
            pixels = pairSingle(pixels, time);
            if (pixels == null) return;
        }

        count(pixels, time);
    }

    private void count(Map<Integer, Double> pixels, String time) {
        String cams = pixels.keySet().stream().map(c -> String.valueOf(c + 1)).collect(java.util.stream.Collectors.joining(","));
        Triangulator.Point p = Triangulator.locate(pixels, calibration.models());
        if (p == null) { // Sichtlinien fast parallel
            System.out.println(time + " verworfen: Kamera " + cams + " ergibt keinen Schnittpunkt");
            return;
        }
        String field = BoardGeometry.fieldFromXY(p.x(), p.y());
        System.out.printf("%s Treffer %s (x=%.0f mm, y=%.0f mm) von Kamera %s%n", time, field, p.x(), p.y(), cams);
        synchronized (this) {
            hitPixels.put(nextId, Map.copyOf(pixels));
            recent.addFirst(new Recent(System.currentTimeMillis(), Map.copyOf(pixels), p, field));
            while (recent.size() > 10) recent.removeLast();
            hits.addFirst(new Hit(nextId++, field, BoardGeometry.fieldValue(field),
                    Math.round(p.x() * 10) / 10.0, Math.round(p.y() * 10) / 10.0,
                    calibration.isCalibrated(), System.currentTimeMillis()));
            while (hits.size() > MAX_HITS) hitPixels.remove(hits.removeLast().id());
        }
    }

    /**
     * Meldung von nur einer Kamera: gehört sie als Nachzügler zu einem gerade gezählten Treffer, wird sie verworfen;
     * wartet schon eine Einzelmeldung einer anderen Kamera, werden beide zusammengelegt; sonst wartet sie selbst.
     * @return die zusammengelegten Pixel oder null (nichts weiter zu tun)
     */
    private synchronized Map<Integer, Double> pairSingle(Map<Integer, Double> pixels, String time) {
        long now = System.currentTimeMillis();
        int cam = pixels.keySet().iterator().next();
        if (calibration.isCalibrated()) {
            CameraModel model = calibration.models().get(cam);
            for (Recent r : recent) {
                if (now - r.time() > orphanMs || r.pixels().containsKey(cam) || model == null) continue;
                double[] line = model.lineFor(pixels.get(cam));
                if (Math.abs(line[0] * r.point().x() + line[1] * r.point().y() + line[2]) <= 2 * MATCH_MM) {
                    System.out.println(time + " Kamera " + (cam + 1) + " kam zu spät, gehört zu Treffer " + r.field());
                    return null;
                }
            }
        }
        for (Single s : singles) {
            if (s.camera() != cam) {
                singles.remove(s);
                Map<Integer, Double> merged = new TreeMap<>(s.pixels());
                merged.putAll(pixels);
                return merged;
            }
        }
        Single single = new Single(now, cam, pixels);
        singles.add(single);
        System.out.println(time + " Kamera " + (cam + 1) + " allein, wartet auf eine zweite");
        timer.schedule(() -> resolveSingle(single), orphanMs, TimeUnit.MILLISECONDS);
        return null;
    }

    // Keine zweite Kamera hat gemeldet: wahrscheinlich steckt der Pfeil dort hinter einem anderen. Dann sieht sie ihn
    // in derselben Spalte wie den alten Pfeil. Diese Spalten durchprobieren; die dritte Kamera muss dazu passen.
    private void resolveSingle(Single single) {
        Map<Integer, Double> best = null;
        String how = null;
        synchronized (this) {
            if (!singles.remove(single)) return; // inzwischen zusammengelegt
            if (calibration.isCalibrated()) {
                Map<Integer, CameraModel> models = calibration.models();
                long now = System.currentTimeMillis();
                double bestScore = Double.MAX_VALUE;  // nur Kandidaten, die eine dritte Kamera bestätigt
                Map<Integer, Double> unchecked = null; // Kandidaten ohne dritte Kamera: nur nehmen, wenn es genau einer ist
                int uncheckedCount = 0;
                for (int other = 0; other < cameraCount; other++) {
                    if (other == single.camera() || !fresh(other, now)) continue;
                    for (double col : present.get(other)) {
                        Map<Integer, Double> pair = new TreeMap<>(single.pixels());
                        pair.put(other, col);
                        Triangulator.Point p = Triangulator.locate(pair, models);
                        if (p == null || Math.hypot(p.x(), p.y()) > CalibrationService.MAX_BOARD_MM) continue;
                        // dritte Kamera prüfen, wenn sie gerade Pfeile sieht
                        double score = Double.NaN;
                        for (int third = 0; third < cameraCount; third++) {
                            if (third == single.camera() || third == other || !fresh(third, now) || models.get(third) == null) continue;
                            double expected = models.get(third).pixel(p.x(), p.y());
                            score = present.get(third).stream().mapToDouble(c -> Math.abs(c - expected)).min().orElse(Double.MAX_VALUE);
                        }
                        if (Double.isNaN(score)) {
                            uncheckedCount++;
                            unchecked = pair;
                        } else if (score < bestScore) {
                            bestScore = score;
                            best = pair;
                            how = "Kamera " + (other + 1) + " verdeckt";
                        }
                    }
                }
                if (bestScore > OCCLUDED_MATCH_PX) best = null;
                if (best == null && uncheckedCount == 1) {
                    best = unchecked;
                    how = "andere Kamera verdeckt";
                }
            }
        }
        String time = java.time.LocalTime.now().format(ArrowDetection.CLOCK);
        if (best == null) {
            System.out.println(time + " verworfen: nur Kamera " + (single.camera() + 1) + " hat den Pfeil gesehen");
            return;
        }
        System.out.println(time + " " + how + ", nimmt den Pfeil, der dort schon steckt");
        count(best, time);
    }

    private boolean fresh(int camera, long now) {
        Long at = presentAt.get(camera);
        return at != null && now - at < 10_000 && present.get(camera) != null && !present.get(camera).isEmpty();
    }

    /** Kamerapixel eines Treffers oder null, wenn er schon zu alt ist. */
    public synchronized Map<Integer, Double> pixelsOf(long hitId) {
        return hitPixels.get(hitId);
    }

    public synchronized Hit lastHit() {
        return hits.peekFirst();
    }

    /** Treffer mit id größer als afterId, älteste zuerst (so geht bei schnellen Würfen keiner verloren). */
    public synchronized List<Hit> hitsAfter(long afterId) {
        List<Hit> list = new ArrayList<>();
        for (Hit h : hits) {
            if (h.id() <= afterId) break;
            list.addFirst(h);
        }
        return list;
    }

    @PreDestroy
    void shutdown() {
        timer.shutdownNow();
    }
}
