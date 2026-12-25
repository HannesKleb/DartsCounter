package com.DartsCounter.DartsCounter_backend;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ThrowCollectorTest {
    @TempDir
    Path dataDir;

    private CalibrationService calibration;
    private ThrowCollector collector;

    @BeforeEach
    void setUp() {
        calibration = new CalibrationService(dataDir.toString(), new String[] {"0", "2", "4"},
                new double[] {0, 120, 240}, 500, 60, 640);
        collector = new ThrowCollector(calibration, 60_000, new String[] {"0", "2", "4"}); // Zeitfenster spielt keine Rolle
    }

    private double px(int cam, double x, double y) {
        return calibration.models().get(cam).pixel(x, y);
    }

    @Test
    void throwIsFinishedAsSoonAsAllCamerasReported() {
        for (int cam = 0; cam < 3; cam++) collector.report(cam, px(cam, 0, -103));
        ThrowCollector.Hit hit = collector.lastHit();
        assertEquals("T20", hit.field());
    }

    @Test
    void quickThrowsAreNotMixedUp() {
        // Pfeil 2 kommt, bevor Kamera 2 und 3 Pfeil 1 gemeldet haben (langsamere Kameras)
        collector.report(0, px(0, 0, -103));     // Pfeil 1: T20
        collector.report(0, px(0, 0, -166));     // Pfeil 2: D20 (Kamera 1 schon beim zweiten)
        collector.report(1, px(1, 0, -103));
        collector.report(2, px(2, 0, -103));     // Pfeil 1 komplett
        assertEquals("T20", collector.lastHit().field());
        collector.report(1, px(1, 0, -166));
        collector.report(2, px(2, 0, -166));     // Pfeil 2 komplett

        List<ThrowCollector.Hit> hits = collector.hitsAfter(0);
        assertEquals(2, hits.size());
        assertEquals("T20", hits.get(0).field());
        assertEquals("D20", hits.get(1).field());
        assertTrue(collector.hitsAfter(hits.get(1).id()).isEmpty());
    }

    // mit den Sollwerten kalibrieren, damit die Prüfung über die dritte Kamera greift
    private void calibrate() {
        calibration.start();
        double[][] points = {{0, -103}, {0, 103}, {103, 0}, {-103, 0}, {60, -60}, {-60, 60}, {60, 60}, {-60, -60},
                {0, -160}, {150, 40}, {-140, -50}, {20, 10}};
        for (double[] p : points) {
            calibration.offerThrow(Map.of(0, px(0, p[0], p[1]), 1, px(1, p[0], p[1]), 2, px(2, p[0], p[1])));
            calibration.addPoint(p[0], p[1]);
        }
        calibration.finish();
    }

    @Test
    void occludedDartUsesColumnOfDartInFront() throws Exception {
        calibrate();
        collector.orphanMs = 200;
        // Pfeil 1 in der T20, alle Kameras sehen ihn
        for (int cam = 0; cam < 3; cam++) collector.report(cam, px(cam, 0, -103));
        // Pfeil 2 knapp daneben: Kamera 1 und 3 sehen ihn in derselben Spalte wie Pfeil 1 (verdeckt), nur Kamera 2 meldet
        double x2 = 8, y2 = -100;
        collector.present(0, List.of(px(0, 0, -103)));
        collector.present(2, List.of(px(2, x2, y2)));
        collector.report(1, px(1, x2, y2));
        collector.flush();
        Thread.sleep(600);
        List<ThrowCollector.Hit> hits = collector.hitsAfter(0);
        assertEquals(2, hits.size(), "Treffer: " + hits);
        assertEquals("T20", hits.get(1).field());
    }

    @Test
    void lateCameraIsPairedAfterWindow() {
        // Kamera 2 meldet erst nach dem Zeitfenster (Werfer stand davor): wird trotzdem zum Treffer zusammengelegt
        collector.report(0, px(0, 0, -103));
        collector.flush();
        assertNull(collector.lastHit());
        collector.report(1, px(1, 0, -103));
        collector.flush();
        assertEquals("T20", collector.lastHit().field());
        // Nachzügler der dritten Kamera zählt nicht als eigener Treffer
        long id = collector.lastHit().id();
        collector.report(2, px(2, 0, -103));
        collector.flush();
        assertEquals(id, collector.lastHit().id());
    }

    @Test
    void singleCameraIsNotAHit() {
        collector.report(0, 300);
        collector.flush();
        assertNull(collector.lastHit());
    }
}
