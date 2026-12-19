'use strict';

const crypto = require('crypto');

function mediaError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function buildCloudinarySignature(params, apiSecret) {
  const canonical = Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map(k => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('sha1').update(`${canonical}${apiSecret}`).digest('hex');
}

async function uploadImageToCloudinary({ dataBase64, mimeType = 'image/jpeg', folder = 'nexus-jewelry/products' }, env = process.env, fetchImpl = global.fetch) {
  const cloudName = String(env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = String(env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = String(env.CLOUDINARY_API_SECRET || '').trim();
  if (!cloudName || !apiKey || !apiSecret) {
    throw mediaError(503, 'Cloudinary no está configurado en este entorno (CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET).', 'CLOUDINARY_NOT_CONFIGURED');
  }
  if (typeof fetchImpl !== 'function') {
    throw mediaError(500, 'Cliente HTTP no disponible.', 'FETCH_UNAVAILABLE');
  }

  const rawInput = String(dataBase64 || '').trim();
  const dataUrlMatch = rawInput.match(/^data:([^;]+);base64,(.+)$/i);
  const cleanMime = String(dataUrlMatch ? dataUrlMatch[1] : mimeType).split(';')[0].trim().toLowerCase();
  if (!/^image\/(jpeg|jpg|png|webp)$/i.test(cleanMime)) {
    throw mediaError(400, 'Formato inválido. Sube imágenes JPG, PNG o WEBP.', 'INVALID_IMAGE_TYPE');
  }
  const rawB64 = (dataUrlMatch ? dataUrlMatch[2] : rawInput.replace(/^data:[^;]+;base64,/i, '')).trim();
  if (!rawB64) {
    throw mediaError(400, 'No se recibió contenido de imagen.', 'EMPTY_IMAGE');
  }
  const approxBytes = Math.floor((rawB64.length * 3) / 4);
  if (approxBytes > 2.5 * 1024 * 1024) {
    throw mediaError(413, 'La imagen supera el límite permitido (2.5 MB).', 'IMAGE_TOO_LARGE');
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const cleanFolder = String(folder || 'nexus-jewelry/products').replace(/[^a-zA-Z0-9/_-]/g, '').slice(0, 80) || 'nexus-jewelry/products';
  const signature = buildCloudinarySignature({ folder: cleanFolder, timestamp }, apiSecret);

  const form = new FormData();
  form.append('file', `data:${cleanMime};base64,${rawB64}`);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', cleanFolder);
  form.append('signature', signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`;
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    body: form,
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.secure_url) {
    throw mediaError(502, body?.error?.message || `Error subiendo imagen a Cloudinary (${res.status}).`, 'CLOUDINARY_UPLOAD_ERROR');
  }
  return {
    url: String(body.secure_url),
    publicId: String(body.public_id || '')
  };
}

module.exports = {
  buildCloudinarySignature,
  uploadImageToCloudinary
};
