package com.DartsCounter.DartsCounter_backend;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

// Laptop: nach dem Start die App im Standardbrowser öffnen
@Component
public class BrowserLauncher {
    private final boolean open;
    private final int port;

    public BrowserLauncher(@Value("${dartscounter.open-browser:false}") boolean open,
                           @Value("${server.port:8080}") int port) {
        this.open = open;
        this.port = port;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void openApp() {
        if (!open) return;
        String url = "http://localhost:" + port + "/";
        System.out.println("DartsCounter läuft: " + url + " (Fenster offen lassen, Schließen beendet das Programm)");
        if (!ArrowDetection.WINDOWS) return;
        try {
            new ProcessBuilder("rundll32", "url.dll,FileProtocolHandler", url).start();
        } catch (Exception e) {
            System.out.println("Browser konnte nicht geöffnet werden, bitte " + url + " selbst öffnen");
        }
    }
}
