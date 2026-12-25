package com.DartsCounter.DartsCounter_backend;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import nu.pattern.OpenCV;
import jakarta.annotation.PostConstruct;

@Configuration
public class OpenCVConfig {
    private static final String WINDOWS_DLL = "/nu/pattern/opencv/windows/x86_64/opencv_java490.dll";

    @Value("${dartscounter.data-dir:${user.home}/dartscounter-data}")
    private String dataDir;

    @PostConstruct
    public void init() {
        if (!ArrowDetection.WINDOWS || !loadWindowsDll()) {
            OpenCV.loadLocally(); // loadShared() geht ab Java 12 nicht mehr
        }
        // jede Kamera hat schon einen eigenen Thread; zusätzliche OpenCV-Threads pro Bild bremsen den Pi nur aus
        org.opencv.core.Core.setNumThreads(1);
        System.out.println("OpenCV lib loaded successfully. ver: " + org.opencv.core.Core.VERSION);
    }

    /**
     * Windows: loadLocally() entpackt die 50-MB-DLL bei jedem Start neu in den Temp-Ordner. Der Virenscanner
     * prüft sie dann gerade, und das Laden schlägt manchmal fehl. Deshalb einmal fest im Datenordner ablegen
     * und beim Laden ein paar Mal nachfassen.
     */
    private boolean loadWindowsDll() {
        Path dll = Path.of(dataDir, "opencv", "opencv_java490.dll");
        java.net.URL url = OpenCV.class.getResource(WINDOWS_DLL);
        if (url == null) return false;
        try (InputStream in = url.openStream()) {
            long size = url.openConnection().getContentLengthLong();
            if (!Files.exists(dll) || (size > 0 && Files.size(dll) != size)) { // fehlt oder unvollständig
                Files.createDirectories(dll.getParent());
                Path tmp = dll.resolveSibling("opencv_java490.dll.tmp");
                Files.copy(in, tmp, StandardCopyOption.REPLACE_EXISTING);
                Files.move(tmp, dll, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            System.out.println("OpenCV-DLL konnte nicht abgelegt werden: " + e.getMessage());
            return false;
        }
        for (int attempt = 1; attempt <= 5; attempt++) {
            try {
                System.load(dll.toAbsolutePath().toString());
                return true;
            } catch (UnsatisfiedLinkError e) {
                System.out.println("OpenCV laden, Versuch " + attempt + ": " + e.getMessage());
                try {
                    Thread.sleep(2000);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
        }
        return false;
    }
}
