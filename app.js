// 1. Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

// Nama File Layer di Repository GitHub
const LAYER_FILES = {
  model3D: './hasil_roofer_fixed%202.obj',
  orthophotoCandidates: ['./Ortho_IKN.tif', './Ortho_IKN.tiff', './ortho_ikn.tif', './ortho_ikn.tiff'],
  orthoSegmentations: './lsms_rf_class_simp.geojson',
  buildingsFootprint: './footprint_bangunan.geojson',
  buildingsPointcloud: './bangunan_all_subsample.las',
  groundPointcloud: './Ground_points_subsample.las'
};

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let anchorTerrainElev = 0;
let initialObjCenterUTM = null;
let currentBounds = null;
let rawObjCache = null;
let selectedMesh = null;

// Sampel titik tanah (UTM X, UTM Y, UTM Z) dari Ground_points_subsample.las
let groundSamplePoints = [];

// Status Visibilitas Layer (Default: hanya Bangunan 3D LOD 2 & Basemap Google Satellite yang aktif)
const layerVisibility = {
  basemap: true,
  orthoImg: false,
  orthoSeg: false,
  footprint: false,
  groundPc: false,
  buildingsPc: false,
  model3d: true
};

let isDroneOrbiting = false;
let droneAnimationId = null;

// 2. Gaya Peta Dasar Google Satellite + 3D Terrain DEM + Layer Vektor Berurutan
const GOOGLE_SATELLITE_3D_STYLE = {
  version: 8,
  sources: {
    gsat: {
      type: 'raster',
      tiles: ['https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}'],
      tileSize: 256,
      attribution: '© Google Satellite'
    },
    terrainDem: {
      type: 'raster-dem',
      tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
      encoding: 'terrarium',
      tileSize: 256,
      maxzoom: 15
    },
    orthoSegSource: {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    },
    footprintSource: {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    }
  },
  layers: [
    // Layer 1 (Paling Bawah): Basemap Google Satellite (Aktif Default)
    {
      id: 'gsat-layer',
      type: 'raster',
      source: 'gsat',
      layout: { visibility: 'visible' }
    },
    // Layer 3: Ortho Segmentations (4 Warna Kelas: Bangunan, Vegetasi, Jalan, Lain-lain)
    {
      id: 'ortho-seg-fill',
      type: 'fill',
      source: 'orthoSegSource',
      layout: { visibility: 'none' },
      paint: {
        'fill-color': ['coalesce', ['get', '_segColor'], '#94a3b8'],
        'fill-opacity': 0.55
      }
    },
    {
      id: 'ortho-seg-line',
      type: 'line',
      source: 'orthoSegSource',
      layout: { visibility: 'none' },
      paint: {
        'line-color': ['coalesce', ['get', '_segColor'], '#64748b'],
        'line-width': 0.8
      }
    },
    // Layer 4: Buildings Footprint (Nonaktif Default)
    {
      id: 'footprint-fill',
      type: 'fill',
      source: 'footprintSource',
      layout: { visibility: 'none' },
      paint: {
        'fill-color': '#f59e0b',
        'fill-opacity': 0.4
      }
    },
    {
      id: 'footprint-line',
      type: 'line',
      source: 'footprintSource',
      layout: { visibility: 'none' },
      paint: {
        'line-color': '#fbbf24',
        'line-width': 2.2
      }
    }
  ],
  terrain: {
    source: 'terrainDem',
    exaggeration: 1.0
  }
};

// 3. Inisialisasi Peta MapLibre
const map = new maplibregl.Map({
  container: 'map',
  style: GOOGLE_SATELLITE_3D_STYLE,
  center: IKN_DEFAULT_LONLAT,
  zoom: 16.5,
  pitch: 62,
  bearing: -25,
  maxPitch: 85,
  dragRotate: true,
  touchPitch: true,
  antialias: true
});

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

// 4. Setup Three.js Scene
const scene = new THREE.Scene();
const camera = new THREE.Camera();
let renderer = null;

scene.add(new THREE.AmbientLight(0xdbeafe, 0.45));

const sunLight = new THREE.DirectionalLight(0xfffbeb, 1.35);
sunLight.position.set(200, 260, 150);
scene.add(sunLight);

const rimLight = new THREE.DirectionalLight(0x64748b, 0.35);
rimLight.position.set(-180, 90, -160);
scene.add(rimLight);

const groundPcContainer = new THREE.Group();
const buildingsPcContainer = new THREE.Group();
const modelContainer = new THREE.Group();
scene.add(groundPcContainer);
scene.add(buildingsPcContainer);
scene.add(modelContainer);

let groundShadowMesh = null;
let lastViewProjMatrix = new THREE.Matrix4();

function updateCameraDependentLighting() {
  const bearingRad = (map.getBearing() * Math.PI) / 180;
  const pitchRad = (map.getPitch() * Math.PI) / 180;

  const lightAngle = bearingRad + (Math.PI / 4.5);
  const sunElevation = Math.max(120, 300 - pitchRad * 110);
  const radius = 260;

  const lx = Math.sin(lightAngle) * radius;
  const lz = Math.cos(lightAngle) * radius;

  sunLight.position.set(lx, sunElevation, lz);
  rimLight.position.set(-lx * 0.8, 100, -lz * 0.8);

  if (groundShadowMesh) {
    const shadowShift = 6 + (pitchRad * 8);
    groundShadowMesh.position.set(
      -Math.sin(lightAngle) * shadowShift,
      0.08,
      -Math.cos(lightAngle) * shadowShift
    );
  }
}

