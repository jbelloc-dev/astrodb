# Desplegament al NAS UGREEN (UGOS Pro)

## 1. Carpetes
Amb l'app **Fitxers** del NAS, crea:
- `docker/astrodb/` per al codi (aquest repositori)
- `docker/astrodb/data/` per a la base de dades SQLite i les miniatures

Les fotos FITS es queden on ja les tens (per defecte `/volume1/fotos`). AstroDB
les munta en **només lectura**, no hi escriu mai.

## 2. Codi
Per SSH (Tauler de control > Terminal > SSH):

```sh
cd /volume1/docker
git clone https://github.com/jbelloc-dev/astrodb.git astrodb-src
```

(o descarrega el ZIP de GitHub i descomprimeix-lo a `docker/astrodb-src/`).

## 3. Projecte a l'app Docker
App **Docker** > **Projecte** > **Crea**:
- Ruta: `/volume1/docker/astrodb-src`
- Compose: el `docker-compose.yml` del repositori
- Ajusta les variables si cal:
  - `NAS_PHOTOS_HOST_DIR`: carpeta de fotos (per defecte `/volume1/fotos`)
  - `ASTRODB_DATA_DIR`: dades (per defecte `/volume1/docker/astrodb/data`)
  - `ASTRODB_PORT`: port del NAS (per defecte `3000`)
  - `NAS_SCAN_INTERVAL_MIN`: minuts entre escanejos automàtics (0 = només manual)

O, per SSH: `cd /volume1/docker/astrodb-src && sudo docker compose up -d --build`

## 4. Permisos
El contenidor corre amb l'UID 1000. Si la carpeta `data` no és d'aquest usuari,
el servidor no podrà crear la base de dades. Comprova-ho amb `id <usuari>` per SSH
i, si cal, posa `user: "UID:GID"` al compose o fes
`sudo chown -R 1000 /volume1/docker/astrodb/data`.

## 5. Actualitzar
```sh
cd /volume1/docker/astrodb-src && git pull && sudo docker compose up -d --build
```
Les dades a `data/` es conserven entre actualitzacions.
