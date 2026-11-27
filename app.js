// 1. Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let anchorTerrainElev = 0;
let currentBounds = null;
let rawObjCache = null;
let isBuildingVisible = true;
let selectedMesh = null;

// 2. Gaya Peta Dasar Google Satellite + 3D Terrain DEM (Tanpa Opsi Ganti Basemap)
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

// 5. Bangun Model & Tempelkan Setiap Bagian ke Kontur Tanah Aslinya
function buildModelOnMap(sourceObj) {
  while (modelContainer.children.length > 0) {
    modelContainer.remove(modelContainer.children[0]);
  }
  selectedMesh = null;

  const object = sourceObj.clone(true);
  const initialBox = new THREE.Box3().setFromObject(object);
  const initialCenter = initialBox.getCenter(new THREE.Vector3());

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

      // Simpan peta tinggi puncak bangunan per sel grid 15x15m untuk info tinggi bangunan saat diklik
      const cellRoofHeight = new Map();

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

      child.userData.buildingId = child.name || `Bangunan_LOD2_${meshIndex++}`;
      child.userData.totalHeight = mSize.y;
      child.userData.footprint = `${mSize.x.toFixed(1)}m × ${mSize.z.toFixed(1)}m`;
      child.userData.cellRoofHeight = cellRoofHeight;
      child.userData.isMerged = isSingleMergedMesh;
      child.userData.terrainElev = anchorTerrainElev.toFixed(1);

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

  const finalBox = new THREE.Box3().setFromObject(modelContainer);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = Math.max(size.x / 2, 20) / 111320;
  const dLat = Math.max(size.z / 2, 20) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  document.getElementById('status-bar').innerText =
    `IKN (${currentAnchorLonLat[1].toFixed(5)}, ${currentAnchorLonLat[0].toFixed(5)}) • Klik bangunan untuk tinggi & detail`;

  map.triggerRepaint();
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

// 6. Query Klik Bangunan di Layar 3D (Menampilkan Tinggi Bangunan)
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
    const hitPoint = intersects[0].point;

    if (hit.isMesh) {
      selectedMesh = hit;
      hit.material.color.setHex(0x38bdf8);

      // Hitung tinggi bangunan di lokasi klik
      let buildingHeight = hit.userData.totalHeight;
      if (hit.userData.isMerged && hit.userData.cellRoofHeight) {
        const cx = Math.round(hitPoint.x / 15) * 15;
        const cz = Math.round(hitPoint.z / 15) * 15;
        const localHeight = hit.userData.cellRoofHeight.get(`${cx},${cz}`);
        if (localHeight && localHeight > 0.5) {
          buildingHeight = localHeight;
        }
      }

      const clickElev = map.queryTerrainElevation(e.lngLat);
      const elevStr = (clickElev !== null && !isNaN(clickElev))
        ? `${clickElev.toFixed(1)} mdpl`
        : `${hit.userData.terrainElev} mdpl`;

      document.getElementById('query-content').innerHTML = `
        <b>Nama / ID:</b> ${hit.userData.buildingId}<br>
        <b>Tinggi Bangunan:</b> <span class="height-highlight">${buildingHeight.toFixed(2)} meter</span><br>
        <b>Elevasi Tanah:</b> ${elevStr}<br>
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

// 8. Event Listeners
map.on('load', () => {
  if (!map.getLayer('ikn-lod2-layer')) {
    map.addLayer(custom3DLayer);
  }
  if (!rawObjCache) {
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

document.getElementById('pov-street').addEventListener('click', () => {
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
  setActivePovBtn('pov-3d-high');
  map.easeTo({
    pitch: 62,
    bearing: -25,
    zoom: 17,
    duration: 1000
  });
});

document.getElementById('pov-2d').addEventListener('click', () => {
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
    if (c.isMesh && c.material) c.material.opacity = op;
  });
  map.triggerRepaint();
});