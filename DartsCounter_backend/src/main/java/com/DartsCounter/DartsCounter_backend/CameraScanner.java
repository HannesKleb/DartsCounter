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
            for (int api : apis()) {
                VideoCapture cap = new VideoCapture(i, api);
                if (!cap.isOpened()) {
                    cap.release();
                    continue;
                }
                Mat frame = new Mat();
                // die ersten Bilder sind oft schwarz, solange die Belichtung noch anläuft
                for (int n = 0; n < 15 && cap.read(frame); n++) { }
                byte[] jpeg = null;
                if (!frame.empty()) {
                    MatOfByte buf = new MatOfByte();
                    Imgcodecs.imencode(".jpg", frame, buf);
                    jpeg = buf.toArray();
                    buf.release();
                }
                System.out.printf("Kamera gefunden! Index: %d | Auflösung: %.0fx%.0f | Backend: %s%s%n", i,
                        cap.get(Videoio.CAP_PROP_FRAME_WIDTH), cap.get(Videoio.CAP_PROP_FRAME_HEIGHT), cap.getBackendName(),
                        jpeg == null ? " | kein Bild" : "");
                frame.release();
                cap.release(); // sofort wieder freigeben
                if (jpeg != null || !found.containsKey(i)) found.put(i, jpeg);
                if (jpeg != null) break; // Bild da: andere Schnittstellen nicht mehr probieren
            }
        }
        return found;
    }

    // wie die Erkennung: unter Windows DirectShow und Media Foundation probieren
    static int[] apis() {
        return ArrowDetection.WINDOWS ? new int[] {Videoio.CAP_DSHOW, Videoio.CAP_MSMF} : new int[] {Videoio.CAP_ANY};
    }
}
