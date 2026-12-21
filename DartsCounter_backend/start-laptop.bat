@echo off
rem Backend auf dem Windows-Laptop starten. Einstellungen lassen sich einfach anhaengen und ersetzen dann die
rem Standardwerte unten, z. B.
rem   start-laptop.bat --dartscounter.cameras=1
rem   start-laptop.bat --dartscounter.debug.record=true
cd /d "%~dp0"
java -Ddartscounter.cameras=1,2,3 -Ddartscounter.camera.fps=15 -Ddartscounter.detection.process-width=640 -Ddartscounter.detection.shadows=true -jar target\DartsCounter_backend-0.0.1-SNAPSHOT.jar %*
pause
