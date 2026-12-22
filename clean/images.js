'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppError } = require('./errors');

// Fallback routes which passed an image probe when no model capability profile is attached.
const verified = new Set(['auto', 'deepseek-v4-pro', 'deepseek-flash']);
function acceptsImages(id, route = null) {
  if (route?.capabilities && typeof route.capabilities.vision === 'boolean') {
    return route.capabilities.vision;
  }
  return verified.has(String(id || '').toLowerCase());
}
const MiB = 1024 * 1024;
function invalid(message, status = 400) {
  throw new AppError(status, 'invalid_image', message, 'invalid_request_error');
}
function invalidFile(message, status = 400) {
  throw new AppError(status, 'invalid_attachment', message, 'invalid_request_error');
}

function decode(part) {
  let url = part.type === 'image_url' ? part.image_url?.url : part.image_url;
  if (part.type === 'image' && part.source?.type === 'base64') {
    url = 'data:' + part.source.media_type + ';base64,' + part.source.data;
  }
  const match = typeof url === 'string' && /^data:image\/(png|jpe?g|webp);base64,/i.exec(url);
  if (!match) invalid('Use an inline base64 PNG, JPEG or WebP image. URLs and file paths are disabled.');
  const rawType = match[1].toLowerCase();
  const type = rawType === 'jpg' ? 'jpeg' : rawType;
  const rawData = url.slice(match[0].length).replace(/\s+/g, '');
  if (!rawData || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawData)) invalid('Invalid image encoding.');
  const padded = rawData.length % 4 === 0 ? rawData : rawData + '='.repeat((4 - (rawData.length % 4)) % 4);
  if (padded.length > 4 * Math.ceil(5 * MiB / 3)) invalid('Image exceeds 5 MiB.', 413);
  const bytes = Buffer.from(padded, 'base64');
  if (bytes.length > 5 * MiB) invalid('Image exceeds 5 MiB.', 413);
  const canonical = bytes.toString('base64');
  if (bytes.length < 16 || canonical !== padded) invalid('Invalid image encoding.');
  const format = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
    : bytes.readUInt16BE() === 0xffd8 && bytes[2] === 0xff ? 'jpeg'
    : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null;
  if (type !== format) invalid('Image signature does not match media type.');
  return { size: bytes.length, block: { type: 'image', source: { type: 'base64', media_type: 'image/' + type, data: canonical } } };
}

const EXT_BY_MIME = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'text/html': '.html',
  'application/xml': '.xml',
  'text/xml': '.xml',
};

function decodeFilePart(part, index) {
  let rawData = null;
  let mime = 'application/octet-stream';
  let filename = '';
  if (part.type === 'file' && part.file && typeof part.file === 'object') {
    filename = String(part.file.filename || '');
    const fd = String(part.file.file_data || '');
    const dm = /^data:([a-zA-Z0-9.+/-]+);base64,([\s\S]+)$/i.exec(fd);
    if (dm) {
      mime = dm[1].toLowerCase();
      rawData = dm[2];
    } else if (fd) {
      rawData = fd;
    }
  } else if (part.type === 'input_file') {
    filename = String(part.filename || '');
    const fd = String(part.file_data || '');
    const dm = /^data:([a-zA-Z0-9.+/-]+);base64,([\s\S]+)$/i.exec(fd);
    if (dm) {
      mime = dm[1].toLowerCase();
      rawData = dm[2];
    } else if (fd) {
      rawData = fd;
    }
  } else if (part.type === 'document' && part.source && typeof part.source === 'object') {
    filename = String(part.title || part.name || '');
    if (part.source.type === 'text' && typeof part.source.data === 'string') {
      const bytes = Buffer.from(part.source.data, 'utf8');
      if (bytes.length > 5 * MiB) invalidFile('Attachment exceeds 5 MiB.', 413);
      return { size: bytes.length, bytes, filename: sanitizeFilename(filename, '.txt', index) };
    }
    if (part.source.type === 'base64' && typeof part.source.data === 'string') {
      mime = String(part.source.media_type || 'application/pdf').toLowerCase();
      rawData = part.source.data;
    }
  }
  if (!rawData) invalidFile('Use inline base64 file_data or document source. File IDs and URLs are disabled.');
  const cleaned = rawData.replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) invalidFile('Invalid attachment base64 encoding.');
  const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  if (padded.length > 4 * Math.ceil(5 * MiB / 3)) invalidFile('Attachment exceeds 5 MiB.', 413);
  const bytes = Buffer.from(padded, 'base64');
  if (!bytes.length || bytes.length > 5 * MiB) invalidFile('Attachment exceeds 5 MiB.', 413);
  const defaultExt = EXT_BY_MIME[mime] || '.dat';
  return { size: bytes.length, bytes, filename: sanitizeFilename(filename, defaultExt, index) };
}

function sanitizeFilename(raw, fallbackExt, index) {
  const base = path.basename(String(raw || '')).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (base && base.length <= 80 && path.extname(base)) return `${index}-${base}`;
  const stem = base ? base.slice(0, 48) : `attachment-${index}`;
  return `${stem}${fallbackExt}`;
}

function materializeAttachments(decodedFiles) {
  if (!decodedFiles.length) return { files: [], cleanup: () => {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-attach-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const files = decodedFiles.map(item => {
      const target = path.join(dir, item.filename);
      fs.writeFileSync(target, item.bytes, { mode: 0o600, flag: 'wx' });
      return target;
    });
    return { files, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function splitImages(input, model, route = null) {
  const images = [];
  const rawFiles = [];
  let total = 0;
  const messages = input.map(message => {
    if (!Array.isArray(message.content)) return message;
    const content = message.content.map(part => {
      if (['text', 'input_text', 'output_text'].includes(part?.type)) return part;
      if (['file', 'input_file', 'document'].includes(part?.type)) {
        if (!['user', 'tool'].includes(message.role)) invalidFile('Attachments require a user or tool message.');
        if (rawFiles.length >= 4) invalidFile('Up to four file attachments per request.', 413);
        const decoded = decodeFilePart(part, rawFiles.length + 1);
        total += decoded.size;
        if (total > 12 * MiB) invalidFile('Combined attachments exceed 12 MiB.', 413);
        rawFiles.push(decoded);
        return { type: 'text', text: `[Attached file ${rawFiles.length}: ${decoded.filename}]` };
      }
      if (!['image_url', 'input_image', 'image'].includes(part?.type)) invalid('Unsupported input block.');
      if (!['user', 'tool'].includes(message.role)) invalid('Images require a user or tool message.');
      if (!acceptsImages(model, route)) invalid('Image input is not supported or not verified for this model.');
      if (images.length >= 4) invalid('Up to four images per request.', 413);
      const { size, block } = decode(part);
      total += size;
      if (total > 12 * MiB) invalid('Combined images exceed 12 MiB.', 413);
      images.push(block);
      return { type: 'text', text: '[Attached image ' + images.length + ']' };
    });
    return { ...message, content };
  });
  const materialized = materializeAttachments(rawFiles);
  return { messages, images, attachments: materialized.files, cleanupAttachments: materialized.cleanup };
}

function imageInput(prompt, images) {
  const content = [...images, { type: 'text', text: 'Image numbers follow attachment order, starting at 1.\n' + prompt }];
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

module.exports = { acceptsImages, splitImages, imageInput };
