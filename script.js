import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';

// ── UI ───────────────────────────────────────────────────────────────
const dropEl = document.getElementById('drop');
const fileEl = document.getElementById('file');
const logEl  = document.getElementById('log');

fileEl.addEventListener('change', (e) => handleFiles(e.target.files));
['dragenter', 'dragover'].forEach(ev =>
  dropEl.addEventListener(ev, e => { e.preventDefault(); dropEl.classList.add('over'); })
);
['dragleave', 'drop'].forEach(ev =>
  dropEl.addEventListener(ev, e => { e.preventDefault(); dropEl.classList.remove('over'); })
);
dropEl.addEventListener('drop', e => {
  if (e.dataTransfer?.files?.length) handleFiles(e.dataTransfer.files);
});

async function handleFiles(fileList) {
  for (const file of fileList) {
    if (!/\.glb$/i.test(file.name)) { addLog(file.name, 'Skipped (not a .glb)', 'err'); continue; }
    const row = addLog(file.name, 'Converting…');
    try {
      const buffer   = await file.arrayBuffer();
      const baseName = file.name.replace(/\.glb$/i, '');
      const zipBlob  = await convertGlbToZip(buffer, baseName);
      const url      = URL.createObjectURL(zipBlob);
      row.status.innerHTML = '';
      const a = document.createElement('a');
      a.href = url; a.download = `${baseName}.zip`;
      a.textContent = `Download ${baseName}.zip`;
      row.status.appendChild(a);
    } catch (err) {
      console.error(err);
      row.status.textContent = `Failed: ${err.message}`;
      row.status.classList.add('err');
    }
  }
}

function addLog(name, statusText, cls) {
  const li = document.createElement('li');
  const n  = document.createElement('span'); n.className = 'name';   n.textContent = name;
  const s  = document.createElement('span'); s.className = 'status' + (cls ? ' ' + cls : ''); s.textContent = statusText;
  li.append(n, s); logEl.appendChild(li);
  return { li, status: s };
}

// ── Shared WebGL renderer (needed for KTX2 + texture readback) ───────
let _renderer = null;
function getRenderer() {
  if (_renderer) return _renderer;
  _renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, preserveDrawingBuffer: true });
  _renderer.setSize(4, 4);
  Object.assign(_renderer.domElement.style, { position: 'fixed', left: '-9999px', top: '-9999px', pointerEvents: 'none' });
  document.body.appendChild(_renderer.domElement);
  return _renderer;
}

