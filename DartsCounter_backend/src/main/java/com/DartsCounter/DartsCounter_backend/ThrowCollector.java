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
    static final long ORPHAN_MS = 4000;
    private record Single(long time, int camera, Map<Integer, Double> pixels) {}
    private final List<Single> singles = new ArrayList<>();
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
            cams = pixels.keySet().stream().map(c -> String.valueOf(c + 1)).collect(java.util.stream.Collectors.joining(","));
        }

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
        singles.removeIf(s -> {
            boolean old = now - s.time() > ORPHAN_MS;
            if (old) System.out.println(time + " verworfen: nur Kamera " + (s.camera() + 1) + " hat den Pfeil gesehen");
            return old;
        });
        if (calibration.isCalibrated()) {
            CameraModel model = calibration.models().get(cam);
            for (Recent r : recent) {
                if (now - r.time() > ORPHAN_MS || r.pixels().containsKey(cam) || model == null) continue;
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
        singles.add(new Single(now, cam, pixels));
        System.out.println(time + " Kamera " + (cam + 1) + " allein, wartet auf eine zweite");
        return null;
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
