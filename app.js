// 1. Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let groundElevationMeters = 0;
let currentBounds = null;
let isModelReady = false;
let isBuildingVisible = true;
let selectedMesh = null;

// 2. Gaya Peta Dasar Google Satellite + 3D Terrain (DEM)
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
    }
  },
  layers: [
    { id: 'gsat-layer', type: 'raster', source: 'gsat' }
  ],
  terrain: {
    source: 'terrainDem',
    exaggeration: 1.0 // Skala elevasi tanah asli 1:1
  }
};

// 3. Inisialisasi Peta MapLibre dengan 3D Terrain & POV 3D Penuh
const map = new maplibregl.Map({
  container: 'map',
  style: GOOGLE_SATELLITE_3D_STYLE,
  center: IKN_DEFAULT_LONLAT,
  zoom: 16,
  pitch: 60,
  bearing: -25,
  maxPitch: 85,
  dragRotate: true,
  touchPitch: true,
  antialias: true
});

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

// 4. Setup Three.js Scene & Custom Layer
const scene = new THREE.Scene();
const camera = new THREE.Camera();
let renderer = null;

scene.add(new THREE.AmbientLight(0xffffff, 0.72));
const dirLight1 = new THREE.DirectionalLight(0xfffbeb, 1.15);
dirLight1.position.set(180, 260, 140);
scene.add(dirLight1);

const dirLight2 = new THREE.DirectionalLight(0x94a3b8, 0.55);
dirLight2.position.set(-160, 120, -140);
scene.add(dirLight2);

const modelContainer = new THREE.Group();
scene.add(modelContainer);

let lastViewProjMatrix = new THREE.Matrix4();

