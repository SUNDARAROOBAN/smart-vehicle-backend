/**
 * server.js (Patched & ESP-connected)
 *
 * Requirements:
 *   npm install express body-parser dotenv uuid twilio face-api.js canvas @tensorflow/tfjs-node node-fetch
 *
 * Models must be placed under: ./public/models
 * - tiny_face_detector_model-weights_manifest.json + shards
 * - face_landmark_68_model-weights_manifest.json + shards
 * - face_recognition_model-weights_manifest.json + shards
 *
 * Data folders (auto-created):
 * - backend-data/faces
 * - backend-data/licenses
 * - backend-data/users.json
 *
 * Behavior:
 * - /api/send-otp    -> returns { success: true, requestId }
 * - /api/verify-otp  -> verifies OTP, if type==='emergency' calls ESP emergency endpoint
 * - /api/save-face   -> saves face image, creates pending user
 * - /api/save-license-> saves license image and links to pending user
 * - /api/verify-face -> compares live image to cached descriptors; on match calls ESP verified endpoint
 */

require('dotenv').config();

const express = require('express');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

// Optional Twilio
let Twilio = null;
try { Twilio = require('twilio'); } catch (e) { /* ok if not installed */ }

// face-api + canvas
const faceapi = require('face-api.js');
const canvas = require('canvas');
const { Canvas, Image, ImageData } = canvas;
faceapi.env.monkeyPatch({ Canvas, Image, ImageData });

// fetch (use global if Node 18+, otherwise node-fetch)
let fetchFn = global.fetch;
if (!fetchFn) {
  try {
    // node-fetch v2 or v3
    fetchFn = require('node-fetch');
  } catch (e) {
    console.warn('No global fetch and node-fetch not installed. ESP calls will fail unless node >=18 or node-fetch installed.');
  }
}

// Config from env
const {
  TWILIO_SID,
  TWILIO_AUTH,
  TWILIO_FROM,
  OWNER_NUMBER,
  PORT
} = process.env;

const PORT_NUM = Number(PORT) || 3000;
const ESP_IP = process.env.ESP_IP || '172.28.191.145'; // your confirmed ESP IP

let twilioClient = null;
if (TWILIO_SID && TWILIO_AUTH && Twilio) {
  try {
    twilioClient = Twilio(TWILIO_SID, TWILIO_AUTH);
    console.log('Twilio configured');
  } catch (e) {
    console.warn('Twilio init failed:', e.message || e);
  }
} else {
  console.log('Twilio not configured — OTPs will be logged to server console.');
}

const app = express();

