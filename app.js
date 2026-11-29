// 1. Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

// Nama File Layer di Repository GitHub
const LAYER_FILES = {
  model3D: './hasil_roofer_fixed%202.obj',
  orthophotoImage: './Ortho_IKN.jpeg',
  orthoSegmentations: './lsms_rf_class_simp.geojson',
  buildingsFootprint: './footprint_bangunan.geojson',
  buildingsPointcloud: './bangunan_all_subsample.las',
  groundPointcloud: './Ground_points_subsample.las'
};

// Opsional: Jika Anda punya koordinat persis pojok Ortho_IKN.jpeg [Lon, Lat], isi di sini.
// Jika dibiarkan null, kode akan otomatis menyesuaikan batas Ortho_IKN.jpeg ke area data GeoJSON/3D Anda.
const MANUAL_ORTHO_COORDS = null;
/* Contoh jika ingin manual:
const MANUAL_ORTHO_COORDS = [
  [116.7060, -0.9600], // Kiri-Atas [Lon, Lat]
  [116.7110, -0.9600], // Kanan-Atas [Lon, Lat]
  [116.7110, -0.9650], // Kanan-Bawah [Lon, Lat]
  [116.7060, -0.9650]  // Kiri-Bawah [Lon, Lat]
];
*/

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let anchorTerrainElev = 0;
let initialObjCenterUTM = null;
let sharedMinGroundZ = null;
let currentBounds = null;
let rawObjCache = null;
let selectedMesh = null;

// Status Visibilitas Setiap Layer (Bisa diaktifkan bersamaan)
const layerVisibility = {
  basemap: true,
  orthoImg: true,
  orthoSeg: true,
  footprint: true,
  groundPc: true,
  buildingsPc: true,
  model3d: true
};

// Variabel kontrol mode Drone Orbit
let isDroneOrbiting = false;
let droneAnimationId = null;

