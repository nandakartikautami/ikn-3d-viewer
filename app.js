// 1. Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let currentBounds = null;
let rawLoadedObject = null;
let isBuildingVisible = true;
let selectedMesh = null;

// 2. Gaya Peta Dasar
const BASEMAPS = {
  satellite: {
    version: 8,
    sources: {
      gsat: {
        type: 'raster',
        tiles: ['https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}'],
        tileSize: 256,
        attribution: '© Google Satellite'
      }
    },
    layers: [{ id: 'gsat-layer', type: 'raster', source: 'gsat' }]
  },
  hybrid: {
    version: 8,
    sources: {
      ghyb: {
        type: 'raster',
        tiles: ['https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}'],
        tileSize: 256,
        attribution: '© Google Hybrid'
      }
    },
    layers: [{ id: 'ghyb-layer', type: 'raster', source: 'ghyb' }]
  },
  osm: {
    version: 8,
    sources: {
      osm: {
        type: 'raster',
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        attribution: '© OpenStreetMap'
      }
    },
    layers: [{ id: 'osm-layer', type: 'raster', source: 'osm' }]
  }
};

// 3. Inisialisasi Peta MapLibre dengan Kontrol POV 3D Penuh
const map = new maplibregl.Map({
  container: 'map',
  style: BASEMAPS.satellite,
  center: IKN_DEFAULT_LONLAT,
  zoom: 16,
  pitch: 60,        // Sudut miring 3D awal
  bearing: -25,     // Rotasi kamera 3D awal
  maxPitch: 85,     // Bisa dimiringkan hingga sudut pandang mendatar (POV 3D penuh)
  dragRotate: true, // Klik kanan + geser untuk memutar & memiringkan kamera 3D
  touchPitch: true,
  antialias: true
});

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

// 4. Setup Three.js Scene & Custom Layer
const scene = new THREE.Scene();
const camera = new THREE.Camera();
let renderer;

scene.add(new THREE.AmbientLight(0xffffff, 0.85));
const dirLight1 = new THREE.DirectionalLight(0xfff5e4, 1.1);
dirLight1.position.set(180, 250, 150);
scene.add(dirLight1);

const dirLight2 = new THREE.DirectionalLight(0xcbd5e1, 0.5);
dirLight2.position.set(-150, 100, -120);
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
    if (!isBuildingVisible || modelContainer.children.length === 0) return;

    // Elevasi dikunci tepat di 0 (menempel di permukaan peta)
    const mercatorCoord = maplibregl.MercatorCoordinate.fromLngLat(currentAnchorLonLat, 0);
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