// Middleware
app.use(bodyParser.json({ limit: '30mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '30mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Paths
const DATA_DIR = path.join(__dirname, 'backend-data');
const FACES_DIR = path.join(DATA_DIR, 'faces');
const LICENSES_DIR = path.join(DATA_DIR, 'licenses');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const MODELS_DIR = path.join(__dirname, 'public', 'models');

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
  if (!fs.existsSync(FACES_DIR)) fs.mkdirSync(FACES_DIR);
  if (!fs.existsSync(LICENSES_DIR)) fs.mkdirSync(LICENSES_DIR);
  if (!fs.existsSync(USERS_FILE)) {
    fs.writeFileSync(USERS_FILE, JSON.stringify({ users: [] }, null, 2));
  }
}
ensureDirs();

// OTP store: requestId -> { otp, type }
const otpStore = new Map();
function generateOTP() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}
async function sendOtpSms(otp, type = 'general') {
  if (twilioClient && TWILIO_FROM && OWNER_NUMBER) {
    return twilioClient.messages.create({
      body: `Your SmartVehicle OTP (${type}): ${otp}`,
      from: TWILIO_FROM,
      to: OWNER_NUMBER
    });
  }
  // Fallback: console log
  console.log(`OTP for ${type}:`, otp);
  return Promise.resolve({ sid: 'local-log', otp });
}

// Save base64 image helper
function saveBase64Image(base64Data, dir, prefix = '') {
  const matches = base64Data.match(/^data:(image\/\w+);base64,(.+)$/);
  if (!matches) throw new Error('Invalid image data');
  const mime = matches[1];
  const ext = mime.split('/')[1] || 'png';
  const data = matches[2];
  const buffer = Buffer.from(data, 'base64');
  const id = prefix + uuidv4();
  const filename = `${id}.${ext}`;
  const filepath = path.join(dir, filename);
  fs.writeFileSync(filepath, buffer);
  return { filename, filepath };
}

/* -------------------------
   /api/send-otp
--------------------------*/
app.post('/api/send-otp', async (req, res) => {
  try {
    const { type } = req.body || {};
    if (!type) return res.json({ success: false, error: 'Missing type' });

    const requestId = uuidv4();
    const otp = generateOTP();
    otpStore.set(requestId, { otp, type, createdAt: Date.now() });

    await sendOtpSms(otp, type);
    console.log(`OTP created for [${type}] requestId=${requestId} otp=${otp}`);
    return res.json({ success: true, requestId });
  } catch (err) {
    console.error('send-otp error', err);
    return res.json({ success: false, error: 'Failed to send OTP' });
  }
});

/* -------------------------
   /api/verify-otp
   body: { requestId, otp }
   If type === 'emergency' then call ESP emergency endpoint.
--------------------------*/
app.post('/api/verify-otp', async (req, res) => {
  try {
    const { requestId, otp } = req.body || {};
    if (!requestId || !otp) return res.json({ success: false, error: 'Missing requestId or otp' });

    const record = otpStore.get(requestId);
    if (!record) return res.json({ success: false, error: 'Invalid request' });

    if (String(record.otp) === String(otp)) {
      otpStore.delete(requestId);
      // If this was an emergency OTP, call ESP
      if (record.type === 'emergency') {
        const espResp = await callEsp('/esp/emergency').catch(e => ({ ok: false, error: e.message || e }));
        console.log('ESP emergency response', espResp && espResp.ok ? 'OK' : espResp);
        return res.json({ success: true, emergency: true, esp: espResp });
      }
      // normal OTP (e.g., adduser)
      return res.json({ success: true });
    } else {
      return res.json({ success: false, error: 'Wrong OTP' });
    }
  } catch (err) {
    console.error('verify-otp error', err);
    return res.json({ success: false, error: 'Server error' });
  }
});

/* -------------------------
   /api/save-face
--------------------------*/
app.post('/api/save-face', (req, res) => {
  try {
    const { img } = req.body || {};
    if (!img) return res.status(400).json({ success: false, error: 'Missing image' });

    ensureDirs();
    const { filename } = saveBase64Image(img, FACES_DIR, 'face-');

    const usersRaw = fs.readFileSync(USERS_FILE, 'utf8');
    const usersData = JSON.parse(usersRaw || '{"users":[]}');
    const pendingId = uuidv4();
    const pending = {
      id: pendingId,
      faceFile: filename,
      licenseFile: null,
      createdAt: new Date().toISOString()
    };
    usersData.users.push(pending);
    fs.writeFileSync(USERS_FILE, JSON.stringify(usersData, null, 2));

    // update descriptor async (doesn't block response)
    updateDescriptorForUser(pendingId).catch(err => console.warn('updateDescriptorForUser failed', err));

    return res.json({ success: true, faceId: pendingId, faceFile: filename });
  } catch (err) {
    console.error('save-face failed', err);
    return res.status(500).json({ success: false, error: 'Failed to save face' });
  }
});

/* -------------------------
   /api/save-license
--------------------------*/
app.post('/api/save-license', (req, res) => {
  try {
    const { img, faceId } = req.body || {};
    if (!img) return res.status(400).json({ success: false, error: 'Missing image' });

    ensureDirs();
    const { filename } = saveBase64Image(img, LICENSES_DIR, 'license-');

    const usersRaw = fs.readFileSync(USERS_FILE, 'utf8');
    const usersData = JSON.parse(usersRaw || '{"users":[]}');

    let user = null;
    if (faceId) user = usersData.users.find(u => u.id === faceId);
    if (!user) user = usersData.users[usersData.users.length - 1];

    if (!user) {
      const newUser = {
        id: uuidv4(),
        faceFile: null,
        licenseFile: filename,
        createdAt: new Date().toISOString()
      };
      usersData.users.push(newUser);
    } else {
      user.licenseFile = filename;
    }
    fs.writeFileSync(USERS_FILE, JSON.stringify(usersData, null, 2));

    return res.json({ success: true, licenseFile: filename });
  } catch (err) {
    console.error('save-license failed', err);
    return res.status(500).json({ success: false, error: 'Failed to save license' });
  }
});

/* ===========================================================
   FACE-API helpers: load models, compute descriptors, descriptor cache
   =========================================================== */

const descriptorCache = new Map(); // userId -> { descriptor, user }

async function loadModels() {
  try {
    await faceapi.nets.tinyFaceDetector.loadFromDisk(MODELS_DIR);
    await faceapi.nets.faceLandmark68Net.loadFromDisk(MODELS_DIR);
    await faceapi.nets.faceRecognitionNet.loadFromDisk(MODELS_DIR);
    console.log('✔ face-api models loaded from', MODELS_DIR);
  } catch (e) {
    console.error('Failed to load face-api models:', e);
    throw e;
  }
}

// compute descriptor (TinyFaceDetector)
async function computeDescriptor(imagePath, opts = {}) {
  try {
    const inputSize = opts.inputSize || 160;
    const scoreThreshold = opts.scoreThreshold || 0.5;
    const img = await canvas.loadImage(imagePath);
    const detection = await faceapi
      .detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold }))
      .withFaceLandmarks()
      .withFaceDescriptor();

    if (!detection) return null;
    return detection.descriptor;
  } catch (err) {
    console.warn('computeDescriptor error', imagePath, err && err.message ? err.message : err);
    return null;
  }
}

