import test from 'node:test';
import assert from 'node:assert/strict';
import { arcgisImportUrl, arcgisExtent, discoverArcgis, inspectArcgisLayer } from './arcgisImporter.js';

const root = 'https://gis.example.org/arcgis/rest/services';
const service = root + '/Land/Zoning/MapServer';
const layer = service + '/0';
const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const metadata = {
  id: 0, name: 'Zoning', geometryType: 'esriGeometryPolygon',
  capabilities: 'Map,Query', supportedQueryFormats: 'JSON, geoJSON',
  maxRecordCount: 1000, advancedQueryCapabilities: { supportsPagination: true },
  extent: { xmin: -158.3, ymin: 21.2, xmax: -157.6, ymax: 21.7, spatialReference: { wkid: 4326 } },
  displayField: 'ZONE',
  fields: [{ name: 'OBJECTID', type: 'esriFieldTypeOID' }, { name: 'ZONE', type: 'esriFieldTypeString' },
    { name: 'DESC', type: 'esriFieldTypeString' }],
};
const feature = { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[
  [-158, 21.3], [-157.9, 21.3], [-157.9, 21.4], [-158, 21.3],
]] }, properties: { OBJECTID: 1, ZONE: 'R', DESC: 'Residential' } };
function fixture(count, calls = []) {
  return async (target, init) => {
    const url = new URL(target);
    calls.push(url);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(url.origin, 'https://gis.example.org');
    if (url.pathname.endsWith('/query')) {
      if (url.searchParams.get('returnCountOnly') === 'true') return json({ count });
      assert.equal(url.searchParams.get('f'), 'geojson');
      assert.equal(url.searchParams.get('resultRecordCount'), '1');
      return json({ type: 'FeatureCollection', features: [feature] });
    }
    if (url.pathname.endsWith('/0')) return json(metadata);
    if (url.pathname.endsWith('/MapServer')) return json({ layers: [
      { id: 0, name: 'Zoning' }, { id: 1, name: 'Group', subLayerIds: [0] },
    ] });
    if (url.pathname.endsWith('/Land')) return json({ services: [{ name: 'Land/Zoning', type: 'MapServer' }] });
    return json({ folders: ['Land'], services: [{ name: 'Imagery', type: 'ImageServer' }] });
  };
}

test('ArcGIS URLs accept REST directories and layers, not credentials, operations or local addresses', () => {
  assert.equal(arcgisImportUrl(layer + '/?f=pjson'), layer);
  for (const url of ['http://gis.example.org/arcgis/rest/services', layer + '?token=secret',
    layer + '/query', 'https://127.0.0.1/arcgis/rest/services',
    'https://machine.local/arcgis/rest/services', service.replace('MapServer', 'ImageServer') + '/exportImage'])
    assert.throws(() => arcgisImportUrl(url));
});

test('directory, folder, service and direct layer discovery do not crawl children', async () => {
  const calls = [];
  const fetchImpl = fixture(50, calls);
  const directory = await discoverArcgis(root, { fetchImpl });
  assert.deepEqual(directory.children.map(c => c.url), [root + '/Land', root + '/Imagery/ImageServer']);
  assert.ok(directory.children.every(c => c.supported));
  assert.equal(calls.length, 1);
  const folder = await discoverArcgis(directory.children[0].url, { fetchImpl });
  assert.equal(folder.children[0].url, service);
  const found = await discoverArcgis(service, { fetchImpl });
  assert.deepEqual(found.layers.map(l => l.supported), [true, false]);
  assert.equal(found.layers[0].url, layer);
  const direct = await discoverArcgis(layer, { fetchImpl });
  assert.equal(direct.layers[0].supported, true);
  assert.equal(calls.length, 4);
});

test('small layers use the existing whole-dataset renderer, large layers use adaptive loading', async () => {
  const id = 'session-arcgis-1';
  const small = await inspectArcgisLayer(layer, { id, fetchImpl: fixture(50) });
  assert.equal(small.source.view, undefined);
  assert.equal(small.source.fetch, 'browser-direct');
  assert.equal(small.display.label, 'ZONE');
  assert.equal(small.source.query.outFields, 'OBJECTID,ZONE,DESC');
  const large = await inspectArcgisLayer(layer, { id, fetchImpl: fixture(25000) });
  assert.equal(large.source.view.adaptive, true);
  assert.equal(large.source.view.maxAltitudeM, 250000);
  assert.equal(large.source.pageSize, 500);
  assert.equal(large.coverage.bbox.length, 4);
  assert.ok(Object.isFrozen(large));
});

