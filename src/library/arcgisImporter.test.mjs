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
    'https://machine.local/arcgis/rest/services', service.replace('MapServer', 'ImageServer')])
    assert.throws(() => arcgisImportUrl(url));
});

test('directory, folder, service and direct layer discovery do not crawl children', async () => {
  const calls = [];
  const fetchImpl = fixture(50, calls);
  const directory = await discoverArcgis(root, { fetchImpl });
  assert.deepEqual(directory.children.map(c => c.url), [root + '/Land']);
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
