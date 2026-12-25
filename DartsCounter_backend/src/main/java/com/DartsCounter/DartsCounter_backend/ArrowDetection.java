package com.DartsCounter.DartsCounter_backend;

import java.io.File;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import org.opencv.core.CvType;
import org.opencv.core.Mat;
import org.opencv.imgcodecs.Imgcodecs;
import org.opencv.videoio.VideoCapture;
import org.opencv.videoio.VideoWriter;
import org.opencv.videoio.Videoio;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;

// Liest die Kameras und gibt jedes Bild an einen DartFrameProcessor; neue Pfeile gehen an den ThrowCollector.
@Service
public class ArrowDetection {
    // Windows: DirectShow öffnet mehrere USB-Kameras zuverlässiger als das Standard-Backend (Media Foundation)
    static final boolean WINDOWS = System.getProperty("os.name", "").toLowerCase().startsWith("windows");

    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicInteger activeCameras = new AtomicInteger();
    private final Map<Integer, CameraDiagnostics> diagnostics = new ConcurrentHashMap<>();
    private final ThrowCollector collector;
    private final int widthPx;
    private final int heightPx;
    private final int fps;
    private final int processWidth;
    private final int stableFrames;
    private final boolean tipAtTop;
    private final boolean lockWhiteBalance;
    private final boolean fastDecodeEnabled;
    private final String[] startControls;
    private final String[] lockControls;
    private final boolean saveFrames;
    private final boolean record;
    private final boolean shadows;
    private final String dataDir;

    public ArrowDetection(ThrowCollector collector,
                          @Value("${dartscounter.camera.width-px}") int widthPx,
                          @Value("${dartscounter.camera.height-px}") int heightPx,
                          @Value("${dartscounter.camera.fps:15}") int fps,
                          @Value("${dartscounter.detection.process-width:640}") int processWidth,
                          @Value("${dartscounter.detection.stable-frames:3}") int stableFrames,
                          @Value("${dartscounter.camera.tip:top}") String tip,
                          @Value("${dartscounter.camera.lock-white-balance:true}") boolean lockWhiteBalance,
                          @Value("${dartscounter.camera.fast-decode:true}") boolean fastDecodeEnabled,
                          @Value("${dartscounter.camera.controls-start:}") String[] startControls,
                          @Value("${dartscounter.camera.controls-lock:}") String[] lockControls,
                          @Value("${dartscounter.debug.save-frames:false}") boolean saveFrames,
                          @Value("${dartscounter.debug.record:false}") boolean record,
                          @Value("${dartscounter.detection.shadows:false}") boolean shadows,
                          @Value("${dartscounter.data-dir:${user.home}/dartscounter-data}") String dataDir) {
        this.collector = collector;
        this.widthPx = widthPx;
        this.heightPx = heightPx;
        this.fps = fps;
        this.processWidth = processWidth;
        this.stableFrames = stableFrames;
        this.tipAtTop = !"bottom".equalsIgnoreCase(tip);
        this.lockWhiteBalance = lockWhiteBalance;
        this.fastDecodeEnabled = fastDecodeEnabled;
        this.startControls = startControls;
        this.lockControls = lockControls;
        this.saveFrames = saveFrames;
        this.record = record;
        this.shadows = shadows;
        this.dataDir = dataDir;
    }

    static final java.time.format.DateTimeFormatter CLOCK = java.time.format.DateTimeFormatter.ofPattern("HH:mm:ss.SSS");