async function loadAllDescriptors() {
  try {
    ensureDirs();
    const usersRaw = fs.readFileSync(USERS_FILE, 'utf8');
    const usersData = JSON.parse(usersRaw || '{"users":[]}');
    const users = Array.isArray(usersData.users) ? usersData.users : [];

    const tasks = users.map(async (u) => {
      if (u.faceFile) {
        const p = path.join(FACES_DIR, u.faceFile);
        if (fs.existsSync(p)) {
          const desc = await computeDescriptor(p, { inputSize: 160 });
          if (desc) descriptorCache.set(u.id, { descriptor: desc, user: u });
        }
      }
    });

    await Promise.all(tasks);
    console.log('Descriptor cache loaded. Users:', descriptorCache.size);
  } catch (e) {
    console.warn('loadAllDescriptors error', e && e.message ? e.message : e);
  }
}

async function updateDescriptorForUser(userId) {
  try {
    const usersRaw = fs.readFileSync(USERS_FILE, 'utf8');
    const usersData = JSON.parse(usersRaw || '{"users":[]}');
    const user = usersData.users.find(u => u.id === userId);
    if (!user || !user.faceFile) return false;
    const p = path.join(FACES_DIR, user.faceFile);
    if (!fs.existsSync(p)) return false;
    const desc = await computeDescriptor(p, { inputSize: 160 });
    if (!desc) return false;
    descriptorCache.set(user.id, { descriptor: desc, user });
    console.log(`Descriptor updated for ${user.id}`);
    return true;
  } catch (e) {
    console.warn('updateDescriptorForUser error', e && e.message ? e.message : e);
    return false;
  }
}

