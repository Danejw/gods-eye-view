/**
 * Public, browser-direct ArcGIS discovery and session manifest generation.
 * No proxy, storage or catalog writes. The normal library source loads data.
 */
import { arcgisPageUrl, parseLibraryBody, validLibraryGeometry } from './formats.js';
import { BBOX_TOKEN, libraryTileUrl, libraryUpstreamUrl, validateLibraryManifest } from './manifest.js';
import { readResponseBytesCapped, readResponseTextCapped } from '../sources/httpBody.js';

const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_SAMPLE_BYTES = 2 * 1024 * 1024;
const MAX_RESULTS = 500;
const GEOMETRIES = new Set(['esriGeometryPoint', 'esriGeometryMultipoint',
  'esriGeometryPolyline', 'esriGeometryPolygon']);
const FIELD = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
const SERVICE = /\/(MapServer|FeatureServer)(?:\/(\d+))?$/i;
const IMAGE_SERVICE = /\/ImageServer$/i;
const OTHER_SERVICE = /\/[a-z][a-z0-9]*Server$/i;
const BROWSABLE_TYPES = new Set(['Folder', 'MapServer', 'FeatureServer', 'ImageServer']);
const text = (value, max, fallback) =>
  (typeof value === 'string' ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '').slice(0, max) || fallback;

