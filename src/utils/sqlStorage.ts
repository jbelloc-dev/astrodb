import { FitsMetadata, SqlQueryResult, AstroStats, DuplicateReport } from '../types/fits';
import JSZip from 'jszip';

const IDB_NAME = 'FitsAstroCatalogDB';
const IDB_VERSION = 1;
const IDB_STORE = 'fits_images';

export class SqlStorage {
  private static isInitialized = false;
  private static idbInstance: IDBDatabase | null = null;

  /**
   * Runs async jobs with a bounded number running at once.
   *
   * The previous implementation fired every /api/images/batch POST with
   * `fetch(...).catch(...)` and never awaited the response, so scanning a
   * large directory queued up hundreds of concurrent multi-megabyte requests
   * (each carrying embedded base64 thumbnails) almost instantly, all landing
   * on the server at once. Combined with the old sql.js in-memory database
   * (which re-serialized the *entire* DB to disk on every write), this is
   * what caused the app to crash on big directory imports. Bounding
   * concurrency here — and actually awaiting completion — gives natural
   * backpressure: the scan loop in DirectoryScanner only proceeds to the next
   * batch once earlier ones have actually been persisted.
   */
  private static async runWithConcurrencyLimit<T>(
    jobs: (() => Promise<T>)[],
    limit = 3
  ): Promise<void> {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const jobIndex = cursor++;
        try {
          await jobs[jobIndex]();
        } catch (err) {
          console.warn('Background sync job failed:', err);
        }
      }
    });
    await Promise.all(workers);
  }

  /**
   * Initialize IndexedDB database connection
   */
  private static async getIdb(): Promise<IDBDatabase> {
    if (this.idbInstance) return this.idbInstance;

    return new Promise((resolve, reject) => {
      if (typeof window === 'undefined' || !window.indexedDB) {
        return reject(new Error('IndexedDB not supported'));
      }

      const request = indexedDB.open(IDB_NAME, IDB_VERSION);

      request.onupgradeneeded = (event: any) => {
        const db = event.target.result as IDBDatabase;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, { keyPath: 'id' });
          store.createIndex('object_name', 'object_name', { unique: false });
          store.createIndex('image_type', 'image_type', { unique: false });
          store.createIndex('filter_name', 'filter_name', { unique: false });
          store.createIndex('date_obs', 'date_obs', { unique: false });
        }
      };

      request.onsuccess = () => {
        this.idbInstance = request.result;
        resolve(request.result);
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  /**
   * Opens IndexedDB. Deliberately does no network work any more: it used to
   * download the whole catalogue (with every FITS header) just to mirror it
   * into IndexedDB, and fetchImages then downloaded it all again, which is
   * what made the first photos take about a minute to appear on the NAS.
   */
  public static async init(): Promise<void> {
    if (this.isInitialized) return;
    try {
      await this.getIdb();
      this.isInitialized = true;
    } catch (err) {
      console.warn('Storage initialization fallback:', err);
    }
  }

  /** Every row kept in this browser's IndexedDB. */
  private static async readLocalItems(): Promise<FitsMetadata[]> {
    try {
      const db = await this.getIdb();
      const store = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE);
      return await new Promise(resolve => {
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    } catch (idbErr) {
      console.warn('Local IndexedDB fetch warning:', idbErr);
      return [];
    }
  }

  private static parseServerRow(img: any): FitsMetadata {
    if (typeof img.headers_json === 'string') {
      try {
        return { ...img, headers_json: JSON.parse(img.headers_json || '{}') };
      } catch {
        return { ...img, headers_json: {} };
      }
    }
    return img;
  }

  /** One page of the server catalogue (without FITS headers), or null if the server is unreachable. */
  private static async fetchServerPage(
    params: Record<string, any> = {},
    limit?: number,
    offset?: number
  ): Promise<FitsMetadata[] | null> {
    try {
      const queryParams = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') queryParams.append(k, String(v));
      });
      if (limit !== undefined) queryParams.set('limit', String(limit));
      if (offset !== undefined) queryParams.set('offset', String(offset));
      const res = await fetch(`/api/images?${queryParams.toString()}`);
      if (!res.ok) return null;
      const data = await res.json();
      if (!data.success || !Array.isArray(data.images)) return null;
      return data.images.map((img: any) => this.parseServerRow(img));
    } catch {
      return null;
    }
  }

  /**
   * Merge server rows with this browser's IndexedDB rows by id (never lose an
   * image that only exists locally). The server row never carries the
   * original file bytes (only IndexedDB does — see saveImagesBatch), so when
   * both share an id the local rawBlob is grafted onto the server row,
   * otherwise "Baixar FITS" would fall back to metadata JSON after a reload.
   */
  private static mergeWithLocal(serverItems: FitsMetadata[], localItems: FitsMetadata[]): FitsMetadata[] {
    const localById = new Map(localItems.map(item => [item.id, item]));
    const combinedMap = new Map<string, FitsMetadata>();
    for (const item of serverItems) {
      const local = localById.get(item.id);
      combinedMap.set(item.id, local?.rawBlob ? { ...item, rawBlob: local.rawBlob } : item);
    }
    for (const item of localItems) {
      if (!combinedMap.has(item.id)) combinedMap.set(item.id, item);
    }
    const time = (d: string) => new Date(d || 0).getTime() || 0;
    return Array.from(combinedMap.values()).sort((a, b) => time(b.date_obs) - time(a.date_obs));
  }

  /**
   * Leaves out frames that were removed from the catalogue on purpose (repeated
   * rows of old imports), so this browser neither shows nor uploads them again.
   * Its own copy goes too, unless it holds the original FITS.
   */
  private static async withoutRemoved(serverItems: FitsMetadata[], localItems: FitsMetadata[]): Promise<FitsMetadata[]> {
    const serverIds = new Set(serverItems.map(s => s.id));
    const ids = localItems.filter(item => !serverIds.has(item.id)).map(item => item.id);
    if (ids.length === 0) return localItems;
    try {
      const res = await fetch('/api/images/removed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids })
      });
      const removed = new Set<string>((await res.json()).removed || []);
      if (removed.size === 0) return localItems;
      const gone = localItems.filter(item => removed.has(item.id) && !item.rawBlob);
      if (gone.length > 0) {
        const store = (await this.getIdb()).transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE);
        for (const item of gone) store.delete(item.id);
      }
      return localItems.filter(item => !removed.has(item.id));
    } catch {
      return localItems;
    }
  }

  private static reconciled = false;

  /**
   * Once per session, after the full server list is known:
   *  - upload frames that only exist in this browser (imported from a local
   *    folder while the server was unreachable);
   *  - drop IndexedDB rows that are mere copies of server rows (no original
   *    file attached). Earlier versions mirrored the whole NAS catalogue here,
   *    and reading thousands of those rows back slowed every start-up. Rows
   *    holding an original FITS (rawBlob) are always kept.
   */
  private static reconcileWithServer(serverItems: FitsMetadata[], localItems: FitsMetadata[]): void {
    if (this.reconciled) return;
    this.reconciled = true;
    const serverIds = new Set(serverItems.map(s => s.id));

    const missingOnServer = localItems.filter(item => !serverIds.has(item.id));
    if (missingOnServer.length > 0) {
      this.saveImagesBatch(missingOnServer).catch(() => {});
    }

    const mirrors = localItems.filter(item => serverIds.has(item.id) && !item.rawBlob);
    if (mirrors.length > 0) {
      this.getIdb().then(db => {
        const store = db.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE);
        for (const item of mirrors) store.delete(item.id);
      }).catch(err => console.warn('IDB cleanup skipped:', err));
    }
  }

  /**
   * Start-up load. Shows the newest frames as soon as the first small page
   * arrives (onFirstPage), then loads the rest of the catalogue in one more
   * request and merges it with this browser's local rows.
   */
  public static async loadCatalogue(
    onFirstPage: (images: FitsMetadata[]) => void,
    firstPageSize = 120
  ): Promise<FitsMetadata[]> {
    const localPromise = this.readLocalItems();
    const first = await this.fetchServerPage({}, firstPageSize, 0);
    if (!first) return this.fetchImages();
    if (first.length > 0) onFirstPage(first);

    let serverItems = first;
    if (first.length >= firstPageSize) {
      const rest = await this.fetchServerPage({}, 10_000_000, firstPageSize);
      if (!rest) return this.fetchImages();
      serverItems = first.concat(rest);
    }
    const localItems = await this.withoutRemoved(serverItems, await localPromise);
    this.reconcileWithServer(serverItems, localItems);
    return this.mergeWithLocal(serverItems, localItems);
  }

  /**
   * Full FITS headers for these frames (the list leaves them out). Rows that
   * only exist in IndexedDB already carry theirs.
   */
  public static async fetchImageDetails(ids: string[]): Promise<Map<string, FitsMetadata>> {
    const out = new Map<string, FitsMetadata>();
    if (ids.length === 0) return out;
    try {
      const res = await fetch('/api/images/details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids })
      });
      if (res.ok) {
        const data = await res.json();
        for (const img of data.images || []) out.set(img.id, this.parseServerRow(img));
      }
    } catch (err) {
      console.warn('Could not load FITS headers from server:', err);
    }
    return out;
  }

  /** Fill in headers_json for any of these frames that came from the light list. */
  public static async withHeaders(images: FitsMetadata[]): Promise<FitsMetadata[]> {
    const missing = images.filter(img => img.headers_json === undefined).map(img => img.id);
    if (missing.length === 0) return images;
    const details = await this.fetchImageDetails(missing);
    return images.map(img => {
      if (img.headers_json !== undefined) return img;
      return { ...img, headers_json: details.get(img.id)?.headers_json || {} };
    });
  }

  /**
   * Save a batch of images into IndexedDB & Sync to SQLite Server
   */
  public static async saveImagesBatch(images: FitsMetadata[]): Promise<boolean> {
    if (!images || images.length === 0) return true;

    // 1. Persist directly to client-side IndexedDB for instant, resilient offline/online storage
    try {
      const db = await this.getIdb();
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);

      for (const img of images) {
        // Exclude the large pixelData memory buffer from permanent
        // serialization, but keep rawBlob: IndexedDB stores Blobs natively
        // (no base64 inflation), and this is what lets "Baixar FITS" return
        // the real original file later instead of falling back to metadata.
        const { pixelData, ...storable } = img;
        store.put(storable);
      }

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (idbErr) {
      console.warn('IndexedDB save warning:', idbErr);
    }

    // 2. Sync to Backend SQLite server (non-blocking, chunked)
    const cleanImages = images.map(img => ({
      id: img.id,
      file_name: img.file_name,
      file_path: img.file_path || '',
      file_size: img.file_size || 0,
      file_hash: img.file_hash || '',
      object_name: img.object_name,
      object_category: img.object_category,
      image_type: img.image_type,
      exposure_time: img.exposure_time,
      sensor_temp: img.sensor_temp,
      rotation_angle: img.rotation_angle,
      date_obs: img.date_obs,
      filter_name: img.filter_name,
      telescope: img.telescope || '',
      camera: img.camera || '',
      focal_length: img.focal_length,
      gain: img.gain,
      bayer_pattern: img.bayer_pattern || '',
      ra: img.ra || '',
      dec: img.dec || '',
      airmass: img.airmass,
      width: img.width || 0,
      height: img.height || 0,
      bitpix: img.bitpix || 16,
      thumbnail_url: img.thumbnail_url || '',
      headers_json: img.headers_json || {},
      custom_tags: img.custom_tags || '',
      notes: img.notes || ''
    }));

    const CHUNK_SIZE = 15;
    const chunks: FitsMetadata[][] = [];
    for (let i = 0; i < cleanImages.length; i += CHUNK_SIZE) {
      chunks.push(cleanImages.slice(i, i + CHUNK_SIZE));
    }

    const jobs = chunks.map(chunk => async () => {
      const res = await fetch('/api/images/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: chunk })
      });
      if (!res.ok) {
        console.warn('Chunk sync to server failed with status', res.status);
      }
    });

    // Awaited with bounded concurrency: this is what actually paces the
    // directory scan loop (see runWithConcurrencyLimit above).
    await this.runWithConcurrencyLimit(jobs, 3);
    return true;
  }

  /**
   * Ask the backend which of these relative file paths are already catalogued,
   * so a directory re-scan can skip files it has already imported instead of
   * re-reading, re-parsing and re-uploading every frame again.
   */
  public static async getKnownPaths(paths: string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    try {
      const res = await fetch('/api/images/known', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.knownPaths)) {
          return new Set<string>(data.knownPaths);
        }
      }
    } catch (err) {
      console.warn('Could not check known files against server, will import everything:', err);
    }
    return new Set();
  }

  /**
   * Ask the backend which of these SHA-256 file-content hashes are already
   * catalogued, so identical FITS frames are recognised as duplicates even
   * when they are re-imported under a different file name or folder path
   * (a path-only check would miss that case entirely).
   */
  public static async getKnownHashes(hashes: string[]): Promise<Set<string>> {
    if (hashes.length === 0) return new Set();
    try {
      const res = await fetch('/api/images/known', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.knownHashes)) {
          return new Set<string>(data.knownHashes);
        }
      }
    } catch (err) {
      console.warn('Could not check known file hashes against server, will import everything:', err);
    }
    return new Set();
  }

  /**
   * Fetch all images (without FITS headers) from the server, merged with this
   * browser's IndexedDB rows; falls back to IndexedDB alone when offline.
   */
  public static async fetchImages(params: Record<string, any> = {}): Promise<FitsMetadata[]> {
    const [allLocal, serverItems] = await Promise.all([
      this.readLocalItems(),
      this.fetchServerPage(params, params.limit ?? 10_000_000)
    ]);
    const localItems = serverItems ? await this.withoutRemoved(serverItems, allLocal) : allLocal;
    if (serverItems && Object.keys(params).length === 0) {
      this.reconcileWithServer(serverItems, localItems);
    }
    return this.mergeWithLocal(serverItems || [], localItems);
  }

  /**
   * Delete an image from SQL database & IndexedDB
   */
  public static async deleteImage(id: string): Promise<boolean> {
    // Delete from IndexedDB
    try {
      const db = await this.getIdb();
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
    } catch (e) {
      console.warn('IDB delete error:', e);
    }

    // Delete from backend
    try {
      const res = await fetch(`/api/images/${id}`, { method: 'DELETE' });
      return res.ok;
    } catch (err) {
      return true;
    }
  }

  /**
   * List catalogue rows that share the same SHA-256 (server only).
   */
  public static async fetchDuplicates(): Promise<DuplicateReport> {
    const res = await fetch('/api/duplicates');
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || `Error ${res.status} consultant duplicats`);
    return data as DuplicateReport;
  }

  /**
   * Delete the chosen duplicate rows on the server, then drop them from this
   * browser's IndexedDB so the startup resync does not try to re-upload them.
   */
  public static async resolveDuplicates(deleteIds: string[]): Promise<{ deleted: string[]; unique_index: boolean; duplicate_groups: number }> {
    const res = await fetch('/api/duplicates/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteIds })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || `Error ${res.status} eliminant duplicats`);

    try {
      const db = await this.getIdb();
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const id of data.deleted as string[]) store.delete(id);
    } catch (e) {
      console.warn('IDB delete error:', e);
    }
    return data;
  }

  /**
   * Clear database in both backend and IndexedDB
   */
  public static async clearAll(): Promise<boolean> {
    try {
      const db = await this.getIdb();
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
    } catch (e) {
      console.warn('IDB clear error:', e);
    }

    try {
      await fetch('/api/images/clear', { method: 'POST' });
    } catch (err) {
      // silent
    }
    return true;
  }

  /**
   * Execute raw SQL query via backend SQLite engine or local fallback
   */
  public static async executeSqlQuery(sql: string): Promise<SqlQueryResult> {
    const startTime = performance.now();
    try {
      const res = await fetch('/api/sql/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql })
      });

      // A JSON body (success or error, e.g. 403 read-only) is the server's real
      // answer: show it instead of silently falling back to the local stub.
      const isJson = (res.headers.get('content-type') || '').includes('application/json');
      if (isJson) {
        const data = await res.json();
        const endTime = performance.now();

        if (data.success) {
          return {
            columns: data.columns || [],
            rows: data.rows || [],
            rowCount: data.rowCount !== undefined ? data.rowCount : (data.rows ? data.rows.length : 0),
            executionTimeMs: Math.round(endTime - startTime)
          };
        } else {
          return {
            columns: [],
            rows: [],
            rowCount: 0,
            executionTimeMs: Math.round(endTime - startTime),
            error: data.error || 'SQL Error'
          };
        }
      }
    } catch (err: any) {
      // Fallback
    }

    // Client-side fallback for basic queries if backend is unreachable
    try {
      const allImages = await this.fetchImages();
      const endTime = performance.now();
      const trimmed = sql.trim().toUpperCase();

      if (trimmed.startsWith('SELECT COUNT(*)')) {
        return {
          columns: ['total_images'],
          rows: [{ total_images: allImages.length }],
          rowCount: 1,
          executionTimeMs: Math.round(endTime - startTime)
        };
      }

      return {
        columns: ['id', 'file_name', 'object_name', 'image_type', 'filter_name', 'exposure_time', 'date_obs'],
        rows: allImages.slice(0, 50).map(img => ({
          id: img.id,
          file_name: img.file_name,
          object_name: img.object_name,
          image_type: img.image_type,
          filter_name: img.filter_name,
          exposure_time: img.exposure_time,
          date_obs: img.date_obs
        })),
        rowCount: Math.min(allImages.length, 50),
        executionTimeMs: Math.round(endTime - startTime)
      };
    } catch (e: any) {
      return {
        columns: [],
        rows: [],
        rowCount: 0,
        executionTimeMs: 0,
        error: e.message || 'Error executing query'
      };
    }
  }

  /**
   * Get Astro aggregated statistics
   */
  public static async getStats(): Promise<AstroStats | null> {
    try {
      const res = await fetch('/api/stats');
      if (res.ok) {
        const data = await res.json();
        if (data.success) return data;
      }
    } catch (err) {
      // fallback
    }

    // Compute stats from local IndexedDB data
    try {
      const images = await this.fetchImages();
      if (images.length === 0) return null;

      let totalExp = 0;
      let tempSum = 0;
      let tempCount = 0;
      const objectSet = new Set<string>();
      const filterSet = new Set<string>();
      const typeCounts: Record<string, { count: number; total_exp: number }> = {};
      const objectCounts: Record<string, { count: number; total_exp: number }> = {};
      const filterCounts: Record<string, { count: number; total_exp: number }> = {};

      for (const img of images) {
        totalExp += img.exposure_time || 0;
        if (img.sensor_temp !== null && !isNaN(img.sensor_temp)) {
          tempSum += img.sensor_temp;
          tempCount++;
        }
        if (img.object_name) objectSet.add(img.object_name);
        if (img.filter_name) filterSet.add(img.filter_name);

        // Types
        const t = img.image_type || 'OTHER';
        if (!typeCounts[t]) typeCounts[t] = { count: 0, total_exp: 0 };
        typeCounts[t].count++;
        typeCounts[t].total_exp += img.exposure_time || 0;

        // Objects
        const obj = img.object_name || 'Desconegut';
        if (!objectCounts[obj]) objectCounts[obj] = { count: 0, total_exp: 0 };
        objectCounts[obj].count++;
        objectCounts[obj].total_exp += img.exposure_time || 0;

        // Filters
        const f = img.filter_name || 'None';
        if (!filterCounts[f]) filterCounts[f] = { count: 0, total_exp: 0 };
        filterCounts[f].count++;
        filterCounts[f].total_exp += img.exposure_time || 0;
      }

      return {
        overview: {
          total_images: images.length,
          total_exposure_sec: totalExp,
          distinct_objects: objectSet.size,
          distinct_filters: filterSet.size,
          avg_temp: tempCount > 0 ? tempSum / tempCount : null
        },
        typeBreakdown: Object.entries(typeCounts).map(([image_type, d]) => ({ image_type, ...d })),
        objectBreakdown: Object.entries(objectCounts).map(([object_name, d]) => ({ object_name, ...d })),
        filterBreakdown: Object.entries(filterCounts).map(([filter_name, d]) => ({ filter_name, ...d }))
      };
    } catch (e) {
      return null;
    }
  }

  /**
   * Export images catalog to CSV
   */
  public static exportToCsv(images: FitsMetadata[], fileName = 'fits_catalog.csv'): void {
    if (images.length === 0) return;

    const headers = [
      'ID', 'Nom Fitxer', 'Ruta', 'Objecte', 'Categoria', 'Tipus', 'Exposició (s)',
      'Temp Sensor (°C)', 'Angle Rotació (°)', 'Data Captura (UTC)', 'Filtre',
      'Telescopi', 'Càmera', 'Focal (mm)', 'Gain', 'RA', 'DEC', 'Massa d\'Aire',
      'Amplada', 'Alçada', 'Bayer', 'Etiquetes'
    ];

    const escapeCsv = (str: any) => {
      if (str === null || str === undefined) return '';
      const s = String(str).replace(/"/g, '""');
      return `"${s}"`;
    };

    const rows = images.map(img => [
      img.id,
      img.file_name,
      img.file_path || '',
      img.object_name,
      img.object_category,
      img.image_type,
      img.exposure_time,
      img.sensor_temp !== null ? img.sensor_temp : '',
      img.rotation_angle !== null ? img.rotation_angle : '',
      img.date_obs,
      img.filter_name,
      img.telescope || '',
      img.camera || '',
      img.focal_length !== null ? img.focal_length : '',
      img.gain !== null ? img.gain : '',
      img.ra || '',
      img.dec || '',
      img.airmass !== null ? img.airmass : '',
      img.width,
      img.height,
      img.bayer_pattern || '',
      img.custom_tags || ''
    ].map(escapeCsv).join(','));

    const csvContent = [headers.join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    this.downloadBlob(blob, fileName);
  }

  /**
   * Export to JSON
   */
  public static async exportToJson(images: FitsMetadata[], fileName = 'fits_catalog.json'): Promise<void> {
    const full = await this.withHeaders(images);
    const jsonStr = JSON.stringify(full.map(({ rawBlob, pixelData, ...rest }) => rest), null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    this.downloadBlob(blob, fileName);
  }

  /**
   * Export file list for DeepSkyStacker or Siril
   */
  public static exportStackingFileList(images: FitsMetadata[], format: 'siril' | 'dss' = 'siril'): void {
    let content = '';
    const lights = images.filter(i => i.image_type === 'LIGHT');
    const darks = images.filter(i => i.image_type === 'DARK');
    const flats = images.filter(i => i.image_type === 'FLAT');
    const biases = images.filter(i => i.image_type === 'BIAS');

    if (format === 'siril') {
      content = `# Siril Astro Stacking File List\n# Generat per FITS Astro Classifier\n\n`;
      content += `requires 1.2.0\n\n`;
      content += `# --- LIGHT FRAMES (${lights.length}) ---\n`;
      lights.forEach(l => { content += `${l.file_path || l.file_name}\n`; });
      content += `\n# --- DARK FRAMES (${darks.length}) ---\n`;
      darks.forEach(d => { content += `${d.file_path || d.file_name}\n`; });
      content += `\n# --- FLAT FRAMES (${flats.length}) ---\n`;
      flats.forEach(f => { content += `${f.file_path || f.file_name}\n`; });
      content += `\n# --- BIAS FRAMES (${biases.length}) ---\n`;
      biases.forEach(b => { content += `${b.file_path || b.file_name}\n`; });
    } else {
      content = `# DeepSkyStacker File List\n`;
      lights.forEach(l => { content += `LIGHT\t${l.file_path || l.file_name}\n`; });
      darks.forEach(d => { content += `DARK\t${d.file_path || d.file_name}\n`; });
      flats.forEach(f => { content += `FLAT\t${f.file_path || f.file_name}\n`; });
      biases.forEach(b => { content += `OFFSET\t${b.file_path || b.file_name}\n`; });
    }

    const blob = new Blob([content], { type: 'text/plain' });
    this.downloadBlob(blob, `stacking_list_${format}.txt`);
  }

  /**
   * Export all thumbnails in a ZIP file
   */
  public static async exportThumbnailsZip(images: FitsMetadata[], zipName = 'fits_previews.zip'): Promise<void> {
    const zip = new JSZip();
    const folder = zip.folder('fits_thumbnails');

    images.forEach(img => {
      if (img.thumbnail_url && img.thumbnail_url.startsWith('data:image/')) {
        const base64Data = img.thumbnail_url.split(',')[1];
        const ext = img.thumbnail_url.includes('png') ? 'png' : 'jpg';
        const cleanName = img.file_name.replace(/\.(fits|fit|fts)$/i, '');
        folder?.file(`${cleanName}_preview.${ext}`, base64Data, { base64: true });
      }
    });

    const content = await zip.generateAsync({ type: 'blob' });
    this.downloadBlob(content, zipName);
  }

  /**
   * Export the original FITS files (not just metadata/thumbnails) as a ZIP.
   * Only images that still have their rawBlob — persisted in IndexedDB since
   * the scan that imported them (see saveImagesBatch) — can be included;
   * anything catalogued before that, or sample/demo data, is skipped and
   * reported back via `skipped` so the caller can tell the user.
   */
  public static async exportOriginalsZip(
    images: FitsMetadata[],
    zipName = 'fits_originals.zip'
  ): Promise<{ included: number; skipped: number }> {
    const zip = new JSZip();
    const folder = zip.folder('fits_originals');
    const usedNames = new Set<string>();
    let included = 0;
    let skipped = 0;

    for (const img of images) {
      if (!img.rawBlob) {
        skipped++;
        continue;
      }

      // Guard against two images sharing the same file_name (e.g. imported
      // from different subfolders) colliding inside the flat ZIP folder.
      let name = img.file_name || `${img.id}.fits`;
      if (usedNames.has(name)) {
        const dot = name.lastIndexOf('.');
        name = dot > 0 ? `${name.slice(0, dot)}_${img.id}${name.slice(dot)}` : `${name}_${img.id}`;
      }
      usedNames.add(name);

      folder?.file(name, img.rawBlob);
      included++;
    }

    if (included > 0) {
      const content = await zip.generateAsync({ type: 'blob' });
      this.downloadBlob(content, zipName);
    }

    return { included, skipped };
  }

  private static downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
}
