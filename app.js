import * as THREE from 'three';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';

// 1. Definisi Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk area IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

// Koordinat default Kawasan Inti Pusat Pemerintahan (KIPP) IKN
const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let currentBounds = null;
let loadedObject = null;
let edgeLinesGroup = new THREE.Group();

// 2. Gaya Peta Dasar Google Satellite & Hybrid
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
  zoom: 16,
  pitch: 58,
  bearing: -20,
  antialias: true
});

map.addControl(new maplibregl.NavigationControl(), 'bottom-right');

// 4. Setup Three.js Custom Layer
const scene = new THREE.Scene();
const camera = new THREE.Camera();
let renderer;

// Pencahayaan Arsitektur
const ambientLight = new THREE.AmbientLight(0xffffff, 0.75);
scene.add(ambientLight);

const dirLight = new THREE.DirectionalLight(0xfff5e4, 1.3);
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

    const modelTransform = {
      translateX: mercatorCoord.x,
      translateY: mercatorCoord.y,
      translateZ: mercatorCoord.z,
      rotateX: Math.PI / 2,
      rotateY: 0,
      rotateZ: 0,
      scale: meterScale
    };

    const rotationX = new THREE.Matrix4().makeRotationAxis(
      new THREE.Vector3(1, 0, 0),
      modelTransform.rotateX
    );

    const m = new THREE.Matrix4().fromArray(matrix);
    const l = new THREE.Matrix4()
      .makeTranslation(
        modelTransform.translateX,
        modelTransform.translateY,
        modelTransform.translateZ
      )
      .scale(
        new THREE.Vector3(
          modelTransform.scale,
          -modelTransform.scale,
          modelTransform.scale
        )
      )
      .multiply(rotationX);

    camera.projectionMatrix = m.multiply(l);
    renderer.resetState();
    renderer.render(scene, camera);
    map.triggerRepaint();
  }
};

// 5. Fungsi Memproses Objek 3D & Konversi Koordinat UTM 50S
function processLoadedModel(object) {
  // Bersihkan model lama
  modelContainer.clear();
  edgeLinesGroup.clear();

  const coordMode = document.getElementById('coord-mode').value;
  const upAxis = document.getElementById('up-axis').value;
  const opacityVal = parseInt(document.getElementById('opacity-slider').value, 10) / 100;
  const showEdges = document.getElementById('toggle-edges').checked;

  // Hitung bounding box mentah
  const rawBox = new THREE.Box3().setFromObject(object);
  const center = rawBox.getCenter(new THREE.Vector3());

  // Jika mode UTM 50S dan koordinat berada di rentang UTM (X ~ 400.000-500.000, Y ~ 9.800.000-9.950.000)
  if (coordMode === 'utm50s' && center.x > 100000 && Math.abs(center.y) > 1000000) {
    const easting = center.x;
    // Di QGIS/GIS Z-Up, koordinat Y adalah Northing
    const northing = upAxis === 'z-up' ? center.y : -center.z;
    const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [easting, northing]);
    currentAnchorLonLat = [lon, lat];
  } else {
    currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
  }

  // Geser vertex agar titik tengah alas berada di (0,0,0) lokal (mencegah jitter WebGL)
  object.traverse((child) => {
    if (child.isMesh) {
      child.frustumCulled = false;
      child.geometry.computeBoundingBox();

      if (upAxis === 'z-up') {
        // Konversi Z-Up GIS ke Y-Up Three.js
        child.geometry.translate(-center.x, -center.y, -rawBox.min.z);
        child.geometry.rotateX(-Math.PI / 2);
      } else {
        child.geometry.translate(-center.x, -rawBox.min.y, -center.z);
      }

      // Material default jika tidak ada file .mtl
      if (!child.material || Array.isArray(child.material)) {
        child.material = new THREE.MeshStandardMaterial({
          color: 0xe2e8f0,
          roughness: 0.55,
          metalness: 0.1,
          transparent: true,
          opacity: opacityVal,
          side: THREE.DoubleSide
        });
      } else {
        child.material.transparent = true;
        child.material.opacity = opacityVal;
        child.material.side = THREE.DoubleSide;
      }

      // Tambahkan garis tepi atap khas LOD 2
      const edgesGeo = new THREE.EdgesGeometry(child.geometry, 20);
      const edgesMat = new THREE.LineBasicMaterial({
        color: 0x0f172a,
        transparent: true,
        opacity: 0.65
      });
      const lineSeg = new THREE.LineSegments(edgesGeo, edgesMat);
      lineSeg.frustumCulled = false;
      lineSeg.visible = showEdges;
      edgeLinesGroup.add(lineSeg);
    }
  });

  modelContainer.add(object);
  loadedObject = object;

  // Hitung bounding box geografis untuk Zoom to Object
  const finalBox = new THREE.Box3().setFromObject(modelContainer);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = (size.x / 2) / 111320;
  const dLat = (size.z / 2) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  document.getElementById('status-bar').innerText =
    `Terpasang di IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) | Dimensi: ${size.x.toFixed(1)}m × ${size.z.toFixed(1)}m × ${size.y.toFixed(1)}m`;

  zoomToModel();
}

function zoomToModel() {
  if (!currentBounds) return;
  map.fitBounds(currentBounds, {
    padding: 120,
    pitch: 60,
    bearing: -25,
    duration: 1400
  });
}

// 6. Simulasi Bangunan LOD 2 Bawaan di KIPP IKN saat awal dibuka
function createSampleIKNModel() {
  const loader = new OBJLoader();
  loader.load('./ikn.obj', (obj) => {
    processLoadedModel(obj);
  });
}

  // Bangunan utama dengan atap pelana (LOD 2)
  const baseGeo = new THREE.BoxGeometry(40, 18, 24);
  const baseMesh = new THREE.Mesh(baseGeo, mat);
  baseMesh.position.y = 9;
  group.add(baseMesh);

  const roofShape = new THREE.Shape();
  roofShape.moveTo(-12, 0);
  roofShape.lineTo(12, 0);
  roofShape.lineTo(0, 7);
  roofShape.closePath();

  const roofGeo = new THREE.ExtrudeGeometry(roofShape, { depth: 40, bevelEnabled: false });
  roofGeo.rotateY(Math.PI / 2);
  roofGeo.translate(-20, 18, 0);
  const roofMesh = new THREE.Mesh(roofGeo, new THREE.MeshStandardMaterial({ color: 0x94a3b8 }));
  group.add(roofMesh);

  // Set temporary Y-up untuk sample
  document.getElementById('up-axis').value = 'y-up';
  processLoadedModel(group);
  // Kembalikan default ke Z-up untuk file GIS user berikutnya
  document.getElementById('up-axis').value = 'z-up';
}

// 7. Handler Upload File .OBJ & .MTL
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
  const objLoader = new OBJLoader();

  if (mtlFile) {
    const mtlText = await mtlFile.text();
    const mtlLoader = new MTLLoader();
    const materials = mtlLoader.parse(mtlText, '');
    materials.preload();
    objLoader.setMaterials(materials);
  }

  const parsedObj = objLoader.parse(objText);
  processLoadedModel(parsedObj);
}

// 8. Event Listeners UI
map.on('style.load', () => {
  if (!map.getLayer('ikn-lod2-layer')) {
    map.addLayer(custom3DLayer);
  }
  if (!loadedObject) {
    createSampleIKNModel();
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