// ── Conversion (GLB → Collada DAE + textures in ZIP) ─────────────────
async function convertGlbToZip(arrayBuffer, baseName) {
  const renderer = getRenderer();

  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.6/');

  const ktx2Loader = new KTX2Loader();
  ktx2Loader.setTranscoderPath('https://unpkg.com/three@0.160.0/examples/jsm/libs/basis/');
  ktx2Loader.detectSupport(renderer);

  const loader = new GLTFLoader();
  loader.setDRACOLoader(dracoLoader);
  loader.setKTX2Loader(ktx2Loader);

  const gltf = await loader.parseAsync(arrayBuffer, '');
  gltf.scene.updateMatrixWorld(true);

  const meshes = [];
  gltf.scene.traverse(obj => {
    if (obj.isMesh && obj.geometry?.attributes?.position) meshes.push(obj);
  });
  if (!meshes.length) throw new Error('No meshes found in GLB');

  // ── collect unique materials ──────────────────────────────────────
  const materialMap = new Map();  // THREE.Material → { id }
  let matIdx = 0;
  for (const mesh of meshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat && !materialMap.has(mat)) {
        materialMap.set(mat, { id: `mat${matIdx++}` });
      }
    }
  }

  // ── collect unique textures ───────────────────────────────────────
  const textureMap = new Map();  // THREE.Texture → { id, filename }
  let texIdx = 0;
  const ensureTex = tex => {
    if (!tex) return null;
    if (textureMap.has(tex)) return textureMap.get(tex);
    const entry = { id: `img${texIdx}`, filename: `tex_${texIdx}_${sanitize(tex.name || 'tex')}.jpg` };
    texIdx++;
    textureMap.set(tex, entry);
    return entry;
  };
  for (const [mat] of materialMap) {
    ensureTex(mat.map);
    ensureTex(mat.normalMap);
    ensureTex(mat.emissiveMap);
  }

  // ── helpers ───────────────────────────────────────────────────────
  const sampleAvgColor = tex => {
    if (!tex?.image) return [1, 1, 1];
    const img = Array.isArray(tex.image) ? tex.image[0] : tex.image;
    if (!img?.width || !img?.height) return [1, 1, 1];
    try {
      const sc = document.createElement('canvas');
      sc.width = img.width; sc.height = img.height;
      sc.getContext('2d').drawImage(img, 0, 0);
      const ctx2 = sc.getContext('2d');
      let rS=0,gS=0,bS=0,n=0;
      for (let si=0; si<8; si++) for (let sj=0; sj<8; sj++) {
        const x=Math.floor((si/7)*(img.width-1)), y=Math.floor((sj/7)*(img.height-1));
        const px=ctx2.getImageData(x,y,1,1).data;
        if (px[3]>128) { rS+=px[0]; gS+=px[1]; bS+=px[2]; n++; }
      }
      return n>0 ? [rS/n/255, gS/n/255, bS/n/255] : [1,1,1];
    } catch(_) { return [1,1,1]; }
  };

  const getOpacity = mat => {
    let op = mat.opacity ?? 1;
    if (mat.transparent && op >= 1 && mat.map?.image) {
      const img = Array.isArray(mat.map.image) ? mat.map.image[0] : mat.map.image;
      if (img?.width && img?.height) {
        try {
          const tc = document.createElement('canvas');
          tc.width = img.width; tc.height = img.height;
          tc.getContext('2d').drawImage(img, 0, 0);
          const px = tc.getContext('2d').getImageData(img.width>>1, img.height>>1, 1,1).data;
          op = px[3]/255;
        } catch(_) {}
      }
    }
    return op;
  };

  // ── build Collada XML ─────────────────────────────────────────────
  const lines = [];
  const L = s => lines.push(s);

  L(`<?xml version="1.0" encoding="utf-8"?>`);
  L(`<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">`);
  L(`  <asset><created>${new Date().toISOString()}</created><up_axis>Y_UP</up_axis></asset>`);

  // images
  L(`  <library_images>`);
  for (const [, { id, filename }] of textureMap)
    L(`    <image id="${id}" name="${id}"><init_from>${filename}</init_from></image>`);
  L(`  </library_images>`);

  // effects
  L(`  <library_effects>`);
  for (const [mat, { id }] of materialMap) {
    const opacity = getOpacity(mat);
    // When transparency is driven by texture alpha, the texture only carries alpha—not diffuse color.
    // Use mat.color as a flat diffuse instead, so glass doesn't appear as a near-black JPEG.
    const alphaFromTex = mat.transparent && (mat.opacity ?? 1) >= 1 && mat.map?.image;
    const texEntry = alphaFromTex ? null : ensureTex(mat.map);
    const [r,g,b]  = texEntry ? sampleAvgColor(mat.map)
                              : [mat.color?.r??1, mat.color?.g??1, mat.color?.b??1];

    L(`    <effect id="${id}-fx"><profile_COMMON>`);
    if (texEntry) {
      L(`      <newparam sid="${texEntry.id}-surf"><surface type="2D"><init_from>${texEntry.id}</init_from></surface></newparam>`);
      L(`      <newparam sid="${texEntry.id}-samp"><sampler2D><source>${texEntry.id}-surf</source></sampler2D></newparam>`);
    }
    L(`      <technique sid="common"><phong>`);
    L(`        <ambient><color>0.1 0.1 0.1 1</color></ambient>`);
    if (texEntry)
      L(`        <diffuse><texture texture="${texEntry.id}-samp" texcoord="TEX0"/></diffuse>`);
    else
      L(`        <diffuse><color>${fmt(r)} ${fmt(g)} ${fmt(b)} 1</color></diffuse>`);
    L(`        <specular><color>0.04 0.04 0.04 1</color></specular>`);
    L(`        <shininess><float>10</float></shininess>`);
    // COLLADA 1.4 A_ONE mode: transparency 1.0 = fully opaque, 0.0 = fully transparent
    L(`        <transparent opaque="A_ONE"><color>1 1 1 1</color></transparent>`);
    L(`        <transparency><float>${fmt(opacity)}</float></transparency>`);
    L(`      </phong></technique>`);
    L(`    </profile_COMMON></effect>`);
  }
  L(`  </library_effects>`);

  // materials
  L(`  <library_materials>`);
  for (const [, { id }] of materialMap)
    L(`    <material id="${id}" name="${id}"><instance_effect url="#${id}-fx"/></material>`);
  L(`  </library_materials>`);

  // geometries
  L(`  <library_geometries>`);
  const geomIds = [];
  const tmpV = new THREE.Vector3(), tmpN = new THREE.Vector3(), tmpUV = new THREE.Vector2();

  for (let mi = 0; mi < meshes.length; mi++) {
    const mesh = meshes[mi];
    const { geometry: g, matrixWorld: mx } = mesh;
    const pos = g.attributes.position, nrm = g.attributes.normal, uv = g.attributes.uv;
    const idx = g.index;
    const nm  = new THREE.Matrix3().getNormalMatrix(mx);
    const needsFlip = mx.determinant() < 0;
    const gId = `geom${mi}`;
    geomIds.push(gId);

    // Float arrays
    const posArr = [], nrmArr = [], uvArr = [];
    for (let i = 0; i < pos.count; i++) {
      tmpV.fromBufferAttribute(pos, i).applyMatrix4(mx);
      posArr.push(tmpV.x, tmpV.y, tmpV.z);
    }
    if (nrm) for (let i = 0; i < nrm.count; i++) {
      tmpN.fromBufferAttribute(nrm, i).applyMatrix3(nm).normalize();
      nrmArr.push(tmpN.x, tmpN.y, tmpN.z);
    }
    if (uv) for (let i = 0; i < uv.count; i++) {
      tmpUV.fromBufferAttribute(uv, i);
      uvArr.push(tmpUV.x, 1 - tmpUV.y);  // flip V: glTF V=0 top → Collada T=0 bottom
    }

    const fa = arr => arr.map(v => fmt(v)).join(' ');
    const vc = pos.count;

    L(`  <geometry id="${gId}" name="${sanitize(mesh.name||gId)||gId}">`);
    L(`    <mesh>`);
    L(`      <source id="${gId}-pos"><float_array id="${gId}-pos-a" count="${posArr.length}">${fa(posArr)}</float_array>`);
    L(`        <technique_common><accessor source="#${gId}-pos-a" count="${vc}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>`);
    if (nrmArr.length) {
      L(`      <source id="${gId}-nrm"><float_array id="${gId}-nrm-a" count="${nrmArr.length}">${fa(nrmArr)}</float_array>`);
      L(`        <technique_common><accessor source="#${gId}-nrm-a" count="${vc}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>`);
    }
    if (uvArr.length) {
      L(`      <source id="${gId}-uv"><float_array id="${gId}-uv-a" count="${uvArr.length}">${fa(uvArr)}</float_array>`);
      L(`        <technique_common><accessor source="#${gId}-uv-a" count="${vc}" stride="2"><param name="S" type="float"/><param name="T" type="float"/></accessor></technique_common></source>`);
    }
    L(`      <vertices id="${gId}-verts"><input semantic="POSITION" source="#${gId}-pos"/></vertices>`);

    const mats   = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const total  = idx ? idx.count : pos.count;
    const groups = g.groups?.length ? g.groups : [{ start: 0, count: total, materialIndex: 0 }];

    for (const grp of groups) {
      const mat    = mats[grp.materialIndex] ?? mats[0];
      const matInf = mat ? materialMap.get(mat) : null;
      const sym    = matInf ? matInf.id : 'default';
      const triCnt = Math.floor(grp.count / 3);

      // Build interleaved index list: for each vertex, repeat the same index for each input
      const numInputs = 1 + (nrmArr.length?1:0) + (uvArr.length?1:0);
      const pArr = [];
      for (let i = grp.start; i < grp.start + grp.count; i += 3) {
        const a = idx ? idx.getX(i)   : i;
        const b = idx ? idx.getX(i+1) : i+1;
        const c = idx ? idx.getX(i+2) : i+2;
        const tri = needsFlip ? [a,c,b] : [a,b,c];
        for (const vi of tri) for (let k=0; k<numInputs; k++) pArr.push(vi);
      }

      let off = 0;
      const inputs = [`<input semantic="VERTEX"   source="#${gId}-verts" offset="${off++}"/>`];
      if (nrmArr.length) inputs.push(`<input semantic="NORMAL"   source="#${gId}-nrm"   offset="${off++}"/>`);
      if (uvArr.length)  inputs.push(`<input semantic="TEXCOORD" source="#${gId}-uv"    offset="${off++}" set="0"/>`);

      L(`      <triangles material="${sym}" count="${triCnt}">`);
      inputs.forEach(s => L(`        ${s}`));
      L(`        <p>${pArr.join(' ')}</p>`);
      L(`      </triangles>`);
    }
    L(`    </mesh>`);
    L(`  </geometry>`);
  }
  L(`  </library_geometries>`);

  // visual scene
  L(`  <library_visual_scenes><visual_scene id="Scene" name="Scene">`);
  for (let mi = 0; mi < meshes.length; mi++) {
    const mesh   = meshes[mi];
    const gId    = geomIds[mi];
    const mats   = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const g      = mesh.geometry;
    const total  = g.index ? g.index.count : g.attributes.position.count;
    const groups = g.groups?.length ? g.groups : [{ start:0, count:total, materialIndex:0 }];
    const seen   = new Set();

    L(`    <node id="node${mi}" name="${sanitize(mesh.name||'node'+mi)||'node'+mi}" type="NODE">`);
    L(`      <instance_geometry url="#${gId}"><bind_material><technique_common>`);
    for (const grp of groups) {
      const mat    = mats[grp.materialIndex] ?? mats[0];
      const matInf = mat ? materialMap.get(mat) : null;
      if (!matInf || seen.has(matInf.id)) continue;
      seen.add(matInf.id);
      L(`        <instance_material symbol="${matInf.id}" target="#${matInf.id}">`);
      L(`          <bind_vertex_input semantic="TEX0" input_semantic="TEXCOORD" input_set="0"/>`);
      L(`        </instance_material>`);
    }
    L(`      </technique_common></bind_material></instance_geometry>`);
    L(`    </node>`);
  }
  L(`  </visual_scene></library_visual_scenes>`);
  L(`  <scene><instance_visual_scene url="#Scene"/></scene>`);
  L(`</COLLADA>`);

  // ── ZIP ──────────────────────────────────────────────────────────
  const zip = new JSZip();
  zip.file(`${baseName}.dae`, lines.join('\n'));

  for (const [tex, { filename }] of textureMap) {
    try {
      const blob = await extractTexture(tex, renderer);
      if (blob) zip.file(filename, blob);
    } catch(e) { console.warn(`Skipping texture ${filename}:`, e); }
  }

  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

