// 1. Proyeksi WGS 84 / UTM Zone 50S (EPSG:32750) untuk IKN
proj4.defs("EPSG:32750", "+proj=utm +zone=50 +south +datum=WGS84 +units=m +no_defs");

const IKN_DEFAULT_LONLAT = [116.7085, -0.9625];
let currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
let fixedGroundElevation = 45.0; // Nilai default positif (mdpl) kawasan KIPP IKN
let isElevationLocked = false;
let currentBounds = null;
let rawObjCache = null;
let isBuildingVisible = true;
let selectedMesh = null;

// Variabel kontrol mode Drone Orbit
let isDroneOrbiting = false;
let droneAnimationId = null;

// 2. Gaya Peta Dasar Google Satellite + 3D Terrain DEM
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

// 4. Setup Three.js Scene & Pencahayaan Dinamis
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

const modelContainer = new THREE.Group();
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

    updateCameraDependentLighting();

    // Kunci elevasi hanya sekali saat nilai DEM valid (> 1 mdpl) agar tidak pernah minus atau berubah-ubah
    if (!isElevationLocked) {
      const liveElev = map.queryTerrainElevation(currentAnchorLonLat);
      if (liveElev !== null && !isNaN(liveElev) && liveElev > 1) {
        fixedGroundElevation = liveElev;
        isElevationLocked = true;
      }
    }

    const mercatorCoord = maplibregl.MercatorCoordinate.fromLngLat(
      currentAnchorLonLat,
      fixedGroundElevation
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

// Gabungkan seluruh dinding & atap yang berada dalam jarak horizontal berdekatan (<= 4 meter) menjadi 1 gedung utuh
function groupMeshesIntoWholeBuildings(geometry) {
  const pos = geometry.attributes.position;
  const index = geometry.index;
  const triCount = index ? index.count / 3 : pos.count / 3;

  // Langkah 1: Pecah berdasarkan vertex yang bersentuhan dulu
  const vertToTris = new Map();
  const getVertKey = (vIdx) => {
    const x = Math.round(pos.getX(vIdx) * 10);
    const y = Math.round(pos.getY(vIdx) * 10);
    const z = Math.round(pos.getZ(vIdx) * 10);
    return `${x},${y},${z}`;
  };

  const triVerts = new Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const keys = [getVertKey(i0), getVertKey(i1), getVertKey(i2)];
    triVerts[t] = { indices: [i0, i1, i2], keys };

    for (const k of keys) {
      if (!vertToTris.has(k)) vertToTris.set(k, []);
      vertToTris.get(k).push(t);
    }
  }

  const visited = new Uint8Array(triCount);
  const rawParts = [];

  for (let t = 0; t < triCount; t++) {
    if (visited[t]) continue;
    visited[t] = 1;
    const queue = [t];
    const compTris = [];

    while (queue.length > 0) {
      const curr = queue.pop();
      compTris.push(curr);
      for (const k of triVerts[curr].keys) {
        const neighbors = vertToTris.get(k);
        for (let n = 0; n < neighbors.length; n++) {
          const nb = neighbors[n];
          if (!visited[nb]) {
            visited[nb] = 1;
            queue.push(nb);
          }
        }
      }
    }

    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < compTris.length; i++) {
      const [i0, i1, i2] = triVerts[compTris[i]].indices;
      for (const idx of [i0, i1, i2]) {
        const x = pos.getX(idx);
        const z = pos.getZ(idx);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    rawParts.push({ tris: compTris, minX, maxX, minZ, maxZ });
  }

  // Langkah 2: Gabungkan potongan atap & dinding yang overlap di bidang X-Z (toleransi 2.5 meter) menjadi 1 bangunan utuh
  const partVisited = new Uint8Array(rawParts.length);
  const wholeBuildings = [];
  const margin = 2.5;

  for (let p = 0; p < rawParts.length; p++) {
    if (partVisited[p]) continue;
    partVisited[p] = 1;
    const pQueue = [p];
    const mergedTris = [];

    while (pQueue.length > 0) {
      const currIdx = pQueue.pop();
      const currPart = rawParts[currIdx];
      mergedTris.push(...currPart.tris);

      for (let q = 0; q < rawParts.length; q++) {
        if (partVisited[q]) continue;
        const other = rawParts[q];
        const overlapX = (currPart.minX - margin <= other.maxX) && (currPart.maxX + margin >= other.minX);
        const overlapZ = (currPart.minZ - margin <= other.maxZ) && (currPart.maxZ + margin >= other.minZ);
        if (overlapX && overlapZ) {
          partVisited[q] = 1;
          pQueue.push(q);
        }
      }
    }

    const subPositions = new Float32Array(mergedTris.length * 9);
    for (let i = 0; i < mergedTris.length; i++) {
      const [i0, i1, i2] = triVerts[mergedTris[i]].indices;
      const base = i * 9;
      subPositions[base]     = pos.getX(i0);
      subPositions[base + 1] = pos.getY(i0);
      subPositions[base + 2] = pos.getZ(i0);
      subPositions[base + 3] = pos.getX(i1);
      subPositions[base + 4] = pos.getY(i1);
      subPositions[base + 5] = pos.getZ(i1);
      subPositions[base + 6] = pos.getX(i2);
      subPositions[base + 7] = pos.getY(i2);
      subPositions[base + 8] = pos.getZ(i2);
    }

    const subGeo = new THREE.BufferGeometry();
    subGeo.setAttribute('position', new THREE.BufferAttribute(subPositions, 3));
    wholeBuildings.push(subGeo);
  }

  return wholeBuildings;
}

function computeHorizontalFootprintArea(geometry) {
  const pos = geometry.attributes.position;
  if (!pos) return 0;

  let totalUpwardArea = 0;
  const triCount = pos.count / 3;

  for (let t = 0; t < triCount; t++) {
    const i0 = t * 3, i1 = t * 3 + 1, i2 = t * 3 + 2;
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

// 5. Bangun Model & Kunci Semua Atribut Bangunan Secara Permanen (Tanpa Nilai Minus)
function buildModelOnMap(sourceObj) {
  while (modelContainer.children.length > 0) {
    modelContainer.remove(modelContainer.children[0]);
  }
  selectedMesh = null;
  groundShadowMesh = null;

  const object = sourceObj.clone(true);
  const initialBox = new THREE.Box3().setFromObject(object);
  const initialCenter = initialBox.getCenter(new THREE.Vector3());

  if (initialCenter.x > 100000 && Math.abs(initialCenter.y) > 1000000) {
    const [lon, lat] = proj4("EPSG:32750", "EPSG:4326", [initialCenter.x, initialCenter.y]);
    currentAnchorLonLat = [lon, lat];
  } else {
    currentAnchorLonLat = [...IKN_DEFAULT_LONLAT];
  }

  // Ambil elevasi DEM yang valid (harus positif > 1 mdpl), jika belum termuat gunakan fallback positif
  const queriedAnchorElev = map.queryTerrainElevation(currentAnchorLonLat);
  if (queriedAnchorElev !== null && !isNaN(queriedAnchorElev) && queriedAnchorElev > 1) {
    fixedGroundElevation = queriedAnchorElev;
    isElevationLocked = true;
  } else if (initialBox.min.z > 1 && initialBox.min.z < 500) {
    // Jika file OBJ menyimpan elevasi Z asli dalam mdpl, gunakan sebagai nilai elevasi tanah
    fixedGroundElevation = initialBox.min.z;
    isElevationLocked = true;
  }

  const meterPerDegLon = 111320 * Math.cos(currentAnchorLonLat[1] * Math.PI / 180);
  const meterPerDegLat = 110540;
  const opacityVal = parseInt(document.getElementById('opacity-slider').value, 10) / 100;

  const buildingsGroup = new THREE.Group();
  let buildingCounter = 1;

  object.traverse((child) => {
    if (child.isMesh) {
      const geo = child.geometry.clone();
      geo.translate(-initialCenter.x, -initialCenter.y, -initialCenter.z);
      geo.rotateX(-Math.PI / 2);

      const wholeBuildingGeos = groupMeshesIntoWholeBuildings(geo);

      wholeBuildingGeos.forEach((bGeo) => {
        bGeo.computeBoundingBox();
        const bBox = bGeo.boundingBox;
        const bCenter = new THREE.Vector3();
        bBox.getCenter(bCenter);

        const bLon = currentAnchorLonLat[0] + (bCenter.x / meterPerDegLon);
        const bLat = currentAnchorLonLat[1] - (bCenter.z / meterPerDegLat);

        // Hitung elevasi lokal bangunan dengan validasi ketat agar tidak pernah minus atau melompat
        const rawLocalElev = map.queryTerrainElevation([bLon, bLat]);
        const isLocalValid = (rawLocalElev !== null && !isNaN(rawLocalElev) && rawLocalElev > 1 && Math.abs(rawLocalElev - fixedGroundElevation) < 40);
        const lockedBuildingElev = isLocalValid ? rawLocalElev : fixedGroundElevation;
        const deltaY = lockedBuildingElev - fixedGroundElevation;

        // Tempelkan alas bangunan utuh persis di permukaan tanah lokalnya
        bGeo.translate(0, -bBox.min.y + deltaY - 0.3, 0);
        bGeo.computeBoundingBox();
        bGeo.computeVertexNormals();

        const finalBox = bGeo.boundingBox;
        const bSize = new THREE.Vector3();
        finalBox.getSize(bSize);

        const computedArea = computeHorizontalFootprintArea(bGeo);
        const fallbackArea = bSize.x * bSize.z;

        const mat = new THREE.MeshStandardMaterial({
          color: 0xf8fafc,
          roughness: 0.55,
          metalness: 0.1,
          transparent: true,
          opacity: opacityVal,
          side: THREE.DoubleSide
        });

        const mesh = new THREE.Mesh(bGeo, mat);
        mesh.frustumCulled = false;

        // Seluruh atribut dikunci permanen pada objek mesh ini
        mesh.userData = Object.freeze({
          buildingId: `Bangunan_IKN_${buildingCounter++}`,
          height: Math.max(0.1, bSize.y),
          area: Math.max(1, computedArea > 1 ? computedArea : fallbackArea),
          terrainElev: Math.max(0, lockedBuildingElev),
          centerLat: bLat,
          centerLon: bLon,
          originalColor: 0xf8fafc,
          isShadow: false
        });

        buildingsGroup.add(mesh);
      });
    }
  });

  modelContainer.add(buildingsGroup);

  // Proyeksi bayangan tanah
  const shadowVertices = [];
  buildingsGroup.children.forEach((mesh) => {
    const pos = mesh.geometry.attributes.position;
    const baseGroundY = mesh.geometry.boundingBox.min.y + 0.35;
    const triCount = pos.count / 3;

    for (let t = 0; t < triCount; t++) {
      const i0 = t * 3, i1 = t * 3 + 1, i2 = t * 3 + 2;
      const x0 = pos.getX(i0), z0 = pos.getZ(i0);
      const x1 = pos.getX(i1), z1 = pos.getZ(i1);
      const x2 = pos.getX(i2), z2 = pos.getZ(i2);

      const ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
      if (ny > 0.001) {
        shadowVertices.push(
          x0, baseGroundY, z0,
          x1, baseGroundY, z1,
          x2, baseGroundY, z2
        );
      }
    }
  });

  if (shadowVertices.length > 0) {
    const shadowGeo = new THREE.BufferGeometry();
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
    groundShadowMesh.userData = { isShadow: true };
    modelContainer.add(groundShadowMesh);
  }

  const finalBox = new THREE.Box3().setFromObject(buildingsGroup);
  const size = finalBox.getSize(new THREE.Vector3());
  const dLon = Math.max(size.x / 2, 20) / 111320;
  const dLat = Math.max(size.z / 2, 20) / 110540;

  currentBounds = [
    [currentAnchorLonLat[0] - dLon, currentAnchorLonLat[1] - dLat],
    [currentAnchorLonLat[0] + dLon, currentAnchorLonLat[1] + dLat]
  ];

  document.getElementById('status-bar').innerText =
    `IKN (${buildingsGroup.children.length} Bangunan) • Elevasi Kawasan: +${fixedGroundElevation.toFixed(1)} mdpl`;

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

// 6. Kontrol Animasi Mode Drone Orbit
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

// 7. Query Klik Bangunan (100% Terkunci pada Bangunan yang Dipilih, Tidak Berubah dari Sisi Mana Pun)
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

  const validHit = intersects.find((item) => item.object && !item.object.userData.isShadow);

  if (validHit && validHit.object.isMesh) {
    const hit = validHit.object;
    selectedMesh = hit;
    hit.material.color.setHex(0x38bdf8);

    const data = hit.userData;
    document.getElementById('query-content').innerHTML = `
      <b>Nama / ID:</b> ${data.buildingId}<br>
      <b>Tinggi Bangunan:</b> <span class="height-highlight">${data.height.toFixed(2)} m</span><br>
      <b>Luas Bangunan:</b> <span class="height-highlight">${data.area.toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} m²</span><br>
      <b>Elevasi Tanah:</b> +${data.terrainElev.toFixed(1)} mdpl<br>
      <b>Koordinat Pusat:</b> ${data.centerLat.toFixed(6)}, ${data.centerLon.toFixed(6)}
    `;
    document.getElementById('query-box').classList.remove('hidden');
  } else {
    document.getElementById('query-box').classList.add('hidden');
  }

  map.triggerRepaint();
});

// 8. Muat Otomatis File "hasil_roofer_fixed 2.obj"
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

// 9. Event Listeners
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