// 5. Bangun Model 3D & Pastikan Menempel Sempurna di Tanah (Ground Clamp Z=0)
function buildModelOnMap(sourceObj) {
  while (modelContainer.children.length > 0) {
    modelContainer.remove(modelContainer.children[0]);
  }
  selectedMesh = null;
  document.getElementById('query-box').classList.add('hidden');

  const object = sourceObj.clone(true);
  const upAxis = document.getElementById('up-axis').value;
  const opacityVal = parseInt(document.getElementById('opacity-slider').value, 10) / 100;

  // Hitung bounding box awal untuk mengetahui posisi UTM asli
  const initialBox = new THREE.Box3().setFromObject(object);
  const initialCenter = initialBox.getCenter(new THREE.Vector3());

  if (initialCenter.x > 100000 && Math.abs(initialCenter.y) > 1000000) {
    const easting = initialCenter.x;
    const northing = upAxis === 'z-up' ? initialCenter.y : -initialCenter.z;
    const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [easting, northing]);
    currentAnchorLonLat = [lon, lat];
  } else {
    currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
  }

  // Langkah A: Pindahkan ke pusat lokal (0,0,0) dan rotasi sumbu dulu
  let meshIndex = 1;
  object.traverse((child) => {
    if (child.isMesh) {
      child.geometry = child.geometry.clone();
      child.frustumCulled = false;

      if (upAxis === 'z-up') {
        child.geometry.translate(-initialCenter.x, -initialCenter.y, -initialCenter.z);
        child.geometry.rotateX(-Math.PI / 2);
      } else {
        child.geometry.translate(-initialCenter.x, -initialCenter.y, -initialCenter.z);
      }

      child.geometry.computeVertexNormals();
      child.userData.buildingId = child.name || `Bangunan_LOD2_${meshIndex++}`;
    }
  });

  // Langkah B: Hitung ulang bounding box SETELAH rotasi agar titik terendah (min.y) akurat 100%
  const rotatedBox = new THREE.Box3().setFromObject(object);
  const groundOffsetY = -rotatedBox.min.y; // Jarak persis untuk menempelkan alas ke tanah (Y = 0)

  object.traverse((child) => {
    if (child.isMesh) {
      child.geometry.translate(0, groundOffsetY, 0);
      child.geometry.computeBoundingBox();

      const mBox = child.geometry.boundingBox;
      const mSize = new THREE.Vector3();
      mBox.getSize(mSize);
      child.userData.dimensions = `${mSize.x.toFixed(1)}m × ${mSize.z.toFixed(1)}m (Tinggi: ${mSize.y.toFixed(1)}m)`;

      if (!child.material || Array.isArray(child.material)) {
        child.material = new THREE.MeshStandardMaterial({
          color: 0xf1f5f9,
          roughness: 0.55,
          metalness: 0.1,
          transparent: true,
          opacity: opacityVal,
          side: THREE.DoubleSide
        });
      } else {
        child.material = child.material.clone();
        child.material.transparent = true;
        child.material.opacity = opacityVal;
        child.material.side = THREE.DoubleSide;
      }
      child.userData.originalColor = child.material.color.getHex();
    }
  });

  modelContainer.add(object);

  const finalBox = new THREE.Box3().setFromObject(modelContainer);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = Math.max(size.x / 2, 20) / 111320;
  const dLat = Math.max(size.z / 2, 20) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) • Klik bangunan untuk info`;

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

// 6. Query Klik Bangunan di Layar 3D (Raycasting)
map.on('click', (e) => {
  if (!isBuildingVisible || modelContainer.children.length === 0) return;

  const rect = map.getCanvas().getBoundingClientRect();
  const ndcX = ((e.point.x) / rect.width) * 2 - 1;
  const ndcY = -((e.point.y) / rect.height) * 2 + 1;

  const invMatrix = new THREE.Matrix4().copy(lastViewProjMatrix).invert();
  const nearPoint = new THREE.Vector3(ndcX, ndcY, -1).applyMatrix4(invMatrix);
  const farPoint = new THREE.Vector3(ndcX, ndcY, 1).applyMatrix4(invMatrix);
  const direction = farPoint.sub(nearPoint).normalize();

  const raycaster = new THREE.Raycaster(nearPoint, direction);
  const intersects = raycaster.intersectObjects(modelContainer.children, true);

  // Kembalikan warna mesh sebelumnya
  if (selectedMesh && selectedMesh.material) {
    selectedMesh.material.color.setHex(selectedMesh.userData.originalColor);
    selectedMesh = null;
  }

  if (intersects.length > 0) {
    const hit = intersects[0].object;
    if (hit.isMesh) {
      selectedMesh = hit;
      hit.material.color.setHex(0x38bdf8); // Sorot warna biru cerah saat diklik

      const queryBox = document.getElementById('query-box');
      const queryContent = document.getElementById('query-content');
      queryContent.innerHTML = `
        <b>Nama / ID:</b> ${hit.userData.buildingId}<br>
        <b>Dimensi:</b> ${hit.userData.dimensions}<br>
        <b>Koordinat:</b> ${e.lngLat.lat.toFixed(6)}, ${e.lngLat.lng.toFixed(6)}
      `;
      queryBox.classList.remove('hidden');
    }
  } else {
    document.getElementById('query-box').classList.add('hidden');
  }

  map.triggerRepaint();
});

// 7. Muat Otomatis File "hasil_roofer_fixed 2.obj"
function loadDefaultIKNFile() {
  document.getElementById('status-bar').innerText = 'Memuat hasil_roofer_fixed 2.obj...';
  const loader = new THREE.OBJLoader();
  loader.load(
    './hasil_roofer_fixed%202.obj',
    (obj) => {
      rawLoadedObject = obj;
      buildModelOnMap(rawLoadedObject);
    },
    undefined,
    () => {
      document.getElementById('status-bar').innerText = 'Siap. Tarik file .OBJ ke kotak upload.';
    }
  );
}

// 8. Upload File .OBJ & .MTL
async function handleFiles(fileList) {
  const files = Array.from(fileList);
  const objFile = files.find((f) => f.name.toLowerCase().endsWith('.obj'));
  const mtlFile = files.find((f) => f.name.toLowerCase().endsWith('.mtl'));

  if (!objFile) return;

  document.getElementById('status-bar').innerText = `Memuat ${objFile.name}...`;
  const objText = await objFile.text();
  const objLoader = new THREE.OBJLoader();

  if (mtlFile) {
    const mtlText = await mtlFile.text();
    const mtlLoader = new THREE.MTLLoader();
    const materials = mtlLoader.parse(mtlText, '');
    materials.preload();
    objLoader.setMaterials(materials);
  }

  rawLoadedObject = objLoader.parse(objText);
  buildModelOnMap(rawLoadedObject);
}

// 9. Event Listeners UI
map.on('style.load', () => {
  if (!map.getLayer('ikn-lod2-layer')) {
    map.addLayer(custom3DLayer);
  }
  if (!rawLoadedObject) {
    loadDefaultIKNFile();
  }
});

// Toggle Aktif / Nonaktifkan Bangunan
document.getElementById('toggle-building').addEventListener('change', (e) => {
  isBuildingVisible = e.target.checked;
  if (!isBuildingVisible) {
    document.getElementById('query-box').classList.add('hidden');
  }
  map.triggerRepaint();
});

// Preset Sudut Pandang POV 3D & 2D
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

document.getElementById('up-axis').addEventListener('change', () => {
  if (rawLoadedObject) buildModelOnMap(rawLoadedObject);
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

const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');
dropZone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => handleFiles(e.target.files));
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => { e.preventDefault(); dropZone.classList.remove('dragover'); handleFiles(e.dataTransfer.files); });

document.querySelectorAll('.basemap-switcher button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.basemap-switcher button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    map.setStyle(BASEMAPS[btn.dataset.style]);
  });
});