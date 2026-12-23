package com.DartsCounter.DartsCounter_backend;

import java.util.ArrayList;
import java.util.List;

import org.opencv.core.Core;
import org.opencv.core.Mat;
import org.opencv.core.MatOfPoint;
import org.opencv.core.Point;
import org.opencv.core.Rect;
import org.opencv.core.Size;
import org.opencv.imgproc.Imgproc;
import org.opencv.video.BackgroundSubtractorMOG2;
import org.opencv.video.Video;

/**
 * Wertet die Bilder einer Kamera aus und meldet neue Pfeile als Pixelspalte der Spitze.
 *
 * Die Kameras schauen flach über die Scheibe. Ein Pfeil erscheint im Bild als länglicher Fleck (Schaft und Flight),
 * der an der Scheibenkante beginnt. Gemessen wird die Spitze: der Punkt des Flecks, der der Scheibe am nächsten ist
 * (bei kopfüber montierten Kameras der oberste Punkt). Die Spitze bleibt ruhig, auch wenn der Flight noch wackelt.
 */
class DartFrameProcessor {
    // Grenzen für ein 1920 px breites Bild, werden für kleinere Bilder mitskaliert
    static final double REFERENCE_WIDTH = 1920;
    static final double MIN_AREA = 2700;      // dünner Schaft reicht
    static final double MAX_AREA = 160000;    // größer: Hand oder Lichtwechsel
    static final double MIN_HEIGHT_SHARE = 0.06; // mindestens 6 % der Bildhöhe lang
    static final double MAX_WIDTH_SHARE = 0.2;   // breiter: Hand
    static final double MIN_ELONGATION = 1.5;    // höher als breit
    // die Spitze liegt an der Scheibenkante (etwa Bildmitte); was erst im äußersten Fünftel beginnt, ist der Raum
    static final double MAX_TIP_SHARE = 0.8;
    // Spitzen getrennter Pfeile in einem Fleck: so nah an der Kante (Anteil der Höhe), so weit auseinander (der Breite)
    static final double TIP_BAND_SHARE = 0.02;
    static final double TIP_GAP_SHARE = 0.03;
    // ändert sich mehr als dieser Anteil des Bildes, war es ein Lichtwechsel (z. B. Weißabgleich der Kamera)
    static final double GLOBAL_CHANGE_SHARE = 0.15;
    // ändert sich mehr als dieser Anteil, ist eine Hand oder ein Arm im Bild (Pfeile allein: 1-2 %)
    static final double BIG_MOTION_SHARE = 0.035;
    // so viel der kleinen Vorschau ändert sich bei einem kaputten Bild oder Lichtsprung von einem Bild aufs nächste
    static final double GLITCH_SHARE = 0.25;

    private final int fps;
    private final int stableFrames;
    private final int processWidth;
    private final boolean tipAtTop;
    // Schattenerkennung: kostet Rechenzeit (auf dem Pi zu viel), hilft aber, wenn der Werfer über der Scheibe steht
    // und sein Schatten über das Bild wandert
    private final boolean shadows;

    private BackgroundSubtractorMOG2 backSub;
    private int frozenFrames;   // Bilder in Folge, in denen der Hintergrund nicht dazugelernt hat
    private DartTracker tracker;
    private Size blurSize;
    private Mat openKernel;
    private Mat closeKernel;
    private final Mat small = new Mat();
    // kleine Vorschau zum Erkennen kaputter Einzelbilder (Kamera liefert manchmal zerrissene Bilder)
    private final Mat tiny = new Mat();
    private final Mat prevTiny = new Mat();
    private final Mat tinyDiff = new Mat();
    private int glitchFrames;
    private int globalFrames;  // Bilder in Folge mit sehr viel Veränderung
    private int skipped;
    private int learnedFrames; // Bilder seit dem (Neu-)Start der Hintergrund-Erkennung
    private final Mat mask = new Mat();
    private final Mat tmp = new Mat();
    private int resets;