// 2. Gaya Peta Dasar Google Satellite + 3D Terrain DEM + Layer Raster/Vektor Berurutan
// Urutan dari bawah ke atas:
// 1. gsat-layer (Basemap Google Satellite)
// 2. ortho-img-layer (Orthophoto: Ortho_IKN.jpeg)
// 3. ortho-seg-fill & ortho-seg-line (Ortho Segmentations: lsms_rf_class_simp.geojson)
// 4. footprint-fill & footprint-line (Buildings Footprint: footprint_bangunan.geojson)
// 5-7. ikn-3d-stack-layer (Ground Pointcloud -> Buildings Pointcloud -> Bangunan 3D LOD 2)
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
    // Layer 1 (Paling Bawah): Basemap Google Satellite
    {
      id: 'gsat-layer',
      type: 'raster',
      source: 'gsat',
      layout: { visibility: 'visible' }
    },
    // Layer 3: Ortho Segmentations (lsms_rf_class_simp.geojson)
    {
      id: 'ortho-seg-fill',
      type: 'fill',
      source: 'orthoSegSource',
      layout: { visibility: 'visible' },
      paint: {
        'fill-color': [
          'match',
          ['to-string', ['coalesce', ['get', 'class'], ['get', 'Class'], ['get', 'DN'], ['get', 'gridcode'], '1']],
          '1', '#10b981',
          '2', '#3b82f6',
          '3', '#f59e0b',
          '4', '#ec4899',
          '5', '#8b5cf6',
          '#10b981'
        ],
        'fill-opacity': 0.42
      }
    },
    {
      id: 'ortho-seg-line',
      type: 'line',
      source: 'orthoSegSource',
      layout: { visibility: 'visible' },
      paint: {
        'line-color': '#059669',
        'line-width': 1.2
      }
    },
    // Layer 4: Buildings Footprint (footprint_bangunan.geojson)
    {
      id: 'footprint-fill',
      type: 'fill',
      source: 'footprintSource',
      layout: { visibility: 'visible' },
      paint: {
        'fill-color': '#f59e0b',
        'fill-opacity': 0.38
      }
    },
    {
      id: 'footprint-line',
      type: 'line',
      source: 'footprintSource',
      layout: { visibility: 'visible' },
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

// 4. Setup Three.js Scene untuk Layer 5 (Ground PC), Layer 6 (Buildings PC), & Layer 7 (Bangunan 3D)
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

// Grup berurutan dari bawah ke atas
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

// Konversi GeoJSON dari UTM 50S ke WGS84 & hitung bounding box-nya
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

// Pasang Layer 2: Orthophoto (Ortho_IKN.jpeg) tepat di atas gsat-layer dan di bawah ortho-seg-fill
function attachOrthophotoImageLayer(bbox) {
  const coords = MANUAL_ORTHO_COORDS || (bbox ? [
    [bbox.minLon, bbox.maxLat], // Kiri-Atas
    [bbox.maxLon, bbox.maxLat], // Kanan-Atas
    [bbox.maxLon, bbox.minLat], // Kanan-Bawah
    [bbox.minLon, bbox.minLat]  // Kiri-Bawah
  ] : null);

  if (!coords) return;

  if (map.getSource('orthoImgSource')) {
    map.getSource('orthoImgSource').setCoordinates(coords);
    return;
  }

  map.addSource('orthoImgSource', {
    type: 'image',
    url: LAYER_FILES.orthophotoImage,
    coordinates: coords
  });

  // Sisipkan persis di bawah 'ortho-seg-fill' agar urutannya: Basemap -> Orthophoto -> Ortho Segmentations
  const beforeId = map.getLayer('ortho-seg-fill') ? 'ortho-seg-fill' : undefined;
  map.addLayer({
    id: 'ortho-img-layer',
    type: 'raster',
    source: 'orthoImgSource',
    layout: {
      visibility: layerVisibility.orthoImg ? 'visible' : 'none'
    },
    paint: {
      'raster-opacity': 0.92
    }
  }, beforeId);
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

  // Proyeksi bayangan di permukaan tanah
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

  loadAdditionalLayers();
  map.triggerRepaint();
}

// 6. Muat Otomatis Semua Layer Tambahan Sesuai Nama File di GitHub
async function loadAdditionalLayers() {
  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) • Memuat Ortho, Footprint & Pointcloud...`;

  let combinedBbox = null;
  const mergeBbox = (b) => {
    if (!b) return;
    if (!combinedBbox) {
      combinedBbox = { ...b };
    } else {
      combinedBbox.minLon = Math.min(combinedBbox.minLon, b.minLon);
      combinedBbox.minLat = Math.min(combinedBbox.minLat, b.minLat);
      combinedBbox.maxLon = Math.max(combinedBbox.maxLon, b.maxLon);
      combinedBbox.maxLat = Math.max(combinedBbox.maxLat, b.maxLat);
    }
  };

  // A. Muat Ortho Segmentations (lsms_rf_class_simp.geojson)
  try {
    const resSeg = await fetch(LAYER_FILES.orthoSegmentations);
    if (resSeg.ok) {
      const { geojson, bbox } = reprojectGeoJSONIfUTM(await resSeg.json());
      mergeBbox(bbox);
      if (map.getSource('orthoSegSource')) {
        map.getSource('orthoSegSource').setData(geojson);
      }
    }
  } catch (e) { console.warn('Ortho Segmentations belum termuat:', e); }

  // B. Muat Buildings Footprint (footprint_bangunan.geojson)
  try {
    const resFp = await fetch(LAYER_FILES.buildingsFootprint);
    if (resFp.ok) {
      const { geojson, bbox } = reprojectGeoJSONIfUTM(await resFp.json());
      mergeBbox(bbox);
      if (map.getSource('footprintSource')) {
        map.getSource('footprintSource').setData(geojson);
      }
    }
  } catch (e) { console.warn('Buildings Footprint belum termuat:', e); }

  // C. Pasang Orthophoto (Ortho_IKN.jpeg) menggunakan extent gabungan GeoJSON atau currentBounds
  if (!combinedBbox && currentBounds) {
    combinedBbox = {
      minLon: currentBounds[0][0],
      minLat: currentBounds[0][1],
      maxLon: currentBounds[1][0],
      maxLat: currentBounds[1][1]
    };
  }
  attachOrthophotoImageLayer(combinedBbox);

  // D. Muat Ground Pointcloud (Ground_points_subsample.las) terlebih dahulu agar elevasi dasar tanah (sharedMinGroundZ) akurat
  if (initialObjCenterUTM) {
    try {
      const resGroundLAS = await fetch(LAYER_FILES.groundPointcloud);
      if (resGroundLAS.ok) {
        const groundBuf = await resGroundLAS.arrayBuffer();
        buildPointCloudFromLAS(groundBuf, groundPcContainer, {
          defaultColorHex: 0xa16207, // Cokelat tanah
          pointSize: 0.42,
          isGroundLayer: true
        });
      }
    } catch (e) { console.warn('Ground Pointcloud LAS belum termuat:', e); }

    // E. Muat Buildings Pointcloud (bangunan_all_subsample.las) di atas Ground Pointcloud
    try {
      const resBldLAS = await fetch(LAYER_FILES.buildingsPointcloud);
      if (resBldLAS.ok) {
        const bldBuf = await resBldLAS.arrayBuffer();
        buildPointCloudFromLAS(bldBuf, buildingsPcContainer, {
          defaultColorHex: 0xf43f5e, // Merah-oranye bangunan
          pointSize: 0.48,
          isGroundLayer: false
        });
      }
    } catch (e) { console.warn('Buildings Pointcloud LAS belum termuat:', e); }
  }

  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) • Klik bangunan untuk tinggi, luas & detail`;
}

