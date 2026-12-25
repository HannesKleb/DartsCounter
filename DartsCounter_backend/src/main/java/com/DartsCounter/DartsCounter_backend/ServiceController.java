package com.DartsCounter.DartsCounter_backend;

import java.util.Base64;
import java.util.List;
import java.util.Map;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

// Kameras, Treffer und Kalibrierung. Von außen nur für Admins (AccessGuard), im Heimnetz frei.
@RestController
@RequestMapping("/services")
public class ServiceController {
    record Point(Double x, Double y) {}

    record Detection(Integer camera, Double pixelX) {}

    private final CameraScanner cameraScanner;
    private final ArrowDetection arrowDetection;
    private final ThrowCollector collector;
    private final CalibrationService calibration;
    private final String[] cameras;
    private final boolean simulate;

    public ServiceController(CameraScanner cameraScanner, ArrowDetection arrowDetection, ThrowCollector collector,
                             CalibrationService calibration,
                             @Value("${dartscounter.cameras}") String[] cameras,
                             @Value("${dartscounter.detection.simulate:false}") boolean simulate) {
        this.cameraScanner = cameraScanner;
        this.arrowDetection = arrowDetection;
        this.collector = collector;
        this.calibration = calibration;
        this.cameras = cameras;
        this.simulate = simulate;
    }

    @GetMapping("/scan-cameras")
    public List<Integer> scanCameras() {
        return cameraScanner.scanCameras(10); // Scannt Indizes 0 bis 9
    }

    @PostMapping("/setRunning/{bool}")
    public Boolean setRunning(@PathVariable("bool") Boolean bool) {
        if (bool) startDetection();
        else arrowDetection.stop();
        return arrowDetection.isRunning();
    }

    // letzter erkannter Treffer; neue Treffer erkennt das Frontend an der id
    @GetMapping("/lastHit")
    public ResponseEntity<ThrowCollector.Hit> lastHit() {
        ThrowCollector.Hit hit = collector.lastHit();
        return hit == null ? ResponseEntity.noContent().build() : ResponseEntity.ok(hit);
    }

    // alle Treffer nach der id (älteste zuerst); bei schnellen Würfen hintereinander geht so keiner verloren
    @GetMapping("/hits")
    public List<ThrowCollector.Hit> hits(@RequestParam(name = "after", defaultValue = "0") long after) {
        return collector.hitsAfter(after);
    }

    /********* Kalibrierung *********/

    @GetMapping("/calibration")
    public CalibrationService.Status calibrationStatus() {
        return calibration.status();
    }

    // startet auch die Kameras, falls sie noch nicht laufen; mode=improve behält die Würfe der letzten Kalibrierung
    @PostMapping("/calibration/start")
    public CalibrationService.Status startCalibration(@RequestParam(name = "mode", defaultValue = "new") String mode) {
        CalibrationService.Status status = calibration.start("improve".equals(mode));
        if (!simulate) startDetection();
        return status;
    }

    // echte Position des zuletzt erkannten Pfeils, in mm wie im Frontend (x rechts, y unten)
    @PostMapping("/calibration/point")
    public CalibrationService.Status calibrationPoint(@RequestBody Point point) {
        if (point.x() == null || point.y() == null) throw new ApiException(HttpStatus.BAD_REQUEST, "x und y fehlen.");
        return calibration.addPoint(point.x(), point.y());
    }

    // „Erkennung testen“: Treffer auf die echte Stelle geschoben -> als Kalibrierwurf übernehmen und neu berechnen
    public record Correction(Long hitId, Double x, Double y) {}

