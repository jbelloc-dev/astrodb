# Desplegament al NAS UGREEN (UGOS Pro, DXP2800)

Configuració actual del NAS (comprovada amb `docker inspect astrodb`):

| Què | Al NAS | Dins del contenidor |
|---|---|---|
| Projecte compose | `/volume1/docker/astrodb` | |
| Base de dades + miniatures | `/volume1/docker/astrodb/.data` | `/app/.data` (lectura/escriptura) |
| Fotos FITS | `/volume1/astrofotografia` | `/data/fotos` (només lectura) |
| Port | `3000` | `3000` |

El `docker-compose.yml` del repositori ja porta aquests valors per defecte, així que
n'hi ha prou amb tenir el codi a `/volume1/docker/astrodb`. La carpeta `.data`
és ignorada per git i no es toca mai.

## Primera vegada (passar a fer servir el repositori)
Per SSH:

```sh
cd /volume1/docker/astrodb
cp -a .data /volume1/docker/astrodb-data-backup   # còpia de seguretat de la BD
git init && git remote add origin https://github.com/jbelloc-dev/astrodb.git
git fetch origin main && git checkout -f -B main origin/main
sudo docker compose up -d --build
```

També es pot fer des de l'app **Docker** > **Projecte**, apuntant a `/volume1/docker/astrodb`.

## Actualitzar
```sh
cd /volume1/docker/astrodb && git pull && sudo docker compose up -d --build
```

## Variables (opcionals, en un fitxer `.env` al costat del compose)
- `NAS_SCAN_INTERVAL_MIN`: minuts entre escanejos automàtics (0 = només manual)
- `NAS_MIN_FILE_AGE_SEC`: segons sense canvis abans d'importar un fitxer (per defecte 120)
- `ASTRODB_PORT`, `ASTRODB_DATA_DIR`, `NAS_PHOTOS_HOST_DIR`: per canviar port i rutes
- `ASTRODB_USER`, `ASTRODB_PASSWORD`: contrasenya d'accés (quan hi hagi la PR de seguretat)

## Permisos
La imatge corre amb l'UID 1000. Si el contenidor no pot escriure a `.data`, fes
`sudo chown -R 1000 /volume1/docker/astrodb/.data`, o posa `user: "0:0"` al compose
si fins ara el contenidor corria com a root.