const custom3DStackLayer = {
  id: 'ikn-3d-stack-layer',
  type: 'custom',
  renderingMode: '3d',

  onAdd(mapInstance, gl) {
    renderer = new THREE.WebGLRenderer({
      canvas: mapInstance.getCanvas(),
      context: gl,
      antialias: true
    });
    renderer.autoClear = false;
  },

  render(gl, matrix) {
    if (!renderer) return;

    groundPcContainer.visible = layerVisibility.groundPc;
    buildingsPcContainer.visible = layerVisibility.buildingsPc;
    modelContainer.visible = layerVisibility.model3d;

    if (!groundPcContainer.visible && !buildingsPcContainer.visible && !modelContainer.visible) return;
    if (
      groundPcContainer.children.length === 0 &&
      buildingsPcContainer.children.length === 0 &&
      modelContainer.children.length === 0
    ) return;

    updateCameraDependentLighting();

    const liveElev = map.queryTerrainElevation(currentAnchorLonLat);
    if (liveElev !== null && !isNaN(liveElev)) {
      anchorTerrainElev = liveElev;
    }

    const mercatorCoord = maplibregl.MercatorCoordinate.fromLngLat(
      currentAnchorLonLat,
      anchorTerrainElev
    );
    const meterScale = mercatorCoord.meterInMercatorCoordinateUnits();

    const rotationX = new THREE.Matrix4().makeRotationAxis(
      new THREE.Vector3(1, 0, 0),
      Math.PI / 2
    );

    const m = new THREE.Matrix4().fromArray(matrix);
    const l = new THREE.Matrix4()
      .makeTranslation(mercatorCoord.x, mercatorCoord.y, mercatorCoord.z)
      .scale(new THREE.Vector3(meterScale, -meterScale, meterScale))
      .multiply(rotationX);

    camera.projectionMatrix = m.multiply(l);
    lastViewProjMatrix.copy(camera.projectionMatrix);

    renderer.resetState();
    renderer.render(scene, camera);
  }
};

function reprojectGeoJSONIfUTM(geojson) {
  if (!geojson || !geojson.features) return { geojson, bbox: null };

  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;

  const transformCoord = (coord) => {
    let lon = coord[0];
    let lat = coord[1];
    if (Math.abs(lon) > 180 || Math.abs(lat) > 90) {
      [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [lon, lat]);
    }
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    return [lon, lat];
  };

  const mapCoords = (coords, depth) => {
    if (depth === 0) return transformCoord(coords);
    return coords.map((c) => mapCoords(c, depth - 1));
  };

  geojson.features.forEach((f) => {
    if (!f.geometry) return;
    const type = f.geometry.type;
    if (type === 'Point') f.geometry.coordinates = mapCoords(f.geometry.coordinates, 0);
    else if (type === 'LineString' || type === 'MultiPoint') f.geometry.coordinates = mapCoords(f.geometry.coordinates, 1);
    else if (type === 'Polygon' || type === 'MultiLineString') f.geometry.coordinates = mapCoords(f.geometry.coordinates, 2);
    else if (type === 'MultiPolygon') f.geometry.coordinates = mapCoords(f.geometry.coordinates, 3);
  });

  const bbox = (minLon < Infinity) ? { minLon, minLat, maxLon, maxLat } : null;
  return { geojson, bbox };
}

// Otomatis deteksi kolom atribut kelas pada lsms_rf_class_simp.geojson dan beri 4 warna kelas:
// Bangunan (Merah/Oranye), Vegetasi (Hijau), Jalan (Abu-abu Gelap/Biru), Lain-lain (Kuning/Ungu)
function assignSegmentationClassColors(geojson) {
  if (!geojson || !Array.isArray(geojson.features) || geojson.features.length === 0) return geojson;

  // Kandidat nama kolom atribut kelas yang umum dihasilkan Orfeo ToolBox / QGIS Random Forest
  const priorityKeys = [
    'predicted', 'Predicted', 'PREDICTED',
    'class', 'Class', 'CLASS',
    'class_name', 'Class_Name', 'CLASS_NAME',
    'kelas', 'Kelas', 'KELAS',
    'label', 'Label', 'LABEL',
    'kategori', 'Kategori',
    'DN', 'dn', 'gridcode', 'GRIDCODE', 'code', 'Code', 'C_ID', 'id', 'ID'
  ];

  // Cari kolom yang memiliki 2 hingga 15 nilai kategori unik
  const sampleProps = geojson.features[0].properties || {};
  const allKeys = Object.keys(sampleProps);
  const candidateKeys = [...new Set([...priorityKeys.filter((k) => allKeys.includes(k)), ...allKeys])];

  let selectedKey = null;
  let uniqueValues = [];

  for (const key of candidateKeys) {
    // Lewati kolom statistik LSMS murni (meanB0, varB0, nbPixels, area, perimeter, dll.)
    if (/^(mean|var|std|min|max|sum|nbpixels|area|perimeter|shape|fid|ogc_fid)/i.test(key)) continue;

    const vals = new Set();
    for (let i = 0; i < geojson.features.length; i++) {
      const v = geojson.features[i].properties?.[key];
      if (v !== null && v !== undefined && v !== '') {
        vals.add(String(v).trim());
      }
      if (vals.size > 20) break;
    }

    if (vals.size >= 2 && vals.size <= 20) {
      selectedKey = key;
      uniqueValues = Array.from(vals).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      break;
    }
  }

  // Palet 4 warna utama untuk Bangunan, Vegetasi, Jalan, dan Lain-lain
  const palette4 = [
    '#ef4444', // Kelas 1 (Bangunan - Merah)
    '#22c55e', // Kelas 2 (Vegetasi - Hijau)
    '#3b82f6', // Kelas 3 (Jalan - Biru)
    '#eab308', // Kelas 4 (Lain-lain - Kuning)
    '#a855f7', // Cadangan 5 (Ungu)
    '#06b6d4'  // Cadangan 6 (Cyan)
  ];

  const valueToColor = new Map();
  uniqueValues.forEach((val, idx) => {
    const low = val.toLowerCase();
    if (low.includes('bangunan') || low.includes('building') || low.includes('atap') || low.includes('roof')) {
      valueToColor.set(val, '#ef4444'); // Merah: Bangunan
    } else if (low.includes('vegetasi') || low.includes('vegetation') || low.includes('pohon') || low.includes('tree') || low.includes('rumput') || low.includes('hijau')) {
      valueToColor.set(val, '#22c55e'); // Hijau: Vegetasi
    } else if (low.includes('jalan') || low.includes('road') || low.includes('aspal') || low.includes('street') || low.includes('pavement')) {
      valueToColor.set(val, '#3b82f6'); // Biru: Jalan
    } else if (low.includes('lain') || low.includes('other') || low.includes('tanah') || low.includes('bare') || low.includes('air') || low.includes('water')) {
      valueToColor.set(val, '#eab308'); // Kuning: Lain-lain
    } else {
      valueToColor.set(val, palette4[idx % palette4.length]);
    }
  });

  geojson.features.forEach((f) => {
    if (!f.properties) f.properties = {};
    if (selectedKey) {
      const rawVal = String(f.properties[selectedKey] ?? '').trim();
      f.properties._segColor = valueToColor.get(rawVal) || '#eab308';
    } else {
      f.properties._segColor = '#10b981';
    }
  });

  return geojson;
}