    // Aufnahme zum Nachstellen von Problemen: genau die ausgewerteten Bilder als Video im Datenordner
    private VideoWriter openRecording(int camera, Mat frame) {
        File dir = new File(dataDir, "aufnahmen");
        dir.mkdirs();
        String name = "kamera" + (camera + 1) + "_"
                + java.time.LocalDateTime.now().format(java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")) + ".avi";
        File file = new File(dir, name);
        VideoWriter writer = new VideoWriter(file.getPath(), VideoWriter.fourcc('M', 'J', 'P', 'G'), fps,
                new org.opencv.core.Size(frame.cols(), frame.rows()));
        if (writer.isOpened()) {
            writer.set(Videoio.VIDEOWRITER_PROP_QUALITY, 80); // kleinere Dateien, reicht zum Auswerten
            System.out.println("Kamera " + (camera + 1) + ": Aufnahme nach " + file.getAbsolutePath());
            return writer;
        }
        System.out.println("Kamera " + (camera + 1) + ": Aufnahme konnte nicht gestartet werden");
        writer.release();
        return null;
    }

    /** @return true, wenn neu gestartet; false, wenn die Erkennung schon lief */
    public boolean start() {
        return running.compareAndSet(false, true);
    }

    public void stop() {
        running.set(false);
    }

    /** Stoppt und wartet (höchstens 3 s), bis alle Kameras freigegeben sind. */
    public void stopAndWait() {
        stop();
        long until = System.nanoTime() + 3_000_000_000L;
        while (activeCameras.get() > 0 && System.nanoTime() < until) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private static void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    public boolean isRunning() {
        return running.get();
    }

    public List<CameraDiagnostics.Status> diagnostics() {
        return diagnostics.values().stream().map(CameraDiagnostics::status)
                .sorted(java.util.Comparator.comparingInt(CameraDiagnostics.Status::camera)).toList();
    }

    public CameraDiagnostics diagnostics(int camera) {
        return diagnostics.get(camera);
    }

    /**
     * Stellt Kamera-Regler mit v4l2-ctl ein (z. B. "white_balance_automatic=0"). Kameras benennen die Regler
     * unterschiedlich; unbekannte Namen werden übersprungen, deshalb dürfen mehrere Varianten in der Liste stehen.
     */
    static void setControls(int camera, String device, String[] controls) {
        if (device == null || controls == null) return;
        StringBuilder ok = new StringBuilder();
        for (String control : controls) {
            String c = control.trim();
            if (c.isEmpty()) continue;
            try {
                Process p = new ProcessBuilder("v4l2-ctl", "-d", device, "-c", c).redirectErrorStream(true).start();
                p.getInputStream().readAllBytes();
                if (p.waitFor(3, java.util.concurrent.TimeUnit.SECONDS) && p.exitValue() == 0) ok.append(' ').append(c);
            } catch (java.io.IOException e) {
                System.out.println("Kamera " + (camera + 1) + ": v4l2-ctl fehlt (sudo apt install v4l-utils)");
                return;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
        if (!ok.isEmpty()) System.out.println("Kamera " + (camera + 1) + ": eingestellt" + ok);
    }

    /**
     * Läuft pro Kamera in einem eigenen Thread.
     * @param camera Kamera-Nummer (Reihenfolge in dartscounter.cameras)
     * @param source Kamera-Index ("0") oder Pfad/URL einer Videodatei (zum Testen ohne Kamera)
     */
    @Async
    public void detect(int camera, String source) {
        activeCameras.incrementAndGet();
        CameraDiagnostics diag = new CameraDiagnostics(camera, source);
        diagnostics.put(camera, diag);
        try {
            run(camera, source, diag);
        } catch (Exception e) { // OpenCV wirft bei abgestürztem Kameratreiber auch geprüfte Exceptions
            diag.state("Fehler: " + e.getMessage());
            System.out.println("Kamera " + (camera + 1) + ": Fehler " + e);
        } finally {
            // laufen keine Kameras mehr (z. B. alle nicht erreichbar), darf ein neuer Start sie wieder öffnen
            if (activeCameras.decrementAndGet() == 0) running.set(false);
        }
    }

    /**
     * Öffnet eine Kamera und prüft, ob sie wirklich Bilder liefert. Unter Windows klappt je nach Kamera und Treiber
     * mal DirectShow, mal Media Foundation, deshalb werden beide probiert.
     */
    private final Object openLock = new Object();

    private VideoCapture openCamera(int camera, int index) {
        // nacheinander öffnen: gleichzeitiges Öffnen mehrerer USB-Kameras scheitert unter Windows oft
        synchronized (openLock) {
            return openCameraNow(camera, index);
        }
    }

    private VideoCapture openCameraNow(int camera, int index) {
        int[] apis = WINDOWS ? new int[] {Videoio.CAP_DSHOW, Videoio.CAP_MSMF, Videoio.CAP_ANY} : new int[] {Videoio.CAP_ANY};
        // manche Treiber übernehmen die Auflösung nur, wenn sie vor dem Format (MJPG) gesetzt wird, andere umgekehrt
        boolean[] sizeFirstOptions = WINDOWS ? new boolean[] {false, true} : new boolean[] {false};
        int bestApi = -1, bestWidth = 0;
        boolean bestSizeFirst = false;
        for (int api : apis) {
            for (boolean sizeFirst : sizeFirstOptions) {
                VideoCapture capture = tryOpen(index, api, sizeFirst);
                if (capture == null) continue;
                int width = (int) capture.get(Videoio.CAP_PROP_FRAME_WIDTH);
                if (width >= widthPx) {
                    if (WINDOWS) System.out.println("Kamera " + (camera + 1) + ": geöffnet mit " + capture.getBackendName());
                    return capture;
                }
                // kleiner als gewünscht: merken, freigeben (sonst ist die Kamera belegt) und weiter probieren
                System.out.println("Kamera " + (camera + 1) + ": " + capture.getBackendName() + " liefert nur "
                        + width + " px Breite statt " + widthPx);
                capture.release();
                if (width > bestWidth) {
                    bestWidth = width;
                    bestApi = api;
                    bestSizeFirst = sizeFirst;
                }
            }
        }
        if (bestApi < 0) return null;
        System.out.println("Kamera " + (camera + 1) + ": nur " + bestWidth + " px Breite möglich (Erkennung dadurch ungenauer). "
                + "Anderen USB-Anschluss probieren.");
        return tryOpen(index, bestApi, bestSizeFirst);
    }

    // öffnen, einstellen und prüfen, ob wirklich Bilder kommen; sonst null
    private VideoCapture tryOpen(int index, int api, boolean sizeFirst) {
        VideoCapture capture = new VideoCapture(index, api);
        if (!capture.isOpened()) {
            capture.release();
            return null;
        }
        // MJPG: drei unkomprimierte Kameras passen nicht durch die USB-Bandbreite
        if (!sizeFirst) capture.set(Videoio.CAP_PROP_FOURCC, VideoWriter.fourcc('M', 'J', 'P', 'G'));
        capture.set(Videoio.CAP_PROP_FRAME_WIDTH, widthPx);
        capture.set(Videoio.CAP_PROP_FRAME_HEIGHT, heightPx);
        if (sizeFirst) capture.set(Videoio.CAP_PROP_FOURCC, VideoWriter.fourcc('M', 'J', 'P', 'G'));
        capture.set(Videoio.CAP_PROP_FPS, fps); // weniger Bilder pro Sekunde entlasten den Pi
        Mat probe = new Mat();
        try {
            for (int i = 0; i < 20; i++) {
                if (capture.read(probe) && !probe.empty()) return capture;
            }
        } finally {
            probe.release();
        }
        capture.release();
        return null;
    }

    private void run(int camera, String source, CameraDiagnostics diag) {
        boolean live = source.matches("\\d+");
        diag.state("wird geöffnet");
        VideoCapture capture = live ? openCamera(camera, Integer.parseInt(source)) : new VideoCapture(source);
        if (capture == null || !capture.isOpened()) {
            System.out.println("Kamera " + (camera + 1) + " nicht erreichbar: " + source);
            diag.state("nicht erreichbar");
            return;
        }
        diag.state("läuft");
        // Schnell entpacken: die rohen JPEG-Daten holen und gleich in halber Größe entpacken (etwa doppelt so schnell),
        // wenn ohnehin auf halber Breite gerechnet wird. Liefert die Kamera keine Rohdaten, normal weiter.
        boolean fastDecode = fastDecodeEnabled && live && !WINDOWS && processWidth * 2 <= widthPx
                && capture.set(Videoio.CAP_PROP_CONVERT_RGB, 0);
        String device = live && !WINDOWS ? "/dev/video" + source : null; // v4l2-ctl gibt es nur unter Linux
        if (device != null) setControls(camera, device, startControls); // z. B. 50-Hz-Netz gegen Flimmern
        System.out.println("Kamera " + (camera + 1) + ": " + capture.get(Videoio.CAP_PROP_FRAME_WIDTH) + "x"
                + capture.get(Videoio.CAP_PROP_FRAME_HEIGHT) + (fastDecode ? ", schnelles Entpacken" : ""));

        if (saveFrames) {
            new File("subFrames").mkdirs();
        }

        DartFrameProcessor processor = new DartFrameProcessor(fps, stableFrames, processWidth, tipAtTop, shadows);
        Mat frame = new Mat();
        Mat raw = new Mat();
        int frameCount = 0;
        int failedGrabs = 0;
        // Viele Kameras ignorieren die eingestellte Bildrate und liefern 30 Bilder/s. Ausgewertet werden nur so viele,
        // wie in dartscounter.camera.fps steht; die übrigen werden nur abgeholt (grab), nicht entpackt.
        long intervalNs = 1_000_000_000L / Math.max(1, fps);
        long nextFrameNs = System.nanoTime();
        long fpsWindowStart = System.nanoTime();
        int fpsWindowFrames = 0;
        double measuredFps = 0;
        VideoWriter recorder = null;
        double fileFps = live ? 0 : capture.get(Videoio.CAP_PROP_FPS);
        int fileStep = fileFps > fps ? (int) Math.round(fileFps / fps) : 1;
        try {
            while (running.get()) {
                if (live) {
                    if (!capture.grab()) {
                        // einzelne Aussetzer (USB, Treiber) überstehen, erst nach etwa 3 s am Stück aufgeben
                        if (++failedGrabs > 60) break;
                        sleepQuietly(50);
                        continue;
                    }
                    failedGrabs = 0;
                    long now = System.nanoTime();
                    if (now < nextFrameNs) continue; // zu früh: überspringen
                    nextFrameNs = Math.max(nextFrameNs + intervalNs, now - intervalNs);
                    if (fastDecode) {
                        if (!capture.retrieve(raw)) break;
                        if (raw.rows() == 1 && raw.type() == CvType.CV_8UC1) {
                            Mat decoded = Imgcodecs.imdecode(raw, Imgcodecs.IMREAD_REDUCED_COLOR_2);
                            if (decoded.empty()) continue; // kaputtes JPEG: Bild überspringen
                            decoded.copyTo(frame);
                            decoded.release();
                        } else {
                            // Kamera liefert schon entpackte Bilder: normaler Weg
                            fastDecode = false;
                            capture.set(Videoio.CAP_PROP_CONVERT_RGB, 1);
                            if (raw.channels() == 3) raw.copyTo(frame); else continue;
                        }
                    } else if (!capture.retrieve(frame)) {
                        break;
                    }
                } else {
                    // Videodatei: so viele Bilder überspringen, dass die Bildrate passt
                    for (int i = 1; i < fileStep; i++) capture.grab();
                    if (!capture.read(frame)) break; // Videodatei zu Ende
                    // Videodatei in Echtzeit abspielen, damit sich alles wie mit einer echten Kamera verhält
                    long wait = nextFrameNs - System.nanoTime();
                    if (wait > 0) {
                        try {
                            Thread.sleep(wait / 1_000_000, (int) (wait % 1_000_000));
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                    nextFrameNs += intervalNs;
                }
                // Weißabgleich nach der Anlaufzeit festhalten: sonst springt das Bild und alles gilt als Bewegung
                if (live && lockWhiteBalance && frameCount == fps * 2) {
                    capture.set(Videoio.CAP_PROP_AUTO_WB, 0);
                    setControls(camera, device, lockControls); // direkt an der Kamera, wirkt zuverlässiger
                }

                if (record && live) {
                    if (recorder == null && frameCount == 0) recorder = openRecording(camera, frame);
                    if (recorder != null) recorder.write(frame);
                }

                // Spalten immer in der vollen Kamera-Auflösung melden (die Kalibrierung rechnet damit)
                double toFullPx = frame.cols() < widthPx ? (double) widthPx / frame.cols() : 1;
                for (double x : processor.process(frame)) {
                    System.out.printf("%s Kamera %d: Pfeil bei x=%.0f%n", java.time.LocalTime.now().format(CLOCK), camera + 1, x * toFullPx);
                    collector.report(camera, x * toFullPx);
                    diag.reported(x * toFullPx);
                }
                // welche Pfeile die Kamera gerade sieht (für verdeckte Pfeile), nur in ruhigen Bildern
                if (!processor.lastBigMotion && processor.lastWork != null) {
                    double toCam = (double) frame.cols() / processor.lastWork.cols() * toFullPx;
                    collector.present(camera, processor.lastTips.stream().map(t -> t.x() * toCam).toList());
                }
                // Diagnose: tatsächliche Bildrate und alle 4 Bilder ein Vorschaubild
                fpsWindowFrames++;
                long now = System.nanoTime();
                if (now - fpsWindowStart >= 2_000_000_000L) {
                    measuredFps = fpsWindowFrames * 1e9 / (now - fpsWindowStart);
                    fpsWindowStart = now;
                    fpsWindowFrames = 0;
                }
                double toCameraPx = processor.lastWork == null ? 1 : (double) frame.cols() / processor.lastWork.cols() * toFullPx;
                diag.frame(processor, measuredFps, frameCount + 1, frameCount % 4 == 0, toCameraPx);

                if (saveFrames && frameCount % 2 == 0) {
                    Imgcodecs.imwrite("subFrames/mask_frame_" + frameCount + "_" + camera + ".png", processor.cleaned);
                }
                frameCount++;
            }
        } finally {
            if (recorder != null) recorder.release();
            capture.release();
            frame.release();
            raw.release();
            processor.release();
        }
        String why = !running.get() ? "gestoppt" : live ? "liefert keine Bilder mehr (Kabel/USB prüfen)" : "Video zu Ende";
        diag.state("beendet: " + why);
        System.out.println("Kamera " + (camera + 1) + ": beendet, " + why + " (" + frameCount + " Bilder)");
    }
}