test('Web Mercator extent converts to degrees and unknown spatial references are not guessed', () => {
  const box = arcgisExtent({ xmin: 0, ymin: 0, xmax: 111319.49, ymax: 111325.14, spatialReference: { wkid: 3857 } });
  assert.ok(Math.abs(box[2] - 1) < 0.001);
  assert.ok(Math.abs(box[3] - 1) < 0.001);
  assert.equal(arcgisExtent({ xmin: 0, ymin: 0, xmax: 1, ymax: 1, spatialReference: { wkid: 26904 } }), null);
});

test('unsupported query formats and unsuccessful requests do not produce manifests', async () => {
  await assert.rejects(inspectArcgisLayer(layer, { id: 'session-arcgis-1',
    fetchImpl: async () => json({ ...metadata, supportedQueryFormats: 'JSON' }),
  }), /GeoJSON/);
  await assert.rejects(discoverArcgis(root, { fetchImpl: async () => new Response('', { status: 403 }) }), /HTTP 403/);
});

test('directory discovery shows unsupported services and does not drop imagery', async () => {
  const result = await discoverArcgis(root + '/Utilities', { fetchImpl: async () => json({
    services: [{ name: 'Utilities/Geometry', type: 'GeometryServer' },
      { name: 'Utilities/Analysis', type: 'GPServer' },
      { name: 'Historic', type: 'ImageServer' }],
  }) });
  assert.deepEqual(result.children.map(c => [c.kind, c.supported]), [
    ['GeometryServer', false], ['GPServer', false], ['ImageServer', true],
  ]);
  assert.equal(result.children[2].url, root + '/Utilities/Historic/ImageServer');
  const empty = await discoverArcgis(root + '/Geocoding', { fetchImpl: async () => json({ services: [], folders: [] }) });
  assert.deepEqual(empty.children, []);
});

const imageUrl = root + '/Historic/Map1881/ImageServer';
const imageMetadata = { name: 'Map 1881', capabilities: 'Image,Metadata',
  fullExtent: metadata.extent, copyrightText: 'Historical map provider' };
const png = new Uint8Array(24);
png.set([137, 80, 78, 71, 13, 10, 26, 10]);

test('ImageServer discovery and import reuse the bounded imagery tile format', async () => {
  const calls = [];
  const fetchImpl = async target => {
    const url = new URL(target);
    calls.push(url);
    if (url.pathname.endsWith('/exportImage')) {
      assert.equal(url.searchParams.get('bboxSR'), '3857');
      assert.equal(url.searchParams.get('imageSR'), '3857');
      assert.equal(url.searchParams.get('size'), '256,256');
      assert.equal(url.searchParams.get('f'), 'image');
      assert.equal(url.searchParams.get('format'), 'png32');
      assert.ok(url.searchParams.get('bbox').split(',').every(v => Number.isFinite(Number(v))));
      return new Response(png);
    }
    return json(imageMetadata);
  };
  const found = await discoverArcgis(imageUrl, { fetchImpl });
  assert.equal(found.layers[0].supported, true);
  assert.equal(found.layers[0].kind, 'Imagery');
  const entry = await inspectArcgisLayer(imageUrl, { id: 'session-arcgis-2', fetchImpl });
  assert.equal(entry.kind, 'tiles');
  assert.equal(entry.source.format, 'bbox');
  assert.equal(entry.source.bounded, true);
  assert.equal(entry.source.fetch, 'browser-direct');
  assert.match(entry.source.url, /exportImage\?bbox=\{bbox-epsg-3857\}/);
  assert.equal(entry.attribution.url, imageUrl);
  assert.equal(calls.length, 3);
});

test('native imagery extents may be reprojected by the service, never follow returned href', async () => {
  let extentProbe = false;
  const entry = await inspectArcgisLayer(imageUrl, { id: 'session-arcgis-3', fetchImpl: async target => {
    const url = new URL(target);
    assert.equal(url.origin, 'https://gis.example.org');
    if (url.pathname.endsWith('/exportImage')) {
      if (url.searchParams.get('f') === 'json') {
        extentProbe = true;
        assert.equal(url.searchParams.get('imageSR'), '4326');
        return json({ extent: metadata.extent, href: 'https://untrusted.example.org/image.png' });
      }
      return new Response(png);
    }
    return json({ ...imageMetadata, fullExtent: {
      xmin: 1, ymin: 2, xmax: 1000, ymax: 2000, spatialReference: { wkid: 26904 },
    } });
  } });
  assert.ok(extentProbe);
  assert.equal(entry.kind, 'tiles');
});

test('ImageServer HTTP 200 error bodies are not accepted as imagery', async () => {
  await assert.rejects(inspectArcgisLayer(imageUrl, { id: 'session-arcgis-4', fetchImpl: async target =>
    target.includes('/exportImage?') ? json({ error: { code: 400 } }) : json(imageMetadata),
  }), /supported PNG/);
});