// Baca file GeoTIFF (.tif / .tiff), ambil bounding box UTM/WGS84-nya, dan render ke peta
async function attachOrthophotoImageLayer() {
  if (map.getSource('orthoImgSource')) return;

  let validTiffUrl = null;
  for (const candidateUrl of LAYER_FILES.orthophotoCandidates) {
    try {
      const checkRes = await fetch(candidateUrl, { method: 'HEAD' });
      if (checkRes.ok) {
        validTiffUrl = candidateUrl;
        break;
      }
    } catch (e) { /* lanjut ke kandidat berikutnya */ }
  }

  if (!validTiffUrl) {
    console.warn('File GeoTIFF (Ortho_IKN.tif / .tiff) tidak ditemukan di repository GitHub.');
    return;
  }

  try {
    const tiff = await GeoTIFF.fromUrl(validTiffUrl);
    const image = await tiff.getImage();
    const bbox = image.getBoundingBox();
    const width = image.getWidth();
    const height = image.getHeight();
    const rasters = await image.readRasters({ interleave: true });
    const samplesPerPixel = image.getSamplesPerPixel();

    let minLon = bbox[0], minLat = bbox[1], maxLon = bbox[2], maxLat = bbox[3];
    if (Math.abs(minLon) > 180 || Math.abs(minLat) > 90) {
      [minLon, minLat] = proj4("EPSG:32750", "EPSG:4326", [bbox[0], bbox[1]]);
      [maxLon, maxLat] = proj4("EPSG:32750", "EPSG:4326", [bbox[2], bbox[3]]);
    }

    const coords = [
      [minLon, maxLat],
      [maxLon, maxLat],
      [maxLon, minLat],
      [minLon, minLat]
    ];

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(width, height);
    const data = imgData.data;

    let is16Bit = false;
    for (let k = 0; k < Math.min(rasters.length, 3000); k++) {
      if (rasters[k] > 255) {
        is16Bit = true;
        break;
      }
    }
    const scaleFactor = is16Bit ? (255 / 65535) : 1;

    for (let i = 0, p = 0; i < width * height; i++, p += 4) {
      const idx = i * samplesPerPixel;
      const r = rasters[idx] * scaleFactor;
      const g = (samplesPerPixel >= 3 ? rasters[idx + 1] : rasters[idx]) * scaleFactor;
      const b = (samplesPerPixel >= 3 ? rasters[idx + 2] : rasters[idx]) * scaleFactor;
      const a = samplesPerPixel >= 4 ? rasters[idx + 3] * scaleFactor : 255;

      const isNoData = (r === 0 && g === 0 && b === 0);
      data[p]     = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = isNoData ? 0 : a;
    }

    ctx.putImageData(imgData, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');

    map.addSource('orthoImgSource', {
      type: 'image',
      url: dataUrl,
      coordinates: coords
    });

    const beforeId = map.getLayer('ortho-seg-fill') ? 'ortho-seg-fill' : undefined;
    map.addLayer({
      id: 'ortho-img-layer',
      type: 'raster',
      source: 'orthoImgSource',
      layout: {
        visibility: layerVisibility.orthoImg ? 'visible' : 'none'
      },
      paint: {
        'raster-opacity': 0.95
      }
    }, beforeId);

  } catch (err) {
    console.error('Gagal memproses GeoTIFF:', err);
  }
}

function computeHorizontalFootprintArea(geometry) {
  const pos = geometry.attributes.position;
  if (!pos) return 0;

  let totalUpwardArea = 0;
  const index = geometry.index;
  const triCount = index ? index.count / 3 : pos.count / 3;

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = pos.getX(i0), z0 = pos.getZ(i0);
    const x1 = pos.getX(i1), z1 = pos.getZ(i1);
    const x2 = pos.getX(i2), z2 = pos.getZ(i2);

    const ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
    if (ny > 0.001) {
      totalUpwardArea += 0.5 * ny;
    }
  }
  return totalUpwardArea;
}