    /** fertig verarbeitete Maske des letzten Bildes (für Debug-Bilder) */
    final Mat cleaned = new Mat();
    /** zuletzt ausgewertetes (ggf. verkleinertes) Bild und die darin gefundenen Spitzen, für die Diagnose */
    Mat lastWork;
    volatile List<DartTracker.Tip> lastTips = List.of();
    volatile List<Rejected> lastRejected = List.of(); // für das Debug-Bild: rote Flecken, die kein Pfeil waren
    volatile boolean lastBigMotion;

    DartFrameProcessor(int fps, int stableFrames, int processWidth, boolean tipAtTop) {
        this(fps, stableFrames, processWidth, tipAtTop, false);
    }

    DartFrameProcessor(int fps, int stableFrames, int processWidth, boolean tipAtTop, boolean shadows) {
        this.shadows = shadows;
        this.backSub = newBackSub();
        this.fps = fps;
        this.stableFrames = stableFrames;
        this.processWidth = processWidth;
        this.tipAtTop = tipAtTop;
    }

    int resets() {
        return resets;
    }

    int skipped() {
        return skipped;
    }

    private BackgroundSubtractorMOG2 newBackSub() {
        return Video.createBackgroundSubtractorMOG2(500, 16, shadows);
    }

    /** @return Spalten (im Kamerabild) der Pfeile, die mit diesem Bild neu erkannt wurden */
    List<Double> process(Mat frame) {
        Mat work = frame;
        double toCameraPx = 1;
        if (frame.cols() > processWidth) {
            toCameraPx = (double) frame.cols() / processWidth;
            Imgproc.resize(frame, small, new Size(processWidth, Math.round(frame.rows() / toCameraPx)), 0, 0, Imgproc.INTER_AREA);
            work = small;
        }
        if (tracker == null) init(work, toCameraPx);
        lastWork = work;

        // Kaputtes oder verrutschtes Einzelbild (oder Lichtsprung)? Mit einer 80x60-Vorschau gegen das letzte gute Bild
        // vergleichen. Einzelne solche Bilder überspringen, ohne den Hintergrund zu verderben; hält es länger als 2 s an,
        // war es ein echter Lichtwechsel und der Hintergrund wird neu gelernt.
        Imgproc.resize(work, tiny, new Size(80, 60), 0, 0, Imgproc.INTER_AREA);
        if (!prevTiny.empty()) {
            Core.absdiff(tiny, prevTiny, tinyDiff);
            if (tinyDiff.channels() > 1) Imgproc.cvtColor(tinyDiff, tinyDiff, Imgproc.COLOR_BGR2GRAY);
            Imgproc.threshold(tinyDiff, tinyDiff, 40, 255, Imgproc.THRESH_BINARY);
            double glitch = (double) Core.countNonZero(tinyDiff) / tinyDiff.total();
            if (glitch > GLITCH_SHARE) {
                if (++glitchFrames < fps * 2) {
                    skipped++;
                    return List.of();
                }
                backSub = newBackSub(); // dauerhafter Wechsel: neu lernen
                learnedFrames = 0;
                tracker.reset(fps);
                resets++;
            }
        }
        glitchFrames = 0;
        tiny.copyTo(prevTiny);

        // Während sich etwas Großes bewegt (Werfer, Schatten), lernt der Hintergrund nicht dazu. Sonst werden Pfeile,
        // die in dieser Zeit landen, schon in den Hintergrund übernommen, bevor sie gemeldet werden konnten.
        // Höchstens 3 s am Stück, damit eine dauerhafte Änderung irgendwann doch gelernt wird.
        // In der ersten Sekunde nach einem (Neu-)Start nie: da muss der Hintergrund erst entstehen.
        boolean freeze = lastBigMotion && learnedFrames >= fps && frozenFrames < fps * 3;
        frozenFrames = freeze ? frozenFrames + 1 : 0;
        backSub.apply(work, mask, freeze ? 0 : -1);
        // Schatten (Grauwert 127) und unsichere Pixel verwerfen, nur echte Veränderung (255) behalten
        Imgproc.threshold(mask, mask, 200, 255, Imgproc.THRESH_BINARY);

        double changed = (double) Core.countNonZero(mask) / mask.total();
        // in den ersten Bildern nach dem Start ist naturgemäß alles "neu"
        if (++learnedFrames <= 3) {
            mask.setTo(new org.opencv.core.Scalar(0));
            changed = 0;
        }
        if (changed > GLOBAL_CHANGE_SHARE) {
            mask.copyTo(cleaned);
            lastTips = List.of();
            lastRejected = List.of();
            lastBigMotion = true;
            // kurz (Gestell wackelt beim Einschlag, Schatten vom Werfer): Hintergrund behalten, sonst würden noch
            // nicht gemeldete Pfeile in den Hintergrund übernommen und gingen verloren
            if (++globalFrames < fps) {
                tracker.update(List.of(), true);
                return List.of();
            }
            // hält länger an: Lichtwechsel, Hintergrund neu lernen statt lauter Fehlalarme
            globalFrames = 0;
            backSub = newBackSub();
            learnedFrames = 0;
            tracker.reset(fps);
            resets++;
            return List.of();
        }
        globalFrames = 0;

        Imgproc.blur(mask, tmp, blurSize);
        Imgproc.morphologyEx(tmp, cleaned, Imgproc.MORPH_OPEN, openKernel);
        // Schaft und Flight senkrecht zu einem Fleck verbinden
        Imgproc.morphologyEx(cleaned, cleaned, Imgproc.MORPH_CLOSE, closeKernel);
        Imgproc.threshold(cleaned, cleaned, 127, 255, Imgproc.THRESH_BINARY);

        Detection d = findTips(cleaned, tipAtTop);
        lastTips = d.tips();
        lastRejected = d.rejected();
        lastBigMotion = d.bigMotion() || changed > BIG_MOTION_SHARE;
        List<Double> found = tracker.update(d.tips(), d.bigMotion() || changed > BIG_MOTION_SHARE);
        if (toCameraPx == 1) return found;
        List<Double> scaled = new ArrayList<>(found.size());
        for (double x : found) scaled.add(x * toCameraPx);
        return scaled;
    }