const custom3DLayer = {
  id: 'ikn-lod2-layer',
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
    if (!renderer || !isBuildingVisible || modelContainer.children.length === 0) return;

    // Baca elevasi permukaan tanah 3D (DEM) tepat di titik bangunan secara real-time
    const liveElev = map.queryTerrainElevation(currentAnchorLonLat);
    if (liveElev !== null && !isNaN(liveElev)) {
      groundElevationMeters = liveElev;
    }

    // Tempatkan model tepat di atas elevasi tanah 3D (groundElevationMeters)
    const mercatorCoord = maplibregl.MercatorCoordinate.fromLngLat(
      currentAnchorLonLat,
      groundElevationMeters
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

// 5. Bangun Model 3D & Tempelkan Setiap Bagian ke Elevasi Tanah 3D Asli
function buildModelOnMap(object) {
  while (modelContainer.children.length > 0) {
    modelContainer.remove(modelContainer.children[0]);
  }

  const initialBox = new THREE.Box3().setFromObject(object);
  const initialCenter = initialBox.getCenter(new THREE.Vector3());

  if (initialCenter.x > 100000 && Math.abs(initialCenter.y) > 1000000) {
    const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [initialCenter.x, initialCenter.y]);
    currentAnchorLonLat = [lon, lat];
  } else {
    currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
  }

  // Ambil elevasi tanah pusat lokasi sebagai acuan dasar
  const baseTerrainElev = map.queryTerrainElevation(currentAnchorLonLat) || 0;
  groundElevationMeters = baseTerrainElev;

  const opacityVal = parseInt(document.getElementById('opacity-slider').value, 10) / 100;
  let meshIndex = 1;

  object.traverse((child) => {
    if (child.isMesh) {
      child.frustumCulled = false;

      // Pindahkan ke pusat lokal dan rotasi Z-Up ke Y-Up
      child.geometry.translate(-initialCenter.x, -initialCenter.y, -initialCenter.z);
      child.geometry.rotateX(-Math.PI / 2);
      child.geometry.computeBoundingBox();

      const mBox = child.geometry.boundingBox;
      const mCenter = new THREE.Vector3();
      mBox.getCenter(mCenter);

      // Hitung koordinat Lon/Lat khusus titik tengah bangunan ini untuk baca kontur tanah lokalnya
      const meterPerDegLon = 111320 * Math.cos(currentAnchorLonLat[1] * Math.PI / 180);
      const meterPerDegLat = 110540;
      const childLon = currentAnchorLonLat[0] + (mCenter.x / meterPerDegLon);
      const childLat = currentAnchorLonLat[1] - (mCenter.z / meterPerDegLat);

      const childTerrainElev = map.queryTerrainElevation([childLon, childLat]);
      const localTerrainDelta = (childTerrainElev !== null && !isNaN(childTerrainElev))
        ? (childTerrainElev - baseTerrainElev)
        : 0;

      // Tempelkan alas bangunan persis mengikuti kontur tanah 3D setempat (-0.25m fondasi agar rapat)
      const meshMinY = mBox.min.y;
      child.geometry.translate(0, -meshMinY + localTerrainDelta - 0.25, 0);
      child.geometry.computeBoundingBox();
      child.geometry.computeVertexNormals();

      const finalMeshBox = child.geometry.boundingBox;
      const mSize = new THREE.Vector3();
      finalMeshBox.getSize(mSize);

      child.userData.buildingId = child.name || `Bangunan_LOD2_${meshIndex++}`;
      child.userData.dimensions = `${mSize.x.toFixed(1)}m × ${mSize.z.toFixed(1)}m (Tinggi: ${mSize.y.toFixed(1)}m)`;
      child.userData.terrainElev = (childTerrainElev || baseTerrainElev).toFixed(1);

      child.material = new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        roughness: 0.5,
        metalness: 0.12,
        transparent: true,
        opacity: opacityVal,
        side: THREE.DoubleSide
      });
      child.userData.originalColor = child.material.color.getHex();
    }
  });

  modelContainer.add(object);
  isModelReady = true;

  const finalBox = new THREE.Box3().setFromObject(modelContainer);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = Math.max(size.x / 2, 20) / 111320;
  const dLat = Math.max(size.z / 2, 20) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) • Elevasi Tanah: ${baseTerrainElev.toFixed(1)} mdpl`;

  map.triggerRepaint();
  zoomToModel();
}

function zoomToModel() {
  if (!currentBounds) return;
  map.fitBounds(currentBounds, {
    padding: 110,
    pitch: 62,
    bearing: -25,
    duration: 1200
  });
}

// 6. Query Klik Bangunan di Layar 3D
map.on('click', (e) => {
  if (!isBuildingVisible || modelContainer.children.length === 0) return;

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

  if (intersects.length > 0) {
    const hit = intersects[0].object;
    if (hit.isMesh) {
      selectedMesh = hit;
      hit.material.color.setHex(0x38bdf8);

      document.getElementById('query-content').innerHTML = `
        <b>Nama / ID:</b> ${hit.userData.buildingId}<br>
        <b>Dimensi:</b> ${hit.userData.dimensions}<br>
        <b>Elevasi Tanah:</b> ${hit.userData.terrainElev} mdpl<br>
        <b>Koordinat:</b> ${e.lngLat.lat.toFixed(6)}, ${e.lngLat.lng.toFixed(6)}
      `;
      document.getElementById('query-box').classList.remove('hidden');
    }
  } else {
    document.getElementById('query-box').classList.add('hidden');
  }

  map.triggerRepaint();
});

// 7. Muat Otomatis File "hasil_roofer_fixed 2.obj"
function loadDefaultIKNFile() {
  document.getElementById('status-bar').innerText = 'Memuat model 3D & kontur tanah IKN...';
  const loader = new THREE.OBJLoader();
  loader.load(
    './hasil_roofer_fixed%202.obj',
    (obj) => {
      // Tunggu sebentar agar tile elevasi DEM selesai terunduh sebelum menempelkan bangunan
      setTimeout(() => buildModelOnMap(obj), 800);
    },
    undefined,
    () => {
      document.getElementById('status-bar').innerText = 'Gagal memuat file OBJ dari server.';
    }
  );
}

// 8. Event Listeners
map.on('load', () => {
  if (!map.getLayer('ikn-lod2-layer')) {
    map.addLayer(custom3DLayer);
  }
  if (!isModelReady) {
    loadDefaultIKNFile();
  }
});

document.getElementById('toggle-building').addEventListener('change', (e) => {
  isBuildingVisible = e.target.checked;
  if (!isBuildingVisible) {
    document.getElementById('query-box').classList.add('hidden');
  }
  map.triggerRepaint();
});

function setActivePovBtn(activeId) {
  document.querySelectorAll('.btn-pov').forEach((b) => b.classList.remove('active'));
  document.getElementById(activeId).classList.add('active');
}

document.getElementById('pov-3d-high').addEventListener('click', () => {
  setActivePovBtn('pov-3d-high');
  map.easeTo({ pitch: 60, bearing: -25, duration: 900 });
});

document.getElementById('pov-3d-low').addEventListener('click', () => {
  setActivePovBtn('pov-3d-low');
  map.easeTo({ pitch: 78, bearing: 35, zoom: Math.max(map.getZoom(), 17), duration: 900 });
});

document.getElementById('pov-2d').addEventListener('click', () => {
  setActivePovBtn('pov-2d');
  map.easeTo({ pitch: 0, bearing: 0, duration: 900 });
});

document.getElementById('close-query').addEventListener('click', () => {
  document.getElementById('query-box').classList.add('hidden');
});

document.getElementById('btn-zoom').addEventListener('click', zoomToModel);

document.getElementById('opacity-slider').addEventListener('input', (e) => {
  const op = parseInt(e.target.value, 10) / 100;
  document.getElementById('val-opacity').innerText = e.target.value;
  modelContainer.traverse((c) => {
    if (c.isMesh && c.material) c.material.opacity = op;
  });
  map.triggerRepaint();
});