// 5. Bangun Model 3D (Layer 7)
function buildModelOnMap(sourceObj) {
  while (modelContainer.children.length > 0) {
    modelContainer.remove(modelContainer.children[0]);
  }
  selectedMesh = null;
  groundShadowMesh = null;

  const object = sourceObj.clone(true);
  const initialBox = new THREE.Box3().setFromObject(object);
  const initialCenter = initialBox.getCenter(new THREE.Vector3());
  initialObjCenterUTM = initialCenter.clone();

  if (initialCenter.x > 100000 && Math.abs(initialCenter.y) > 1000000) {
    const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [initialCenter.x, initialCenter.y]);
    currentAnchorLonLat = [lon, lat];
  } else {
    currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
  }

  const baseTerrainElev = map.queryTerrainElevation(currentAnchorLonLat);
  anchorTerrainElev = (baseTerrainElev !== null && !isNaN(baseTerrainElev)) ? baseTerrainElev : 0;

  const meterPerDegLon = 111320 * Math.cos(currentAnchorLonLat[1] * Math.PI / 180);
  const meterPerDegLat = 110540;
  const opacityVal = parseInt(document.getElementById('opacity-slider').value, 10) / 100;
  let meshIndex = 1;

  object.traverse((child) => {
    if (child.isMesh) {
      child.geometry = child.geometry.clone();
      child.frustumCulled = false;

      child.geometry.translate(-initialCenter.x, -initialCenter.y, -initialCenter.z);
      child.geometry.rotateX(-Math.PI / 2);
      child.geometry.computeBoundingBox();

      const posAttr = child.geometry.attributes.position;
      const mBox = child.geometry.boundingBox;
      const globalMinY = mBox.min.y;
      const isSingleMergedMesh = (object.children.length === 1);

      const cellRoofHeight = new Map();
      const cellFootprintArea = new Map();

      if (isSingleMergedMesh && posAttr) {
        const elevCache = new Map();
        const getLocalDeltaY = (x, z) => {
          const key = `${x},${z}`;
          if (!elevCache.has(key)) {
            const lon = currentAnchorLonLat[0] + (x / meterPerDegLon);
            const lat = currentAnchorLonLat[1] - (z / meterPerDegLat);
            const elev = map.queryTerrainElevation([lon, lat]);
            const delta = (elev !== null && !isNaN(elev)) ? (elev - anchorTerrainElev) : 0;
            elevCache.set(key, delta);
          }
          return elevCache.get(key);
        };

        const cellMinY = new Map();
        const cellMaxY = new Map();

        for (let i = 0; i < posAttr.count; i++) {
          const x = posAttr.getX(i);
          const y = posAttr.getY(i);
          const z = posAttr.getZ(i);
          const cx = Math.round(x / 15) * 15;
          const cz = Math.round(z / 15) * 15;
          const cKey = `${cx},${cz}`;

          if (!cellMinY.has(cKey) || y < cellMinY.get(cKey)) cellMinY.set(cKey, y);
          if (!cellMaxY.has(cKey) || y > cellMaxY.get(cKey)) cellMaxY.set(cKey, y);
        }

        cellMinY.forEach((minVal, cKey) => {
          const maxVal = cellMaxY.get(cKey) ?? minVal;
          cellRoofHeight.set(cKey, Math.max(0, maxVal - minVal));
        });

        const index = child.geometry.index;
        const triCount = index ? index.count / 3 : posAttr.count / 3;
        for (let t = 0; t < triCount; t++) {
          const i0 = index ? index.getX(t * 3) : t * 3;
          const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

          const x0 = posAttr.getX(i0), z0 = posAttr.getZ(i0);
          const x1 = posAttr.getX(i1), z1 = posAttr.getZ(i1);
          const x2 = posAttr.getX(i2), z2 = posAttr.getZ(i2);

          const ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
          if (ny > 0.001) {
            const avgX = (x0 + x1 + x2) / 3;
            const avgZ = (z0 + z1 + z2) / 3;
            const cx = Math.round(avgX / 15) * 15;
            const cz = Math.round(avgZ / 15) * 15;
            const cKey = `${cx},${cz}`;
            cellFootprintArea.set(cKey, (cellFootprintArea.get(cKey) || 0) + 0.5 * ny);
          }
        }

        for (let i = 0; i < posAttr.count; i++) {
          const x = posAttr.getX(i);
          const y = posAttr.getY(i);
          const z = posAttr.getZ(i);
          const cx = Math.round(x / 15) * 15;
          const cz = Math.round(z / 15) * 15;
          const localBaseY = cellMinY.get(`${cx},${cz}`) ?? globalMinY;
          const terrainDelta = getLocalDeltaY(cx, cz);

          posAttr.setY(i, (y - localBaseY) + terrainDelta - 0.3);
        }
        posAttr.needsUpdate = true;
      } else {
        const mCenter = new THREE.Vector3();
        mBox.getCenter(mCenter);
        const childLon = currentAnchorLonLat[0] + (mCenter.x / meterPerDegLon);
        const childLat = currentAnchorLonLat[1] - (mCenter.z / meterPerDegLat);
        const childElev = map.queryTerrainElevation([childLon, childLat]);
        const deltaY = (childElev !== null && !isNaN(childElev)) ? (childElev - anchorTerrainElev) : 0;

        child.geometry.translate(0, -globalMinY + deltaY - 0.3, 0);
      }

      child.geometry.computeBoundingBox();
      child.geometry.computeVertexNormals();

      const finalMeshBox = child.geometry.boundingBox;
      const mSize = new THREE.Vector3();
      finalMeshBox.getSize(mSize);

      const computedArea = computeHorizontalFootprintArea(child.geometry);
      const fallbackArea = mSize.x * mSize.z;

      child.userData.buildingId = child.name || `Bangunan_LOD2_${meshIndex++}`;
      child.userData.totalHeight = mSize.y;
      child.userData.totalArea = computedArea > 1 ? computedArea : fallbackArea;
      child.userData.cellRoofHeight = cellRoofHeight;
      child.userData.cellFootprintArea = cellFootprintArea;
      child.userData.isMerged = isSingleMergedMesh;

      child.material = new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        roughness: 0.55,
        metalness: 0.1,
        transparent: true,
        opacity: opacityVal,
        side: THREE.DoubleSide
      });
      child.userData.originalColor = child.material.color.getHex();
    }
  });

  modelContainer.add(object);

  const shadowGeo = new THREE.BufferGeometry();
  const shadowVertices = [];
  object.traverse((child) => {
    if (child.isMesh && child.geometry.attributes.position) {
      const pos = child.geometry.attributes.position;
      const index = child.geometry.index;
      const triCount = index ? index.count / 3 : pos.count / 3;
      for (let t = 0; t < triCount; t++) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

        const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
        const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
        const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);

        const ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
        if (ny > 0.001) {
          const h0 = Math.max(0, y0);
          shadowVertices.push(
            x0, y0 - h0 + 0.15, z0,
            x1, y1 - h0 + 0.15, z1,
            x2, y2 - h0 + 0.15, z2
          );
        }
      }
    }
  });

  if (shadowVertices.length > 0) {
    shadowGeo.setAttribute('position', new THREE.Float32BufferAttribute(shadowVertices, 3));
    const shadowMat = new THREE.MeshBasicMaterial({
      color: 0x020617,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      side: THREE.DoubleSide
    });
    groundShadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    groundShadowMesh.frustumCulled = false;
    groundShadowMesh.userData.isShadow = true;
    modelContainer.add(groundShadowMesh);
  }

  const finalBox = new THREE.Box3().setFromObject(modelContainer);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = Math.max(size.x / 2, 20) / 111320;
  const dLat = Math.max(size.z / 2, 20) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  attachOrthophotoImageLayer();
  loadAdditionalLayers();
  map.triggerRepaint();
}