    private void init(Mat work, double toCameraPx) {
        // Filtergrößen passend zur Bildbreite: 640 px -> 5, 320 px -> 3 (dünne Schäfte dürfen nicht verschwinden)
        long blur = Math.max(3, Math.round(work.cols() / 128.0));
        blurSize = new Size(blur, blur);
        long side = Math.max(3, Math.round(work.cols() / 128.0));
        openKernel = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(side, side));
        closeKernel = Imgproc.getStructuringElement(Imgproc.MORPH_RECT, new Size(3, Math.max(9, Math.round(work.rows() * 0.05))));
        // Toleranzen: 2 % der Breite, 4 % der Höhe; Anlaufzeit 2 s, nach Hand 1,5 s Ruhe an alten Stellen,
        // 1/3 s leer = Pfeile weg, alte Stellen 60 s merken
        tracker = new DartTracker(stableFrames, fps * 2, Math.round(fps * 1.5f), Math.max(3, fps / 3),
                work.cols() * 0.02, work.rows() * 0.04, fps * 60);
    }

    record Detection(List<DartTracker.Tip> tips, boolean bigMotion, List<Rejected> rejected) {
        Detection(List<DartTracker.Tip> tips, boolean bigMotion) {
            this(tips, bigMotion, List.of());
        }
    }

    /** verworfener Fleck mit Grund, wird im Debug-Bild gelb eingezeichnet */
    record Rejected(int x, int y, int width, int height, String reason) {}

    /** Sucht in einer binären Maske alle Flecken, die wie ein Pfeil aussehen, und gibt ihre Spitzen zurück. */
    static Detection findTips(Mat binary, boolean tipAtTop) {
        double k = binary.cols() / REFERENCE_WIDTH;
        double minArea = MIN_AREA * k * k, maxArea = MAX_AREA * k * k;
        double minHeight = binary.rows() * MIN_HEIGHT_SHARE, maxWidth = binary.cols() * MAX_WIDTH_SHARE;

        List<MatOfPoint> contours = new ArrayList<>();
        Mat hierarchy = new Mat();
        Imgproc.findContours(binary.clone(), contours, hierarchy, Imgproc.RETR_EXTERNAL, Imgproc.CHAIN_APPROX_NONE);
        hierarchy.release();

        List<DartTracker.Tip> tips = new ArrayList<>();
        List<Rejected> rejected = new ArrayList<>();
        boolean bigMotion = false;
        double band = Math.max(3, binary.rows() * TIP_BAND_SHARE);
        double gap = Math.max(4, binary.cols() * TIP_GAP_SHARE);
        for (MatOfPoint contour : contours) {
            double area = Imgproc.contourArea(contour);
            Rect box = Imgproc.boundingRect(contour);
            String reason = null;
            if (area > maxArea || (box.width > maxWidth && area > minArea)) {
                bigMotion = true; // Hand oder Arm
                reason = "gross";
            } else if (area < minArea) {
                if (box.height >= minHeight / 2) reason = "klein"; // winzige Krümel nicht einzeichnen
            } else if (box.height < minHeight) {
                reason = "kurz";
            } else {
                // Mehrere Pfeile, die in dieser Kamera zu einem Fleck verschmelzen, haben trotzdem getrennte Spitzen
                // an der Scheibenkante: jede einzeln melden
                List<DartTracker.Tip> found = tips(contour.toArray(), tipAtTop, band, gap);
                if (found.size() < 2 && box.height < MIN_ELONGATION * box.width) {
                    reason = "breit";
                } else {
                    for (DartTracker.Tip t : found) {
                        double share = tipAtTop ? t.y() / binary.rows() : 1 - t.y() / binary.rows();
                        if (share <= MAX_TIP_SHARE) tips.add(t);
                        else reason = "unten";
                    }
                }
            }
            if (reason != null) rejected.add(new Rejected(box.x, box.y, box.width, box.height, reason));
            contour.release();
        }
        return new Detection(tips, bigMotion, rejected);
    }

    // Spitzen eines Flecks: Punkte nah an der Scheibenkante, nach Lücken in x in einzelne Pfeile getrennt
    private static List<DartTracker.Tip> tips(Point[] points, boolean tipAtTop, double band, double gap) {
        double edge = tipAtTop ? Double.MAX_VALUE : -Double.MAX_VALUE;
        for (Point p : points) edge = tipAtTop ? Math.min(edge, p.y) : Math.max(edge, p.y);
        List<Point> near = new ArrayList<>();
        for (Point p : points) if (Math.abs(p.y - edge) <= band) near.add(p);
        near.sort((a, b) -> Double.compare(a.x, b.x));
        List<DartTracker.Tip> result = new ArrayList<>();
        int start = 0;
        for (int i = 1; i <= near.size(); i++) {
            if (i == near.size() || near.get(i).x - near.get(i - 1).x > gap) {
                result.add(tip(near.subList(start, i).toArray(new Point[0]), tipAtTop));
                start = i;
            }
        }
        // nur ein Pfeil: wie bisher die äußerste Stelle des ganzen Flecks
        if (result.size() <= 1) return List.of(tip(points, tipAtTop));
        return result;
    }

    // Mittelwert der Punkte, die höchstens 3 px vom äußersten Ende (Scheibenseite) entfernt sind
    private static DartTracker.Tip tip(Point[] points, boolean tipAtTop) {
        double edge = tipAtTop ? Double.MAX_VALUE : -Double.MAX_VALUE;
        for (Point p : points) edge = tipAtTop ? Math.min(edge, p.y) : Math.max(edge, p.y);
        double sum = 0;
        int n = 0;
        for (Point p : points) {
            if (Math.abs(p.y - edge) <= 3) {
                sum += p.x;
                n++;
            }
        }
        return new DartTracker.Tip(sum / n, edge);
    }

    void release() {
        small.release();
        tiny.release();
        prevTiny.release();
        tinyDiff.release();
        mask.release();
        tmp.release();
        cleaned.release();
        if (openKernel != null) openKernel.release();
        if (closeKernel != null) closeKernel.release();
    }
}
