// 1. Definisi Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let currentBounds = null;
let loadedObject = null;
let rawLoadedObject = null;
const edgeLinesGroup = new THREE.Group();

// 2. Gaya Peta Dasar Google Satellite, Hybrid, & OSM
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

// 3. Inisialisasi Peta MapLibre
const map = new maplibregl.Map({
  container: 'map',
  style: BASEMAPS.satellite,
  center: IKN_DEFAULT_LONLAT,
  zoom: 15,
  pitch: 55,
  bearing: -20,
  antialias: true
});

map.addControl(new maplibregl.NavigationControl(), 'bottom-right');

// 4. Setup Three.js Scene & Custom Layer
const scene = new THREE.Scene();
const camera = new THREE.Camera();
let renderer;

scene.add(new THREE.AmbientLight(0xffffff, 0.8));
const dirLight = new THREE.DirectionalLight(0xfff5e4, 1.2);
dirLight.position.set(150, -120, 300);
scene.add(dirLight);

const modelContainer = new THREE.Group();
scene.add(modelContainer);
scene.add(edgeLinesGroup);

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
    if (!loadedObject) return;

    const elevOffset = parseFloat(document.getElementById('elev-slider').value) || 0;
    const mercatorCoord = maplibregl.MercatorCoordinate.fromLngLat(
      currentAnchorLonLat,
      elevOffset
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
    renderer.resetState();
    renderer.render(scene, camera);
    map.triggerRepaint();
  }
};

// 5. Fungsi Pemrosesan Geometri & Konversi UTM 50S ke Lat/Lon
function buildModelOnMap(sourceObj) {
  while (modelContainer.children.length > 0) modelContainer.remove(modelContainer.children[0]);
  while (edgeLinesGroup.children.length > 0) edgeLinesGroup.remove(edgeLinesGroup.children[0]);

  const object = sourceObj.clone(true);
  const coordMode = document.getElementById('coord-mode').value;
  const upAxis = document.getElementById('up-axis').value;
  const opacityVal = parseInt(document.getElementById('opacity-slider').value, 10) / 100;
  const showEdges = document.getElementById('toggle-edges').checked;

  const rawBox = new THREE.Box3().setFromObject(object);
  const center = rawBox.getCenter(new THREE.Vector3());

  // Deteksi koordinat UTM Zone 50S (Easting ~400.000-500.000, Northing ~9.800.000-9.950.000)
  if (coordMode === 'utm50s' && center.x > 100000 && Math.abs(center.y) > 1000000) {
    const easting = center.x;
    const northing = upAxis === 'z-up' ? center.y : -center.z;
    const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [easting, northing]);
    currentAnchorLonLat = [lon, lat];
  } else {
    currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
  }

  object.traverse((child) => {
    if (child.isMesh) {
      child.geometry = child.geometry.clone();
      child.frustumCulled = false;

      if (upAxis === 'z-up') {
        child.geometry.translate(-center.x, -center.y, -rawBox.min.z);
        child.geometry.rotateX(-Math.PI / 2);
      } else {
        child.geometry.translate(-center.x, -rawBox.min.y, -center.z);
      }

      child.geometry.computeVertexNormals();

      if (!child.material || Array.isArray(child.material)) {
        child.material = new THREE.MeshStandardMaterial({
          color: 0xf1f5f9,
          roughness: 0.5,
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

      const edgesGeo = new THREE.EdgesGeometry(child.geometry, 20);
      const edgesMat = new THREE.LineBasicMaterial({
        color: 0x0f172a,
        transparent: true,
        opacity: 0.7
      });
      const lineSeg = new THREE.LineSegments(edgesGeo, edgesMat);
      lineSeg.frustumCulled = false;
      lineSeg.visible = showEdges;
      edgeLinesGroup.add(lineSeg);
    }
  });

  modelContainer.add(object);
  loadedObject = object;

  const finalBox = new THREE.Box3().setFromObject(modelContainer);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = Math.max(size.x / 2, 20) / 111320;
  const dLat = Math.max(size.z / 2, 20) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) | Ukuran: ${size.x.toFixed(1)}m × ${size.z.toFixed(1)}m`;

  zoomToModel();
}

function zoomToModel() {
  if (!currentBounds) return;
  map.fitBounds(currentBounds, {
    padding: 100,
    pitch: 60,
    bearing: -25,
    duration: 1500
  });
}

// 6. Otomatis Memuat File "hasil_roofer_fixed 2.obj" dari Repository GitHub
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
    (err) => {
      console.error(err);
      document.getElementById('status-bar').innerText = 'Siap. Silakan tarik file .OBJ ke kotak upload.';
    }
  );
}

// 7. Upload Manual File .OBJ & .MTL
async function handleFiles(fileList) {
  const files = Array.from(fileList);
  const objFile = files.find((f) => f.name.toLowerCase().endsWith('.obj'));
  const mtlFile = files.find((f) => f.name.toLowerCase().endsWith('.mtl'));

  if (!objFile) {
    alert('Harap pilih file berekstensi .obj');
    return;
  }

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

// 8. Event Listeners
map.on('style.load', () => {
  if (!map.getLayer('ikn-lod2-layer')) {
    map.addLayer(custom3DLayer);
  }
  if (!rawLoadedObject) {
    loadDefaultIKNFile();
  }
});

const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');

dropZone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => handleFiles(e.target.files));

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  handleFiles(e.dataTransfer.files);
});

document.getElementById('coord-mode').addEventListener('change', () => {
  if (rawLoadedObject) buildModelOnMap(rawLoadedObject);
});
document.getElementById('up-axis').addEventListener('change', () => {
  if (rawLoadedObject) buildModelOnMap(rawLoadedObject);
});
document.getElementById('btn-zoom').addEventListener('click', zoomToModel);

document.getElementById('elev-slider').addEventListener('input', (e) => {
  document.getElementById('val-elev').innerText = e.target.value;
  map.triggerRepaint();
});

document.getElementById('opacity-slider').addEventListener('input', (e) => {
  const op = parseInt(e.target.value, 10) / 100;
  document.getElementById('val-opacity').innerText = e.target.value;
  modelContainer.traverse((c) => {
    if (c.isMesh && c.material) c.material.opacity = op;
  });
  map.triggerRepaint();
});

document.getElementById('toggle-edges').addEventListener('change', (e) => {
  edgeLinesGroup.visible = e.target.checked;
  map.triggerRepaint();
});

document.querySelectorAll('.basemap-switcher button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.basemap-switcher button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    map.setStyle(BASEMAPS[btn.dataset.style]);
  });
});