// Binary Parser ASPRS LAS 1.2 / 1.3 / 1.4
function buildPointCloudFromLAS(buffer, targetContainer, options) {
  while (targetContainer.children.length > 0) {
    targetContainer.remove(targetContainer.children[0]);
  }

  const view = new DataView(buffer);
  if (buffer.byteLength < 227) return;

  const sig = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (sig !== 'LASF') return;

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
  if (totalPts <= 0) return;

  const hasRGB = [2, 3, 5, 7, 8, 10].includes(pointDataFormat);
  let rgbByteOffset = -1;
  if (pointDataFormat === 2) rgbByteOffset = 20;
  else if (pointDataFormat === 3 || pointDataFormat === 5) rgbByteOffset = 28;
  else if (pointDataFormat === 7 || pointDataFormat === 8 || pointDataFormat === 10) rgbByteOffset = 30;

  const classByteOffset = (pointDataFormat >= 6) ? 16 : 15;

  const classPalette = {
    0: new THREE.Color(options.defaultColorHex),
    1: new THREE.Color(0xf43f5e),
    2: new THREE.Color(0xa16207), // Ground
    3: new THREE.Color(0x22c55e),
    4: new THREE.Color(0x16a34a),
    5: new THREE.Color(0x15803d),
    6: new THREE.Color(0x38bdf8), // Building
    7: new THREE.Color(0x64748b),
    9: new THREE.Color(0x0284c7)
  };

  let minZ = Infinity;
  for (let i = 0; i < totalPts; i++) {
    const base = offsetToPointData + i * pointRecordLength;
    const rawZ = view.getInt32(base + 8, true);
    const z = rawZ * zScale + zOffset;
    if (z < minZ) minZ = z;
  }

  // Sinkronkan ketinggian dasar antara Ground Pointcloud & Buildings Pointcloud agar selaras vertikal
  if (options.isGroundLayer || sharedMinGroundZ === null) {
    sharedMinGroundZ = minZ;
  }
  const referenceMinZ = sharedMinGroundZ;

  const meterPerDegLon = 111320 * Math.cos(currentAnchorLonLat[1] * Math.PI / 180);
  const meterPerDegLat = 110540;
  const elevCache = new Map();

  const getLocalTerrainDeltaY = (lx, lz) => {
    const gx = Math.round(lx / 15) * 15;
    const gz = Math.round(lz / 15) * 15;
    const key = `${gx},${gz}`;
    if (!elevCache.has(key)) {
      const lon = currentAnchorLonLat[0] + (gx / meterPerDegLon);
      const lat = currentAnchorLonLat[1] - (gz / meterPerDegLat);
      const elev = map.queryTerrainElevation([lon, lat]);
      const delta = (elev !== null && !isNaN(elev)) ? (elev - anchorTerrainElev) : 0;
      elevCache.set(key, delta);
    }
    return elevCache.get(key);
  };

  const positions = new Float32Array(totalPts * 3);
  const colors = new Float32Array(totalPts * 3);

  for (let i = 0; i < totalPts; i++) {
    const base = offsetToPointData + i * pointRecordLength;
    const rawX = view.getInt32(base, true);
    const rawY = view.getInt32(base + 4, true);
    const rawZ = view.getInt32(base + 8, true);

    const utmX = rawX * xScale + xOffset;
    const utmY = rawY * yScale + yOffset;
    const utmZ = rawZ * zScale + zOffset;

    const localX = utmX - initialObjCenterUTM.x;
    const localZ = -(utmY - initialObjCenterUTM.y);
    const terrainDelta = getLocalTerrainDeltaY(localX, localZ);
    const localY = (utmZ - referenceMinZ) + terrainDelta - 0.1;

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

// 7. Kontrol Animasi Mode Drone Orbit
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

// 8. Query Klik Bangunan di Layar 3D (Tanpa Informasi Elevasi Tanah)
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

// 10. Event Listeners & Kontrol Toggle Semua Layer (Urutan Bawah ke Atas)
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

// Toggle 1: Basemap Google Satellite
document.getElementById('toggle-basemap').addEventListener('change', (e) => {
  layerVisibility.basemap = e.target.checked;
  if (map.getLayer('gsat-layer')) {
    map.setLayoutProperty('gsat-layer', 'visibility', e.target.checked ? 'visible' : 'none');
  }
});

// Toggle 2: Orthophoto (Ortho_IKN.jpeg)
document.getElementById('toggle-ortho-img').addEventListener('change', (e) => {
  layerVisibility.orthoImg = e.target.checked;
  if (map.getLayer('ortho-img-layer')) {
    map.setLayoutProperty('ortho-img-layer', 'visibility', e.target.checked ? 'visible' : 'none');
  }
});

// Toggle 3: Ortho Segmentations (lsms_rf_class_simp.geojson)
document.getElementById('toggle-ortho-seg').addEventListener('change', (e) => {
  layerVisibility.orthoSeg = e.target.checked;
  const vis = e.target.checked ? 'visible' : 'none';
  if (map.getLayer('ortho-seg-fill')) map.setLayoutProperty('ortho-seg-fill', 'visibility', vis);
  if (map.getLayer('ortho-seg-line')) map.setLayoutProperty('ortho-seg-line', 'visibility', vis);
});

// Toggle 4: Buildings Footprint (footprint_bangunan.geojson)
document.getElementById('toggle-footprint').addEventListener('change', (e) => {
  layerVisibility.footprint = e.target.checked;
  const vis = e.target.checked ? 'visible' : 'none';
  if (map.getLayer('footprint-fill')) map.setLayoutProperty('footprint-fill', 'visibility', vis);
  if (map.getLayer('footprint-line')) map.setLayoutProperty('footprint-line', 'visibility', vis);
});

// Toggle 5: Ground Pointcloud (Ground_points_subsample.las)
document.getElementById('toggle-ground-pc').addEventListener('change', (e) => {
  layerVisibility.groundPc = e.target.checked;
  map.triggerRepaint();
});

// Toggle 6: Buildings Pointcloud (bangunan_all_subsample.las)
document.getElementById('toggle-buildings-pc').addEventListener('change', (e) => {
  layerVisibility.buildingsPc = e.target.checked;
  map.triggerRepaint();
});

// Toggle 7: Bangunan 3D LOD 2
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