    @PostMapping("/calibration/correct")
    public CalibrationService.Status correctHit(@RequestBody Correction correction) {
        if (correction.hitId() == null || correction.x() == null || correction.y() == null) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "hitId, x und y fehlen.");
        }
        Map<Integer, Double> pixels = collector.pixelsOf(correction.hitId());
        if (pixels == null) throw new ApiException(HttpStatus.NOT_FOUND, "Dieser Treffer ist zu alt, bitte neu werfen.");
        return calibration.correct(pixels, correction.x(), correction.y());
    }

    @PostMapping("/calibration/skip")
    public CalibrationService.Status skipThrow() {
        return calibration.skip();
    }

    @PostMapping("/calibration/undo")
    public CalibrationService.Status undoPoint() {
        return calibration.undo();
    }

    @PostMapping("/calibration/finish")
    public CalibrationService.Status finishCalibration() {
        return calibration.finish();
    }

    @PostMapping("/calibration/cancel")
    public CalibrationService.Status cancelCalibration() {
        return calibration.cancel();
    }

    /********* Diagnose *********/

    // Zustand aller Kameras: läuft, Bilder/s, Meldungen, gerade erkannte Spitzen
    @GetMapping("/debug/cameras")
    public List<CameraDiagnostics.Status> cameraStatus() {
        return arrowDetection.diagnostics();
    }

    // aktuelles Bild einer Kamera (1, 2, 3) mit eingezeichneter Erkennung
    @GetMapping("/debug/camera/{camera}")
    public ResponseEntity<byte[]> cameraImage(@PathVariable("camera") int camera) {
        CameraDiagnostics d = arrowDetection.diagnostics(camera - 1);
        byte[] jpeg = d == null ? null : d.jpeg();
        if (jpeg == null) throw new ApiException(HttpStatus.NOT_FOUND, "Kamera läuft nicht. Erst Kalibrierung starten.");
        return ResponseEntity.ok().contentType(MediaType.IMAGE_JPEG).header("Cache-Control", "no-store").body(jpeg);
    }

    // einfache Seite mit allen Kamerabildern, aktualisiert sich jede Sekunde
    @GetMapping(value = "/debug", produces = MediaType.TEXT_HTML_VALUE)
    public String debugPage() {
        StringBuilder imgs = new StringBuilder();
        for (int cam = 1; cam <= cameras.length; cam++) {
            imgs.append("<figure><img id=\"c").append(cam).append("\" alt=\"Kamera ").append(cam)
                    .append("\"><figcaption>Kamera ").append(cam).append("</figcaption></figure>");
        }
        return """
                <!doctype html><html lang="de"><head><meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <title>Kamera-Diagnose</title>
                <style>body{font-family:sans-serif;background:#111;color:#eee;margin:16px}
                figure{display:inline-block;margin:0 12px 12px 0}img{width:min(480px,100%%);background:#333;display:block}
                pre{background:#222;padding:8px;white-space:pre-wrap}</style></head><body>
                <h1>Kamera-Diagnose</h1>
                <p>Rot: Veränderung gegenüber dem Hintergrund. Grün: erkannte Pfeilspitze. Die Kameras laufen nur,
                solange eine Kalibrierung oder die Erkennung gestartet ist.</p>
                <p><button onclick="fetch('setRunning/true',{method:'POST'})">Kameras starten</button>
                <button onclick="fetch('setRunning/false',{method:'POST'})">Kameras stoppen</button></p>
                %s<pre id="s">lädt …</pre>
                <script>
                setInterval(async () => {
                  document.querySelectorAll('img').forEach((img, i) => { img.src = 'debug/camera/' + (i + 1) + '?t=' + Date.now(); });
                  try { const r = await fetch('debug/cameras'); document.getElementById('s').textContent = JSON.stringify(await r.json(), null, 2); }
                  catch (e) { document.getElementById('s').textContent = 'Backend nicht erreichbar'; }
                }, 1000);
                </script></body></html>
                """.formatted(imgs);
    }

    // alle angeschlossenen Kameras mit Nummer und Bild, um dartscounter.cameras richtig einzutragen
    @GetMapping(value = "/debug/scan", produces = MediaType.TEXT_HTML_VALUE)
    public String scanPage() {
        arrowDetection.stopAndWait(); // laufende Kameras sind sonst belegt
        StringBuilder imgs = new StringBuilder();
        cameraScanner.snapshots(10).forEach((index, jpeg) -> {
            imgs.append("<figure>");
            if (jpeg != null) {
                imgs.append("<img src=\"data:image/jpeg;base64,").append(Base64.getEncoder().encodeToString(jpeg)).append("\">");
            } else {
                imgs.append("<div class=\"none\">kein Bild</div>");
            }
            imgs.append("<figcaption>Nummer ").append(index).append("</figcaption></figure>");
        });
        if (imgs.isEmpty()) imgs.append("<p>Keine Kamera gefunden.</p>");
        return """
                <!doctype html><html lang="de"><head><meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <title>Kamera-Suche</title>
                <style>body{font-family:sans-serif;background:#111;color:#eee;margin:16px}
                figure{display:inline-block;margin:0 12px 12px 0}img,.none{width:min(320px,100%%);background:#333;display:block}
                .none{height:180px;line-height:180px;text-align:center}figcaption{font-size:1.4em}</style></head><body>
                <h1>Kamera-Suche</h1>
                <p>Die drei Nummern der Kameras über der Scheibe gehören in dartscounter.cameras, im Uhrzeigersinn,
                z. B. <code>--dartscounter.cameras=1,2,3</code>. Die laufende Erkennung wurde dafür gestoppt.</p>
                %s</body></html>
                """.formatted(imgs);
    }

    /********* Testen ohne Kameras *********/

    // nur mit dartscounter.detection.simulate=true: so tun, als hätte eine Kamera einen Pfeil gesehen
    @PostMapping("/test/detection")
    public ResponseEntity<Map<String, String>> simulateDetection(@RequestBody Detection detection) {
        if (!simulate) throw new ApiException(HttpStatus.NOT_FOUND, "Simulation ist ausgeschaltet.");
        if (detection.camera() == null || detection.pixelX() == null
                || detection.camera() < 0 || detection.camera() >= cameras.length) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "camera oder pixelX ungültig.");
        }
        collector.report(detection.camera(), detection.pixelX());
        return ResponseEntity.accepted().body(Map.of("message", "Erkennung gemeldet."));
    }

    // Wurf sofort abschließen statt auf das Zeitfenster zu warten
    @PostMapping("/test/flush")
    public ResponseEntity<Void> simulateFlush() {
        if (!simulate) throw new ApiException(HttpStatus.NOT_FOUND, "Simulation ist ausgeschaltet.");
        collector.flush();
        return ResponseEntity.noContent().build();
    }

    // Laptop: Kameras gleich beim Start einschalten, ohne Klick in der App
    @Value("${dartscounter.cameras.autostart:false}")
    private boolean autostart;

    @EventListener(ApplicationReadyEvent.class)
    public void autostartCameras() {
        if (autostart && !simulate) startDetection();
    }

    private void startDetection() {
        if (!arrowDetection.start()) return; // läuft schon
        for (int cam = 0; cam < cameras.length; cam++) arrowDetection.detect(cam, cameras[cam].trim());
    }
}