// ── Texture extraction ────────────────────────────────────────────────
async function extractTexture(tex, renderer) {
  const img = Array.isArray(tex.image) ? tex.image[0] : tex.image;
  if (!img) return null;
  const w = img.width, h = img.height;
  if (!w || !h) return null;

  // Fast path for plain ImageBitmap/HTMLImageElement
  if (img instanceof ImageBitmap || img instanceof HTMLImageElement || img instanceof HTMLCanvasElement) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';  // white background so semi-transparent pixels don't composite over black
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.92));
  }

  // GPU path for compressed textures (KTX2/BC7/ASTC/etc.)
  const scene  = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const geo    = new THREE.PlaneGeometry(2, 2);
  const mat    = new THREE.MeshBasicMaterial({ map: tex });
  scene.add(new THREE.Mesh(geo, mat));

  const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, format: THREE.RGBAFormat });
  renderer.setSize(w, h);
  renderer.setRenderTarget(rt);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  renderer.setSize(4, 4);

  const buf = new Uint8Array(w * h * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
  rt.dispose(); mat.dispose(); geo.dispose();

  // Flip Y: readRenderTargetPixels has Y=0 at bottom, canvas has Y=0 at top
  const canvas  = document.createElement('canvas');
  canvas.width  = w; canvas.height = h;
  const ctx     = canvas.getContext('2d');
  const imgData = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const src = (h-1-y)*w*4, dst = y*w*4;
    imgData.data.set(buf.subarray(src, src+w*4), dst);
  }
  ctx.putImageData(imgData, 0, 0);
  return new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.92));
}

function fmt(n) { return Number.isFinite(n) ? parseFloat(n.toFixed(6)).toString() : '0'; }
function sanitize(s) { return String(s).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64); }