// 6. Muat Data Layer Tambahan di Latar Belakang
async function loadAdditionalLayers() {
  // A. Ortho Segmentations (Deteksi otomatis 4 kelas warna)
  try {
    const resSeg = await fetch(LAYER_FILES.orthoSegmentations);
    if (resSeg.ok) {
      const { geojson } = reprojectGeoJSONIfUTM(await resSeg.json());
      const coloredGeoJSON = assignSegmentationClassColors(geojson);
      if (map.getSource('orthoSegSource')) {
        map.getSource('orthoSegSource').setData(coloredGeoJSON);
      }
    }
  } catch (e) { console.warn('Ortho Segmentations:', e); }

  // B. Buildings Footprint
  try {
    const resFp = await fetch(LAYER_FILES.buildingsFootprint);
    if (resFp.ok) {
      const { geojson } = reprojectGeoJSONIfUTM(await resFp.json());
      if (map.getSource('footprintSource')) {
        map.getSource('footprintSource').setData(geojson);
      }
    }
  } catch (e) { console.warn('Buildings Footprint:', e); }

  // C. Ground Pointcloud & Buildings Pointcloud
  if (initialObjCenterUTM) {
    try {
      const resGroundLAS = await fetch(LAYER_FILES.groundPointcloud);
      if (resGroundLAS.ok) {
        const groundBuf = await resGroundLAS.arrayBuffer();
        buildPointCloudFromLAS(groundBuf, groundPcContainer, {
          defaultColorHex: 0xa16207,
          pointSize: 0.45,
          isGroundLayer: true
        });
      }
    } catch (e) { console.warn('Ground Pointcloud:', e); }

    try {
      const resBldLAS = await fetch(LAYER_FILES.buildingsPointcloud);
      if (resBldLAS.ok) {
        const bldBuf = await resBldLAS.arrayBuffer();
        buildPointCloudFromLAS(bldBuf, buildingsPcContainer, {
          defaultColorHex: 0xf43f5e,
          pointSize: 0.5,
          isGroundLayer: false
        });
      }
    } catch (e) { console.warn('Buildings Pointcloud:', e); }
  }

  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) • Klik bangunan untuk tinggi, luas & detail`;
}

function getNearestGroundUtmZ(utmX, utmY, fallbackZ) {
  if (groundSamplePoints.length === 0) return fallbackZ;

  let bestDistSq = Infinity;
  let bestZ = fallbackZ;

  for (let i = 0; i < groundSamplePoints.length; i++) {
    const pt = groundSamplePoints[i];
    const dx = pt.x - utmX;
    const dy = pt.y - utmY;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestZ = pt.z;
      if (dSq < 4.0) break;
    }
  }
  return bestZ;
}

function buildPointCloudFromLAS(buffer, targetContainer, options) {
  while (targetContainer.children.length > 0) {
    targetContainer.remove(targetContainer.children[0]);
  }

  const view = new DataView(buffer);
  if (buffer.byteLength < 227) return null;

  const sig = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (sig !== 'LASF') return null;

  const versionMajor = view.getUint8(24);
  const versionMinor = view.getUint8(25);
  const offsetToPointData = view.getUint32(96, true);
  const pointDataFormat = view.getUint8(104);
  const pointRecordLength = view.getUint16(105, true);

  let numberOfPoints = view.getUint32(107, true);
  if (versionMajor === 1 && versionMinor >= 4 && numberOfPoints === 0 && buffer.byteLength >= 255) {
    numberOfPoints = Number(view.getBigUint64(247, true));
  }

  const xScale = view.getFloat64(131, true);
  const yScale = view.getFloat64(139, true);
  const zScale = view.getFloat64(147, true);
  const xOffset = view.getFloat64(155, true);
  const yOffset = view.getFloat64(163, true);
  const zOffset = view.getFloat64(171, true);

  const maxReadablePoints = Math.floor((buffer.byteLength - offsetToPointData) / pointRecordLength);
  const totalPts = Math.min(numberOfPoints, maxReadablePoints);
  if (totalPts <= 0) return null;

  const hasRGB = [2, 3, 5, 7, 8, 10].includes(pointDataFormat);
  let rgbByteOffset = -1;
  if (pointDataFormat === 2) rgbByteOffset = 20;
  else if (pointDataFormat === 3 || pointDataFormat === 5) rgbByteOffset = 28;
  else if (pointDataFormat === 7 || pointDataFormat === 8 || pointDataFormat === 10) rgbByteOffset = 30;

  const classByteOffset = (pointDataFormat >= 6) ? 16 : 15;

  const classPalette = {
    0: new THREE.Color(options.defaultColorHex),
    1: new THREE.Color(0xf43f5e),
    2: new THREE.Color(0xa16207),
    3: new THREE.Color(0x22c55e),
    4: new THREE.Color(0x16a34a),
    5: new THREE.Color(0x15803d),
    6: new THREE.Color(0x38bdf8),
    7: new THREE.Color(0x64748b),
    9: new THREE.Color(0x0284c7)
  };

  let minUtmX = Infinity, minUtmY = Infinity, maxUtmX = -Infinity, maxUtmY = -Infinity;
  let globalLasMinZ = Infinity;

  if (options.isGroundLayer) {
    groundSamplePoints = [];
  }

  const sampleStep = Math.max(1, Math.floor(totalPts / 4000));
  for (let i = 0; i < totalPts; i++) {
    const base = offsetToPointData + i * pointRecordLength;
    const utmX = view.getInt32(base, true) * xScale + xOffset;
    const utmY = view.getInt32(base + 4, true) * yScale + yOffset;
    const utmZ = view.getInt32(base + 8, true) * zScale + zOffset;

    if (utmX < minUtmX) minUtmX = utmX;
    if (utmX > maxUtmX) maxUtmX = utmX;
    if (utmY < minUtmY) minUtmY = utmY;
    if (utmY > maxUtmY) maxUtmY = utmY;
    if (utmZ < globalLasMinZ) globalLasMinZ = utmZ;

    if (options.isGroundLayer && (i % sampleStep === 0)) {
      groundSamplePoints.push({ x: utmX, y: utmY, z: utmZ });
    }
  }

  const meterPerDegLon = 111320 * Math.cos(currentAnchorLonLat[1] * Math.PI / 180);
  const meterPerDegLat = 110540;
  const terrainCache = new Map();

  const getExactTerrainDeltaY = (localX, localZ) => {
    const gx = Math.round(localX / 4) * 4;
    const gz = Math.round(localZ / 4) * 4;
    const key = `${gx},${gz}`;
    if (!terrainCache.has(key)) {
      const lon = currentAnchorLonLat[0] + (gx / meterPerDegLon);
      const lat = currentAnchorLonLat[1] - (gz / meterPerDegLat);
      const elev = map.queryTerrainElevation([lon, lat]);
      const delta = (elev !== null && !isNaN(elev)) ? (elev - anchorTerrainElev) : 0;
      terrainCache.set(key, delta);
    }
    return terrainCache.get(key);
  };

  const positions = new Float32Array(totalPts * 3);
  const colors = new Float32Array(totalPts * 3);

  for (let i = 0; i < totalPts; i++) {
    const base = offsetToPointData + i * pointRecordLength;
    const utmX = view.getInt32(base, true) * xScale + xOffset;
    const utmY = view.getInt32(base + 4, true) * yScale + yOffset;
    const utmZ = view.getInt32(base + 8, true) * zScale + zOffset;

    const localX = utmX - initialObjCenterUTM.x;
    const localZ = -(utmY - initialObjCenterUTM.y);
    const terrainDelta = getExactTerrainDeltaY(localX, localZ);

    let heightAboveGround = 0;
    if (options.isGroundLayer) {
      heightAboveGround = 0.08;
    } else {
      const groundUtmZ = getNearestGroundUtmZ(utmX, utmY, globalLasMinZ);
      heightAboveGround = Math.max(0.08, utmZ - groundUtmZ);
    }

    const localY = terrainDelta + heightAboveGround;

    const pIdx = i * 3;
    positions[pIdx]     = localX;
    positions[pIdx + 1] = localY;
    positions[pIdx + 2] = localZ;

    let colored = false;
    if (hasRGB && rgbByteOffset > 0 && (base + rgbByteOffset + 6) <= buffer.byteLength) {
      const r16 = view.getUint16(base + rgbByteOffset, true);
      const g16 = view.getUint16(base + rgbByteOffset + 2, true);
      const b16 = view.getUint16(base + rgbByteOffset + 4, true);

      if (r16 > 0 || g16 > 0 || b16 > 0) {
        const maxVal = (r16 > 255 || g16 > 255 || b16 > 255) ? 65535 : 255;
        colors[pIdx]     = r16 / maxVal;
        colors[pIdx + 1] = g16 / maxVal;
        colors[pIdx + 2] = b16 / maxVal;
        colored = true;
      }
    }

    if (!colored) {
      const clsRaw = view.getUint8(base + classByteOffset);
      const clsCode = (pointDataFormat >= 6) ? clsRaw : (clsRaw & 0x1F);
      const col = classPalette[clsCode] || new THREE.Color(options.defaultColorHex);
      colors[pIdx]     = col.r;
      colors[pIdx + 1] = col.g;
      colors[pIdx + 2] = col.b;
    }
  }

  const pcGeo = new THREE.BufferGeometry();
  pcGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  pcGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const pcMat = new THREE.PointsMaterial({
    size: options.pointSize,
    vertexColors: true,
    sizeAttenuation: true
  });

  const pointsMesh = new THREE.Points(pcGeo, pcMat);
  pointsMesh.frustumCulled = false;
  targetContainer.add(pointsMesh);
  map.triggerRepaint();

  if (minUtmX < Infinity) {
    const [minLon, minLat] = proj4("EPSG:32750", "EPSG:4326", [minUtmX, minUtmY]);
    const [maxLon, maxLat] = proj4("EPSG:32750", "EPSG:4326", [maxUtmX, maxUtmY]);
    return { minLon, minLat, maxLon, maxLat };
  }
  return null;
}

function zoomToModel() {
  stopDroneOrbit();
  if (!currentBounds) return;
  map.fitBounds(currentBounds, {
    padding: 110,
    pitch: 62,
    bearing: -25,
    duration: 1200
  });
}

function startDroneOrbit() {
  stopDroneOrbit();
  isDroneOrbiting = true;

  map.easeTo({
    center: currentAnchorLonLat,
    zoom: 17.8,
    pitch: 68,
    duration: 900
  });

  function animateOrbit() {
    if (!isDroneOrbiting) return;
    const nextBearing = (map.getBearing() + 0.28) % 360;
    map.setBearing(nextBearing);
    droneAnimationId = requestAnimationFrame(animateOrbit);
  }

  setTimeout(() => {
    if (isDroneOrbiting) {
      droneAnimationId = requestAnimationFrame(animateOrbit);
    }
  }, 920);
}

function stopDroneOrbit() {
  isDroneOrbiting = false;
  if (droneAnimationId) {
    cancelAnimationFrame(droneAnimationId);
    droneAnimationId = null;
  }
}

map.on('mousedown', stopDroneOrbit);
map.on('touchstart', stopDroneOrbit);
map.on('wheel', stopDroneOrbit);

// 8. Query Klik Bangunan di Layar 3D
map.on('click', (e) => {
  if (!layerVisibility.model3d || modelContainer.children.length === 0) return;

  const rect = map.getCanvas().getBoundingClientRect();
  const ndcX = (e.point.x / rect.width) * 2 - 1;
  const ndcY = -(e.point.y / rect.height) * 2 + 1;

  const invMatrix = new THREE.Matrix4().copy(lastViewProjMatrix).invert();
  const nearPoint = new THREE.Vector3(ndcX, ndcY, -1).applyMatrix4(invMatrix);
  const farPoint = new THREE.Vector3(ndcX, ndcY, 1).applyMatrix4(invMatrix);
  const direction = farPoint.sub(nearPoint).normalize();

  const raycaster = new THREE.Raycaster(nearPoint, direction);
  const intersects = raycaster.intersectObjects(modelContainer.children, true);

  if (selectedMesh && selectedMesh.material) {
    selectedMesh.material.color.setHex(selectedMesh.userData.originalColor);
    selectedMesh = null;
  }

  const validHit = intersects.find((item) => item.object && !item.object.userData.isShadow);

  if (validHit) {
    const hit = validHit.object;
    const hitPoint = validHit.point;

    if (hit.isMesh) {
      selectedMesh = hit;
      hit.material.color.setHex(0x38bdf8);

      let buildingHeight = hit.userData.totalHeight;
      let buildingArea = hit.userData.totalArea;

      if (hit.userData.isMerged && hit.userData.cellRoofHeight) {
        const cx = Math.round(hitPoint.x / 15) * 15;
        const cz = Math.round(hitPoint.z / 15) * 15;
        const cKey = `${cx},${cz}`;

        const localHeight = hit.userData.cellRoofHeight.get(cKey);
        if (localHeight && localHeight > 0.5) {
          buildingHeight = localHeight;
        }

        const localArea = hit.userData.cellFootprintArea.get(cKey);
        if (localArea && localArea > 1) {
          buildingArea = localArea;
        }
      }

      document.getElementById('query-content').innerHTML = `
        <b>Nama / ID:</b> ${hit.userData.buildingId}<br>
        <b>Tinggi Bangunan:</b> <span class="height-highlight">${buildingHeight.toFixed(2)} m</span><br>
        <b>Luas Bangunan:</b> <span class="height-highlight">${buildingArea.toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} m²</span><br>
        <b>Koordinat:</b> ${e.lngLat.lat.toFixed(6)}, ${e.lngLat.lng.toFixed(6)}
      `;
      document.getElementById('query-box').classList.remove('hidden');
    }
  } else {
    document.getElementById('query-box').classList.add('hidden');
  }

  map.triggerRepaint();
});

// 9. Muat Otomatis File Utama "hasil_roofer_fixed 2.obj"
function loadDefaultIKNFile() {
  document.getElementById('status-bar').innerText = 'Memuat model 3D & kontur tanah IKN...';
  const loader = new THREE.OBJLoader();
  loader.load(
    LAYER_FILES.model3D,
    (obj) => {
      rawObjCache = obj;
      const box = new THREE.Box3().setFromObject(obj);
      const center = box.getCenter(new THREE.Vector3());
      if (center.x > 100000 && Math.abs(center.y) > 1000000) {
        const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [center.x, center.y]);
        map.jumpTo({ center: [lon, lat], zoom: 17.5, pitch: 65 });
      }

      map.once('idle', () => {
        buildModelOnMap(rawObjCache);
      });
    },
    undefined,
    () => {
      document.getElementById('status-bar').innerText = 'Gagal memuat file OBJ dari server.';
    }
  );
}

// 10. Event Listeners & Menu Dropdown Layer
const layerMenuBtn = document.getElementById('layer-menu-btn');
const layerPopover = document.getElementById('layer-popover');
const layerMenuArrow = document.getElementById('layer-menu-arrow');

layerMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = layerPopover.classList.toggle('hidden');
  layerMenuBtn.classList.toggle('open', !isHidden);
  layerMenuArrow.innerText = isHidden ? '▾' : '▴';
});

layerPopover.addEventListener('click', (e) => {
  e.stopPropagation();
});

document.addEventListener('click', () => {
  if (!layerPopover.classList.contains('hidden')) {
    layerPopover.classList.add('hidden');
    layerMenuBtn.classList.remove('open');
    layerMenuArrow.innerText = '▾';
  }
});

const themeToggleBtn = document.getElementById('theme-toggle');
if (localStorage.getItem('ikn-viewer-theme') === 'light') {
  document.body.classList.add('light-mode');
  themeToggleBtn.innerText = '🌙 Dark Mode';
}

themeToggleBtn.addEventListener('click', () => {
  const isLight = document.body.classList.toggle('light-mode');
  themeToggleBtn.innerText = isLight ? '🌙 Dark Mode' : '☀️ Light Mode';
  localStorage.setItem('ikn-viewer-theme', isLight ? 'light' : 'dark');
});

map.on('load', () => {
  if (!map.getLayer('ikn-3d-stack-layer')) {
    map.addLayer(custom3DStackLayer);
  }
  if (!rawObjCache) {
    loadDefaultIKNFile();
  }
});

// Toggle Basemap Google Satellite
document.getElementById('toggle-basemap').addEventListener('change', (e) => {
  layerVisibility.basemap = e.target.checked;
  if (map.getLayer('gsat-layer')) {
    map.setLayoutProperty('gsat-layer', 'visibility', e.target.checked ? 'visible' : 'none');
  }
});

// Toggle Orthophoto
document.getElementById('toggle-ortho-img').addEventListener('change', (e) => {
  layerVisibility.orthoImg = e.target.checked;
  if (map.getLayer('ortho-img-layer')) {
    map.setLayoutProperty('ortho-img-layer', 'visibility', e.target.checked ? 'visible' : 'none');
  }
});

// Toggle Ortho Segmentations
document.getElementById('toggle-ortho-seg').addEventListener('change', (e) => {
  layerVisibility.orthoSeg = e.target.checked;
  const vis = e.target.checked ? 'visible' : 'none';
  if (map.getLayer('ortho-seg-fill')) map.setLayoutProperty('ortho-seg-fill', 'visibility', vis);
  if (map.getLayer('ortho-seg-line')) map.setLayoutProperty('ortho-seg-line', 'visibility', vis);
});

// Toggle Buildings Footprint
document.getElementById('toggle-footprint').addEventListener('change', (e) => {
  layerVisibility.footprint = e.target.checked;
  const vis = e.target.checked ? 'visible' : 'none';
  if (map.getLayer('footprint-fill')) map.setLayoutProperty('footprint-fill', 'visibility', vis);
  if (map.getLayer('footprint-line')) map.setLayoutProperty('footprint-line', 'visibility', vis);
});

// Toggle Ground Pointcloud
document.getElementById('toggle-ground-pc').addEventListener('change', (e) => {
  layerVisibility.groundPc = e.target.checked;
  map.triggerRepaint();
});

// Toggle Buildings Pointcloud
document.getElementById('toggle-buildings-pc').addEventListener('change', (e) => {
  layerVisibility.buildingsPc = e.target.checked;
  map.triggerRepaint();
});

// Toggle Bangunan 3D LOD 2
document.getElementById('toggle-3d').addEventListener('change', (e) => {
  layerVisibility.model3d = e.target.checked;
  if (!e.target.checked) {
    document.getElementById('query-box').classList.add('hidden');
  }
  map.triggerRepaint();
});

function setActivePovBtn(activeId) {
  document.querySelectorAll('.btn-pov').forEach((b) => b.classList.remove('active'));
  document.getElementById(activeId).classList.add('active');
}

document.getElementById('pov-drone').addEventListener('click', () => {
  setActivePovBtn('pov-drone');
  startDroneOrbit();
});

document.getElementById('pov-street').addEventListener('click', () => {
  stopDroneOrbit();
  setActivePovBtn('pov-street');
  map.easeTo({
    center: currentAnchorLonLat,
    zoom: 19.2,
    pitch: 84,
    bearing: 30,
    duration: 1100
  });
});

document.getElementById('pov-3d-high').addEventListener('click', () => {
  stopDroneOrbit();
  setActivePovBtn('pov-3d-high');
  map.easeTo({
    pitch: 62,
    bearing: -25,
    zoom: 17,
    duration: 1000
  });
});

document.getElementById('pov-2d').addEventListener('click', () => {
  stopDroneOrbit();
  setActivePovBtn('pov-2d');
  map.easeTo({
    pitch: 0,
    bearing: 0,
    duration: 900
  });
});

document.getElementById('close-query').addEventListener('click', () => {
  document.getElementById('query-box').classList.add('hidden');
});

document.getElementById('btn-zoom').addEventListener('click', () => {
  setActivePovBtn('pov-3d-high');
  zoomToModel();
});

document.getElementById('opacity-slider').addEventListener('input', (e) => {
  const op = parseInt(e.target.value, 10) / 100;
  document.getElementById('val-opacity').innerText = e.target.value;
  modelContainer.traverse((c) => {
    if (c.isMesh && !c.userData.isShadow && c.material) {
      c.material.opacity = op;
    }
  });
  map.triggerRepaint();
});