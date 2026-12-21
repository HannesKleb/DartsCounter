package com.DartsCounter.DartsCounter_backend;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.opencv.core.Mat;
import org.opencv.core.MatOfByte;
import org.opencv.imgcodecs.Imgcodecs;
import org.opencv.videoio.VideoCapture;
import org.opencv.videoio.Videoio;
import org.springframework.stereotype.Service;

@Service
public class CameraScanner {
    public List<Integer> scanCameras(int maxToTry) {
        return new ArrayList<>(snapshots(maxToTry).keySet());
    }

    /** Ein Bild je gefundener Kamera (Index → JPEG, null wenn sie kein Bild liefert). */
    public Map<Integer, byte[]> snapshots(int maxToTry) {
        Map<Integer, byte[]> found = new LinkedHashMap<>();
        for (int i = 0; i < maxToTry; i++) {
            VideoCapture cap = open(i);
            if (!cap.isOpened()) continue;
            System.out.printf("Kamera gefunden! Index: %d | Auflösung: %.0fx%.0f | Backend: %s%n", i,
                    cap.get(Videoio.CAP_PROP_FRAME_WIDTH), cap.get(Videoio.CAP_PROP_FRAME_HEIGHT), cap.getBackendName());
            Mat frame = new Mat();
            byte[] jpeg = null;
            // die ersten Bilder sind oft schwarz, solange die Belichtung noch anläuft
            for (int n = 0; n < 15 && cap.read(frame); n++) { }
            if (!frame.empty()) {
                MatOfByte buf = new MatOfByte();
                Imgcodecs.imencode(".jpg", frame, buf);
                jpeg = buf.toArray();
                buf.release();
            }
            frame.release();
            cap.release(); // sofort wieder freigeben
            found.put(i, jpeg);
        }
        return found;
    }

    // gleiche Schnittstelle wie die Erkennung (unter Windows DirectShow)
    static VideoCapture open(int index) {
        return new VideoCapture(index, ArrowDetection.WINDOWS ? Videoio.CAP_DSHOW : Videoio.CAP_ANY);
    }
}