/* -------------------------
   callEsp helper
   - uses fetchFn (global or node-fetch)
   - simple GET to the esp endpoint (no auth)
--------------------------*/
async function callEsp(endpointPath = '/esp/verified') {
  if (!fetchFn) {
    throw new Error('No fetch available in Node. Install node-fetch or use Node 18+');
  }
  const url = `http://${ESP_IP}${endpointPath}`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutMs = 2500;
  let timer = null;
  try {
    if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);

    const opts = controller ? { signal: controller.signal, method: 'GET' } : { method: 'GET' };
    const r = await fetchFn(url, opts);
    const text = await r.text().catch(() => null);
    return { ok: r.ok, status: r.status, body: text };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, error: 'timeout' };
    }
    return { ok: false, error: err.message || err };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* -------------------------
   /api/verify-face
   - expects { img: "data:image/png;base64,..." }
   - computes live descriptor and compares to cached descriptors
   - if matched: calls ESP verified endpoint and returns match metadata
--------------------------*/
app.post('/api/verify-face', async (req, res) => {
  try {
    ensureDirs();
    const imgBase64 = req.body && req.body.img;
    if (!imgBase64 || typeof imgBase64 !== 'string') {
      return res.status(400).json({ verified: false, error: 'Missing image' });
    }

    // save temp
    const liveBufferBase64 = imgBase64.replace(/^data:image\/\w+;base64,/, '');
    const tmpPath = path.join(DATA_DIR, `live_${Date.now()}.png`);
    fs.writeFileSync(tmpPath, liveBufferBase64, 'base64');

    // compute descriptor quickly
    const liveDescriptor = await computeDescriptor(tmpPath, { inputSize: 160, scoreThreshold: 0.45 });
    try { fs.unlinkSync(tmpPath); } catch (e) {}

    if (!liveDescriptor) {
      return res.json({ verified: false, error: 'No face detected in live image' });
    }

    // lazy load descriptors if empty
    if (descriptorCache.size === 0) {
      await loadAllDescriptors();
    }
    if (descriptorCache.size === 0) {
      return res.json({ verified: false, error: 'No registered faces' });
    }

    // find best match
    let best = { user: null, distance: Infinity };
    for (const [userId, value] of descriptorCache.entries()) {
      const storedDesc = value.descriptor;
      if (!storedDesc) continue;
      const distance = faceapi.euclideanDistance(storedDesc, liveDescriptor);
      if (distance < best.distance) {
        best = { user: value.user, distance };
      }
    }

    if (!best.user) {
      return res.json({ verified: false, error: 'No match' });
    }

    const THRESHOLD = 0.50; // moderate
    const matched = best.distance <= THRESHOLD;

    // If matched, call ESP verified endpoint (non-blocking but wait to report its result)
    let espResult = null;
    if (matched) {
      espResult = await callEsp('/esp/verified').catch(e => ({ ok: false, error: e.message || e }));
      console.log('Called ESP verified:', espResult);
    }

    return res.json({
      verified: matched,
      distance: best.distance,
      matchedUserId: matched ? best.user.id : null,
      matchedFaceFile: matched ? best.user.faceFile : null,
      matchedLicenseFile: matched ? best.user.licenseFile : null,
      name: matched ? `User-${best.user.id.slice(0,6)}` : null,
      esp: espResult
    });

  } catch (err) {
    console.error('verify-face error', err && err.stack ? err.stack : err);
    return res.status(500).json({ verified: false, error: 'Server error' });
  }
});

/* -------------------------
   Start server: load models then start
--------------------------*/
(async () => {
  try {
    ensureDirs();
    await loadModels();
    // load descriptors (await so initial requests will have cache)
    await loadAllDescriptors();

    app.listen(PORT_NUM, () => {
      console.log(`🚀 SERVER RUNNING: http://localhost:${PORT_NUM}`);
      console.log(`ESP IP used: ${ESP_IP}`);
      console.log('Descriptor cache size:', descriptorCache.size);
    });
  } catch (e) {
    console.error('Startup failed:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
})();