export function arcgisImportUrl(value) {
  const input = String(value ?? '').trim();
  if (/[{}]/.test(input)) throw new Error('Enter a concrete ArcGIS service URL, not a template.');
  const url = libraryUpstreamUrl(input);
  if (!url || url.port || url.hostname.endsWith('.') ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/i.test(url.hostname) ||
      url.hostname.includes(':') ||
      /%(?:2f|5c|2e)/i.test(url.pathname) ||
      /[^/a-z0-9_.~%\-]/i.test(url.pathname) ||
      [...url.searchParams].some(([k, v]) => k !== 'f' || !['json', 'pjson', 'html'].includes(v)))
    throw new Error('Enter a public HTTPS ArcGIS REST service URL without credentials or tokens.');
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  const root = url.pathname.match(/\/rest\/services(?=\/|$)/i);
  if (!root) throw new Error('Enter an ArcGIS REST services, MapServer, FeatureServer or ImageServer URL.');
  const tail = url.pathname.slice(root.index + root[0].length);
  if (/\/(?:MapServer|FeatureServer)(?:\/|$)/i.test(tail) && !SERVICE.test(tail))
    throw new Error('Use the service or numbered layer URL, not a query or operation URL.');
  if (/\/[a-z][a-z0-9]*Server\//i.test(tail) && !SERVICE.test(tail))
    throw new Error('Use the service URL, not an operation URL.');
  return url.href;
}

export function arcgisImportKey(value) {
  try { return decodeURIComponent(arcgisImportUrl(value)).toLowerCase(); }
  catch { return null; }
}

function serviceRoot(url) {
  return url.slice(0, url.search(/\/rest\/services(?=\/|$)/i) + '/rest/services'.length);
}

async function read(url, { fetchImpl, signal, cap = MAX_METADATA_BYTES, binary = false }) {
  const timeout = AbortSignal.timeout(12000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetchImpl(url, {
    signal: requestSignal, mode: 'cors', credentials: 'omit',
    redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  });
  if (!response.ok) throw new Error('ArcGIS request failed (HTTP ' + response.status + ').');
  return binary
    ? readResponseBytesCapped(response, cap, requestSignal)
    : readResponseTextCapped(response, cap, requestSignal);
}

async function json(url, options) {
  const target = new URL(url);
  target.searchParams.set('f', 'json');
  const result = JSON.parse(await read(target.href, options));
  if (!result || typeof result !== 'object' || result.error)
    throw new Error('ArcGIS service returned an error or requires authentication.');
  return result;
}

const defaults = ({ fetchImpl = (...args) => globalThis.fetch(...args), signal } = {}) =>
  ({ fetchImpl, signal });

/** Browse one directory/folder/service at a time; never crawl a server. */
export async function discoverArcgis(value, options = {}) {
  const url = arcgisImportUrl(value);
  const metadata = await json(url, defaults(options));
  const match = url.match(SERVICE);
  const children = [];
  let layers = [];
  if (IMAGE_SERVICE.test(url)) {
    layers = [{ url, name: imageTitle(url, metadata), kind: 'Imagery',
      supported: imageCapable(metadata) }];
  } else if (match?.[2] !== undefined) {
    layers = [{ url, name: text(metadata.name, 120, 'Layer ' + match[2]),
      supported: GEOMETRIES.has(metadata.geometryType) }];
  } else if (match) {
    if (!Array.isArray(metadata.layers)) throw new Error('No layer list returned by this service.');
    layers = metadata.layers.slice(0, MAX_RESULTS)
      .filter(l => Number.isSafeInteger(l?.id) && l.id >= 0)
      .map(l => ({ url: url + '/' + l.id, name: text(l.name, 120, 'Layer ' + l.id),
        supported: !(l.subLayerIds?.length || /group|raster|annotation|dimension|table/i.test(l.type || '') ||
          (l.geometryType && !GEOMETRIES.has(l.geometryType))) }));
  } else if (OTHER_SERVICE.test(url)) {
    layers = [{ url, name: text(metadata.name, 120, url.split('/').at(-2)),
      kind: url.split('/').at(-1), supported: false }];
  } else {
    if (!Array.isArray(metadata.services) && !Array.isArray(metadata.folders))
      throw new Error('No ArcGIS service directory returned.');
    const root = serviceRoot(url);
    const child = (name, kind, target) => {
      try {
        const normalized = arcgisImportUrl(target);
        if (new URL(normalized).origin === new URL(url).origin)
          children.push({ name: text(name, 120, kind), kind, url: normalized,
            supported: BROWSABLE_TYPES.has(kind) });
      } catch { /* Ignore malformed directory entries. */ }
    };
    const encode = name => name.split('/').map(encodeURIComponent).join('/');
    const directoryTarget = name => {
      const prefix = url.slice(root.length).replace(/^\//, '');
      const encoded = encode(name);
      return root + '/' + (prefix && !encoded.startsWith(prefix + '/') ? prefix + '/' : '') + encoded;
    };
    for (const folder of (Array.isArray(metadata.folders) ? metadata.folders : []).slice(0, MAX_RESULTS))
      if (typeof folder === 'string') child(folder, 'Folder', directoryTarget(folder));
    for (const service of (Array.isArray(metadata.services) ? metadata.services : []).slice(0, MAX_RESULTS))
      if (typeof service?.name === 'string' && /^[A-Za-z][A-Za-z0-9]*Server$/.test(service.type || ''))
        child(service.name, service.type, directoryTarget(service.name) + '/' + service.type);
  }
  return { url, children: children.slice(0, MAX_RESULTS), layers,
    copyright: text(metadata.copyrightText, 300, '') };
}

/** Convert common service extents into WGS84. */
export function arcgisExtent(extent) {
  if (!extent) return null;
  let { xmin, ymin, xmax, ymax } = extent;
  if (![xmin, ymin, xmax, ymax].every(Number.isFinite)) return null;
  const wkid = extent.spatialReference?.latestWkid ?? extent.spatialReference?.wkid;
  if ([3857, 102100, 102113].includes(wkid)) {
    const lon = v => v * 180 / 20037508.342789244;
    const lat = v => Math.atan(Math.sinh(v / 6378137)) * 180 / Math.PI;
    [xmin, ymin, xmax, ymax] = [lon(xmin), lat(ymin), lon(xmax), lat(ymax)];
  } else if (wkid !== 4326) return null;
  if (xmin > xmax || ymin > ymax) return null;
  const box = [Math.max(-180, xmin - 0.00001), Math.max(-90, ymin - 0.00001),
    Math.min(180, xmax + 0.00001), Math.min(90, ymax + 0.00001)];
  return box[0] < box[2] && box[1] < box[3] ? box : null;
}

function firstPosition(coordinates) {
  if (!Array.isArray(coordinates)) return null;
  if (Number.isFinite(coordinates[0]) && Number.isFinite(coordinates[1])) return coordinates;
  for (const part of coordinates) {
    const position = firstPosition(part);
    if (position) return position;
  }
  return null;
}

function imageTitle(url, metadata) {
  return text(metadata.name || metadata.serviceName, 60,
    decodeURIComponent(url.split('/').at(-2)) || 'Imported ArcGIS imagery');
}

function imageCapable(metadata) {
  return !metadata.capabilities ||
    String(metadata.capabilities).split(',').some(v => v.trim().toLowerCase() === 'image');
}

const IMAGE_PARAMS = 'bboxSR=3857&imageSR=3857&size=256,256&format=png32&f=image&adjustAspectRatio=false';

async function imageExtent(url, metadata, transport) {
  const native = metadata.fullExtent || metadata.extent;
  const spatialReference = native?.spatialReference || metadata.spatialReference;
  const box = arcgisExtent(native && { ...native, spatialReference });
  if (box) return box;
  // ArcGIS can reproject its own native extent (e.g. Hawaii State Plane).
  // Use only the returned extent, never follow the returned image href.
  if (!native || ![native.xmin, native.ymin, native.xmax, native.ymax].every(Number.isFinite) ||
      native.xmin >= native.xmax || native.ymin >= native.ymax || !spatialReference)
    throw new Error('Could not determine the imagery coverage.');
  const target = new URL(url + '/exportImage');
  target.searchParams.set('bbox', [native.xmin, native.ymin, native.xmax, native.ymax].join(','));
  target.searchParams.set('bboxSR', JSON.stringify(spatialReference));
  target.searchParams.set('imageSR', '4326');
  target.searchParams.set('size', '256,256');
  target.searchParams.set('adjustAspectRatio', 'false');
  const result = await json(target.href, transport);
  const geographic = arcgisExtent(result.extent);
  if (!geographic) throw new Error('Could not determine the imagery extent in WGS84.');
  return geographic;
}

function sampleImageUrl(template, bbox) {
  const span = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
  const z = Math.max(0, Math.min(19, Math.ceil(Math.log2(360 / span))));
  const n = 2 ** z;
  const lon = (bbox[0] + bbox[2]) / 2;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, (bbox[1] + bbox[3]) / 2));
  const clamp = value => Math.max(0, Math.min(n - 1, Math.floor(value)));
  const x = clamp((lon + 180) / 360 * n);
  const y = clamp((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n);
  return libraryTileUrl(template, z, x, y);
}

async function inspectImageService(url, metadata, id, transport) {
  if (!imageCapable(metadata)) throw new Error('This ImageServer does not advertise image export.');
  const bbox = await imageExtent(url, metadata, transport);
  // A Web Mercator drape cannot render the polar regions.
  bbox[1] = Math.max(-85.05112878, bbox[1]);
  bbox[3] = Math.min(85.05112878, bbox[3]);
  if (bbox[1] >= bbox[3]) throw new Error('Imagery is outside Web Mercator coverage.');
  const template = url + '/exportImage?bbox=' + BBOX_TOKEN + '&' + IMAGE_PARAMS;
  const bytes = await read(sampleImageUrl(template, bbox), {
    ...transport, binary: true, cap: MAX_SAMPLE_BYTES,
  });
  // Reject HTTP 200 ArcGIS JSON/HTML error bodies, TIFF, and raw elevation.
  if (bytes.length < 24 ||
      ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v))
    throw new Error('ImageServer did not return a supported PNG image.');
  const host = new URL(url).hostname;
  const manifest = {
    id, kind: 'tiles', family: 'imagery', title: imageTitle(url, metadata),
    provider: text(host, 32, 'ArcGIS'), maintainer: 'session-import',
    description: text(metadata.description || metadata.serviceDescription, 240,
      'Temporary ArcGIS imagery. Clears when the page reloads.'),
    coverage: { bbox },
    source: { format: 'bbox', url: template, fetch: 'browser-direct',
      bounded: true, minZoom: 0, maxZoom: 19, cacheSeconds: 3600 },
    display: { opacity: 1 },
    licence: { name: 'Provider terms acknowledged for this session', url },
    attribution: { text: text(metadata.copyrightText, 200, host), url },
    status: 'community',
  };
  const validated = validateLibraryManifest(manifest);
  if (!validated.ok) throw new Error(validated.errors.join('; '));
  transport.signal?.throwIfAborted();
  return validated.entry;
}

/** Inspect a selected vector layer or image service and build a strict manifest. */
export async function inspectArcgisLayer(value, { id, ...options } = {}) {
  const url = arcgisImportUrl(value);
  if (!url.match(SERVICE)?.[2] && !IMAGE_SERVICE.test(url))
    throw new Error('Select a numbered ArcGIS layer or an ImageServer.');
  const transport = defaults(options);
  const metadata = await json(url, transport);
  if (IMAGE_SERVICE.test(url)) return inspectImageService(url, metadata, id, transport);
  if (!GEOMETRIES.has(metadata.geometryType))
    throw new Error('This layer has no supported vector geometry.');
  if (metadata.capabilities && !String(metadata.capabilities).split(',').some(v => v.trim().toLowerCase() === 'query'))
    throw new Error('This layer does not allow queries.');
  if (metadata.supportedQueryFormats && !/geojson/i.test(metadata.supportedQueryFormats))
    throw new Error('This layer does not support GeoJSON.');
  const fields = (Array.isArray(metadata.fields) ? metadata.fields : [])
    .filter(f => FIELD.test(f?.name || '') && !/Geometry|Blob|Raster|XML/i.test(f.type || ''));
  const oid = fields.find(f => f.type === 'esriFieldTypeOID')?.name;
  const label = fields.find(f => f.name === metadata.displayField)?.name ||
    fields.find(f => f.type === 'esriFieldTypeString')?.name || oid || fields[0]?.name;
  const details = fields.filter(f => f.name !== label && f.name !== oid).slice(0, 2).map(f => f.name);
  if (!fields.length) throw new Error('No compatible attribute fields were advertised.');
  const outFields = [...new Set([oid, label, ...details].filter(Boolean))].join(',');
  const limit = Number.isSafeInteger(metadata.maxRecordCount) && metadata.maxRecordCount > 0
    ? metadata.maxRecordCount : 250;
  const pageSize = Math.min(limit, 500);
  const sample = parseLibraryBody('arcgis', await read(
    arcgisPageUrl(url, { outFields }, 0, 1), { ...transport, cap: MAX_SAMPLE_BYTES }));
  const feature = sample.candidates.find(f => validLibraryGeometry(f?.geometry));
  if (!feature) throw new Error('The sample query returned no usable geographic features.');
  const query = new URL(url + '/query');
  query.searchParams.set('where', '1=1');
  query.searchParams.set('returnCountOnly', 'true');
  let count = null;
  try {
    const answer = await json(query.href, transport);
    if (Number.isSafeInteger(answer.count) && answer.count >= 0) count = answer.count;
  } catch { transport.signal?.throwIfAborted(); }
  const small = count !== null && count <= pageSize;
  if (!small && metadata.advancedQueryCapabilities?.supportsPagination === false)
    throw new Error('This larger layer does not support the pagination required by the current loader.');
  let bbox = arcgisExtent(metadata.extent);
  if (!bbox && !small) {
    query.searchParams.delete('returnCountOnly');
    query.searchParams.set('returnExtentOnly', 'true');
    query.searchParams.set('outSR', '4326');
    const answer = await json(query.href, transport);
    bbox = arcgisExtent(answer.extent);
    if (!bbox) throw new Error('Could not determine the layer extent in WGS84.');
  }
  const position = firstPosition(feature.geometry.coordinates);
  const sampleBox = position ? [Math.max(-180, position[0] - 0.01),
    Math.max(-90, position[1] - 0.01), Math.min(180, position[0] + 0.01),
    Math.min(90, position[1] + 0.01)] : undefined;
  const host = new URL(url).hostname;
  const title = text(metadata.name, 60, 'Imported ArcGIS layer');
  const manifest = {
    id, kind: 'dataset', family: 'infrastructure', title,
    provider: text(host, 32, 'ArcGIS'), maintainer: 'session-import',
    description: text(metadata.description, 240, 'Temporary ArcGIS layer. Clears when the page reloads.'),
    coverage: bbox ? { bbox } : { global: true },
    source: { format: 'arcgis', url, fetch: 'browser-direct', query: { outFields },
      pageSize, maxPages: small ? 1 : 10, maxFeatures: small ? pageSize : 5000,
      maxBytes: 16 * 1024 * 1024, cacheSeconds: 3600,
      ...(!small ? { view: { adaptive: true, maxAltitudeM: 250000,
        ...(sampleBox ? { sample: sampleBox } : {}) } } : {}) },
    display: { color: '#38bdf8', ...(label ? { label } : {}), fields: details },
    licence: { name: 'Provider terms acknowledged for this session', url },
    attribution: { text: text(metadata.copyrightText, 200, host), url },
    status: 'community',
  };
  const validated = validateLibraryManifest(manifest);
  if (!validated.ok) throw new Error(validated.errors.join('; '));
  transport.signal?.throwIfAborted();
  return validated.entry;
}
