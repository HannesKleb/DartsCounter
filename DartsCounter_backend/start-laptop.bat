@echo off
rem Backend auf dem Windows-Laptop starten. Zusatz-Einstellungen einfach anhaengen, z. B.
rem   start-laptop.bat --dartscounter.debug.record=true
cd /d "%~dp0"
java -jar target\DartsCounter_backend-0.0.1-SNAPSHOT.jar --dartscounter.cameras=1,2,3 --dartscounter.camera.fps=15 --dartscounter.detection.process-width=640 --dartscounter.detection.shadows=true %*
pause
