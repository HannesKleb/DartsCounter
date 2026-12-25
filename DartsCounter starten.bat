@echo off
rem DartsCounter auf dem Laptop starten: holt Updates, baut bei Bedarf neu, startet Kameras und oeffnet die App.
rem 640x360 (16:9) statt 640x480: viele Webcams schneiden bei 4:3 links und rechts ab, 16:9 zeigt das ganze Bild.
rem Eigene Einstellungen anhaengen, z. B.  "DartsCounter starten.bat" --dartscounter.cameras=1
title DartsCounter
setlocal EnableDelayedExpansion
cd /d "%~dp0DartsCounter_backend"

rem laeuft schon? dann nur die App oeffnen
curl -s -o nul http://localhost:8080/ && (start "" http://localhost:8080/ & exit /b)

rem Updates holen (ohne Internet geht es einfach mit der alten Version weiter).
rem Alles in Klammern wird vorab gelesen, deshalb stoert es nicht, wenn das Update diese Datei aendert.
(
  echo Suche nach Updates ...
  for /f %%i in ('git rev-parse HEAD') do set OLD=%%i
  git pull -q
  for /f %%i in ('git rev-parse HEAD') do set NEW=%%i
  if not "!OLD!"=="!NEW!" (
    echo Update geladen, starte neu ...
    start "" "%~f0" %*
    exit
  )
)

rem neu bauen, wenn sich seit dem letzten Bauen etwas geaendert hat
set BUILT=
if exist target\gebaut.txt set /p BUILT=<target\gebaut.txt
for /f %%i in ('git rev-parse HEAD') do set HEAD=%%i
if not exist target\DartsCounter_backend-0.0.1-SNAPSHOT.jar set BUILT=
if not "!BUILT!"=="!HEAD!" (
  echo Neue Version wird gebaut, dauert etwa eine Minute ...
  call mvnw.cmd -q -DskipTests package
  if errorlevel 1 (
    echo Bauen fehlgeschlagen.
    pause
    exit /b 1
  )
  >target\gebaut.txt echo !HEAD!
)

echo Starte DartsCounter. Dieses Fenster offen lassen, Schliessen beendet das Programm.
java -Ddartscounter.cameras=1,2,3 -Ddartscounter.camera.height-px=360 -Ddartscounter.camera.fps=15 -Ddartscounter.detection.process-width=640 -Ddartscounter.detection.shadows=true -Ddartscounter.cameras.autostart=true -Ddartscounter.open-browser=true -jar target\DartsCounter_backend-0.0.1-SNAPSHOT.jar %*
pause
